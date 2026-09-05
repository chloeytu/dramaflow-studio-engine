# 信息源与 GitHub 候选注册表

更新时间：2026-08-21。状态只代表对 DramaFlow 的建议，不等于项目本身优劣。

## 一级官方源

| 来源 | 关注内容 | 频率 | 用法 |
| --- | --- | --- | --- |
| [OpenAI Release Notes](https://openai.com/products/release-notes/) | API/Codex/模型能力、价格与额度变化 | 每周 | 只提取影响现有路由或成本的变化 |
| [OpenAI Models](https://developers.openai.com/api/docs/models) | 当前模型、价格、上下文、能力边界 | 每周 | 与仓库模型注册表对比，不自动迁移 |
| [OpenAI Model Guidance](https://developers.openai.com/api/docs/guides/latest-model) | 迁移与提示词建议 | 模型更新时 | 用黄金集验证相同与更低 reasoning effort |
| [GitHub Releases 文档](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) | Release 订阅和版本证据 | 季度复核 | 优先看 release，不以 star 增长代替版本证据 |
| [OpenTelemetry GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai) | token、缓存、工具、agent、评测事件的统一字段 | 每月 | 作为内部运行账本字段参考，先不引入重型平台 |
| [Seedance 2.5 官方使用手册](https://bytedance.larkoffice.com/wiki/RXh5ww6EqighMdkVTMccm2d4n7e?from=from_copylink) | 时长模式、时间戳、多模态参考、白模、绿幕、多宫格、延长与编辑能力 | 每周 | 作为 Seedance 2.5 产品事实源；参考数量和最佳提示词结构仍以实际界面与沙箱结果为准 |

## 首轮 GitHub 候选

| 项目 | 能解决的问题 | 当前状态 | 结论 |
| --- | --- | --- | --- |
| [promptfoo/promptfoo](https://github.com/promptfoo/promptfoo) | 提示词/agent 回归测试、CI、红队 | `reproduce` | 与当前 Node 栈匹配，优先用小样本验证；不先接生产数据 |
| [Picrew/ConStory-Bench](https://github.com/Picrew/ConStory-Bench) | 长叙事一致性 5 类 19 子类、证据化矛盾检测 | `reproduce` | MIT、未归档；先迁移分类和“矛盾双端证据”合同到中文短剧黄金集，不直接照搬英文阈值或模型判分 |
| [google/langextract](https://github.com/google/langextract) | 长文本分片、多轮结构化抽取、精确字符位置回指 | `watch` | Apache-2.0，最新 v1.6.0；适合原著证据抽取离线对照，但会引入 Python 和模型调用，未经沙箱不得进入生产 |
| [microsoft/graphrag](https://github.com/microsoft/graphrag) | 图结构检索与社区摘要 | `watch` | MIT 且活跃，但与现有事件图/Canon 高度重叠；只借鉴机制，不引入整套框架 |
| [stanfordnlp/dspy](https://github.com/stanfordnlp/dspy) | 基于评测器优化 LLM 程序 | `watch` | MIT 且活跃；在本地 grader 经人工样本证明可靠前，自动优化可能放大错误目标，当前不复现 |
| [megagonlabs/aipom](https://github.com/megagonlabs/aipom) | 面向多 agent 的可交互规划 | `watch` | BSD-3-Clause；与未来互动剧规划有关，但维护与实证信号较弱，暂不投入当前线性短剧链 |
| [confident-ai/deepeval](https://github.com/confident-ai/deepeval) | LLM 评测框架与指标 | `watch` | 能力强但引入 Python 评测栈；先比较 promptfoo 与自有校验器的增量价值 |
| [langfuse/langfuse](https://github.com/langfuse/langfuse) | LLM tracing、评测、数据集和提示词管理 | `watch` | 功能完整但运维与许可证需单独审查；当前阶段先做轻量本地账本 |
| [BerriAI/litellm](https://github.com/BerriAI/litellm) | 多供应商网关、路由、成本追踪 | `watch` | 只有确定接入第二模型供应商后才值得评测；先核对当前许可证和运维成本 |
| [tensorzero/tensorzero](https://github.com/tensorzero/tensorzero) | 网关、观测、评测、实验一体化 | `rejected/archived` | 仓库已被所有者归档并只读；2026-08-09 经用户批准标记为不采用。只有官方恢复维护或发布明确继任项目时才重新评估 |
| [Comfy-Org/ComfyUI](https://github.com/Comfy-Org/ComfyUI) | 本地/云 GPU 图像视频节点图与可复现工作流 | `watch` | 适合作为独立视觉实验台，不替换当前即梦/小云雀生产链 |
| [kijai/ComfyUI-WanVideoWrapper](https://github.com/kijai/ComfyUI-WanVideoWrapper) | Wan 视频实验接入 | `watch` | 无正式 release，先锁 commit 在隔离环境复现，禁止跟随 main 自动更新 |
| [Lightricks/ComfyUI-LTXVideo](https://github.com/Lightricks/ComfyUI-LTXVideo) | LTX 视频实验接入 | `watch` | 官方关联度高但许可证需复核；只做非生产 benchmark |
| [numz/ComfyUI-SeedVR2_VideoUpscaler](https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler) | 视频修复/放大 | `watch` | 可作为低分辨率素材修复候选；必须评测人物脸、字幕和运动伪影 |

## 自动剪辑与剪映候选

| 项目 | 能解决的问题 | 当前状态 | 结论 |
| --- | --- | --- | --- |
| [GuanYixuan/pyJianYingDraft](https://github.com/GuanYixuan/pyJianYingDraft) | 剪映草稿、轨道、字幕、效果的 Python 自动化 | `reproduce` | Apache-2.0 且活跃；用隔离草稿验证本机剪映版本后再决定是否替换底层 |
| [Hommy-master/capcut-mate](https://github.com/Hommy-master/capcut-mate) | 当前自动粗剪的草稿写入基础 | `adopted/pinned` | 生产继续锁定 v8.0.70；上游更新只经黄金草稿金丝雀测试后迁移 |
| [hey-jian-wei/jianying-mcp](https://github.com/hey-jian-wei/jianying-mcp) | 用 MCP 暴露剪映草稿编辑能力 | `reproduce` | 接口覆盖广，但许可证元数据和正式 release 不足；不得直接装入生产 |
| [JmsLdrn/capcut-mcp](https://github.com/JmsLdrn/capcut-mcp) | MCP 会话、模板克隆、锁与安全保存 | `read-only/pinned` | MIT；固定 `50beafd`，本地安全补丁至 `8e50c5d`。专用 `capcut_validate_auto_edit` 必须接收批准素材绝对路径清单，并逐段核对路径和顺序；同时用 ffprobe 视频轨真实末帧核对源区间 0→媒体末尾、1×、目标/源时长相等、单视频轨从 0 秒无缝铺到草稿末尾，以及识别字幕默认 `transform_y=-0.6`。EP100 旧草稿虽有 4 段且总时长相符，仍因第 4 段为 SH05 而非批准的 SH04、且 40 条字幕位于 `-0.8` 被拒绝。写工具继续禁用，生产写入回退锁定版 `capcut_mate` |
| [luoluoluo22/jianying-editor-skill](https://github.com/luoluoluo22/jianying-editor-skill) | TTS、字幕、BGM、效果、复合片段与导出入口 | `watch` | 功能清单可借鉴；以 Windows/剪映 5.9 为主，Mac 和自动导出限制阻止直接采用 |
| [mrbuslov/capcut-ai-editor](https://github.com/mrbuslov/capcut-ai-editor) | 口播静默与重复录制裁切 | `mechanism-only` | 只借鉴启发式；就地修改和恢复保护不足，不用于剧情时间线 |
| [Breakthrough/PySceneDetect](https://github.com/Breakthrough/PySceneDetect) | 确定性镜头边界检测 | `watch` | BSD-3 且活跃；可做诊断，不替代剧情冲突和表演节拍判断 |

## AI 配音、配乐与 Foley 候选

| 项目 | 能解决的问题 | 当前状态 | 结论 |
| --- | --- | --- | --- |
| [RVC-Boss/GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) | 中文零样本角色配音 | `adopted/pinned` | TTS star 排名第一、MIT、Apple Silicon 可运行；固定 `48b1a0`，只允许项目已授权角色声音参考 |
| [coqui-ai/TTS](https://github.com/coqui-ai/TTS) | 通用多语 TTS | `rejected` | 生态大但主仓库维护信号陈旧，不进入新生产链 |
| [2noise/ChatTTS](https://github.com/2noise/ChatTTS) | 对话式中文语音 | `rejected` | 公开模型 CC BY-NC 4.0，不用于商业母版 |
| [fishaudio/fish-speech](https://github.com/fishaudio/fish-speech) | 高质量多语与情感 TTS | `watch` | 默认 Research License；取得商用授权后再评测 |
| [index-tts/index-tts](https://github.com/index-tts/index-tts) | 中文情绪可控 TTS | `watch` | 能力强，但当前 M4 运行路径和许可证条件不如 GPT-SoVITS 清晰 |
| [ace-step/ACE-Step-1.5](https://github.com/ace-step/ACE-Step-1.5) | 分段剧情配乐 | `adopted/pinned` | MIT、MLX/MPS、异步 API；固定 `14c021`，按铺垫/冲突/钩子生成纯音乐 |
| [facebookresearch/audiocraft](https://github.com/facebookresearch/audiocraft) | MusicGen/AudioGen | `rejected-production` | 代码 MIT，但公开权重非商用；只保留研究参考 |
| [Tencent-Hunyuan/HunyuanVideo-Foley](https://github.com/Tencent-Hunyuan/HunyuanVideo-Foley) | 根据实际视频生成同步环境/动作/冲击音 | `adopted-remote/pinned` | 固定 `df7b005`；M4 只编排，生成走中国区 CUDA 远端并受地域许可证门约束 |
| [hkchengrex/MMAudio](https://github.com/hkchengrex/MMAudio) | 视频同步音频 | `rejected-production` | 代码 MIT，但公开 checkpoint 为 CC BY-NC，不用于商业母版 |

## 暂不采用

- TensorZero：上游仓库已归档且没有官方继任说明；保留历史证据，不投入集成或复现资源。
- 通用“全自动短视频赚钱/自动发布”项目：与剧情连续性、人工质量门和安全边界冲突。
- 只展示多 agent 数量、没有评测合同和回滚策略的编排框架：会增加 token、上下文搬运和故障面。
- 无许可证、长期无 release、安装脚本要求宽权限或会上传完整原著/成片的项目。

## 新候选入表标准

每个候选至少记录：来源 URL、最新 release/commit、许可证、维护活跃度、解决的真实问题、数据流向、需要的权限、算力/费用、最小复现实验、成功标准、回滚方式和负责人。缺一项只能留在 `watch`。
