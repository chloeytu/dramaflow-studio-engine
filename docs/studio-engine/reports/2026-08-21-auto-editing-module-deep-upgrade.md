# 自动剪辑模块深度升级

日期：2026-08-21  
范围：AI 短剧、Codex、剪映/CapCut 草稿、字幕、声音、平台交付

## 结论

本轮把原先以“素材拼接 + 去字幕 + 字幕回填”为中心的粗剪能力，升级为有统一输入、有八个独立阶段、有质量门禁且可断点恢复的自动剪辑工作流。生产路线继续保留已经验证的锁定版 `capcut_mate`，同时为 Jianying MCP 增加能力契约；未经预检的新 MCP 不直接替换生产链。

## 现状解析

原链路是：片场生成任务 → 按 EP/Shot 下载归档 → 从数据库选择最新成功素材 → ffprobe/ffmpeg 探测 → 烧录字幕硬门禁与 SoundView 擦除 → 保守头尾裁切 → 每 10 集组装剪映草稿 → Codex 深链进入剪映做字幕 → 指纹保护人工草稿。

它已经擅长可追溯素材选择、非破坏式粗剪、字幕证据和人工草稿保护，但缺少五类正式合同：统一需求入口、剧情节奏图、视觉处理计划、对白优先声音设计、平台导出验收。所谓“剪映 MCP”此前实际是锁定版草稿写入库与 UI 自动化的组合，也没有统一的 MCP 能力预检。

## 新工作流

```mermaid
flowchart LR
  A["1 需求规格"] --> B["2 素材盘点"]
  B --> C["3 剧情节奏"]
  C --> D["4 字幕工程"]
  D --> E["5 画面工程"]
  E --> F["6 声音设计"]
  F --> G["7 剪映草稿"]
  G --> H["8 导出验收"]
  G -. "人工草稿" .-> U["剪映 UI 自动化"]
  G -. "新自动草稿" .-> M["MCP 能力预检"]
  M -. "不合格" .-> P["锁定版 capcut_mate"]
```

统一输入覆盖：视频类型、发布平台、目标时长、已有素材、剪辑节奏、字幕要求、画面要求、音效/音乐、原音/配音和输出格式。服务端将其展开为八个顺序阶段，每段声明 skill、输入、输出、检查项和硬门禁。

新增接口：

```text
POST /api/projects/:id/auto-edit-plans
GET  /api/projects/:id/auto-edit-plans
```

未显式传入素材时，服务端从项目数据库推断最新成功下载任务，而不是扫描碰巧同名的文件夹。计划原子写入应用数据目录，schema 版本为 `dramaflow-auto-edit/v1`。

## Skill 体系

| 顺序 | Skill | 独立产物 | 主要硬门禁 |
|---|---|---|---|
| 1 | `auto-edit-intake` | `normalized_brief.json` | 规格冲突、平台上限 |
| 2 | `auto-edit-materials` | `material_manifest.json` | 离线、损坏、关键剧情缺素材 |
| 3 | `auto-edit-pacing` | `pacing_map.json` | 时长不闭合、因果或钩子断裂 |
| 4 | `auto-edit-captions` | `caption_plan.json` | 时间证据、安全区、专名校对 |
| 5 | `auto-edit-visuals` | `visual_plan.json` | 主体裁切、轴线/连续性、AI伪影 |
| 6 | `auto-edit-audio` | `audio_plan.json` | 对白不可懂、削波、版权不明 |
| 7 | `auto-rough-cut` | `draft_manifest.json` | 草稿锁、指纹变化、保存不可恢复 |
| 8 | `auto-edit-delivery` | `delivery_manifest.json` | 媒体参数或内容抽检失败 |

总控 skill 为 `ai-short-drama-edit`。失败只重跑失败阶段及下游；上游产物指纹未变时复用。可编辑草稿、已导出成片和已发布是三个不同状态，禁止混为“完成”。

## GitHub 深度调研与采用决策

