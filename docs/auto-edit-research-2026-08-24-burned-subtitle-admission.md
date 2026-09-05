# 自动剪辑素材硬字幕准入研究（2026-08-24）

## 结论

素材阶段不能依赖文件名、`subtitleErased` 布尔值或人工口头声明判断画面是否已经无字幕。主轨视频必须先抽取跨时段关键帧，再做本地 OCR 和字幕带几何判断；只有全部样本零候选才准入。任一候选或检测故障都失败闭锁，不生成裁切、遮罩或变速方案。

## 开源证据

1. [SWHL/VideoSubFinder](https://github.com/SWHL/VideoSubFinder)，研究提交 `d6ca256a87d2e3ab71c4544bc7379fb5475fcf09`。
   - 项目目标是从视频中抽取硬字幕。
   - 其两个核心能力是自动发现含硬字幕的帧并保存时间位置，以及生成去背景文字图供 OCR 使用。
   - 对本项目的启示：硬字幕判断必须是视频时间维度的帧发现问题，单张截图不足以证明整条视频干净。
2. [SWHL/RapidVideOCR](https://github.com/SWHL/RapidVideOCR)，研究提交 `4df344a8d7f37e11dbe39cbb9bb8f14676da2fc2`。
   - 官方流程是 `Video → VideoSubFinder 关键字幕帧 → OCR → SRT/ASS/TXT`。
   - 对本项目的启示：帧抽取与 OCR 应分成可验证的两个步骤，并保存帧和识别结果，而不是只输出一个布尔值。
3. [PaddlePaddle/PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)，研究提交 `2661c7c0ef5c613e8f93c6e93b2e052399f0f854`。
   - 官方能力包含自然场景文字检测、识别和坐标输出，并支持中文与英文等多语言。
   - 对本项目的启示：准入证据需要保留文本坐标和置信度；只有字符串而无位置，无法区分对白字幕带、标题卡和场景招牌。

上述仓库只用于设计对照，没有复制其代码。VideoSubFinder 为 GPL-2.0；生产实现继续使用 macOS 本地 Apple Vision，避免新增 GPL 运行时、联网识别、模型下载和付费服务。

## 本地实测

测试对象：`/Volumes/Six/荒野求生/成片/ep-100/ep-100-1.mp4`，时长约 54.1 秒。

在 3、10、18、27、36、45、52 秒抽帧后，本地 Apple Vision 在约 10、18、45 秒分别识别到位于画面高度约 78% 的对白文字：

- `房屋解封手续今天生效`
- `不能透露赛外收益`
- `是一套不能失去的房子`

约 52 秒还识别到较大字号的 `第一季完`；它的文字高度明显大于普通对白字幕，因此几何策略将标题卡与对白字幕候选分开。EP100 是合格参考成片，可以作为只读 `reference` 保留这些字幕；它不应直接作为自动草稿主轨 `video` 通过无硬字幕准入。

## 生产策略

以下阈值是结合本项目剪映系统默认字幕位置与实测得出的工程策略，不是上述仓库原样提供的参数：

- 抽样点：视频时长的 8%、20%、35%、50%、65%、80%、92%；极短视频的末端点按实际帧率至少内移两帧，避免落在容器时长之后但最后一帧之前的不可解码空区间。这只影响检测帧，不改变视频时间线。
- OCR：本 skill bundle 内的 Apple Vision `accurate` 中文简体 + 英文识别器。
- 对白字幕候选：至少两个去空白/标点字符；置信度至少 0.45；中心横坐标 12%–88%；中心纵坐标（从顶部）68%–90%；文字高度 1.2%–8%。
- `clear`：全部抽样帧零候选。
- `needs_review`：一帧出现候选，硬阻断。
- `detected`：至少两帧出现候选，确认存在画面硬字幕并硬阻断。
- 检测器缺失、抽帧失败、OCR 失败、返回结构不完整、源文件在扫描期间变化：全部硬阻断。
- `subtitleErased=true` 和文件名含“擦除”只作为来源说明，不是准入权限；擦除版必须重新扫描为 `clear`。

## 证据产物

`material_manifest.json` 的每个主轨视频条目新增 `dramaflow-auto-edit-burned-subtitle-scan/v1`：

- 源绝对路径、稳定 SHA-256、时长；
- skill bundle 内检测器路径与 SHA-256；
- 七个抽样秒点；
- 每帧 PNG 路径与 SHA-256；
- 全部 OCR 行、置信度、归一化边界框和候选子集；
- 判定阈值、候选帧数、候选行数、状态和 `passed`。

该证据只决定素材准入，不授予裁头、裁尾、拆分、遮罩、重排或变速权限。

## 验证结果

- 本地正反例：纯色视频为 `clear`；持续烧录 `BURNED SUBTITLE` 的视频为 `detected`。
- EP100 生产扫描：七帧中五帧出现对白字幕候选，状态为 `detected`；证据包位于 `build/auto-edit-burned-subtitle-canary/ep100/burned-subtitle-scan/source-001-e10963811a05/burned_subtitle_scan.json`。
- 三片段片场入口：三个 Shot 均为 `clear`，随后保持 `0→EOF / 1× / 单视频轨无缝拼接`；结果位于 `build/auto-edit-multiclip-canary/run-x7sNIL/multiclip_canary_result.json`。
- 完整回归：核心与合同 55/55、CapCut Mate worker、八阶段 skill 合同、八平台、参考成片、双参考画像、真实三引擎 ASR、跨画幅/60fps、双集隔离、声音逐窗、三片段交付和生产构建全部通过；汇总位于 `build/auto-edit-suite/latest-burned-subtitle-result.json`。

## 追加审计：参考成片与主轨内容隔离

硬字幕门禁落地后的参考金丝雀暴露出一个独立的数据泄漏风险：如果同一视频同时以 `video` 和 `reference` 身份进入素材清单，节奏比较会变成主轨对自身的自我证明；仅限制路径还会被“复制后改名”绕过。

生产规则因此补为双重内容身份门禁：对每条只读 `reference` 和每条主轨 `video` 比较稳定快照的真实路径及 SHA-256。复用同一真实文件记为 `same_real_path`；路径不同但内容完全相同记为 `same_sha256`；两者都写入 `referenceMainTrackConflicts` 并阻断。只有同名但真实路径与内容均不同的素材才允许继续。该规则不使用画面相似度，不会把同场景的不同成片误判为重复，也不产生任何裁切、变速或重排权限。

验证结果：同路径复用与复制改名的同 SHA-256 文件均被素材阶段阻断；EP100 作为只读参考、独立 54.1 秒干净主轨作为 `video` 的正向流程通过，`referenceMainTrackConflicts=[]`。三片段片场入口继续完整生成单视频轨草稿；完整套件 56/56 核心与合同测试及其余 12 项回归全部通过。证据分别位于 `build/auto-edit-reference-canary/reference-isolation-v17`、`build/auto-edit-multiclip-canary/run-xY1KbI/multiclip_canary_result.json` 和 `build/auto-edit-suite/latest-reference-isolation-result.json`。
