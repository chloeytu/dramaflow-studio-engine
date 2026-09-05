# OpenClaw → Codex 自动接管协议

这是当前 DramaFlow 总控任务的自动接管协议。OpenClaw 负责发现事实，Codex 负责判断与安全处置。

## 每次唤醒只读小文件

1. `/Users/chloey/Library/Application Support/DramaFlow/openclaw/codex-handoff.json`
2. 仅当 handoff 为 `pending_codex` 时读取其中 `reviewPath` 指向的 OpenClaw 验收包。
3. `/Users/chloey/Library/Application Support/DramaFlow/openclaw/codex-ack.json` 只在写回确认时使用。

`pending_openclaw` 表示 OpenClaw 尚在执行，Codex 立即静默结束。`handled_openclaw`、`acknowledged`、`clear_acknowledged` 也立即静默结束。只有 `pending_codex` 或新出现的 `clear` 才继续。

## `pending_codex` 的处理顺序

1. 读取 OpenClaw 验收包；默认信任已通过验证的执行结果，只抽查关键证据。
2. 只处理 `anomalies` 中经 OpenClaw 升级的事项，不重新分析原始异常全集。
3. 可自动执行：
   - 审查 OpenClaw 的代码差异、测试结果和运行证据。
   - 修正 OpenClaw 未通过验收的部分。
   - 对升级事项做最终判断。
4. 必须停止并通知用户：
   - 可能重复扣费、重复生成或重复提交。
   - 需要登录、验证码、平台风控、人工对账。
   - 需要判断画面质量、剧本内容或版本取舍。
   - 需要覆盖、删除、移动正式素材。
   - 需要向外部渠道发送内容或扩大权限。
5. 完成验收或决策后写入：

```json
{
  "schemaVersion": 1,
  "signature": "<原样复制 handoff.signature>",
  "acknowledgedAt": "<ISO 时间>",
  "outcome": "resolved | waiting_user | diagnosed | no_action",
  "summary": "<简短结果>",
  "evidence": ["<关键证据或文件路径>"]
}
```

写入路径：`/Users/chloey/Library/Application Support/DramaFlow/openclaw/codex-ack.json`

如果自动接管本身因临时错误未完成，不要写 ack，让下一次唤醒重试。

## `clear` 的处理

若上一份 ack 的 outcome 是 `waiting_user`、`diagnosed` 或 `resolved`，现在异常已经清零：

1. 写入当前 clear signature 的 ack，outcome 使用 `resolved`。
2. 只发送一条简短恢复通知。

否则静默写 ack，不发送消息。

## 通知规则

- 相同 signature 只通知一次。
- OpenClaw 与 Codex 的发现、升级、诊断、修复、复核和交接过程全部静默，不逐项向用户反馈。
- 只有两种情况通知用户：
  1. 本轮工作已得到最终结果：已完成、已恢复，或已确认无法自动完成。
  2. 确实需要用户立即操作，且内部链路无法代办。
- 自动修复完成但尚未形成工作流最终结果时继续静默。
- 需要用户时，只说明最终阻塞、风险和用户必须做的一步；同类待处理项合并为一条。
- 不复述全部日志，不承诺没有真实后台任务的后续工作。
