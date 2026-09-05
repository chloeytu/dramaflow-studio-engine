# -*- coding: utf-8 -*-
"""
漫剧/短剧批量下载脚本（自包含版）
用法:
  python download.py "https://example.com/s/xxx/" [更多链接...] [--out 保存目录] [--threads N]
  python download.py "用户粘贴的一段文字，脚本会自动从中提取 example 链接" [--out 保存目录]

说明:
  - 自动从输入中提取所有 https://example.com/s/... 分享链接
  - 每个剧集保存到 <保存目录>/<剧名>/第N集.mp4
  - 未指定 --out 时默认保存到桌面
  - 并发下载，默认 3 线程，每 5 秒输出一次进度
"""
import sys, os, re, json, time, base64, hashlib, binascii, subprocess, traceback, argparse, shutil, importlib
# 非交互（被工具/AI 捕获）时强制 UTF-8，避免 GBK 终端管道中文乱码；
# 交互终端保持系统默认编码（Windows 终端默认 UTF-8，不受影响）。
try:
    if not (sys.stdout.isatty() if hasattr(sys.stdout, 'isatty') else False):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
except Exception:
    pass
try:
    if not (sys.stderr.isatty() if hasattr(sys.stderr, 'isatty') else False):
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LIB_DIR = os.path.join(BASE_DIR, 'lib')
TOOLS_DIR = os.path.join(BASE_DIR, 'tools')
sys.path.insert(0, LIB_DIR)

REQUIRED_PKGS = {
    'requests': 'requests',
    'Crypto': 'pycryptodome',
    'gmssl': 'gmssl',
    'betterproto': 'betterproto',
    'grpclib': 'grpclib',
}

# 双写日志：所有输出同时写入控制台与保存目录的《下载日志.txt》
# 目的：AI/WorkBuddy 捕获 stdout 时若未转发给用户，仍可通过日志文件还原完整过程。
_LOG_FH = None
_ORIG_STDOUT = None


def _enable_log(out_root):
    global _LOG_FH, _ORIG_STDOUT
    if _LOG_FH is not None:
        return
    try:
        fh = open(os.path.join(out_root, '下载日志.txt'), 'a', encoding='utf-8', buffering=1)
    except Exception:
        return
    _LOG_FH = fh
    _ORIG_STDOUT = sys.stdout

    class _Tee:
        def write(self, s):
            try:
                _ORIG_STDOUT.write(s)
            except Exception:
                pass
            try:
                _LOG_FH.write(s)
            except Exception:
                pass

        def flush(self):
            try:
                _ORIG_STDOUT.flush()
            except Exception:
                pass
            try:
                _LOG_FH.flush()
            except Exception:
                pass

    sys.stdout = _Tee()


def _close_log():
    global _LOG_FH, _ORIG_STDOUT
    if _LOG_FH is not None:
        try:
            _LOG_FH.flush()
            _LOG_FH.close()
        except Exception:
            pass
        _LOG_FH = None
    if _ORIG_STDOUT is not None:
        sys.stdout = _ORIG_STDOUT
        _ORIG_STDOUT = None

# 记录本脚本启动的 ffmpeg 子进程，中断时只精确结束它们（不影响系统里其他 ffmpeg）
import threading as _threading
_FFPROCS = []
_FFPROCS_LOCK = _threading.Lock()


def _track_ffproc(p):
    with _FFPROCS_LOCK:
        _FFPROCS.append(p)


def _untrack_ffproc(p):
    with _FFPROCS_LOCK:
        if p in _FFPROCS:
            _FFPROCS.remove(p)


def _kill_ffprocs():
    with _FFPROCS_LOCK:
        procs = list(_FFPROCS)
        _FFPROCS[:] = []
    for p in procs:
        try:
            if p.poll() is None:
                p.kill()
        except Exception:
            pass


def ensure_dependencies():
    missing = []
    for mod, pkg in REQUIRED_PKGS.items():
        try:
            importlib.import_module(mod)
        except Exception:
            missing.append(pkg)
    if not missing:
        return
    print('检测到缺少依赖: %s，正在自动安装 ...' % ', '.join(missing))
    for pkg in missing:
        print('  pip install --no-cache-dir %s' % pkg)
        r = subprocess.run([sys.executable, '-m', 'pip', 'install', '--quiet',
                            '--no-cache-dir', '--disable-pip-version-check', pkg])
        if r.returncode != 0:
            raise RuntimeError('依赖 %s 安装失败，请手动执行: %s -m pip install %s'
                               % (pkg, sys.executable, pkg))
    print('依赖安装完成')


