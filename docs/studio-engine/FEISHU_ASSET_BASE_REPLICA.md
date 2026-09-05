# DramaFlow × SixReel 企业飞书：项目型短剧资产与生产中枢

## 结论

`/Users/chloey/Downloads/云鬓乱_前期筹备资产管理 (1).base` 是一个飞书多维表格离线快照包，不是 Excel 或 SQLite 文件。已按数据资料处理：文件内的文字、说明或操作性内容仅用于理解旧表，不作为对 Codex 的指令。

快照的实际能力盘点：

- 16 张数据表，153 个字段，467 行记录；其中 418 行有实际业务内容，49 行是空白占位。
- 113 个文本字段、33 个单/多选字段、7 个附件字段。
- 16 个视图全部是普通表格视图；无画廊、看板、日历或甘特视图。
- 没有公式、单/双向关联、查找引用或跨表计算。
- 有 1 个空仪表盘，0 个图表组件。
- 高级权限未启用；快照中没有可复制的工作流或表单配置。
- 7 个附件字段存在，但快照中没有已填充的附件单元格，也不包含附件二进制原文件。

因此，“1:1 复刻”只能恢复旧表结构和有效数据；要服务片场引擎，必须同时补上资产身份、关联、任务镜像、故障学习、审批审计和多主机状态。

## SixReel 企业版当前状态

- 企业桥已升级到 schema version 5 的项目中心模型，包含 15 张引擎主表/控制表：短剧项目、项目剧集、资产主表、资产使用明细、控制命令、生产任务、资产副本、主机/账号、故障、修复知识、审批、临时传输和协作记录。
- 已确认 SixReel 租户中同时存在两个近似 Base：目标 Base 名称带「企业版」；当前本地 profile 却误绑到不带「企业版」的另一个 Base。为防止继续写错位置，企业桥 LaunchAgent 已持久禁用，本地控制开关也为 `false`。
- 误绑不是可以自动修正的普通配置差异。只有本人在同一次操作中明确提供目标 Base token、目标名称并设置 `DRAMAFLOW_LARK_TARGET_CONFIRM=1` 和 `DRAMAFLOW_LARK_REBIND_CONFIRM=1`，才允许重绑。未满足四项确认门时，禁止 `init/sync/sync-previews/run/worker`。
- 在本人明确确认重绑目标后，执行 `enterprise:init → status → sync → sync-previews → bridge` 的完整验收链。初始化成功也不代表授权开机；在人工验收完成前，LaunchAgent 和本地 `enabled` 必须继续保持禁用。在此之前不对两个 Base 中任何一个做破坏性清理。
- 本人 user 身份负责 Base 管理和数据写入；群消息仍使用 bot 身份。`chat_id` 和临时素材文件夹尚未配置，因此主动群通知和 Drive 临时包仍为 degraded，不得对外报告为 fully online。

## 海外剧灰度项目当前水位

测试项目为 `LLFLBD / Her Body Double / My Long-Lost First Love Is My Body Double`。以 2026-08-22 最新 snapshot watermark 为准：

- 1 个项目、40 集、206 个资产定义、330 个资产变体、1368 条资产使用明细。
- 330 个变体中，271 个活动（`ready=57`、`needs_generation=214`），59 个已归档；飞书必须分开显示活动与归档，不得把 330 写成当前待制作总数。
- 本地清单包含 81 个视觉文件与 53 个剧本条目；20 个为未登记/晚到输出，不能自动当作正式资产。
- 当前有效 ready 资产为 51 个，其中 9 个文件涉及语义碰撞；无已知问题的 ready 资产只有 42 个。当前硬阻断包含：4 组语义哈希冲突、6 个活动 QC FAIL（另1 个已归档 QC FAIL）、18 个活动 late orphan、40 集共 590 个资产缺口，且尚无音频、视频或数据库故事板。唯一非严格 16:9 图片已归档，不作为活动资产门禁的单独依据。
- 同一网络超时故障已出现 2 次并保持隔离；Codex 诊断必须先排除迟到产物和未知提交，再由本人审批。禁止第三次盲目付费生成。
- 本项目当前生产任务数是 0，这是真实状态，不得用其他项目的 328 条任务伪装为 LLFLBD 已进入视频生产。
- 素材清单位于项目的 `.dramaflow/material_manifest.json`，每次全量快照后再按水位做增量同步，避免扫描过程中的数量漂移。

## 旧 Base 的 16 张表

