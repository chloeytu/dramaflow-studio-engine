# AI 配音、配乐与画面同步音效接入报告

日期：2026-08-21  
范围：片场引擎自动剪辑、角色声音库、剪映草稿、M4 本地推理、CUDA 远端音效

## 结论

本轮已把声音后期接到“单集粗剪完成”事件之后。每集完成后自动生成版本化 `audio_plan.json`，从实际 Shot 提示词和时间线提取对白、铺垫/冲突/钩子三段配乐以及逐镜头 Foley 工作单，再分别调用 GPT-SoVITS、ACE-Step 1.5 和 HunyuanVideo-Foley。已生成音频会回填为独立的 `voice`、`music`、`sfx` 剪映轨道；对白出现时 BGM 自动压低 14 dB，母版目标为 -14 LUFS、True Peak 不高于 -1.5 dBTP。

采用组合不是简单选择三个 star 最高的仓库，而是按中文角色克隆、M4 可运行性、视频同步能力、许可证、API 可编排性和现有“角色同名声音资产”合同综合决策。

## GitHub 配音前五名分析

star 为 2026-08-21 调研快照，只用于衡量生态信号，不代替许可证与本机复现。

| 排名 | 项目 | Star 快照 | 许可证/限制 | 与当前工作流的匹配度 | 决策 |
| --- | --- | ---: | --- | --- | --- |
| 1 | [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) | 61,103 | MIT；角色声音权仍需项目授权 | 5 秒零样本、中文强、HTTP API、官方 Apple Silicon 路线；可直接复用角色声音库 | **采用并锁定 commit** |
| 2 | [Coqui TTS](https://github.com/coqui-ai/TTS) | 45,924 | MPL-2.0 | 通用性强，但上游主仓库近两年缺少活跃更新，生产维护风险高 | 不采用 |
| 3 | [ChatTTS](https://github.com/2noise/ChatTTS) | 39,777 | 代码 AGPL-3.0；模型 CC BY-NC 4.0 | 对话韵律好，但模型非商用，不满足短剧发布母版 | 拒绝生产 |
| 4 | [Fish Speech](https://github.com/fishaudio/fish-speech) | 32,303 | Research License；商用需另行授权 | 质量和情感能力强，但默认授权不适合作为无条件本地生产依赖 | 暂缓 |
| 5 | [IndexTTS](https://github.com/index-tts/index-tts) | 23,272 | Bilibili Model License，超大规模商用另议 | 中文与情绪控制优秀，但文档/依赖更偏 CUDA，M4 生产路线弱于 GPT-SoVITS | 观察 |

最终选择 GPT-SoVITS：它同时满足中文零样本、角色参考音频输入、本地文件不外传、MIT、HTTP 服务和 M4 CPU 推理。这里不使用无授权名人声音；角色参考必须来自项目声音资产并按同名绑定。

## AI 音乐与音效候选分析

| 项目 | Star 快照 | 能力与许可证 | 结论 |
| --- | ---: | --- | --- |
| [AudioCraft / MusicGen](https://github.com/facebookresearch/audiocraft) | 23,565 | 代码 MIT，但公开模型权重主要为 CC BY-NC 4.0 | 研究价值高，不能作为默认商业母版生成器 |
| [ACE-Step 1.5](https://github.com/ace-step/ACE-Step-1.5) | 12,303 | MIT；10–600 秒、BPM/调性/拍号、异步 REST API，原生 MPS/MLX | **采用为配乐引擎** |
| [YuE](https://github.com/multimodal-art-projection/YuE) | 6,392 | Apache-2.0；擅长完整歌曲 | 长歌生成和显存需求与 60–90 秒对白优先短剧配乐不匹配 |
| [ACE-Step](https://github.com/ace-step/ACE-Step) | 4,777 | 第一代方案 | 由 1.5 取代，不新增旧栈 |
| [Stable Audio Tools](https://github.com/Stability-AI/stable-audio-tools) | 3,842 | 训练/推理工具完整，模型许可需逐项检查 | 适合实验，不如 ACE-Step 1.5 直接适配 M4 与异步编排 |
| [MMAudio](https://github.com/hkchengrex/MMAudio) | 2,261 | 代码 MIT，公开 checkpoint 为 CC BY-NC | 视频同步很好，但商业母版许可不合格 |
| [HunyuanVideo-Foley](https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley) | 1,051 | 视频条件同步 Foley；腾讯社区许可证有地域限制 | **采用为逐镜头音效引擎；中国区远端 CUDA** |

ACE-Step 1.5 负责情绪层配乐，HunyuanVideo-Foley 负责世界/动作层音效。两者不能互相替代：只把镜头摘要转成文本音乐无法保证动作声同步；只用 Video-to-Audio 又不能稳定控制铺垫、升级和结尾追更钩子的音乐结构。

## 工作流落地

```mermaid
flowchart LR
  A["单集粗剪完成"] --> B["读取实际 Shot、画面路径和时间码"]
  B --> C["audio_plan.json"]
  C --> V["GPT-SoVITS 角色对白"]
  C --> M["ACE-Step 分段纯音乐"]
  C --> F["HunyuanVideo-Foley 逐镜同步音效"]
  V --> D["voice 轨"]
  M --> E["music 轨 + 对白 ducking"]
  F --> G["sfx 轨"]
  D --> H["重建剪映草稿"]
  E --> H
  G --> H
  H --> Q["响度、峰值、版权与人工试听门"]
```

- 对白只从已编写的“角色：台词”提取，不让模型猜对白。
- 角色名匹配现有声音注册表；缺少参考时只暂停该角色配音，配乐和可用音效继续运行，但整集不能标为声音完成。
- 配乐按 30% 铺垫、46% 冲突升级、24% 钩子三段生成；短于 30 秒时生成一个冲突段。提示词来自实际 Shot 的环境、动作和题材词，不使用固定万能 BGM。
- 音效把实际视频文件以 multipart 上传，并附带保留区间、时间线区间和可观察动作交给 Video-to-Audio；CUDA 主机无需访问 M4 的本地绝对路径，输出可用 WAV、Base64 或下载 URL 回传。
- 原视频声音只有在真正生成了配音轨时才降到 18%；没有配音成品时保持 100%，避免静音草稿。
- 生成资产以串行队列自动轮询；全部就绪且该粗剪批次已确认允许自动安装时，自动重建草稿并标记“已封装”。未确认安装或检测到人工修改时停在“可封装”，原有草稿锁、指纹和非覆盖策略保持不变。

## 安装与固定版本

安装根目录：`~/Library/Application Support/DramaFlow/tools/audio-ai/`

| 引擎 | 固定提交 | 当前安装状态 | 执行位置 |
| --- | --- | --- | --- |
| GPT-SoVITS | `48b1a0169a28582a8984402f82cf438d3bfa6aca` | 源码、Python 3.11 虚拟环境、177 个运行依赖已安装；官方权重未预下载 | M4 CPU，本地 9880 |
| ACE-Step 1.5 | `14c0211d5a0653b0f63e27686f4c3f151b4d8629` | 源码和冻结依赖已安装；首次启动按官方机制预置 2B Turbo + 0.6B LM 权重 | M4 MLX，本地 8001 |
| HunyuanVideo-Foley | `df7b005b5023df2a9b73e1d66dd51d452799884e` | 源码已安装；不在 16GB M4 上安装无效 CUDA 环境 | 远端 8GB+ CUDA endpoint |

没有自动下载全部模型权重，是为了避免在尚未选定常用声音版本和远端 GPU 前静默占用十余 GB；控制台会明确区分“已安装”和“服务在线”，不会把源码存在显示成可生成。

本地命令：

```bash
npm run audio:install
npm run audio:status
npm run audio:start-voice
npm run audio:start-music
```

新增接口：

```text
GET   /api/projects/:id/audio-post
PATCH /api/projects/:id/audio-post/settings
POST  /api/rough-cuts/:batchId/audio-post/:episodeNumber
POST  /api/audio-post/jobs/:jobId/run
POST  /api/audio-post/jobs/:jobId/package
```

## 验证与边界

- 服务端 TypeScript 构建通过；前端生产构建通过。
- 新增声音计划测试通过，确认固定 commit 与“只提取已写对白”。
- 剪映 Worker 金丝雀通过：视频 + voice/music/sfx 三类轨道、原声策略、对白触发 ducking 均写入隔离草稿。
- 完整核心测试 130/131；唯一失败是既有八宫格提示词测试仍要求旧的“15秒”文案，与声音模块无调用关系。
- 最终发布母版仍必须在导出文件上执行 LUFS/True Peak 检测与人工试听。当前完成状态表示“已封装进可编辑草稿”，不冒充“已通过发布验收”。
- HunyuanVideo-Foley 的地域许可在中国区可用；若项目主体、发布或服务部署落入许可证排除地区，必须重新法务审核或更换模型。

## 回滚

关闭项目的“整集粗剪后自动启动”即可停止新任务；已有 `audio_plan.json` 和生成文件不会删除。重建草稿时若没有可用声音轨，视频原声保持 100%。删除/停用本地服务不会改变原视频、粗剪素材或人工草稿。
