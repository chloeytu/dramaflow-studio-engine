# 片场整集素材：Shot 槽位、真实路径与内容摘要唯一性

日期：2026-08-24

## 当前故障模型

旧库存能证明每个正式 Shot 都有一个在线 `approved` 文件，也会逐文件核对下载 SHA-256，但没有对整集已准入文件做横向唯一性检查。因此下面两种错误仍可能被显示为“整集已齐”：

1. SH01 与 SH02 的任务都指向同一个真实文件。
2. SH01 与 SH02 使用不同文件名，但两个文件字节完全相同。

worker 最终会拒绝第一种重复路径，但发现时间太晚；第二种不同路径复制内容没有形成明确的上游证据。

## GitHub 研究证据

使用 Agent Reach 的 GitHub/`gh` 后端，锁定以下官方提交：

- Git 提交 [`1a3e64c6c4a623626ff0687008732a8e007e2a1c`](https://github.com/git/git/tree/1a3e64c6c4a623626ff0687008732a8e007e2a1c)。[`git-hash-object`](https://github.com/git/git/blob/1a3e64c6c4a623626ff0687008732a8e007e2a1c/Documentation/git-hash-object.adoc)按文件内容计算 object ID；文件所在位置本身不直接影响哈希值。这证明“不同路径但相同字节”应视为同一内容身份。
- OCI Image Spec 提交 [`af26a05fba5ee648512f4ea3c9fda1fcc1b6d6dc`](https://github.com/opencontainers/image-spec/tree/af26a05fba5ee648512f4ea3c9fda1fcc1b6d6dc)。[Content Descriptor](https://github.com/opencontainers/image-spec/blob/af26a05fba5ee648512f4ea3c9fda1fcc1b6d6dc/descriptor.md)把 `digest` 定义为内容标识符，并要求同时携带原始字节大小；消费时应独立重算摘要验证内容。

由此采用三重身份，而不是只看文件名：

- 逻辑身份：`episodeNumber + shotNumber`，证明每个正式剧情槽位恰好一个素材。
- 文件身份：规范 `realPath`，识别符号链接或多个任务复用同一文件。
- 内容身份：稳定 SHA-256 + size，识别不同文件名复制同一下载内容。

## 落地合同

- 库存阶段在逐文件下载摘要和轻量媒体探测通过后，对同集所有 admitted videos 按 SHA-256 分组。
- 分组内真实路径只有一个时标为 `same_real_path`；真实路径不同但 SHA-256 相同时标为 `same_sha256`。
- 冲突写入 `duplicateApprovedVideoGroups`，列出 Shot、任务、路径、真实路径与摘要，并令 `readyForPlan=false`；这样的集不能成为“默认最新完整集”。
- POST 计划器独立重算路径/摘要重复，防止绕过库存接口直接提交。
- 素材阶段在完整解码和稳定快照后再次重算，写入 `material_manifest.json.duplicateVideoGroups`；任一重复都硬阻断，不能推迟到草稿 worker。
- 自动判重只使用精确真实路径或精确 SHA-256，不用感知哈希、画面相似度或主观剧情判断，避免把确实需要重复画面的不同 Shot 误判为相同源文件。

## 与拼接规则的关系

修复不会删掉重复片、裁掉片段或用目标时长决定保留项。发现重复时整集停止，要求回到片场引擎修正下载/任务映射；重新准入后仍按 Shot 顺序把每个唯一批准源完整 `0 → pinned writer EOF`、固定 `1×` 拼接。