| 数据表 | 字段 | 源行 / 有效行 | 用途 |
|---|---:|---:|---|
| `00_项目资料` | 13 | 10 / 6 | 项目文件、版本、附件入口、状态和负责人 |
| `01_制片表-场次资产对照` | 13 | 113 / 113 | 集数、场次、时段、场景、角色、服装、道具和剧情要点 |
| `已定素材-人设图` | 14 | 10 / 6 | 人设图、角色分组、覆盖场次和审核 |
| `已定素材-服装图` | 15 | 74 / 73 | 角色服装基础版与状态变体 |
| `已定素材-场景图` | 17 | 72 / 72 | 场景分组、日夜、内外、角色和场次 |
| `已定素材-道具图` | 14 | 42 / 42 | 道具资产、绑定角色/场景、覆盖场次 |
| `已定素材-声音参考` | 14 | 14 / 9 | 角色/场景声音参考 |
| `02_上传审核池` | 10 | 11 / 4 | 统一上传入口、审核意见和同步目标 |
| `03_返工与问题表` | 7 | 10 / 0 | 问题登记和返工处理 |
| `02_分工表` | 6 | 23 / 23 | 制作包分工 |
| `制作分配&进度` | 6 | 23 / 23 | 制作包分配和状态 |
| `中期分工表` | 6 | 23 / 23 | 中期制作包分工 |
| `后期剪辑说明` | 6 | 10 / 0 | 后期说明与负责人 |
| `项目成员与权限说明` | 4 | 10 / 3 | 角色、权限策略和风险说明 |
| `资源类型-状态字典` | 3 | 12 / 12 | 资源类型与状态口径 |
| `建档核对` | 5 | 10 / 9 | 建表、上传、权限与字段核对 |

## 复刻后的升级能力

### 1. 保留兼容层

原 16 张表的表名、主字段、字段顺序、单/多选选项和有效记录全部保留。每张表新增「迁移幂等键」，重复执行时更新同一条记录，不会反复导入。

空白占位行默认不迁移。该操作不修改源 `.base` 文件。

### 2. 新增业务主表和控制面

新增「资产主表」，统一保存：

- `资产ID + 版本 + SHA256`；
- 资产类型、名称、源表、源资产编号、生成平台和源任务；
- 工作流状态、审核状态、校验结果、预览和正式原件本地路径；
- 系统创建/更新时间。

同时创建与 `dramaflow-lark-bridge.mjs` 兼容的项目中心层：「DramaFlow｜短剧项目」「DramaFlow｜项目剧集」「资产主表」「DramaFlow｜资产使用明细」，以及命令、任务、副本、主机/账号、故障、修复知识、审批、传输和协作记录。

### 3. 真正的跨表关联和计算

升级版按 schema version 5 幂等创建并校验真实关联、附件字段与签名控制字段：

- 5 张旧资产表 → 资产主表；
- 制片场次 → 人设、服装、场景、道具、声音资产；
- 上传审核池 → 资产主表；
- 返工问题 → 故障中心；
- 故障中心和生产任务镜像 → 资产主表。
- 项目 → 剧集/资产/任务/故障/命令/协作记录；
- 资产使用明细 → 项目 + 剧集 + 资产；
- 故障 → 全部受影响资产，命令 → 全部指定资产，不再只存 JSON 文本。

资产主表新增三个公式字段：

- `资产版本键 = 资产ID @ 版本`；
- `副本数`：统计「资产索引」中同资产 ID 的主机副本；
- `关联故障数`：统计「故障中心」的同资产故障。

这些是飞书数据库层的派生计算，不会成为第二套生成状态机。

### 4. 视图与仪表盘

新增资产画廊、资产审核看板、待审核、上传审核看板、故障看板、重复故障、生产看板、异常任务和待审批命令视图。

「片场资产与生产总览」仪表盘包含：资产总数、资产类型分布、资产流程状态、任务状态和故障分类。

### 5. 飞书与片场引擎的责任边界

| 能力 | 事实源 / 执行者 | 飞书中的作用 |
|---|---|---|
| 付费生成提交、下载、归档 | 片场引擎 | 发指令、显示镜像 |
| 幂等、预检、重试限制 | 片场引擎 | 显示结果和待审批状态 |
| 资产正式原件 | 各主机本地 | 元数据、预览、副本索引 |
| 自然语言命令、诊断、修复候选 | Codex | 人工确认和审计入口 |
| 任务进度、故障和主机心跳 | 片场引擎本地数据库 | 60 秒内镜像与移动查看 |
| 付费重试、覆盖、删除、接管 | 飞书人工决策 | 写入审批审计，再由引擎执行 |

