# 自动剪辑字幕阶段：本地 ASR 有界执行

## 上游边界

- [whisper.cpp 官方仓库](https://github.com/ggml-org/whisper.cpp)明确以 `whisper-cli` 处理本地音频，并提示 CLI 的标准输入是 16-bit WAV；官方示例用 FFmpeg 转为 16 kHz、单声道、PCM s16le。本流水线继续先把每个完整视频片段归一化为该规格，再拼成与整集视频主时钟等长的 WAV。
- [FunASR 官方仓库](https://github.com/modelscope/FunASR)同时提供 Paraformer、FSMN-VAD 与 SenseVoiceSmall 本地推理路径。这里仍把 Paraformer+VAD 固定为中文时间轴，把 Whisper.cpp、SenseVoice 仅作为独立文字审校器；进程管理不改变三者的证据权限。

上游工具均可能受模型首次加载、损坏缓存、设备后端或子进程死锁影响。它们没有为片场引擎提供可复用的整条流水线截止时间，因此超时属于本项目的编排安全策略，不冒充上游模型结论。

## 本地合同

`dramaflow-auto-edit-asr-subprocess-policy/v1` 按整集时长为每个识别器计算 5–30 分钟的有界超时，超过后使用 `SIGKILL` 终止。逐片段音轨归一化、整集 WAV 拼接和异常 cue 审校音频截取继续使用 `dramaflow-auto-edit-media-subprocess-policy/v1`。

字幕产物与 `dramaflow-caption-review/v1` 冻结：

- 完整视频主时钟时长；
- 识别器实际超时值；
- 音轨归一化与识别器采用的策略版本；
- 超时不得授权自动换引擎通过；
- 超时不得改变 cue 时间码、裁切视频或变速。

任一主识别器超时令字幕阶段失败；独立复核器超时会形成明确阻断项。旧 JSON、旧字幕或另一引擎的结果不能被自动拿来填补本次缺失证据。
