# 自动剪辑调研：节奏诊断采用非破坏性完整源 Marker

日期：2026-08-24

## 问题

`concat_full_clips` 已经保证草稿视频一源一段、0 到 writer EOF、1×、连续拼接，但旧版剧情节拍候选只冻结字幕路径、浮点秒和文本，没有把候选唯一绑定到完整源片段、整数微秒边界和 cue 内容摘要。候选虽然声明无裁切权限，证据仍可能脱离天然接缝和源片身份。

## GitHub 主来源

- OpenTimelineIO 锁定提交：`bc5fe2d78dc3f8b2a8feb7e04483d85a12e80072`。
- [`Marker` 头文件](https://github.com/AcademySoftwareFoundation/OpenTimelineIO/blob/bc5fe2d78dc3f8b2a8feb7e04483d85a12e80072/src/opentimelineio/marker.h#L12-L55)把 marker 定义为时间线 item 上带时间范围和 metadata 的标记；标记范围使用所属 item 的时间坐标，不改写 clip 的源范围。
- [Marker 序列化测试](https://github.com/AcademySoftwareFoundation/OpenTimelineIO/blob/bc5fe2d78dc3f8b2a8feb7e04483d85a12e80072/tests/test_marker.py#L13-L35)验证名称、metadata 和 marked range 可以完整序列化往返。

采用结论：剧情冲突、反转和尾钩只能表达为附着于完整源片段的非破坏性 marker；marker 是诊断证据，不是 edit decision list。

## 落地契约

- 新增 `dramaflow-pacing-semantic-candidate-binding/v1` 与 `dramaflow-pacing-nondestructive-marker/v1`。
- `transparent_lexical_candidates/v2` 为每条 cue 冻结序号、原文、SHA-256、整数微秒 marker range，以及完整源片段的路径、集数、Shot、SHA-256、writer EOF、时间线边界和 1× 速度。
- cue 恰好结束在接缝时绑定前片；恰好从接缝开始时绑定后片；严格跨接缝时进入 `reviewCues`，不得成为最佳候选或备选。
- 显式关闭裁切、拆段、变速、删除、重排和时间线修改六类权限。
- 节奏阶段实现升级为 `v10-source-bound-nondestructive-markers`，计划升级为 `dramaflow-auto-edit/v35`。

## 验证

- 核心服务 TypeScript 构建通过。
- 定向测试通过：正常语义候选、接缝两侧精确归属、跨接缝隔离、cue 文本/时间漂移摘要变化、字幕跨接缝阻断且视频 SHA-256 不变。
- skill 快速结构校验通过，八阶段 skill 合同审计通过。
- 真实三片段整集金丝雀通过：`/Volumes/Six/自动化工作流/build/auto-edit-multiclip-canary/run-6ytn5v/multiclip_canary_result.json`。
- 自动剪辑总回归 13/13、核心合同与单测 53/53、生产构建全部通过：`/Volumes/Six/自动化工作流/build/auto-edit-suite/runs/2026-08-24T05-05-32-486Z-11612`。
- Agent Reach `v1.5.0`，检查时为最新版本。