| 方案 | 观察 | 决策 |
|---|---|---|
| [pyJianYingDraft](https://github.com/GuanYixuan/pyJianYingDraft) | Apache-2.0、活跃、草稿能力完整 | 重点复现候选；先验证当前剪映版本兼容性 |
| [capcut-mate](https://github.com/Hommy-master/capcut-mate) | Apache-2.0；现有生产链已锁定 v8.0.70 | 保持生产基线；新版本仅在金丝雀草稿测试后升级 |
| [jianying-mcp](https://github.com/hey-jian-wei/jianying-mcp) | MCP 接口面广，但仓库未提供明确许可证元数据和稳定 release | 只做隔离复现，不进入生产依赖 |
| [capcut-mcp](https://github.com/JmsLdrn/capcut-mcp) | MIT；模板克隆、内存会话、锁检测、`.mcpbak`、原子保存设计较好 | 借鉴安全保存契约；国际版 CapCut 兼容性单独验证 |
| [jianying-editor-skill](https://github.com/luoluoluo22/jianying-editor-skill) | 功能面丰富，但 README 以 Windows/剪映 5.9 为主，Mac 与自动导出有限 | 借鉴功能清单，不直接安装到 Mac 生产链 |
| [capcut-ai-editor](https://github.com/mrbuslov/capcut-ai-editor) | 擅长口播静默/重录启发式，但就地修改和备份保护不足 | 只借鉴启发式，不用于剧情草稿 |
| [PySceneDetect](https://github.com/Breakthrough/PySceneDetect) | BSD-3、维护活跃、确定性场景边界能力成熟 | 作为边界诊断候选；不让它替代剧情节拍判断 |

采用门槛不以 star 数量为准。生产 MCP 必须同时具备：明确许可证、剪映版本兼容、可写路径探测、打开草稿锁检测、写前备份、原子保存、保存后验证、媒体重链接、失败回滚和人工草稿拒写。

## 社媒方法提炼

- [AI 短剧配乐方法](https://www.bilibili.com/video/BV1Ppbv6jESU/)强调音乐应跟随对白、目光、冲突、反转，流程是先定情绪再生成并贴剧情；因此本方案将 BGM 按剧情段切分，而非整集铺单曲。
- [短剧音效三层架构](https://www.bilibili.com/video/BV168gJ6SE2N/)与[声音设计入门](https://www.bilibili.com/video/BV1Qr4y1S7r1/)共同支持“叙事层—世界/动作层—情绪层”的轨道组织。
- [剪映 MCP 演示](https://www.bilibili.com/video/BV1rhe4z1Eu1/)证明创建草稿、媒体轨、字幕、效果等接口可行，但演示不是可靠保存和版本兼容的证据。
- [剪映 Skill 演示](https://www.bilibili.com/video/BV1hLzCBzEDS/)显示技能化操作具有需求，但其项目声明的 Mac 限制意味着不能直接替换本地链路。

社媒只用于提炼工作方法与发现候选，安装、权限、版本和发布规格仍以代码、许可证、官方文档和本地复现为准。

## 平台约束

- [抖音官方视频创建文档](https://open.douyin.com/platform/resource/docs/openapi/video-management/douyin/create/upload/)给出上传格式、大小、时长和水印风险；实现只编码明确的硬上限，其他推荐值作为运行时提示。
- [TikTok Content Posting API](https://developers.tiktok.com/doc/content-posting-api-get-started/)要求发布前读取 creator info 返回的动态最大时长；不能写死为全局常量。
- [YouTube Shorts 官方说明](https://support.google.com/youtube/answer/15424877)允许方形或竖屏且最长 3 分钟；超过 1 分钟时需额外关注有效版权声明导致的全球屏蔽风险。
- [快手开放平台视频发布](https://open.kuaishou.com/platform/openApi?menu=20)保留为交付时的官方复核入口。
- [Meta Reels Publishing](https://www.postman.com/meta/instagram/folder/f95kq5e/reels-publishing)用于 Instagram Reels 当前发布规格复核。

平台规则会变化，所以本地 `platformPreset` 是保守母版，不是假装永久正确的发布规范。

## 已修复问题与验证

字幕报告 API 原先使用局部 Zod schema，解析时会剥离 `safeAreaContained`、识别范围、语音范围和 `alignmentVerified`。随后确定性验收器又要求这些字段，导致正确报告也可能必然失败。本轮把完整 cue schema 提取为共享导出，并加入回归测试。

自动剪辑与字幕相关定向测试 5 项全部通过。最近一次完整核心测试为 129/130：唯一失败是既有视觉提示词测试仍要求“15秒八宫格使用完整写实彩色铅笔画风”，当前实现文本已变为“八宫格使用完整写实彩色铅笔画风”；该失败与 MCP、自动剪辑计划及字幕链路无依赖。覆盖八阶段顺序与产物名、平台/版权/离线硬门禁、画幅和编码冲突、MCP 回退、人工草稿锁定、接口创建/落盘/回读以及字幕证据字段保留。另用仓库内真实存在的视频与角色声音资产生成一份 75 秒抖音 AI 短剧计划，八阶段闭合且 `blockingIssues`、`warnings` 均为空。

包含前端回归在内的全量命令 `npm test` 完成前端与服务端构建，但现有 `app/page.tsx` 人工改动与两条旧 UI 文案测试不一致：测试仍期待 `Cyber` 和旧标题，页面已使用 `GRS` 与新版标题。本轮不覆盖该人工页面改动；失败与自动剪辑模块无调用或数据依赖关系。

## 后续路线

1. 在隔离复制草稿上对 `pyJianYingDraft` 与两个 MCP 候选执行同一黄金时间线，比较保存可恢复性和剪映版本兼容。
2. 对白触发 ducking 已由独立音乐轨关键帧实现；下一步在实际导出母版上增加 ffmpeg `ebur128`/True Peak 自动验收。
3. 为视觉阶段加入少量、可解释的黑帧/闪烁/重复帧与安全区抽检，不让视觉模型决定剧情取舍。
4. 在不覆盖当前人工 UI 修改的前提下，为控制台增加统一任务表单；后端接口和 skill 先保持可独立使用。
5. 建立 3 类黄金样例：60–90 秒强冲突、情绪慢场、横转竖多主体。每次 MCP 或剪映版本升级先跑黄金样例。

## 2026-08-21 MCP 接入结果

已将 [JmsLdrn/capcut-mcp](https://github.com/JmsLdrn/capcut-mcp) 的上游提交 `50beafd593694b99cb1f47110979ffa73b60a55f` 安装到 `/Users/chloey/.codex/mcp/capcut-mcp`，安全补丁固定在本地分支 `codex/jianying-safe`：基础安全提交 `87b4e78`，多模板兼容提交 `d5769e7`，自动剪辑严格只读校验提交 `f8961de`，ffprobe 实际媒体末尾校验提交 `773e9f7`，单视频轨无缝拼接校验提交 `9a07665`，视频轨真实末帧校验提交 `1575aec`，批准素材绝对路径与顺序校验提交 `8e50c5d`。它已通过官方 Codex STDIO 配置注册为 `jianying_safe`。真实草稿根目录为 `/Users/chloey/Movies/JianyingPro/User Data/Projects/com.lveditor.draft`。

本地安全补丁包括：macOS `VideoFusion-macOS` 进程检测；`ffprobe` 改为无 shell 的参数调用；校验失败拒绝保存；备份失败拒绝保存；加密 `draft_meta_info.json` 只读保留；移除 `force` 保存入口；从服务器彻底移除 `capcut_raw_patch`；把只读工具标注为只读；Codex 写工具采用 `writes` 审批策略。针对剪映 11.x 将视频、字幕、音频模板分散到不同子草稿的结构，新增 `CAPCUT_TEMPLATE_DRAFTS` 多模板只读采集。

MCP 冒烟测试发现 17 个工具，可读取 `32-40_自动接续_测试`：1080×1920、30fps、92 秒、1 条视频轨、23 个片段。纯内存能力测试与写保护测试均通过，但后续 EP100 黄金样例暴露了关键差异：MCP 写入后的 JSON 可通过普通结构校验，剪映 11.3 界面却可能忽略字幕轨或未完整载入时间线。因此“内存编辑成功”不再视为生产兼容证据，所有 MCP 写工具已在 Codex 配置中禁用，只保留只读预检与验收。EP100 旧草稿的 4 个视频段虽然均为完整源区间且时间线连续，严格校验仍查出第 4 段误用了 SH05 代替批准的 SH04，并拒绝 40 条位于导入默认 `-0.8` 的字幕；该草稿不再记为合格样例。
