# 片场引擎升级知识库

这里是 DramaFlow 的长期升级控制面。目标不是追逐每一个新模型，而是在质量优先的前提下，持续改善短剧生产的稳定性、成本、速度、可审计性，并为未来 AI 互动剧保留演进空间。

## 固定原则

1. **质量先于成本**：只有在代表性评测集上质量不退步，才把成本或速度优化计为有效收益。
2. **证据先于升级**：明星数、宣传文案和单个 Demo 只能进入观察池，不能直接成为生产依赖。
3. **确定性工具优先**：哈希、Schema、SQLite、ffmpeg、状态机和规则校验能完成的工作，不调用模型。
4. **创作判断保留高能力模型与人工门**：主线、人物、情绪、镜头审美和最终批准不因省钱而下放。
5. **所有升级可回滚**：模型、提示词、工具、工作流和评测版本都要可定位、可对比、可恢复。
6. **自动研究，人工批准**：定期任务可以收集、去重、评估并写提案；不得自动切换生产模型、安装生产依赖、扩大权限或产生外部费用。

## 知识库结构

- [`reports/2026-08-28-workflow-deep-audit.md`](reports/2026-08-28-workflow-deep-audit.md)：工作流深度审查、已修复问题、性能证据与剩余风险。
- [`AGENT_RUNTIME_ARCHITECTURE.md`](AGENT_RUNTIME_ARCHITECTURE.md)：模型分层、不同 Agent 的运行框架、实际执行约束与分阶段优化方案。
- [`UPGRADE_PLAN.md`](UPGRADE_PLAN.md)：90 天升级路线、质量门、成本与任务分发策略。
- [`SOURCE_REGISTRY.md`](SOURCE_REGISTRY.md)：官方信息源、GitHub 候选和采用状态。
- [`DECISION_LOG.md`](DECISION_LOG.md)：用户批准、暂缓、拒绝或回滚的决策记录。
- [`reports/2026-08-04-baseline.md`](reports/2026-08-04-baseline.md)：当前系统基线审计与首批建议。
- [`reports/2026-08-04-weekly.md`](reports/2026-08-04-weekly.md)：首次周度升级情报演示运行。
- [`reports/2026-08-04-golden-eval-implementation.md`](reports/2026-08-04-golden-eval-implementation.md)：黄金评测集最小沙箱实施与验证结果。
- [`reports/2026-08-07-weekly.md`](reports/2026-08-07-weekly.md)：第二次周度情报、运行账本缺口与即梦状态漂移提案。
- [`reports/2026-08-09-approved-upgrades.md`](reports/2026-08-09-approved-upgrades.md)：三项获批升级的实现、安全边界和验收结果。
- [`reports/2026-08-10-script-workflow-deep-optimization.md`](reports/2026-08-10-script-workflow-deep-optimization.md)：基于 2026-08-10 最新官方资料、论文与 GitHub 项目信号的剧本工作流逐环节深度优化审查。
- [`reports/2026-08-10-seedance25-prompt-upgrade-research.md`](reports/2026-08-10-seedance25-prompt-upgrade-research.md)：Seedance 2.5 官方能力、X/B站社区经验、现有 29 条成片行为与参考图策略的专项升级研究。
- [`reports/2026-08-12-dreamina-cli-integration.md`](reports/2026-08-12-dreamina-cli-integration.md)：即梦官方 CLI 的命令契约、片场引擎状态映射、账号边界与回滚方式。
- [`reports/2026-08-21-auto-editing-module-deep-upgrade.md`](reports/2026-08-21-auto-editing-module-deep-upgrade.md)：AI 短剧自动剪辑八阶段工作流、剪映 MCP 安全契约、外部方案调研与落地验证。
- [`reports/2026-08-21-ai-voice-music-foley-integration.md`](reports/2026-08-21-ai-voice-music-foley-integration.md)：GitHub 配音/音乐/Video-to-Audio 候选排名、许可证决策、安装固定版本与整集声音封装落地。
- [`templates/UPGRADE_PROPOSAL.md`](templates/UPGRADE_PROPOSAL.md)：每次候选升级必须填写的统一提案。
- [`../../evals/golden/README.md`](../../evals/golden/README.md)：版本化黄金评测集、完整性校验和盲评合同。

后续定期报告写入 `reports/YYYY-MM-DD-weekly.md`。如果一周没有足够证据支持行动，应明确写“本周无需升级”，不要为了更新而更新。

## 已采用的本地控制命令

- `npm run eval:golden`：只读校验黄金评测集引用、哈希和样本合同。
- `npm run ops:audit-jimeng`：只读审计即梦的待对账与陈旧生成任务，输出人工核对清单；不改数据库、不操作网页、不自动重试。

## 升级状态机

`观察 watch → 复现 reproduce → 沙箱 benchmark → 候选 candidate → 小流量 canary → 已批准 approved → 已采用 adopted → 监控 monitor → 回滚/退役`

只有用户可以把候选从 `candidate` 推进到 `approved`。自动化可以把证据不足的项目降回 `watch`，也可以提出回滚建议，但不能替用户做生产决策。

## 固定节奏

- 每周：检查官方模型/平台更新、重点 GitHub Release、安全/破坏性变更，生成一页式建议。
- 每月首个周报：做一次成本、质量、失败类型、工具调用和路由效果复盘。
- 每季度：重跑核心评测集，审视架构债务、供应商锁定和 AI 互动剧能力缺口。
- 随时：生产质量回退、模型退役、价格突变或平台接口变化触发紧急提案。

## 周报必须回答的五个问题

1. 有什么真正的新变化？
2. 它解决当前哪一个已证实的问题？
3. 对质量、成本、时延、稳定性和安全分别有什么影响？
4. 最小验证实验是什么，回滚点在哪里？
5. 建议是“现在升级”“先试验”“继续观察”还是“不采用”？
