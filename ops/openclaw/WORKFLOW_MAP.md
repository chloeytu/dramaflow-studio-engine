# DramaFlow 全链路责任图

## 1. 内容输入与拆解

- 输入：原著、剧本正文、分镜文本。
- 输出：按集、按 shot 的结构化内容。
- 主责：Codex。
- 原因：需要理解剧情、人物关系、节奏和取舍。
- OpenClaw：只检查文件是否到位、命名是否符合约定；不修改内容。

## 2. 资产登记与补缺

- 输入：人物、场景、道具名称及参考图。
- 输出：`storyboardAssetSlots` 与项目资产文件。
- 主责：DramaFlow 负责登记；Codex / GRS AI 负责生成；人工或 Codex 做语义验收。
- OpenClaw：检查已登记文件是否存在、是否为可识别图片、是否过小；生成资产清单。
- 升级门槛：`generation_failed` 或 `generating` 超过 120 分钟。

## 3. 分镜准备与八宫格

- 输入：拆镜提示词、资产绑定、上一 shot 连场状态。
- 输出：16:9 的 4×2 八宫格 PNG、validation JSON。
- 主责：Codex / GRS AI。
- OpenClaw：检查文件存在、PNG 签名、最低大小和 16:9 母版比例。
- 升级门槛：`queued/generating/validating` 超过 90 分钟，或输出无效。

## 4. 视频任务编排

- 输入：episode、shot、prompt、platform、主参考图和补充参考图。
- 输出：DramaFlow `GenerationTask` 与批次。
- 主责：DramaFlow 导入器和数据库。
- Codex：只有字段或提示词需要修复时介入。
- OpenClaw：统计 ready/active/terminal 数量；不创建或修改任务。

## 5. 平台提交与并发补位

- 输入：ready 任务、项目固定画布、平台容量。
- 输出：remote id、remote URL、`generating` 状态。
- 主责：DramaFlow 调度器与平台 adapter。
- 安全门：提交中断直接进入 `needs_reconcile`，禁止自动重复提交。
- OpenClaw：只检查平台状态、状态刷新时间和批次是否停止补位。

## 6. 生成轮询、重试与对账

- 自动重试：仅 DramaFlow 对明确可重试的网络错误做指数退避，且受 `maxRetries` 限制。
- 禁止自动动作：`UNKNOWN_SUBMISSION`、验证码、登录失效、人工对账。
- OpenClaw：检测超时、过期 retry_wait、blocked、failed、needs_reconcile。
- Codex：根据网页证据决定继续生成、对账或请求人工操作。

## 7. 下载、命名与正式归档

- 主责：DramaFlow 下载并调用 `validateAndMoveVideo`。
- 路径：`EPxxx/videos/EPxxx_SHxxx_<platform>_vxx.mp4`。
- 安全门：文件过小、非 MP4 或目标已存在时阻止交付；不覆盖旧版本。
- OpenClaw：复查已登记文件，维护项目 `_operations/openclaw/archive-manifest.json`。

## 8. 内容验收与版本决策

- 输入：awaiting_review 成片。
- 输出：approved，或创建下一版本。
- 主责：人工 / Codex。
- OpenClaw：不观看内容、不判定质量、不通过、不驳回。

## 9. 运行守护与审计

- 每 5 分钟：服务健康、状态计数、卡滞、失败、对账、文件有效性。
- 每天 03:30：对已登记交付文件计算或复用 SHA-256，写归档清单。
- 只在异常集合发生变化或执行每日审计时追加 `events.ndjson`，避免重复日志。
- 所有常驻任务均为 OpenClaw command cron，不启动模型。

## 升级链

`OpenClaw 发现事实 → OpenClaw 直接执行低风险动作并验证 → 只把安全边界外事项交给 Codex → 必要时请求人工确认 → DramaFlow 执行已授权动作`

任何跨过这条链的自动重试、自动对账、自动覆盖或自动批准都不允许。