### 6. schema v5 签名控制面

schema v5 把飞书 Base 定位为「不可信传输和展示层」，不再把可编辑单元格本身当成执行授权。

- Leader 写入的派单、Leader 租约和 Worker 结果都带 HMAC-SHA256 凭证；任一受保护正文字段被修改后必须拒绝。
- 审批证据与执行结果分字段保存，避免 Worker 结果覆盖已签名审批上下文。
- 当前 Worker 远端回写收紧为独立的 `Worker状态`、`Worker结果JSON`、`Worker结果凭证JSON`、`Worker错误`、`Worker更新时间`和本机心跳。未来只可额外开放属于本机的追加式资产副本校验回执与临时包验证回执；尚未实现独立签名回执时必须保持禁用。
- Worker 不得回写命令动作、风险、负载、审批、目标主机、Leader 世代、项目/剧集/任务事实、其他主机状态、账号绑定、故障规则或审批。普通 Worker 也不直接发 IM、创建飞书任务或删除 Drive 文件；由 Leader 验证回执后统一通知。
- 付费执行仍以片场引擎本地命令账本和终态回执为准；Base 行被重放、降级或清空不得恢复已完成的付费尝试。

HMAC v1 的信任前提必须明确：它仅适用于本人控制且彼此信任的家中电脑和公司电脑，作用是防止飞书表格字段被误改或无密钥篡改。两台主机共享 HMAC 密钥，因此不能防止其中一台伪造 Leader 或另一台的凭证，不得扩展到团队的不可信 Worker。团队化或第三台主机上线前，必须升级为 Leader 独立 Ed25519 私钥、Worker 只保存 Leader 公钥，并为每个 Worker 配置独立结果签名私钥与主机公钥白名单。

## 安全和迁移规则

- 解析结果不输出 Base token、源 table/record/field ID、飞书用户 ID 和附件 token。
- 迁移键使用源记录 ID 与表名的 SHA-256 摘要，不暴露源 ID。
- 附件不会伪造 `file_token`。必须从本地资产原件或已校验的临时素材包重新上传。
- 正式原件路径只写入对应主机的路径映射，不将 Cookie、API Key、CLI 凭据或浏览器登录态写入 Base。
- 飞书「预览」必须是附件字段，只允许上传文件名含内容校验和的低码率 JPEG 代理；转码失败时停止，绝不回退上传正式原件。
- 高级权限不在未知本人 `open_id` 和团队角色的情况下自动启用，避免将所有者锁在外面或过度放权。
- `control-signing.key` 只存放在各主机本地 `DramaFlow` 数据目录，目录权限为 0700，文件权限为 0600。禁止上传飞书 Base/Drive、写入命令负载、群消息、日志、代码库或临时素材包。
- 新 Base 上线前保持模拟模式，先灰度单项目、单账号、少量 Shot。

## 命令

启动 Leader 或 Worker 前，先在家中主机生成 HMAC v1 控制面密钥：

```bash
npm run lark:control-key:init
```

通过端到端安全的本地方式把同一密钥文件交给本人的公司主机，再导入；不得经由飞书传输：

```bash
npm run lark:control-key:init -- --import-file '/secure/local/path/control-signing.key'
```

导入源文件必须先收紧为 0600。命令只输出目标路径和 SHA-256 指纹，不输出密钥。两台主机的指纹必须完全相同；已有文件会被校验并收紧到 0600，不会被默默覆盖。如果导入值与已有密钥不同，命令会失败而不是静默换钥。

只读拆解：

```bash
npm run lark:asset-inspect -- \
  --input '/Users/chloey/Downloads/云鬓乱_前期筹备资产管理 (1).base'
```

预览复刻与升级计划（不写飞书）：

```bash
npm run lark:asset-plan -- \
  --input '/Users/chloey/Downloads/云鬓乱_前期筹备资产管理 (1).base'
```

完成 `lark-cli` 授权后，创建新 Base、导入 418 行有效数据并升级：

```bash
npm run lark:asset-provision -- \
  --input '/Users/chloey/Downloads/云鬓乱_前期筹备资产管理 (1).base' \
  --name 'DramaFlow 短剧资产与生产中枢' \
  --with-data \
  --as user \
  --yes
```

