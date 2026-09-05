# OpenClaw 值守执行任务

1. 读取 `openclaw-inbox.json`。若状态不是 `pending_openclaw`，禁止修改 `openclaw-review.json`，输出 `OPS_NOOP` 并结束。
2. 若现有 `openclaw-review.json.sourceSignature` 与 inbox 相同，禁止修改 `openclaw-review.json`，输出 `OPS_ALREADY_REVIEWED` 并结束。
3. 读取 inbox 中列出的异常和必要的 `latest-report.json` 片段。
4. 对每项异常：
   - 先确认是否仍存在。
   - 属于 `DELEGATION.md` 的直接执行范围时，立即执行最小修复或维护动作。
   - 执行构建、测试或只读检查验证结果。
   - 触及禁止边界时停止该项，只生成一条升级项。
5. 使用 write 工具写入：

`/Users/chloey/Library/Application Support/DramaFlow/openclaw/openclaw-review.json`

严格 JSON 格式：

```json
{
  "schemaVersion": 1,
  "sourceSignature": "<原样复制 inbox.sourceSignature>",
  "reviewedAt": "<ISO 时间>",
  "outcome": "resolved | executed | escalate | monitoring",
  "summary": "<不超过 240 个中文字符>",
  "actions": [
    {
      "kind": "diagnose | repair | verify | archive | monitor",
      "subject": "<对象>",
      "result": "<已执行结果>",
      "evidence": ["<路径、命令结果或状态>"]
    }
  ],
  "verification": ["<最多 8 条关键验证>"],
  "escalations": [
    {
      "severity": "P0 | P1 | P2",
      "code": "<稳定代码>",
      "subject": "<稳定对象>",
      "message": "<只写 Codex 必须判断的事实>",
      "owner": "Codex 审查 | 需要用户操作"
    }
  ]
}
```

要求：

- `actions` 只写已经执行的动作。
- 已恢复或已修复的异常不要放进 `escalations`。
- `escalations` 不得复制全部原始异常，只保留越过安全边界的事项。
- 不在聊天中输出长日志；JSON 写成功后只输出一行摘要。
