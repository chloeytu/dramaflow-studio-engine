# 自动剪辑上游 JSON 类型权威调研（2026-08-24）

## 问题

`draft_manifest.json`、`audio_plan.json` 和 `caption_plan.json` 是草稿接受时的上游权威证据。当服务端先使用 `Number(...)`、`String(...)` 或真值转换再比较时，字符串 `"1034000"`、`"-0.6"` 或数字布尔可能在转换后冒充 canonical 数值。文件 SHA-256 只能证明当前字节未变，不能证明 JSON 结构和字段类型正确。

## 一手依据

1. JSON Schema Validation 规范，提交 `87ed320a98fc965caab892032483c7df29e948a3`：[`type` 关键字](https://github.com/json-schema-org/json-schema-spec/blob/87ed320a98fc965caab892032483c7df29e948a3/specs/jsonschema-validation.md#type) 把类型匹配定义为验证断言；实例只在其原始类型与 schema 指定类型一致时通过。规范没有把“可转成数字的字符串”视为数字。
2. OCI Image Specification 的 Content Descriptor，提交 `af26a05fba5ee648512f4ea3c9fda1fcc1b6d6dc`：[`descriptor.md`](https://github.com/opencontainers/image-spec/blob/af26a05fba5ee648512f4ea3c9fda1fcc1b6d6dc/descriptor.md) 分别要求 `mediaType` 为 string、`size` 为 int64，同时把 `digest` 用作内容标识并要求消费时独立复算。这说明“结构/类型验证”与“内容摘要绑定”是两个不可互相取代的门禁。

## 对自动剪辑的决策

- 在语义比较、派生 expected 值和调用 `jianying_safe` 前，直接对原始 JSON 做 `typeof`、有限数、安全整数、数组与布尔断言。
- 视频证据必须显式包含 numeric `sourceStartSec=0`、positive integer `sourceDurationUs`、numeric `speed=1`、boolean false 镜像字段和 SHA-256 string。
- 声音证据必须保持 numeric 原音音量、writer EOF、区间、淡入淡出和对白闪避数组。
- 字幕 cue 必须保持 string 文字、numeric 时间码，位置必须是 numeric `transform_y=-0.6`。
- 通过时冻结 `dramaflow-upstream-canonical-json-type-binding/v1`；然后才进入视频/字幕/声音语义绑定和 MCP。
- 负向金丝雀必须把 writer EOF、声音 EOF 和字幕时间分别改为字符串，同时重算产物/运行校验和，仍要求在 MCP 前拒绝。

## 权限边界

本门禁只增强证据可信度，不增加任何视频编辑权限。视频策略仍固定为每源一段、0→writer EOF、1×、单轨连续拼接，禁止裁头、裁尾、拆段、重排和变速。
