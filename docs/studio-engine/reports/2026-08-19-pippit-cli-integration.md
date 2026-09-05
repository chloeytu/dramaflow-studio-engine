# 小云雀 CLI × 片场引擎接入说明

## 结论

片场引擎已经接入小云雀官方 `@pippit-dev/cli`，并保留原有双账号固定画布后端。系统设置可显式选择“小云雀固定画布”或“官方 CLI”；默认仍是固定画布，避免升级自动改变已有生产任务。CLI 模式当前只使用本机安全凭据中的账号1。

Codex 全局技能安装在 `~/.codex/skills/xiaoyunque-studio-cli`。触发“通过小云雀 CLI 生成”、片场资源参考绑定或创建小云雀画布时，技能会优先通过片场 API 执行，保留发送前审核、任务状态、下载和归档链路。

## 安装与核验

- npm 包：`@pippit-dev/cli@1.0.18`
- 命令：`/opt/homebrew/bin/pippit-tool-cli`
- 官方安装器访问 GitHub Release 时发生 10 秒网络超时；随后从同一官方 Release 下载 macOS arm64 发布压缩包，并以发布清单中的压缩包 SHA-256 `0e66993f2b09950e206ee9e9f36c8a8994f6413fffc6a38ef4808457d66eb218` 完整校验后解包安装。解包后的 Mach-O arm64 可执行文件 SHA-256 为 `34cb79c081a42d73eb54ab7974f7ec8280c32bb294f8bfdf0d98fa928ff92bb2`。
- 官方 `xyq-skill`、`xyq-short-drama-skill` 已安装到 `~/.agents/skills/`；片场专用技能已通过结构校验。
- 当前 `pippit-tool-cli status` 为未登录。登录需要运行 `pippit-tool-cli login` 并在浏览器完成一次 OAuth 授权；超时的登录尝试没有创建半完成凭据。

## 官方 CLI 契约

- 图像：`generate-image`
- 视频：`generate-video`
- 查询与下载：`query-result --thread-id <thread_id> --run-id <run_id> --download-dir <dir>`
- 画布：`canvas create / allocate / get / upload / apply`
- 单次视频参考上限：9 张图片、3 个视频、3 个音频。
- 普通 15 秒工作流使用 `Seedance_2.0_mini_lite`；片场已批准的 30 秒工作流使用 `Seedance_2.5`。
- 本地参考文件由 CLI 上传并转换为小云雀资产 ID；提交成功后返回的 `thread_id`、`run_id` 和网页链接是后续查询与防重复提交的依据。

## 与片场引擎的映射

| 片场阶段 | CLI 行为 |
| --- | --- |
| 发送前审核 | 检查登录、账号、任务资产、本地文件与参考数量 |
| 提示词构建 | 按主图、人物、场景、道具顺序生成 `图片N` 绑定；按角色声音库生成 `音频N` 绑定 |
| `submitting` | 调用 `generate-video`，保存 Pippit 远端标识和网页链接 |
| `generating` | 用保存的 `thread_id` / `run_id` 调用 `query-result` |
| `downloading` | 下载到任务隔离的临时目录，再交给片场现有校验与防覆盖归档 |
| 未知结果 | 保留远端证据并进入对账，禁止盲目重提 |

## 画布

设置页在 CLI 模式下提供“CLI新建画布”。后端调用 `canvas create --wait`，校验返回的 `web_url` 后写入当前项目的账号1画布字段。更底层的 `canvas apply` 是带版本的事务写入；遇到超时或响应不完整时必须先读取当前画布版本，不可直接重放。

## 回滚与兼容

- 在系统设置把执行后端切回“小云雀固定画布”即可回滚新任务。
- 任务保存 `executionBackend`，因此 CLI 任务与旧画布任务会继续沿各自原后端完成。
- 固定画布仍支持小云雀账号1/账号2；官方 CLI 只对应当前本地 OAuth 账号，账号2任务会在发送前阻断。
- CLI 凭据由官方客户端和系统凭据存储管理，不写入数据库、项目素材或日志。

## 验证

- TypeScript 核心构建通过。
- 前端生产构建通过。
- 全量自动测试 248 项通过，0 失败；小云雀 CLI 与即梦 CLI 定向测试共 21 项通过。
- 本次接入文件的 ESLint 检查为 0 错误；页面保留 7 条既有 `<img>` 性能提示。仓库级 lint 仍会扫描 `_迁移数据包` 中的旧备份与浏览器扩展并报既有错误。
- 本次没有发起付费生成或修改远端画布；真实端到端生成需在用户完成 CLI 登录后进行。
