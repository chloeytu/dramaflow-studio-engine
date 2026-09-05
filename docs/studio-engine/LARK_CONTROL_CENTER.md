# DramaFlow × 飞书 × Codex 生产中枢

> 旧短剧资产 `.base` 的拆解、幂等复刻和升级方案见 [FEISHU_ASSET_BASE_REPLICA.md](./FEISHU_ASSET_BASE_REPLICA.md)。

本实现坚持一个边界：片场引擎数据库是生产事实源，飞书保存控制命令、人工决策和只读生产镜像。生成、下载、归档仍调用片场引擎原有状态机，不在飞书侧复制一套任务状态机。

## 已实现的运行链路

```mermaid
flowchart LR
  L["飞书消息 / Base / Drive"] --> B["飞书桥接进程"]
  B --> C["ControlCenter 命令账本"]
  C --> R["账号粘性与素材完整度路由"]
  R --> E["片场引擎现有执行接口"]
  E --> P["即梦 / 小云雀 CLI"]
  E --> I["进度、故障、审批、outbox"]
  I --> B
  B --> L
```

- 同一飞书消息以 `lark:<message_id>` 作为幂等键；数据库唯一约束防止重复命令。
- 付费提交、恢复、重试和接管默认等待审批。`UNKNOWN_SUBMISSION` 不会自动重提。
- 第二次相同故障指纹出现时任务隔离并进入诊断，禁止第三次盲目付费尝试。
- 长任务进度写入结构化事件；里程碑和异常进入本地 outbox，飞书恢复后补发。
- 家中主机持有 90 秒 Leader 租约；接管生成新世代，旧世代不能继续派单。
- Worker 主动轮询飞书 Base，不开放片场引擎端口。
- 素材用资产 ID、版本和 SHA-256 标识。临时 ZIP 不接受凭据路径；目标机逐文件校验后安装。
- 飞书临时包默认保留 7 天，到期仅删除 Drive 文件并标记 `expired`，不删除任何本地素材。

## 一次性飞书配置

要求核心服务已经运行在 `127.0.0.1:4317`。

```bash
npm install
npm run build:core
npm install -g @larksuite/cli
lark-cli config init --new
```

在飞书开放平台完成 CLI 引导的自建应用后，为机器人配置所需的最小权限。实际 scope 以 `lark-cli auth status` 和开放平台提示为准，功能范围为：

- 读取机器人收到的消息并回复/发送消息；
- 创建和读写多维表格；
- 上传、下载和删除机器人自己创建的临时 Drive 文件；
- 以用户身份创建“需要人工处理”的飞书任务。

不要把 App Secret、Cookie、OAuth Token 或浏览器登录态写进项目、Base 或临时素材包。CLI 负责把凭据保存在它自己的安全配置中。

先在飞书中建立一个仅本人可用的控制群，准备：

- 本人的 `open_id`；
- 控制群 `chat_id`；
- 一个专门用于临时素材包的 Drive 文件夹 token。

家中主机执行：

```bash
export DRAMAFLOW_HOST_ID=home
export DRAMAFLOW_HOST_ROLE=home
export DRAMAFLOW_LARK_OWNER_OPEN_ID=ou_xxx
export DRAMAFLOW_LARK_CHAT_ID=oc_xxx
export DRAMAFLOW_LARK_DRIVE_FOLDER_TOKEN=fldcn_xxx
export DRAMAFLOW_LARK_BASE_IDENTITY=user  # Base 由本人创建时使用；群消息仍由 bot 处理
npm run lark:init
npm run lark:status
```

`lark:init` 创建（或复用）“DramaFlow 生产中枢”及以下数据表：控制命令、生产任务镜像、资产索引、主机与账号、故障中心、修复知识库、审批审计、临时传输。所有字段先使用稳定文本表示，避免飞书字段类型变化破坏生产数据；本地数据库仍是强类型事实源。

初始化只把资源 ID 写到 `~/Library/Application Support/DramaFlow/lark-control.json`，权限为 `0600`。如果 Base 由机器人创建后本人不可见，请在飞书中把本人加入该 Base 的协作者；不要扩大为“组织内任何人可编辑”。

## 家中中枢与公司 Worker

家中主机启动唯一事件订阅者：

```bash
DRAMAFLOW_HOST_ID=home DRAMAFLOW_HOST_ROLE=home npm run lark:bridge
```

公司主机安装同一版本代码并运行自己的片场核心。复制的只能是 Base token、控制群 ID、Drive 文件夹 token 等资源 ID；两台机器分别完成 `lark-cli` 授权，不能复制 OAuth 凭据。随后执行：

```bash
export DRAMAFLOW_HOST_ID=office
export DRAMAFLOW_HOST_ROLE=office
export DRAMAFLOW_LARK_BASE_TOKEN=bascn_xxx
export DRAMAFLOW_LARK_OWNER_OPEN_ID=ou_xxx
export DRAMAFLOW_LARK_CHAT_ID=oc_xxx
export DRAMAFLOW_LARK_DRIVE_FOLDER_TOKEN=fldcn_xxx
npm run lark:init
npm run lark:worker
```