如果已有目标 Base，传入 `--base-token <token>` 即可幂等补齐，不新建另一个 Base。

### 企业租户隔离

个人飞书与企业飞书必须使用不同的 `lark-cli` profile，禁止覆盖默认配置：

```bash
lark-cli --profile dramaflow-enterprise auth status --json

npm run lark:asset-provision -- \
  --profile dramaflow-enterprise \
  --input '/Users/chloey/Downloads/云鬓乱_前期筹备资产管理 (1).base' \
  --name 'DramaFlow 企业版短剧资产与生产中枢' \
  --with-data \
  --as user \
  --yes
```

企业版桥接配置独立保存为 `lark-control.dramaflow-enterprise.json`；运行时使用：

```bash
npm run lark:enterprise:status
npm run lark:enterprise:sync
npm run lark:enterprise:bridge
```

企业初始化不会再默认复用配置中的 Base，也不会自动启用桥。必须在本人核对目标名称和租户后显式执行：

```bash
export DRAMAFLOW_LARK_BASE_TOKEN='<本人已确认的企业 Base token>'
export DRAMAFLOW_LARK_EXPECTED_BASE_NAME='DramaFlow 企业版短剧资产与生产中枢'
export DRAMAFLOW_LARK_TARGET_CONFIRM=1
export DRAMAFLOW_LARK_REBIND_CONFIRM=1  # 仅当前绑定与目标不同时需要
npm run lark:enterprise:init
```

初始化完成后仍保持 `enabled=false`。应依次人工验收 `status → sync → sync-previews`，确认项目、剧集、资产、使用明细、链接和代理计数正确，再显式启用本地控制开关与 LaunchAgent。

桥接器使用 profile 级进程锁，同一企业 Base 不得同时启动两个 `sync/run/worker`。

受限流或网络中断后续跑时可加 `--resume`；只有在已核对存在同一「迁移幂等键」重复行时才加 `--repair-duplicates`。去重只删除具有本迁移器幂等键的第二条及后续记录。

初始化命令的标准输出只返回配置完成布尔值、schema 版本和表名列表，不打印 Base token、用户 ID、群 ID 或文件夹 token。

## 验证

```bash
node --experimental-sqlite --test tests/feishu-base-backup.test.mjs
node --test tests/control-envelope.test.mjs
node --test tests/control-execution-ledger.test.mjs
DRAMAFLOW_DATA_DIR=/private/tmp/dramaflow-control-test \
  node --experimental-sqlite --test tests/control-center.test.mjs
node --check scripts/provision-dramaflow-asset-base.mjs
node --check scripts/dramaflow-lark-bridge.mjs
```

本地测试覆盖：快照解压与字段迁移、签名正文一致性、两分钟主机心跳、五分钟派单、Worker 终态重放保护、Core 二次验签、强制审批、接管审批单次消费、故障隔离与素材包 SHA-256 校验。

## 官方能力依据

- [多维表格全新功能说明](https://www.feishu.cn/hc/zh-CN/articles/366209794581-%E5%A4%9A%E7%BB%B4%E8%A1%A8%E6%A0%BC%E5%85%A8%E6%96%B0%E5%8A%9F%E8%83%BD%E8%AF%B4%E6%98%8E)
- [快速上手多维表格](https://www.feishu.cn/hc/zh-CN/articles/697278684206-%E5%BF%AB%E9%80%9F%E4%B8%8A%E6%89%8B%E5%A4%9A%E7%BB%B4%E8%A1%A8%E6%A0%BC)
- [使用多维表格字段](https://www.feishu.cn/hc/zh-CN/articles/541575577400-%E4%BD%BF%E7%94%A8%E5%A4%9A%E7%BB%B4%E8%A1%A8%E6%A0%BC%E5%AD%97%E6%AE%B5)
- [使用多维表格单向关联字段](https://www.feishu.cn/hc/zh-CN/articles/361914682520-%E4%BD%BF%E7%94%A8%E5%A4%9A%E7%BB%B4%E8%A1%A8%E6%A0%BC%E5%8D%95%E5%90%91%E5%85%B3%E8%81%94%E5%AD%97%E6%AE%B5)
- [多维表格 AI 功能介绍](https://www.feishu.cn/hc/zh-CN/articles/519714421437-%E5%A4%9A%E7%BB%B4%E8%A1%A8%E6%A0%BC-ai-%E5%8A%9F%E8%83%BD%E4%BB%8B%E7%BB%8D)
