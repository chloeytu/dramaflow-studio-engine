# DramaFlow 的 Codex / OpenClaw 分工

这套机制只把确定性的本地巡检与归档交给 OpenClaw；高风险判断和最终验收不做常驻模型轮询。

各阶段输入、输出、状态门和升级链见 [`WORKFLOW_MAP.md`](WORKFLOW_MAP.md)。

## 工作流分层

| 环节 | 主责 | 说明 |
| --- | --- | --- |
| 原著理解、改编取舍、剧本与提示词 | Codex | 需要理解上下文和创作判断 |
| 人物/场景/道具资产的语义验收 | Codex 或人工 | 外观一致性不能仅靠文件规则判断 |
| 八宫格生成与画面连续性判断 | Codex / GRS AI | 需要视觉和剧情理解 |
| 即梦/小云雀提交、并发补位、轮询、下载 | DramaFlow 调度器 | 已有状态机、重试和防重复提交 |
| 服务健康、队列快照、卡滞检测 | OpenClaw command cron | 确定性脚本，不调用模型 |
| 成片下载、格式校验、按集分类与 Shot 命名 | OpenClaw command cron | 只处理画布中已有的可播放成片，不提交生成，不覆盖旧文件 |
| `needs_reconcile`、登录、验证码、重新提交 | Codex 决策，人工确认 | OpenClaw 只上报，不执行 |
| 成片内容质量、通过/驳回、版本选择 | Codex 或人工 | 属于创作和交付判断 |

## OpenClaw 的两个常驻任务

1. `DramaFlow 运行巡检`：每 5 分钟检查核心服务、队列、平台状态、卡滞任务和已登记文件。
2. `DramaFlow 成片下载归档`：每 2 分钟扫描即梦画布里已有的可播放成片，按提示词识别集数/Shot 后下载、校验、分类和命名。
3. `DramaFlow 每日归档审计`：每天 03:30 生成完整文件清单，并对新增或变化的交付文件计算 SHA-256。

两项任务都是 command cron，不启动 OpenClaw 或 Codex 模型。结果保存在：

- 本机运行数据（不写入仓库）：`~/Library/Application Support/DramaFlow/openclaw/latest-report.json`、`latest-report.md`、`archive-manifest.json`、`events.ndjson`
- 每个 DramaFlow 项目：`_operations/openclaw/archive-manifest.json`

## Codex 接管

常驻 Codex 心跳和 OpenClaw 模型值守均已取消。需要 Codex 时由用户主动发起，不再后台轮询消耗模型额度。

## 异常升级

- P0：DramaFlow 核心服务不可用。
- P1：需要对账、登录/验证码、平台阻塞、生成/下载卡滞、已登记文件缺失或格式损坏。
- P2：任务失败、故事板/资产生成失败、运行批次无法补位。
- P3：普通状态变化和每日清单更新，只记录。

OpenClaw 只执行确定性的本地巡检、追踪和归档，不再启动模型值守。

## 明确禁止 OpenClaw 自行做的事

- 不创建、改写剧本、分镜、提示词或资产图。
- 不点击提交，不调用生成重试、通过或驳回接口。
- 不处理验证码，不绕过平台风控或并发限制。
- 不覆盖或删除正式素材；只按项目既定规则原子写入新成片，并登记归档结果。
- 不读取或复制 API Key、Cookie、登录态。
- 未经用户明确授权，不向飞书或其他外部渠道发送消息。

## 本地命令

```bash
npm run ops:monitor
npm run ops:audit
npm run ops:status
npm run ops:install-openclaw
```

安装命令是幂等的：会创建或复用 `dramaflow-ops` 隔离 agent，并按声明键创建或更新两个 cron。