Leader 租约会以特殊记录 `leader:dramaflow-control` 镜像到“主机与账号”。Worker 平时不建立第二条消息订阅；只有共享心跳超过 90 秒才进入备机接管监听，且此时只接受“接管控制中枢”和对应审批。接管成功后世代加一并回写 Base；旧中枢恢复时先读取共享世代，发现其他主机的更高活跃世代会拒绝启动或主动结束旧订阅。在线切换可发送“公司接管控制中枢”，审批证据随已分配命令传到公司机，备机验证管理员、命令分配和原世代后才接管。

可安装为 macOS 登录后常驻任务：

```bash
DRAMAFLOW_HOST_ID=home DRAMAFLOW_HOST_ROLE=home npm run lark:install-job -- leader
DRAMAFLOW_HOST_ID=office DRAMAFLOW_HOST_ROLE=office npm run lark:install-job -- worker
```

Leader 安装会同时启动飞书桥接和只读 Codex 故障诊断器；Worker 只启动桥接。片场核心仍使用现有启动方式。日志位于 `~/Library/Logs/DramaFlow/`。

## 主机和账号登记

桥接进程会自动登记主机和每 30 秒心跳。账号登录态必须显式绑定到拥有它的主机：

```bash
curl -X POST http://127.0.0.1:4317/api/control/hosts/office/account-bindings \
  -H 'content-type: application/json' \
  -d '{"platform":"xiaoyunque","accountId":"account1","label":"公司小云雀"}'
```

路由顺序为：指定主机（若有）→ 账号归属主机 → 必需素材齐全度 → 平台能力与在线状态 → 当前负载。指定一个没有对应账号登录态的主机不会绕过账号校验。

## 移动端命令与审批

支持的文本示例：

- `把项目A第21-25集发到公司电脑的小云雀账号1`
- `暂停所有即梦任务`
- `只重试违禁词已修复的Shot`
- `接管控制中枢`
- `批准 <审批ID>`
- `拒绝 <审批ID>`

项目、集数或平台不唯一时，命令停在 `pending_confirmation`；付费或高风险动作停在 `awaiting_approval`。首期只接受配置的管理员 `open_id`，其他发件人不会进入命令账本。

## 预检与故障学习

受限词由本地设置维护，不把未经验证的平台词表硬编码进程序：

```bash
curl -X PATCH http://127.0.0.1:4317/api/settings \
  -H 'content-type: application/json' \
  -d '{"contentSafetyRestrictedTerms":["示例受限词"]}'
```

预检接口：

- `POST /api/control/preflight/text`：NFKC 规范化后扫描配置词表；
- `POST /api/control/preflight/image`：验证文件、PNG/JPEG/WebP 头、尺寸和 SHA-256；
- `POST /api/control/preflight/audio`：校验格式和 SHA-256，使用提供的 transcript 或本地 Whisper 转写，再扫描词表；
- `GET /api/control/preflight/scans`：读取不可变扫描记录。

自动音频转写需设置 `DRAMAFLOW_WHISPER_MODEL=/absolute/path/to/ggml-model.bin` 或数据库设置 `whisperModelPath`。没有模型且没有人工 transcript 时结果是 `needs_review`，不是 `passed`。

故障指纹由平台、阶段、错误码和去除路径/时间/随机 ID 后的标准消息组成。第一次保存证据；第二次隔离并要求 Codex 诊断。Codex 的诊断结果写入 `/api/control/incidents/:id/diagnosis`，验证后的修复规则写入修复知识库。确定性自动修复最多运行一次；付费重生成仍须审批。

诊断器可手动运行一次或常驻：

```bash
npm run codex:diagnose-once
npm run codex:diagnose
```

它通过带租约的诊断队列领取第二次重复故障，使用本机 Codex CLI 的 `read-only` 沙箱和 JSON Schema 输出；若证据里有错误截图，会把该截图作为视觉输入。诊断进程没有提交生成、修改文件、操作网页或批准付费动作的权限。提示词、图片、音频、风控、未知提交和成片质量类别会被策略层强制设为需要人工审批，即使模型错误地建议自动执行也不能越权。

人工成片驳回接口支持明确原因：`identity_drift`、`composition`、`text_or_subtitle`、`anatomy`、`motion`、`continuity`、`compliance`、`other`。

## 灰度验收

先保持片场引擎模拟模式，按顺序检查：

1. 连续读取同一消息两次，Base 与本地均只有一个命令。
2. 家中与公司同时看到 assignment，只有目标主机成功 claim。
3. 关闭家中桥接，审批后由公司接管；恢复家中进程，旧世代派单被拒绝。
4. 构造缺素材任务，确认任务阻断；传输、安装和 SHA-256 注册完成后才可继续。
5. 同一故障触发两次，确认第二次进入 `diagnosing` 且任务 `blocked`。
6. 断开飞书网络后让本地模拟任务完成，恢复后 outbox 只补发一次。
7. 单项目、单账号、少量 Shot 完成人工审批后再关闭模拟模式。

本地回归命令：

```bash
npm run build:core
node --experimental-sqlite --test tests/control-center.test.mjs
npm run lark:status
```

任何验证码、账号风控、未知提交、覆盖、删除或接管异常都必须停下人工确认，不能通过提高重试次数“解决”。
