# 漫剧/短剧全集下载技能包 (lele-guozi-down)

从分享链接批量下载全部剧集视频到本地。

## 功能

- 自动从用户文字中提取分享链接，支持两种格式：
  - 短链接：`https://example.com/s/xxx/`
  - 电脑端长链接：`https://example.com/****/ug/pages/video-animation-share?...`（直接整段发来即可）
- 每个剧保存到 `<保存目录>/<剧名>/第N集.mp4`（文件夹=剧名，文件=第N集，无视频ID）
- 3 线程并发下载（可调 1~20），每 5 秒汇报进度
- 网络请求失败自动重试（4次）、单集下载失败自动重试（3次）
- 已存在的集自动跳过（断点续传）
- 未指定目录时默认保存到桌面
- 支持命令行参数与管道 stdin 两种输入方式
- 未知参数会明确报错（不会误当作链接）
- 启动时显示免责声明横幅与乐乐 B 站主页（蓝色可点击链接）
- **使用前免责确认**：每个新会话首次运行前须向用户确认免责声明，确认后运行脚本加 `--confirmed` 参数（当前会话只确认一次，新会话重新确认）

## 平台支持

- **Windows**：完全支持。`with-ffmpeg` 版内置 ffmpeg.exe + DLL，解压即用。
- **macOS**：脚本与依赖库（requests/pycryptodome/gmssl/betterproto/grpclib/签名库）均跨平台可用。但 **`with-ffmpeg` 版内置的是 Windows 版 ffmpeg，在 Mac 上无法运行**，Mac 需自行安装 ffmpeg（`brew install ffmpeg`）或用 `lite` 版 + 系统 ffmpeg。默认保存目录为 `~/Desktop`。

## 目录结构

```
lele-guozi-down/
├── SKILL.md                 # 技能定义（给 AI 的调用说明）
├── README.md                # 本说明
└── scripts/
    ├── download.py          # 下载主脚本（自包含）
    ├── requirements.txt     # Python 依赖清单
    ├── lib/
    │   └── flurl/           # 六神签名库（已嵌入，无需额外配置）
    └── tools/               # 可选：放 ffmpeg.exe（找不到系统 ffmpeg 时使用）
```

## 安装步骤

### 1. 放置技能包

**WorkBuddy**：把 `lele-guozi-down` 文件夹放到 `~/.workbuddy/skills/`

**Codex**：把 `lele-guozi-down` 文件夹放到 `~/.codex/skills/`

（`~` 为你的用户目录，Windows 通常是 `C:\Users\<用户名>`）

### 2. 安装 Python（若未安装）

下载安装 Python 3.10+：https://www.python.org/downloads/
安装时勾选 **"Add Python to PATH"**。

### 3. ffmpeg（两种版本可选）

技能包提供两个版本，任选其一：

- **`lele-guozi-down-with-ffmpeg.zip`**（推荐，约 63MB）：已内置 ffmpeg 及全部依赖 DLL，解压即用，无需任何额外安装。
- **`lele-guozi-down-lite.zip`**（约 0.2MB）：不含 ffmpeg，需自行安装（任选其一）：
  - 将 `ffmpeg.exe` 放入 `scripts/tools/` 目录；或
  - 下载 ffmpeg 并加入系统 PATH：https://www.gyan.dev/ffmpeg/builds/ 或 https://ffmpeg.org/download.html

> 脚本查找顺序：系统 PATH → 技能包 `scripts/tools/` → 常见安装位置（`C:\ffmpeg\bin` 等）。

### 4. 安装 Python 依赖（可自动）

脚本首次运行会自动安装。也可手动执行：

```bash
python -m pip install -r scripts/requirements.txt
```

## 使用方法

**每个新会话首次使用须先确认免责声明**：向用户展示"非法使用本程序造成的一切后果由本人自己承担"并取得确认，然后运行脚本时加 `--confirmed`。当前会话确认一次即可，新会话重新确认。

