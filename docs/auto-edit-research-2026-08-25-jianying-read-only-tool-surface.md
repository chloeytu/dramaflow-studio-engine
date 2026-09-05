# jianying_safe 服务端只读工具面（2026-08-25）

## 结论

`jianying_safe` 已升级到 `0.1.0-dramaflow.17`。Codex 客户端的 `disabled_tools` 继续保留为纵深防护，但不再作为只读性的唯一依据：MCP 服务在 `CAPCUT_READ_ONLY=1` 时只注册以下五个工具：

- `capcut_preflight`
- `capcut_list_drafts`
- `capcut_read_timeline`
- `capcut_validate`
- `capcut_validate_auto_edit`

预检必须返回 `readOnly=true` 与 `savePolicy=read-only-validation-no-write-tools`；工具发现出现任一克隆、增删、移动、裁切、拆分、属性修改、保存或丢弃工具即验收失败。

草稿写入仍由锁定提交的 CapCut Mate 完成。`jianying_safe` 只负责读取及验证，不拥有写盘能力。

生产草稿接受接口还会独立复验 MCP 回执中的服务版本、完整 `serverTools`、`preflight.readOnly` 与 `preflight.savePolicy`，不能只依赖 STDIO wrapper 内的断言。测试注入额外 `capcut_save`，或保留五工具但把预检改成可写策略，都会在 UI/交付验收前失败。

## 真实金丝雀

完整回归运行根目录：

`build/auto-edit-suite/runs/2026-08-24T16-37-37-270Z-69121/`

真实 CapCut Mate 写入并由 STDIO MCP 读回的结果：

`build/auto-edit-suite/runs/2026-08-24T16-37-37-270Z-69121/capcut-worker/run-le3sTN/capcut_worker_live_mcp_result.json`

正例证明两段批准视频各自保持 `0 → writer EOF`、固定 `1×`、单视频轨按序无缝拼接，字幕位于剪映识别字幕系统默认 `transform_y=-0.6`；声音素材内容与完整视频主时钟区间也全部 canonical。负例覆盖 66 个 MCP 变异和 36 个写入器输入，包括 1 微秒 EOF/主时钟漂移、10ms 裁头、10ms 裁尾、10ms 空隙、变速、拆段、重排、错误字幕高度、内容指纹替换和非法 JSON 类型。

真实片场入口三片段整集金丝雀还把服务版本、五工具列表、`readOnly` 和 `savePolicy` 固定进 v5 汇总，同时证明三段完整源、1×、单轨连续和系统默认字幕：

`build/auto-edit-multiclip-canary/run-uV2IOD/multiclip_canary_result.json`

## 剪映商业音乐与音效

剪映中明确标记商业可用的音乐和音效可以使用。准入仍须绑定具体素材 ID、名称、商用范围、地域、当前状态与 24 小时内素材页截图 OCR 证据；`jianying_douyin` 范围只可交付剪映/抖音，`all_channels` 才可跨渠道。最新回归的商业音乐正例、剪映/抖音范围音效正例，以及过期截图、错误平台和证据漂移负例均通过：

`build/auto-edit-suite/runs/2026-08-24T16-37-37-270Z-69121/jianying-commercial-audio/run-00KB7a/jianying_commercial_audio_canary_result.json`

## 回归结果

`build/auto-edit-suite/latest-result.json`：15/15 通过；其中合同与核心单测 59/59 通过，包含多片段真实 ASR、平台矩阵、系统默认字幕、商业音频、整集多片段交付与生产构建。