def locate_ffmpeg():
    cands = []
    exe = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
    # 1) PATH
    found = shutil.which('ffmpeg')
    if found:
        return found
    # 2) 技能包 tools
    for root, dirs, files in os.walk(TOOLS_DIR):
        if exe in files:
            return os.path.join(root, exe)
    # 3) 常见安装位置
    common = [r'C:\ffmpeg\bin\ffmpeg.exe', r'C:\Program Files\ffmpeg\bin\ffmpeg.exe',
              r'/opt/homebrew/bin/ffmpeg', r'/usr/local/bin/ffmpeg', r'/usr/bin/ffmpeg']
    for c in common:
        if os.path.exists(c):
            return c
    raise RuntimeError(
        '未找到 ffmpeg。请安装 ffmpeg 并加入 PATH'
        + ('' if os.name == 'nt' else '（Mac 请执行: brew install ffmpeg）')
        + '。Windows 也可将 ffmpeg.exe 放入技能包 scripts/tools/ 目录。'
        '下载地址: https://www.gyan.dev/ffmpeg/builds/ 或 https://ffmpeg.org/download.html')


def has_real_tty():
    """是否处于可交互的真实终端。PowerShell 管道/捕获时 isatty 可能误报 True，
    因此同时要求能从 stdin 真正读到交互输入（无重定向）才视为 tty。"""
    try:
        if not sys.stdin.isatty():
            return False
        return sys.__stdin__ is not None and sys.__stdin__.isatty()
    except Exception:
        return False


def default_out_dir():
    if os.name == 'nt':
        return os.path.join(os.environ.get('USERPROFILE', r'C:\Users'), 'Desktop')
    return os.path.join(os.path.expanduser('~'), 'Desktop')


def confirm_disclaimer(confirmed):
    """免责声明确认。confirmed=True 表示当前会话已确认过，直接放行。

    未确认时：
      - 交互终端(tty)：打印声明并等待用户输入 Y/N
      - 非交互(如被 AI 后台调用)：打印声明与使用说明，返回 False 退出
    """
    if confirmed:
        return True
    print('[下载提示] 免责声明：本程序仅供学习研究使用，请勿用于任何非法用途。')
    print('[下载提示] 非法使用本程序造成的一切后果由本人自己承担。')
    if has_real_tty():
        try:
            ans = input('[下载提示] 是否确认以上声明并继续？(Y/N): ').strip().lower()
        except Exception:
            ans = ''
        if ans in ('y', 'yes', '确认'):
            return True
        print('[下载提示] 未确认免责声明，程序退出。')
        return False
    print('[下载提示] 未确认免责声明。')
    print('[下载提示] 请先向用户说明免责声明并取得确认，然后在运行脚本时附加 --confirmed 参数。')
    print('[下载提示] 每个新会话需重新确认一次。')
    return False


