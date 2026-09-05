import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { inspectFeishuBaseBackup, fieldForLark, normalizeLarkRecordList, recordForLark } from "../scripts/lib/feishu-base-backup.mjs";

function encoded(value) {
  return gzipSync(Buffer.from(JSON.stringify(value))).toString("base64");
}

test("inspectFeishuBaseBackup sanitizes IDs and decodes select values", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dramaflow-base-"));
  const path = join(directory, "sample.base");
  const snapshot = [{ schema: {
    base: { name: "测试短剧资产" },
    structVersion: 1,
    tableMap: { tbl_secret: { id: "tbl_secret", name: "资产" } },
    data: {
      table: {
        meta: { id: "tbl_secret", recordsNum: 2 },
        primaryKey: "fld_id",
        views: ["vew_secret"],
        viewMap: { vew_secret: { name: "表格", type: 1, property: { fields: ["fld_id", "fld_status"], frozenColCount: 1 } } },
        fieldMap: {
          fld_id: { name: "资产ID", type: 1, property: {} },
          fld_status: { name: "状态", type: 3, property: { options: [{ id: "opt_secret", name: "已定稿", color: 1 }] } },
        },
      },
      recordMap: {
        rec_secret: { fld_id: { value: [{ type: "text", text: "A001" }] }, fld_status: { value: "opt_secret" } },
        rec_empty: { fld_id: null, fld_status: null },
      },
    },
  } }];
  await writeFile(path, JSON.stringify({
    gzipSnapshot: encoded(snapshot),
    gzipExtraInfo: encoded({ dashboardVersion: { dashboard_version_flag: 3 } }),
    gzipDashboard: encoded([]),
    sign: "do-not-expose",
  }));

  const result = await inspectFeishuBaseBackup(path);
  assert.equal(result.features.tableCount, 1);
  assert.equal(result.features.meaningfulRecordCount, 1);
  assert.equal(result.tables[0].records[0].values["状态"], "已定稿");
  assert.equal(result.tables[0].records[0].migrationKey.length, 24);
  assert.equal(JSON.stringify(result).includes("rec_secret"), false);
  assert.equal(JSON.stringify(result).includes("opt_secret"), false);
  assert.equal(JSON.stringify(result).includes("tbl_secret"), false);
});

test("field and record conversion preserve types but never synthesize attachments", () => {
  const select = fieldForLark({ name: "状态", type: "select", multiple: false, options: [{ name: "待审核", hue: "Blue", lightness: "Lighter" }] });
  assert.deepEqual(select, {
    type: "select",
    name: "状态",
    multiple: false,
    options: [{ name: "待审核", hue: "Blue", lightness: "Lighter" }],
  });
  const record = recordForLark({
    migrationKey: "abc",
    values: { "状态": "待审核", "附件": [{ name: "preview.png", migrationStatus: "binary-not-contained-in-backup" }] },
  }, [
    { name: "状态", type: "select", multiple: false },
    { name: "附件", type: "attachment" },
  ]);
  assert.deepEqual(record, { "迁移幂等键": "abc", "状态": "待审核" });
});

test("normalizes lark-cli matrix record output for idempotency checks", () => {
  const records = normalizeLarkRecordList({ data: { data: [["A001", "hash-1"], ["A002", "hash-2"]], fields: ["资产ID", "迁移幂等键"], record_id_list: ["rec1", "rec2"] } });
  assert.deepEqual(records, [
    { id: "rec1", record_id: "rec1", fields: { "资产ID": "A001", "迁移幂等键": "hash-1" } },
    { id: "rec2", record_id: "rec2", fields: { "资产ID": "A002", "迁移幂等键": "hash-2" } },
  ]);
});
