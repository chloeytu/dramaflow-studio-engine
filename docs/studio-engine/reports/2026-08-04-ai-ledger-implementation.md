# AI 运行账本实施记录

日期：2026-08-04

## 已实施

- 新增 `ai_run_calls` 只追加账本，以 provider + response id 幂等去重。
- 记录项目、run、stage、scope、请求模型、实际响应模型、推理强度、token、缓存、cache write、reasoning token、工具调用、时延、请求/输出哈希和原始 usage。
- 成功回填时写入账本；执行器异常退出时从 `chatgpt-execution.json` 补录，二者不会重复计费。
- 新增 GPT-5.6 Sol/Terra/Luna 官方公开价格快照；长上下文倍率、缓存读价和缓存写价随每条调用冻结。
- 自定义 OpenAI 兼容地址和未知模型标为未定价，只保存用量。
- 新增项目总计、stage、scope/批次、模型聚合，以及运行成功率、审稿通过率、批准产物/单集成本。
- 工作台新增质量—成本面板；新增只读 API `/api/writing/projects/:projectId/ai-usage`。

## 行为边界

- 没有修改现有 Sol/Terra/Luna 路由、reasoning effort、提示词、审批门或自动重试规则。
- 价格是估算快照，不替代供应商正式账单；Codex/ChatGPT 订阅额度不与 API 账单混算。
- 账本不存 API Key、Cookie 或完整提示词，只存摘要哈希和必要元数据。
- 用户界面和定期通知不展示 token 单价、美元价格、token 数量或内部计价公式；这些仅供后台优化。只有显著浪费、预算异常或明确的质量不降降本机会才向用户报告结论。

## 验证

- 完整构建通过。
- 76 项自动化测试全部通过，包含官方价格、缓存、长上下文、自定义地址不定价和幂等补录测试。
- ESLint 无错误；现存 14 个 warning 与本次功能无关。

## 下一步建议

先积累至少一轮真实五集写作与三路审稿数据，再开始 reasoning effort 对照实验。没有真实质量—成本基线前，不调整生产路由。