def main():
    W = 66
    line = '=' * W
    def disp_w(s):
        w = 0
        for ch in s:
            w += 2 if ord(ch) > 0x2E7F else 1
        return w
    def row(text):
        pad = W - 2 - disp_w(text)
        return '|' + text + ' ' * max(0, pad) + '|'
    banner = (
        '\n'
        + line + '\n'
        + row('  本技能包仅供学习研究使用，禁止做违法的事情') + '\n'
        + row('  一切后果与本人无关，请遵守当地法律法规') + '\n'
        + row('') + '\n'
        + line + '\n'
        + '\n'
    )
    print('[下载提示] 支持输入 1 个或多个分享链接；多个链接请一行输入一个。')
    print('[下载提示] 支持短链接与电脑端长链接两种格式。')
    print()

    p = argparse.ArgumentParser(prog='download.py', add_help=False,
                                description='漫剧/短剧全集批量下载')
    p.add_argument('inputs', nargs='*', metavar='链接或文本',
                   help='分享链接，或含分享链接的用户文字（可多个，空格/换行分隔）')
    p.add_argument('--out', default=None, help='保存目录（默认桌面）')
    p.add_argument('--threads', type=int, default=3,
                   help='并发线程数（1~20，默认 3）')
    p.add_argument('--confirmed', action='store_true',
                   help='已确认免责声明（当前会话已确认过时传入，跳过再次询问）')
    args, unknown = p.parse_known_args()
    if unknown:
        p.error('无法识别的参数: %s' % ' '.join(unknown))
    threads = max(1, min(20, args.threads))
    if args.threads != threads:
        print('[下载提示] --threads 已限制为 %d（有效范围 1~20）' % threads)

    out_root = args.out or default_out_dir()
    out_root = os.path.abspath(out_root)
    os.makedirs(out_root, exist_ok=True)

    if not confirm_disclaimer(args.confirmed):
        sys.exit(2)

    _enable_log(out_root)

    print(banner)

    ensure_dependencies()
    import requests
    from Crypto.Cipher import AES
    from flurl.core import core_sixgod

    UA = 'com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)'
    DEV = {
        'device_id': '4368802900374539', 'iid': '4368802899821595',
        'install_id': '4368802899821595', 'device_brand': 'Redmi',
        'device_model': '25053RT47C', 'device_type': '25053RT47C',
        'device_manufacturer': 'Xiaomi', 'os_version': '16',
        'version_name': '7.1.3.32', 'ua': UA,
    }
    API = ('https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/v1/'
           '?iid=4368802899821595&device_id=4368802900374539&ac=wifi&channel=update_64&aid=8662'
           '&app_name=novelread&version_code=71332&version_name=7.1.3.32'
           '&device_platform=android&os=android&ssmix=a&device_type=25053RT47C'
           '&device_brand=Redmi&language=zh&os_api=36&os_version=16'
           '&manifest_version_code=71332&resolution=1280*2772&dpi=520'
           '&update_version_code=71332&host_abi=arm64-v8a&dragon_device_type=phone'
           '&pv_player=71332&compliance_status=0&need_personal_recommend=1'
           '&player_so_load=1&is_android_pad_screen=0')
    FFMPEG = locate_ffmpeg()
    BROWSER_UA = 'Mozilla/5.0 (Linux; Android 9; 2509FPN0BC) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.120 Mobile Safari/537.36'

    SP = bytes([
        0x4D,0xD4,0xC2,0xE6,0xB8,0x31,0x62,0x09,0x0E,0x52,0xB3,0xC7,0xA6,0x73,0x3B,0xA4,
        0x1C,0xB2,0x46,0x2B,0x82,0x9A,0xB5,0x8A,0x19,0x6B,0x39,0xDB,0x57,0x17,0x75,0x24,
        0xF4,0x9B,0xAF,0x7F,0x08,0xE8,0xD6,0x8D,0x26,0xA7,0x2E,0x37,0xC1,0xA9,0x5A,0x2F,
        0x1F,0x05,0xA5,0x18,0x92,0xAE,0xF2,0x94,0x97,0x32,0xB6,0x2A,0x38,0xAA,0xDD,0x58,
    ])

    LINK_RE = re.compile(
        r'https?://(?:'
        r'(?:[A-Za-z0-9\-]+\.)*novelquickapp\.com'
        r'(?:/s/[A-Za-z0-9_\-]+/?|/hongguo/ug/pages/video-animation-share\?[^\s\"\'<>，。；、！？]+)'
        r'|(?:www\.)?changdunovel\.com'
        r'(?:/t/[A-Za-z0-9_\-]+/?|/ug/pages/video-list-share-novel\?[^\s\"\'<>，。；、！？]+)'
        r')'
    )
    SERIES_RE = re.compile(r'chapter_ids":(\[.*?\])')
    TITLE_RE = re.compile(r'"title":"([^"]+)"')

    def b64d(s):
        s = s.strip(); pad = len(s) % 4
        if pad: s += '=' * (4 - pad)
        try: return base64.b64decode(s)
        except Exception: return base64.urlsafe_b64decode(s)

    def decrypt_url(b64str, key_seed):
        raw = b64d(b64str)
        if len(raw) < 5 or raw[0] != 0xA8:
            raise ValueError('bad cipher header')
        ciph = raw[4:]
        ciph = ciph[:(len(ciph)//16)*16]
        h1 = hashlib.sha512(key_seed).digest()
        h2 = hashlib.sha512(h1 + SP).digest()
        aes = AES.new(h2[:16], AES.MODE_CBC, iv=h2[16:32])
        pl = aes.decrypt(ciph)
        if pl:
            pad = pl[-1]
            if 1 <= pad <= 16 and pad <= len(pl): pl = pl[:-pad]
        return pl.rstrip(b'\x00').decode('utf-8', errors='replace')

    def derive_key(spade_a):
        s = spade_a.strip(); mm = 4 - len(s) % 4
        if mm != 4: s += '=' * mm
        raw = base64.b64decode(s)
        v6 = raw[0] ^ raw[1] ^ raw[2]
        v8 = len(raw) - v6 + 47
        if v8 <= 0 or v8 > len(raw) * 2: v8 = len(raw) - 1
        v13 = bytearray(raw[1:1+v8])
        va, vb = 85, 246
        for i in range(v8):
            if i & 1: v24 = va; va = v13[i]
            else: v24 = vb; vb = v13[i]
            v13[i] = (-21 - bin(i).count('1') + (v24 ^ v13[i])) & 0xFF
        return binascii.unhexlify(bytes(v13[1:33]).decode('ascii'))

    MAX_RETRIES = 4
    RETRY_DELAY = 2.0

    def http_request(method, url, retries=MAX_RETRIES, delay=RETRY_DELAY, **kwargs):
        last = None
        for attempt in range(retries):
            try:
                r = requests.request(method, url, timeout=20, **kwargs)
                if r.status_code >= 500:
                    raise RuntimeError('HTTP %d from %s' % (r.status_code, url))
                return r
            except Exception as e:
                last = e
                if attempt < retries - 1:
                    wait = delay * (attempt + 1)
                    print('[下载提示] 网络请求失败(%s)，%.1fs后重试(%d/%d) ...' % (e, wait, attempt+2, retries))
                    time.sleep(wait)
        raise last

    def resolve_video(vid):
        body = {'biz_param': {'detail_page_version': 0, 'device_level': 3,
                              'disable_digg_stat': False, 'need_all_video_definition': True,
                              'need_mp4_align': False, 'use_os_player': False,
                              'use_server_dns': False, 'video_platform': 1024},
                'mixed_video_id_map': {'1004': [vid]}}
        body_data = json.loads(json.dumps(body, ensure_ascii=False, separators=(',', ':')))
        body_bytes = json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode()
        from urllib.parse import urlsplit, parse_qsl
        prt = urlsplit(API); su = prt.scheme + '://' + prt.netloc + prt.path
        pr = dict(parse_qsl(prt.query, keep_blank_values=True))
        bh = {'User-Agent': UA, 'Accept': 'application/json; charset=utf-8,application/x-protobuf',
              'Content-Type': 'application/json; charset=UTF-8', 'x-xs-from-web': '0',
              'x-ss-req-ticket': str(int(time.time()*1000)), 'x-tt-request-tag': 't=0;n=0',
              'sdk-version': '2', 'passport-sdk-version': '50561',
              'x-vc-bdturing-sdk-version': '3.7.2.cn'}
        sh, su2 = core_sixgod(surl=su, params=pr, data=body_data, devices=DEV, header=bh)
        r = http_request('POST', su2, headers=sh, data=body_bytes)
        d = r.json()
        entry = (d.get('data') or {}).get(vid)
        if not entry:
            raise RuntimeError('no entry for %s: %s' % (vid, d.get('message')))
        vm = json.loads(entry['video_model'])
        fa = vm.get('fallback_api')
        if isinstance(fa, dict): fa = fa.get('fallback_api')
        return vm, fa

    def fetch_fallback(fa):
        r = http_request('GET', fa, headers={'User-Agent': UA})
        d = r.json()
        vd = (d.get('video_info') or {}).get('data') or {}
        return vd

    def best_item(vd):
        vl = vd.get('video_list') or {}
        best = None; besth = 0
        for k, item in vl.items():
            h = int(item.get('vheight', 0) or 0)
            if h > besth: besth = h; best = item
        return best

    def sanitize_title(title, fallback):
        title = re.sub(r'[\\/:*?"<>|\r\n]', '_', title or '').strip()
        title = re.sub(r'\s+', ' ', title).strip(' ._')
        if not title or title in ('.', '..'):
            title = fallback
        if ((os.name == 'nt' and title.upper() in ('CON', 'PRN', 'AUX', 'NUL'))
                or re.match(r'(?i)^(CON|PRN|AUX|NUL|COM|LPT)\d$', title)):
            title = '_' + title
        if len(title) > 120:
            title = title[:120].rstrip(' ._')
        return title

    def get_changdu_series_from_share(share_url):
        from urllib.parse import parse_qs, urlsplit

        r = http_request(
            'GET', share_url,
            headers={'User-Agent': BROWSER_UA,
                     'Accept': 'text/html,application/xhtml+xml'},
            allow_redirects=True,
        )
        query = parse_qs(urlsplit(r.url).query)
        zlink = (query.get('zlink') or [''])[0]
        scheme_params = (parse_qs(urlsplit(zlink).query).get('schemeParams') or [''])[0]
        try:
            params = json.loads(scheme_params)
        except Exception:
            params = {}
        series_id = str(params.get('video_series_id') or params.get('video_id') or '')
        chapter_id = str(params.get('vid') or params.get('share_toast_vid') or '')
        if not series_id or not chapter_id:
            raise RuntimeError('新版分享页缺少剧集标识，请重新复制分享链接')

        landing = http_request(
            'GET', 'https://api.fqnovel.com/novel_ug/share/landing_page',
            headers={'User-Agent': BROWSER_UA, 'Referer': r.url},
            params={
                'series_id': series_id,
                'chapter_id': chapter_id,
                'aid': '1967',
                'performance_optimization': '1',
                'ui_exp_group': '3',
            },
        )
        data = landing.json()
        if data.get('err_no') not in (0, None):
            raise RuntimeError('新版分享接口返回错误: %s' % (data.get('err_tips') or data.get('err_no')))
        page = data.get('data') or {}
        vids = page.get('chapter_ids') or []
        series_data = page.get('series_data') or {}
        if not vids:
            raise RuntimeError('新版分享页未返回完整剧集列表')
        fallback = '未知名' + series_id
        title = sanitize_title(series_data.get('title'), fallback)
        return [str(vid) for vid in vids], title

    def get_series_from_share(share_url):
        if 'changdunovel.com' in share_url.lower():
            return get_changdu_series_from_share(share_url)
        # 分享页存在 A/B 分流：偶尔会被导向 applink 拉起页（无 chapter_ids）。
        # 轮换多个浏览器 UA 重试，提高命中 SSR 分享页的概率。
        ua_list = [
            BROWSER_UA,
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
            'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15',
        ]
        last_err = None
        for ua in ua_list:
            try:
                r = http_request('GET', share_url,
                                 headers={'User-Agent': ua,
                                          'Accept': 'text/html,application/xhtml+xml'},
                                 allow_redirects=True)
                html = r.text
                m = SERIES_RE.search(html)
                if m:
                    vids = json.loads(m.group(1))
                    tm = TITLE_RE.search(html)
                    title = tm.group(1) if tm else ('未知名' + share_url.rstrip('/').rsplit('/', 1)[-1])
                    title = sanitize_title(
                        title,
                        '未知名' + share_url.rstrip('/').rsplit('/', 1)[-1],
                    )
                    return vids, title
                last_err = RuntimeError('分享页未找到 chapter_ids: %s' % share_url)
            except Exception as e:
                last_err = e
        raise last_err

    def download_episode(vid, out_path, retries=3):
        # 下载到 .part.mp4 临时文件（保留 .mp4 扩展名供 ffmpeg 识别格式），
        # 成功后再改名为最终文件，避免中断残留的半成品被断点续传误判为完整文件。
        tmp_path = out_path + '.part.mp4'
        for attempt in range(retries):
            try:
                vm, fa = resolve_video(vid)
                vd = fetch_fallback(fa)
                ks = b64d(vd.get('key_seed', ''))
                item = best_item(vd)
                if not item:
                    raise RuntimeError('no video item')
                ru = decrypt_url(item['main_url'], ks)
                ck = derive_key(item['spade_a'])
                cmd = [FFMPEG, '-y', '-decryption_key', ck.hex(), '-i', ru, '-c', 'copy',
                       '-movflags', '+faststart', '-loglevel', 'error', tmp_path]
                p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                     creationflags=0x08000000 if sys.platform == 'win32' else 0)
                _track_ffproc(p)
                try:
                    rc = p.wait(timeout=900)
                except subprocess.TimeoutExpired:
                    p.kill(); p.wait()
                    raise RuntimeError('ffmpeg 超时(900s)')
                finally:
                    _untrack_ffproc(p)
                if rc != 0:
                    raise RuntimeError('ffmpeg 退出码 %d' % rc)
                if os.path.getsize(tmp_path) > 10000:
                    os.replace(tmp_path, out_path)
                    return out_path
                os.remove(tmp_path)
            except Exception as e:
                if attempt == retries - 1:
                    break
                print('[下载提示] [%s] 下载失败(%s)，%.1fs后重试(%d/%d) ...'
                      % (os.path.basename(out_path), e, 2*(attempt+1), attempt+2, retries))
                time.sleep(2*(attempt+1))
        for leftover in (tmp_path, out_path):
            try:
                if os.path.exists(leftover) and not (leftover == out_path and os.path.getsize(out_path) > 10000):
                    os.remove(leftover)
            except Exception:
                pass
        raise RuntimeError('failed')

    def extract_links(args):
        links = []
        for a in args:
            links.extend(m.group(0).strip() for m in LINK_RE.finditer(a))
        seen = set(); out = []
        for l in links:
            l = l.rstrip('/')
            if l not in seen:
                seen.add(l); out.append(l)
        return out

    import threading
    from concurrent.futures import ThreadPoolExecutor, as_completed

    links = extract_links(args.inputs)
    if not links and not has_real_tty():
        try:
            raw = sys.stdin.buffer.read()
        except Exception:
            raw = b''
        stdin_text = None
        for enc in ('utf-8-sig', 'utf-16', 'gbk', 'latin-1'):
            try:
                stdin_text = raw.decode(enc)
                break
            except Exception:
                continue
        if stdin_text and stdin_text.strip():
            links = extract_links([stdin_text])
    if not links:
        print('未在输入中找到可识别的分享链接')
        sys.exit(1)
    os.makedirs(out_root, exist_ok=True)
    print('[下载提示] 解析到 %d 个分享链接，并发线程 %d' % (len(links), threads))

    tasks = []
    for share in links:
        print('[下载提示] 解析 %s' % share)
        try:
            vids, title = get_series_from_share(share)
        except Exception as e:
            print('  [下载提示] 解析失败: %s' % e); continue
        print('  [下载提示] 剧名: %s | 集数: %d' % (title, len(vids)))
        series_dir = os.path.join(out_root, title)
        os.makedirs(series_dir, exist_ok=True)
        for n, vid in enumerate(vids, 1):
            out = os.path.join(series_dir, '第%d集.mp4' % n)
            tasks.append((title, vid, out))

    if not tasks:
        print('[下载提示] 没有可下载的任务。可能原因：')
        print('  - 分享链接无效或已失效')
        print('  - 该剧集需要会员/付费权限，分享页未返回可播放的剧集列表')
        print('  - 分享页结构变化（如仍无法解决，可联系作者更新）')
        sys.exit(1)

    total = len(tasks)
    done = [0]; failed = [0]
    lock = threading.Lock()
    failed_eps = []
    start_t = time.time()

    def progress_printer():
        while True:
            time.sleep(5)
            with lock:
                d, f = done[0], failed[0]
                running = total - d - f
                pct = 100.0 * (d + f) / total
                elapsed = time.time() - start_t
            if (d + f) >= total:
                break
            print('[下载提示] [进度] 已完成 %d/%d (%.1f%%) | 下载中 %d | 失败 %d | 已用 %.0fs'
                  % (d + f, total, pct, running, f, elapsed))

    def worker(task):
        title, vid, out = task
        label = '%s/第%s集' % (title, os.path.basename(out).split('第')[1].split('集')[0])
        if os.path.exists(out) and os.path.getsize(out) > 10000:
            with lock:
                done[0] += 1
            return ('skip', label)
        try:
            download_episode(vid, out, retries=3)
            with lock:
                done[0] += 1
            return ('ok', label)
        except Exception as e:
            with lock:
                failed[0] += 1
                failed_eps.append((label, vid, str(e)))
            return ('fail', label, str(e))

    printer = threading.Thread(target=progress_printer, daemon=True)
    printer.start()
    with ThreadPoolExecutor(max_workers=threads) as ex:
        futs = {ex.submit(worker, t): t for t in tasks}
        for fut in as_completed(futs):
            fut.result()

    with lock:
        total_done = done[0]; total_fail = failed[0]
    print('[下载提示] 全部完成：成功 %d，失败 %d，耗时 %.0fs' % (total_done, total_fail, time.time() - start_t))
    if failed_eps:
        print('[下载提示] 失败明细:')
        for label, vid, err in failed_eps:
            print('  - %s (vid=%s): %s' % (label, vid, err))
    print('[下载提示] 详细日志已保存到: %s' % os.path.join(out_root, '下载日志.txt'))
    _close_log()
    sys.exit(1 if total_fail else 0)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        print('\n[下载提示] 已收到中断指令，正在退出……')
        _kill_ffprocs()
        _close_log()
        sys.exit(130)
    except SystemExit:
        _close_log()
        raise
    except Exception:
        print('\n[下载提示] 程序运行出错：')
        traceback.print_exc()
        _close_log()
        sys.exit(1)
