# 剪映系统默认字幕位置：固定权威值与防绕过研究

日期：2026-08-24

## 问题

自动剪辑计划与正常服务端调用都使用剪映识别字幕系统默认数值 `transform_y=-0.6`，但旧边界仍有两条绕过路径：

1. CapCut Mate worker 先调用 `float(...)`，会把字符串 `"-0.6"` 强制转换后放行；Python 的非有限数还可能绕过基于差值的比较。
2. `jianying_safe` MCP 接受任意 `-1..1` 的 `expectedCaptionTransformY`，核心再拿草稿与调用方自报值比较。直接调用者因此可能把 `-0.8` 自报成“期望值”。

这与用户要求的“剪映识别字幕系统默认”不一致：`-0.6` 应是产品合同常量，而不是调用参数。

## 开源实现证据

通过 Agent Reach 检索 Zod 官方仓库并锁定提交 `e516c3baf22615e20934116abebfed6c000222c2`：

- [`z.literal()` 实现](https://github.com/colinhacks/zod/blob/e516c3baf22615e20934116abebfed6c000222c2/packages/zod/src/v4/classic/schemas.ts#L2126-L2163)用固定 values 构造字面量 schema，适合表达不可由调用方改写的数值常量。
- [官方字面量测试](https://github.com/colinhacks/zod/blob/e516c3baf22615e20934116abebfed6c000222c2/packages/zod/src/v4/classic/tests/literal.test.ts)证明数值字面量只接受完全相同的值并拒绝其他值。
- [Zod 官方 API 文档源码](https://github.com/colinhacks/zod/blob/e516c3baf22615e20934116abebfed6c000222c2/packages/docs/content/api.mdx#L112-L138)将 literal schema 定义为表示字面量类型的 schema。
- [Zod number 文档源码](https://github.com/colinhacks/zod/blob/e516c3baf22615e20934116abebfed6c000222c2/packages/docs/content/api.mdx#L681-L688)说明普通 `z.number()` 只解决有限数类型问题，不能表达“只能是 -0.6”这一业务常量。

## 采用的合同

- 计划、worker、staging、MCP、UI OCR 与交付像素差分继续共享唯一语义：剪映识别字幕系统默认位置。
- worker 仅接受 JSON 数值 `-0.6`；字符串、布尔、null、NaN、Infinity 和其他高度均在创建输出目录前失败。字段省略时才落到数值 `-0.6`。
- MCP 工具 schema 使用 `z.literal(-0.6).optional()`；核心即使被绕过 schema 直接调用，也会拒绝非 `-0.6` 的 expected 值。
- 核心不再使用调用方 expected 值决定正确位置，而是独立验证 `timeline.summary.allCaptionsAtSystemDefaultPosition`，并逐条与固定常量精确比较。
- jianying_safe 版本提升到 `0.1.0-dramaflow.15`，旧版本回执不能用于新计划验收。

## 与视频规则的关系

本修复只收紧字幕位置权威链，不改变视频时间线。自动草稿仍必须把每个批准源文件完整、按序、恰好一次地从源 `0` 拼接到 pinned writer EOF，固定 `1×`，不裁头、不裁尾、不拆分、不重排。
