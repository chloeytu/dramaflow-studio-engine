# 自动剪辑完整源时长范围治理（2026-08-24）

## 结论

`targetDurationSec` 是素材版本与平台适配的诊断目标，不是裁切、变速或补帧权限。权威实际时长必须来自锁定 CapCut Mate writer 对每条完整源文件给出的 EOF 整数微秒，并从 0 连续累加。目标偏差容差只决定“警告还是回退素材版本”，不能吸收平台最短/最长时长冲突。

平台范围必须在草稿写入前用实际完整源总时长复核：不足最短值时只能补齐并重新批准真实素材或更换平台，禁止复制画面、定格、循环、生成填充和变速；超过最长值时禁止裁头、裁尾和变速。

## GitHub 对照

1. [AcademySoftwareFoundation/OpenTimelineIO](https://github.com/AcademySoftwareFoundation/OpenTimelineIO)，研究提交 `bc5fe2d78dc3f8b2a8feb7e04483d85a12e80072`。
   - 官方 `time-ranges.md` 明确区分媒体 `available_range()` 与片段 `source_range`：设置 `source_range` 就是在裁取媒体的一部分；不设置时才使用完整可用范围。
   - `range_in_parent()` 还规定同一 Track 中前一片段的 exclusive end 必须等于下一片段 start，适合作为无空隙、无重叠拼接证据。
   - 对本项目的启示：必须分别冻结“源可用 EOF”“片段使用范围”“父时间线范围”，不能只用一个总时长数字证明完整拼接；目标时长也不能反向改写 source range。
2. [FFmpeg/FFmpeg concat demuxer](https://github.com/FFmpeg/FFmpeg/blob/master/doc/demuxers.texi)，研究提交 `1019f8f036602a8464185baa4857654337eeca14`。
   - concat 的默认语义是按文件顺序连续调整时间戳；下一文件从上一文件结束处开始。
   - `inpoint` 会减少文件使用时长，`outpoint` 会把达到指定时间戳当作 EOF。二者本质上都是裁切指令，且在非帧内编码上还可能产生额外包和时间重叠。
   - 对本项目的启示：自动草稿合同必须显式证明不存在任何等价于 inpoint/outpoint 的源区间改写；完整源范围由 writer EOF 精确绑定，不能依赖容器估算时长或目标时长。

上述项目只用于设计对照，没有复制其代码。生产写入仍使用锁定版 CapCut Mate，OpenTimelineIO 与 FFmpeg concat 都不是草稿写入后端。

## 发现的缺口

此前入口会用用户填写的目标时长检查 Instagram Reels 的 3 秒最短值，交付阶段也会检查导出文件，但 pacing 只用实际完整源总时长复核平台最长值。因而“目标 3 秒、实际完整素材 2 秒”的请求会落在最小 1 秒目标偏差容差内，有机会先生成草稿、到交付才失败。

## 生产修复

- 计划冻结 `delivery.minimumDurationSec` 与 `hardDurationLimitSec`。
- pacing 把平台边界、目标值、诊断容差和 34ms 诊断阈值全部换算为安全整数微秒，再与 `fullClipDurationUs` 比较。
- `durationDecision` 新增 `diagnosticToleranceUs`、`diagnosticEpsilonUs`、`platformMinimumDurationSec/Us`、`platformHardLimitSec/Us`、`actualBelowPlatformMinimum`。
- 平台最短/最长边界优先于目标偏差容差；不足最短值时 assembly 保持 pending，不创建 worker manifest 或草稿目录。
- 决策同时冻结 `allowSourceTrim=false`、`allowSpeedChange=false`、`allowDuplicateVideo=false`、`allowFreezePadding=false`、`allowLoop=false`、`allowGeneratedPadding=false`。

## 验证结果

- Instagram 实际完整时长恰好 3,000,000 微秒：通过。
- Instagram 目标 3 秒、实际完整时长 2,000,000 微秒：pacing 阻断，assembly 不运行，草稿目录为空。
- 原有目标偏差超容差、容差内完整源保留、实际超平台最长值金丝雀继续通过。
- 三片段草稿继续满足每源一段、0→EOF、1×、单视频轨、连续、无转场。

定向平台矩阵位于 `build/auto-edit-platform-matrix-duration-range/run-dYxkZn/platform_matrix_result.json`：3,000,000 微秒边界通过；2,000,000 微秒素材在 pacing 阶段阻断，`draftWriteAttempted=false`。纯函数单测另外证明最短值少 1 微秒与最长值多 1 微秒均失败闭锁。

完整回归位于 `build/auto-edit-suite/latest-duration-range-result.json`：57/57 核心与合同测试，以及 CapCut Mate worker、八阶段 skill、平台矩阵、参考成片、三引擎 ASR、画面模式、逐集隔离、声音、三片段交付和生产构建共 13 项全部通过。三片段最新证据位于 `build/auto-edit-multiclip-canary/run-EqciNW/multiclip_canary_result.json`。
