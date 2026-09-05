# DramaFlow 黄金评测集沙箱

这里保存片场引擎的版本化评测合同，不保存不必要的原著或剧本副本。样本默认采用 `reference-only`：只记录本地源文件路径、SHA-256、来源判定和预期质量标签。

## 安全边界

- 校验命令只读样本文件，不访问网络、不调用模型、不修改生产数据库。
- 不在仓库内复制完整原著、正式剧本、Cookie、API Key 或账号信息。
- 生产模型、路由、调度器和素材状态不由本沙箱改变。
- 候选输出只能在单独实验目录生成；进入生产仍需用户再次批准。

## 当前版本

- [`v1/manifest.json`](v1/manifest.json)：5 个已认可剧本样本与 5 个明确返工样本。
- [`v1/blind-review-template.json`](v1/blind-review-template.json)：结构化盲评表。
- [`v1/BLIND_REVIEW.md`](v1/BLIND_REVIEW.md)：人工盲评说明。

运行完整性校验：

```bash
npm run eval:golden
```

需要落盘报告时：

```bash
node scripts/golden-eval.mjs verify \
  --manifest evals/golden/v1/manifest.json \
  --report evals/golden/v1/reports/integrity.json
```

完整性通过只说明“样本未漂移、身份和证据齐全”，不代表模型质量已经通过。模型、提示词或工作流候选还必须使用盲评表比较，并满足硬门零回退。
