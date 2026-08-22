#!/usr/bin/env node
import { inspectFeishuBaseBackup } from "./lib/feishu-base-backup.mjs";

function parseArgs(argv) {
  const result = { command: "summary", input: null };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (["summary", "json", "validate"].includes(value)) result.command = value;
    else if (value === "--input") result.input = argv[++index];
    else if (!value.startsWith("-") && !result.input) result.input = value;
    else throw new Error(`未知参数：${value}`);
  }
  if (!result.input) throw new Error("请通过 --input <file.base> 指定飞书 Base 离线文件");
  return result;
}

function summary(report) {
  const lines = [
    `Base：${report.source.name}`,
    `文件指纹：${report.source.sha256}`,
    `数据表：${report.features.tableCount}`,
    `字段：${report.features.fieldCount}`,
    `视图：${report.features.viewCount}（非表格视图 ${report.features.nonGridViews}）`,
    `记录：${report.features.sourceRecordCount}（有效业务行 ${report.features.meaningfulRecordCount}）`,
    `附件单元格：${report.features.attachmentCellCount}`,
    `公式 / 关联 / 查找引用：${report.features.formulaFields} / ${report.features.linkFields} / ${report.features.lookupFields}`,
    `仪表盘：${report.features.dashboardCount}（组件 ${report.features.dashboardBlockCount}）`,
    `高级权限：${report.features.advancedPermissionsEnabled ? "已开启" : "未开启"}`,
    "",
    "数据表清单：",
    ...report.tables.map((table, index) => {
      const useful = table.records.filter((record) => !record.empty).length;
      return `${String(index + 1).padStart(2, "0")}. ${table.name} — ${table.fields.length} 字段，${table.sourceRecordCount} 行（有效 ${useful}），主字段「${table.primaryField}」`;
    }),
    "",
    ...report.warnings.map((warning) => `注意：${warning}`),
  ];
  return lines.join("\n");
}

try {
  const args = parseArgs(process.argv.slice(2));
  const report = await inspectFeishuBaseBackup(args.input);
  if (args.command === "json") console.log(JSON.stringify(report, null, 2));
  else if (args.command === "validate") console.log(JSON.stringify({ ok: true, source: report.source, features: report.features }, null, 2));
  else console.log(summary(report));
} catch (error) {
  console.error(`解析失败：${error.message}`);
  process.exitCode = 1;
}
