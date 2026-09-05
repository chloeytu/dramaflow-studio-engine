# 自动剪辑交付媒体子进程有界执行证据

## 问题

逐帧计数与短窗 SSIM 已有上限，但整集黑场/冻结、EBU R128 响度、声音逐窗相关、字幕差分、抽帧和整集波形仍直接调用无超时的 FFmpeg/FFprobe。任一外部进程卡死都会让自动剪辑无限等待。

## 官方依据

- Node.js 锁定提交 `2dbf9d733e98051360194b058b2658b1bba15103` 的 [`child_process` 文档](https://github.com/nodejs/node/blob/2dbf9d733e98051360194b058b2658b1bba15103/doc/api/child_process.md#L274-L276)明确，只有 `timeout > 0` 时父进程才会在超时后发送 `killSignal`，默认信号是 SIGTERM。
- FFmpeg 锁定提交 `1019f8f036602a8464185baa4857654337eeca14` 的 [`ffmpeg.texi`](https://github.com/FFmpeg/FFmpeg/blob/1019f8f036602a8464185baa4857654337eeca14/doc/ffmpeg.texi#L1479-L1486)明确交互输入默认开启，非交互后台运行应显式使用 `-nostdin`。

## 实现

- 计划版本：`dramaflow-auto-edit/v34`。
- 交付实现：`v26-bounded-all-media-analysis`。
- 策略回执：`dramaflow-auto-edit-media-subprocess-policy/v1`。
- FFmpeg 强制 `-nostdin`。
- 整流任务的上限为 `max(30s,min(10min,duration×5))`。
- 单帧抽取、字幕差分和短窗 SSIM 单次上限为 20 秒。
- 超时统一发送 `SIGKILL` 并失败闭锁；只有 SSIM 允许一次明确重试。
- 回执冻结默认最小/最大上限、时长倍率、短窗上限、终止信号、禁用 stdin 和 10 类覆盖操作。

## 负例

静态负例扫描生产源码，拒绝任何 `execFileAsync("ffmpeg"|"ffprobe")` 绕过统一执行器。动态负例启动永不自行退出的真实 Node 子进程；75ms 上限后返回 `killed=true` 且 `signal=SIGKILL`，实测约 81ms 终止。旁证文件的 SHA-256 前后不变。

## 最终验证

- 完成时间：`2026-08-24T04:43:38.893Z`（北京时间 2026-08-24 12:43）。
- 完整回归：13/13 通过；核心合同与单测 52/52 通过；生产构建通过。
- 运行根目录：`build/auto-edit-suite/runs/2026-08-24T04-40-29-869Z-49814/`。
- 三 Shot 整集闭环：`build/auto-edit-multiclip-canary/run-22mvfi/multiclip_canary_result.json`。
- 草稿仍为一条视频轨、三个批准源各唯一一段、全部 `0→writer EOF`、固定 1×、按序无缝相接、0 转场。
- 4 条字幕使用剪映识别字幕系统默认 `transform_y=-0.6`。
- 导出为应有 136 帧/实际解码 136 帧/30/1fps/差值 0，媒体策略回执记录 `durationBoundTimeoutMs=30000`。
- Agent Reach v1.5.0 复查为最新版本。
