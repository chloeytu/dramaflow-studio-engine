# 自动剪辑：声音轨不得改变视频主时间线

日期：2026-08-24

## 问题

自动草稿的视频策略已经固定为完整源顺序拼接，但声音规划与 CapCut worker 曾允许声音末点超过视频 EOF 最多 34ms。34ms 原本用于诊断媒体时长量化差异，不应成为可写结构权限。多轨合成通常以最长子轨决定组合总长，因此一条稍长的音乐或音效可能反向拉长剪映草稿，破坏“视频片段只拼接、不裁切”的唯一时间线。

## 固定来源

- OpenTimelineIO，commit `bc5fe2d78dc3f8b2a8feb7e04483d85a12e80072`，`src/opentimelineio/stack.cpp`：`Stack::available_range` 取所有 children duration 的最大值。这证明在堆叠时间线中，较长的音频子轨可以决定组合时长，不能假定视频自然拥有主时钟权威。
- FFmpeg，commit `1019f8f036602a8464185baa4857654337eeca14`，`doc/filters.texi`：`amix duration` 默认是 `longest`，只有显式选择 `first` 才以第一输入决定输出时长。这证明混音结束条件必须明确指定，不能依赖默认行为。
- FFmpeg 同一固定提交，`atrim` 文档：`duration` 是输出的最大时长，且时间戳与采样计数可能因不精确时间戳产生不同结果。结构边界因此使用锁定 writer 的整数微秒，不使用 FFprobe 浮点秒反推。

## 结论

1. `pacing_map.json.fullClipDurationUs` 是完整视频主时间线唯一权威。
2. `audio_plan.json` 顶层冻结 `videoMasterDurationUs`，每轨冻结 `sourceDurationUs/startUs/endUs/durationUs`。
3. 声音结构容差为 0 微秒：`endUs <= videoMasterDurationUs` 且 `durationUs <= sourceDurationUs`。
4. 显式申请超过视频片尾或声音 writer EOF 时失败闭锁；禁止静默截短、补静音、循环、冻结或拉伸。
5. 34ms、帧级或其他容差只用于媒体探测诊断，不能授权草稿结构。
6. worker 在创建草稿目录前验证主时钟等于全部完整视频 EOF 之和；写入后暂存校验与只读 MCP 再独立证明实际草稿没有被音频拉长。
7. `jianying_safe` `0.1.0-dramaflow.16` / `audio-video-master-bound-v9` 不再从 `startSec/endSec` 反推结构边界。调用必须直接提交 `expectedVideoMasterDurationUs` 和逐轨 `sourceDurationUs/videoMasterDurationUs/startUs/endUs/durationUs`；MCP 读回草稿总时长、实际 `AudioMaterial.duration`、目标区间与源区间逐项精确比较，并冻结 `allAudioVideoMasterRangesCanonical` 与 actual/expected 证据。

## 回归证据

- 纯函数：恰好落在视频 EOF 通过，晚 1µs 失败；恰好落在声音 writer EOF 通过，晚 1µs 失败。
- 阶段流水线：音乐晚于视频主时钟 1µs、申请晚于声音 writer EOF 1µs 均停在声音阶段，未生成 worker 清单或草稿目录。
- CapCut worker：视频主时钟不等于完整视频 EOF 之和、声音晚 1µs、声音 writer EOF 漂移 1µs 均在创建草稿前失败。
- jianying_safe MCP：期望视频主时钟多 1µs、声音 writer EOF 少 1µs、声音尾点多 1µs、整数微秒字段改成可转换字符串均失败；正常声音允许早于视频片尾自然结束，不补齐也不拉长视频。
- 多片段正例：保持一条视频主轨、每个批准源一次、0→writer EOF、1×、连续、无转场；声音区间精确闭合在视频主时钟内。

最新整集多片段证据：`build/auto-edit-multiclip-canary/run-r57pjv/multiclip_canary_result.json`。