直接把分享链接（短链接或电脑端长链接，或含链接的文字）发给 AI：

> https://example.com/s/xxxxx/

> https://example.com/****/ug/pages/video-animation-share?encrypt_did=xxx&zlink=xxx...

AI 会询问保存目录（默认桌面），然后自动解析并下载全部剧集。

## 手动运行

```bash
python scripts/download.py --confirmed "https://example.com/s/xxxxx/" --out "D:\视频"
python scripts/download.py --confirmed "https://example.com/****/ug/pages/video-animation-share?encrypt_did=xxx&zlink=xxx" --out "D:\视频"
python scripts/download.py --confirmed --threads 10 "链接1" "链接2" --out "D:\视频"
```

支持管道输入（echo/剪贴板内容直接喂给脚本）：
```bash
echo "https://example.com/s/xxxxx/" | python scripts/download.py --confirmed
```

> **长链接必须加引号**：电脑端长链接含 `&`、`=` 等 shell 特殊字符，不加引号会被截断。
> **`--threads` 有效范围 1~20**，超出会自动收敛（如 999 → 20）。
> **退出码**：`0`=全部成功；`1`=有失败或无有效链接；`2`=未确认免责声明或参数错误。
> 非交互环境（无终端输入）运行时不带 `--confirmed` 会直接退出（退出码 2），请先确认免责声明后再加 `--confirmed` 运行。

## 输出示例

```
[乐乐友情提醒] 支持输入 1 个或多个分享链接；多个链接请一行输入一个。
[乐乐友情提醒] 支持短链接与电脑端长链接两种格式。

==================================================================
|  本技能包仅供学习研究使用，禁止做违法的事情                    |
|  一切后果与本人无关，请遵守当地法律法规                        |
|                                                                |
|  乐乐 B 站主页：https://space.bilibili.com/243758920           |
==================================================================
[乐乐友情提醒] 解析到 1 个分享链接，并发线程 3
[乐乐友情提醒] 解析 https://example.com/s/XXXXXXXXX
  [乐乐友情提醒] 剧名: 示例剧名 | 集数: 38
[乐乐友情提醒] [进度] 已完成 15/38 (39.5%) | 下载中 23 | 失败 0 | 已用 25s
...
[乐乐友情提醒] 全部完成：成功 38，失败 0，耗时 45s
```

结果：`桌面\示例剧名\第1集.mp4` … `第38集.mp4`

## 常见问题

- **提示找不到 ffmpeg**：按上面第 3 步安装。
- **自动安装依赖失败**：脚本已内置 `--no-cache-dir`。若在沙箱/受限环境仍报 `SAFE_DELETE_FAIL_CLOSED`，手动执行：`python -m pip install --no-cache-dir --disable-pip-version-check requests pycryptodome gmssl betterproto grpclib`，然后重新运行脚本。
- **个别集下载失败**：脚本已自动重试；仍有失败会列出明细，重跑脚本会自动跳过已成功的集，只补下载失败的。
- **在 WorkBuddy 里看不到进度输出**：请让 AI 以前台方式运行脚本并等待完成（不要放到后台），下载耗时较长请设置足够大的命令超时（建议 600 秒以上）。
- **提示"未确认免责声明"**：每个新会话首次运行需先向用户确认免责声明，确认后加 `--confirmed` 参数再运行。
- **在 macOS 上提示找不到 ffmpeg**：`with-ffmpeg` 版内置的是 Windows 版 ffmpeg，Mac 上请执行 `brew install ffmpeg`（或改用 lite 版）。
- **控制台中文显示乱码**：脚本输出为 UTF-8。若在 cmd/PowerShell 手动运行出现乱码，先执行 `chcp 65001` 切换到 UTF-8 代码页；由 AI/工具调用时不受影响。
- **提示"没有可下载的任务"**：说明链接无效/已失效，或该剧需要会员权限，或分享页结构变化。
- **手滑输错参数**（如 `--threds`）：脚本会报"无法识别的参数"并退出（退出码 2），不会误当作链接。