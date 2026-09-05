# 剪映商业可用音乐/音效准入研究（2026-08-24）

## 结论

剪映素材库中明确标记“商业/商用/商”的音乐与音效可以进入自动剪辑权利流程，但“存在于曲库”不等于“商业可用”。每个实际使用的条目必须绑定具体素材身份、当前商用标记、授权范围、地域、可用状态和独立截图证据，并在公开交付前复核。

当前自动写入器仍要求一个可稳定读取、可计算 SHA-256、可由锁定 CapCut Mate 取得 `AudioMaterial.duration` 的实际音频文件。若只有剪映在线曲库条目而没有可读取路径，流程停在剪映人工选曲交接，不宣称 MCP 已完成自动插入，也不抽取或导出独立曲库文件。

## 一手来源

1. [剪映素材使用许可协议](https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/faceu/Commercial_Material_User_Agreement_Cn.html)
   - 商用素材以素材页明确的“商业/商用/商”等标记为准。
   - 授权是非永久、可撤销、不可转让、非独占且限约定范围；公开时需要重新确认素材状态。
   - 商用音频覆盖商用音乐及音效/音色/变声等声音素材。
   - 除素材页另有说明外，相关商用声音的发布范围限剪映和抖音；不同素材混用时按最严格范围执行。
2. [剪映商用音乐说明](https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/faceu/abb0af21-9c1c-47ec-b5c8-1f522cdc31f5.html)
   - 商用音乐区分“仅剪映/抖音”和“全渠道商用”范围。
   - 素材可能存在限时免费或状态变化，应以素材页当前显示为准。

## 开源与创作者实践核验

- [pyJianYingDraft 的 AudioMaterial 实现](https://github.com/GuanYixuan/pyJianYingDraft/blob/c3318066d964744e2bfc66f75c71745fe8cea52a/pyJianYingDraft/local_materials.py)要求真实本地路径、可解析音频流和本地 writer 时长，导出为 `category_name=local`、`type=extract_music`；它没有公开一个可证明等价于剪映在线曲库选中动作的稳定接口。
- [pyJianYingDraft 功能清单](https://github.com/GuanYixuan/pyJianYingDraft)将音频能力明确列为“本地音频素材”，并说明新版剪映模板读取、自动导出存在兼容边界。由此推断，当前生产流程只能自动写入内容可哈希的本地音频；在线曲库仍需剪映内人工选择，不能把资源 ID 猜写成已成功插入。
- B站公开实践仍以剪映内找曲/找音效和版权避坑为主，例如[剪映“可商用”素材隐藏信息](https://www.bilibili.com/video/BV1WonPzpEXK)与[用剪映找音效](https://www.bilibili.com/video/BV1je411Y7KX)。这些只用来发现实际操作风险，不代替剪映官方许可协议或当前素材页。

## 数据合同

当 `rightsStatus=platform_library` 时必须满足：

- `rightsTerm=platform_current`
- `rightsLibraryProvider=jianying`
- 非空 `rightsLibraryAssetId` 与可由截图 OCR 精确绑定的素材名称
- `rightsLibraryCommercialUseMarked=true`
- `rightsLibraryLicenseScope=jianying_douyin|all_channels`
- `rightsLibraryCapturedAt` 不在未来且距当前不超过 24 小时
- `rightsLibraryTerritory=CN_mainland`
- `rightsLibraryAvailable=true`
- 独立凭证文件与实际音频文件不同，必须是 25MB 内且至少 640×360 的 PNG/JPEG/WebP 素材页截图
- 素材阶段稳定读取截图、冻结 SHA-256/字节数/修改时间，并用本地 Apple Vision OCR 同时识别剪映应用身份、素材名称、商业可用标记和授权范围
- 商用/范围只接受同一 OCR 行或相邻行的明确正向上下文；匹配前移除素材名称，避免曲名自身含“商用/全平台”而自证；页面不同位置分别出现“剪映”和“抖音”不等于范围声明
- 出现“不可商用/非商用/禁止商用/不能商用/仅限个人/商用请联系或需另授权/版权受限/已下架/不可用/授权过期”，以及“非全渠道/部分渠道/不支持抖音”等否定语义即阻断
- OCR 后再次读取截图，确保验证期间文件未变化；通过时冻结 `dramaflow-jianying-commercial-audio-evidence/v2`，包括正向上下文与全部否定词命中结果
- 交付阶段对同一截图重新计算 SHA-256、重新 OCR，并与素材阶段冻结的具体素材和范围逐字段比较
- `rightsAllowedPlatforms` 明确包含目标平台；`jianying_douyin` 无论调用方怎样填写都只允许 `douyin`

非平台曲库素材不得使用 `platform_current`。普通曲库、缺商用标记、缺素材 ID/名称、任意文件冒充截图、截图中的条目或范围与表单不一致、状态截图过期、条目下架、仅剪映/抖音范围用于其他平台均失败闭锁。本地审片可带警告继续，但不得沿用为公开发布结论。

## 本次审计修复

早期实现只校验了表单字段、布尔勾选和凭证文件摘要，理论上可以把无关文件当作凭证，无法证明截图确实对应正在使用的曲目或音效。v1 增加截图类型、分辨率、时间一致性、稳定快照和 OCR 内容绑定；随后审计又发现朴素子串匹配会把“不可商用”中的“商用”误当正向标记，也可能把页面不同位置的“剪映”和“抖音”误拼成授权范围。v2 改为行/相邻行上下文、素材名剔除和全局否定语义失败闭锁，并在交付时用相同策略重验。

## 实现位置

- 共享权利模型：`shared/auto-edit-rights.ts`
- 入口 schema 与计划门禁：`server/auto-editing.ts`
- 素材证据冻结、声音继承和交付复核：`server/auto-edit-runs.ts`
- 操作界面：`app/components/auto-edit-workflow.tsx`
- 回归：`tests/auto-edit-rights.test.mjs`、`tests/core.test.mjs`

该权利增强不改变视频时间线合同：全部批准视频仍按唯一顺序各出现一次、相邻拼接、源 0 到 writer EOF、1×，不裁切、不拆段、不重排、不加转场。
