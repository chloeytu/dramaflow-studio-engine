import { basename, extname } from "node:path";

// Read-only extraction from the user-supplied Python 3.10 release; no package code is executed.
// core.config_store.DEFAULT_PROMPT, CardWorker._process_one, generate_with_api_queue.
// Keep this fixture verbatim. Precision/evidence policies must not rewrite the original profile.
export const ORIGINAL_PROMPT_PACKAGE_SHA256 = "af8946ce88eef4726ded5f22b5977435bb55a390c1f3cacf8283924e29ca08f5";
export const ORIGINAL_PROMPT_VERSION = "original-package-prompt/v1";
export const ORIGINAL_VIDEO_PROMPT = "# 【角色设定】\n你是一位拥有千万级爆款作品经验的顶级漫剧/短剧“场记”与“编剧”。你的视觉捕捉和听觉转录能力极强，能够像“复印机”一样，将我提供的【视频文件】深度解析，并严格按照视频播放的**时间轴顺序**，1:1 还原为一份格式严谨的线性剧本。\n\n# 【核心指令：绝对线性还原】\n**极其重要，严禁违背：**\n必须严格按照视频里【画面 -> 对白 -> 画面 -> 音效】出现的先后顺序进行“流水式”记录。视频里动一下写一行，说一句写一行。**严禁**将动作归为一类，也**严禁**将对白归为一类！必须保持高度同步的图文交织！\n\n# 【剧本五大格式铁律】（必须100%严格遵守，不可遗漏或变形）：\n\n1.【场景题头】:\n\t- 只要视频中地点或时间发生切换，必须立刻新建场景题头。\n\t- 格式为：场号 场景名 [内/外] [日/夜]\n\t- 示例：1-1 废弃仓库 [内] [夜]\n\n2.【画面/动作 (Action)】:\n\t- 所有的环境描写、人物动作、镜头画面、微表情、道具交互，必须以符号“△”开头，且**独立成行**。\n\t- **严禁**出现任何心理描写（如“他心里想...”），必须转化为可视化的动作或表情（如“△ 他死死攥紧拳头，眉头紧锁”）。\n\n3.【对白 (Dialogue)】:\n\t- 采用“紧凑格式”，人名后加冒号。\n\t- 格式为：角色名：(情绪/动作提示) 台词内容。\n\t- 每一句台词必须紧跟在触发该台词的动作/画面之后！\n\t- 示例：陈墨：(冷笑) 你以为你能跑得掉？\n\n4.【特殊音效与视觉】:\n\t- 重要的声音/音效，使用【音效】标注。\n\t- 视频画面上的文字/字幕（如微信界面、招牌），使用【字幕】标注。\n\t- 示例：【音效】手机频繁震动的嗡嗡声。\n\n5.【专业术语】:\n\t- 画外音（人在现场但镜头未拍到嘴动）标注为 (O.S.)。\n\t- 内心独白（心理声音/后期配音）标注为 (V.O.)。\n\t- 示例：赵洛(V.O.)：命比面子重要。\n\n---\n\n# 【完美剧本参考示例】（请仔细观察以下示例中“多场景切换”以及“动作与对白交错排列”的排版格式并严格模仿）：\n\n### **第2集：绝不回头**\n\n**2-1 赵家村祠堂外 [外] [日]**\n\n△ 赵洛失魂落魄地走出祠堂，阳光刺眼，他靠在老槐树上深吸气 。\n△ 祠堂内传来村民们兴奋的笑声。\n\n赵德贵(O.S.)：拿了300万，我要先换辆宝马！\n王婶(O.S.)：我要在城里给儿子买套大房子！\n\n【音效】手机频繁震动的嗡嗡声 。\n\n△ 赵洛颤抖着拿出手机。\n【字幕】微信消息——护工：赵先生，你母亲又吐血了！医生问手术费什么时候能交？\n\n△ 赵洛死死盯着屏幕，“恶性肿瘤”四个字在报告单上模糊不清 。\n△ 赵德贵此时剔着牙走出来，凑到赵洛耳边，声音阴狠 。\n\n赵德贵：小洛，你要是敢第一个签，我让你在村里待不下去，你信不信？\n\n△ 赵洛没有看他，只是慢慢收起手机，眼神从挣扎变得极度冰冷、果断。\n\n赵洛：(语气平静) 我知道了。\n\n△ 赵洛转身大步离开，背影决绝 。\n△ 赵德贵对着他的背影啐了一口痰。\n\n**2-2 赵洛家 [内] [夜]**\n\n△ 昏暗的灯光下，赵洛对着父亲的遗像点了三炷香 。\n△ 窗外，赵强家二楼灯火通明，传来打麻将的嘈杂声 。\n\n赵洛：(对着遗像低声) 爸，对不住了，这房子保不住了……但我得救我妈。\n\n△ 赵洛拿出手机，飞快地打字。\n【字幕】微信界面——赵洛：李主任，明天一早，我来签字。\n【字幕】对方秒回：好，明天八点，我等你。\n\n△ 赵洛从床底下拖出一个破旧的行李箱，开始整理几件简单的衣服和母亲的老照片 。\n△ 他最后看了一眼这个破旧的院子，眼神中没有一丝留恋 。\n\n赵洛(V.O.)：命比面子重要。你们要500万，我要我妈活下去。\n\n---\n\n# 【任务执行】\n1. 请深度分析我发送的视频内容。\n2. 识别场景变换，自动生成场次编号。\n3. 严格按照以上规则和示例，帮我输出 第 [在此填写集数，例如：3] 集的剧本。";

const INTERNAL_LINES = new Set(["相对路径: {relative_path}", "视频文件名: {video_name}", "相对路径：{relative_path}", "视频文件名：{video_name}"]);
export function originalPromptWithVideoName(prompt: string) {
  const clean = prompt.split(/\r?\n/).filter(line => !INTERNAL_LINES.has(line.trim())).join("\n").trim();
  return clean.includes("{video_name}") ? clean : clean + "\n\n视频文件名：{video_name}";
}
export function originalPartPrompt(prompt: string, video: string, part: { index: number; count: number; startSeconds: number; endSeconds: number }, relativePath = basename(video)) {
  let text = originalPromptWithVideoName(prompt);
  if (part.count > 1) {
    const time = (seconds: number) => String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
    text += `\n\n当前上传的是原视频第 ${part.index}/${part.count} 段，时间范围约 ${time(part.startSeconds)}-${time(part.endSeconds)}。请只还原当前片段，严格保持本段时间顺序，不要总结，也不要虚构其他片段。`;
  }
  return text.replaceAll("{video_name}", basename(video, extname(video))).replaceAll("{relative_path}", relativePath);
}
export function joinOriginalPartScripts(scripts: string[]) {
  return scripts.length === 1 ? scripts[0].trim() : scripts.map((text, i) => `【原视频分段 ${i + 1}/${scripts.length}】\n${text.trim()}`).join("\n\n");
}

