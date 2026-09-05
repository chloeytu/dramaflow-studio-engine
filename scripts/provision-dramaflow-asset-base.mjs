#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { inspectFeishuBaseBackup, fieldForLark, normalizeLarkRecordList, recordForLark } from "./lib/feishu-base-backup.mjs";

const CONTROL_TABLES = [
  ["控制命令", "命令ID", ["状态", "动作", "风险", "项目ID", "集数JSON", "任务IDJSON", "平台", "账号", "指定主机", "目标主机", "Leader世代", "需要审批", "请求人", "负载JSON", "结果JSON", "错误", "更新时间"]],
  ["生产任务镜像", "任务ID", ["项目ID", "集数", "Shot", "平台", "账号", "状态", "进度", "远端链接", "输出路径", "错误码", "错误", "更新时间"]],
  ["资产索引", "副本ID", ["资产ID", "版本", "SHA256", "主机", "本地路径", "类型", "状态", "验证时间", "更新时间"]],
  ["主机与账号", "记录ID", ["记录类型", "主机ID", "主机名", "角色", "状态", "平台", "账号", "账号标签", "负载", "Leader世代", "能力JSON", "最后心跳"]],
  ["故障中心", "故障ID", ["指纹", "分类", "项目ID", "任务ID", "资产ID", "平台", "阶段", "错误码", "标准消息", "重复次数", "状态", "已隔离", "证据JSON", "诊断JSON", "首次出现", "最后出现"]],
  ["修复知识库", "规则ID", ["故障指纹", "标题", "条件JSON", "动作JSON", "复检JSON", "允许自动", "自动次数上限", "成功次数", "失败次数", "有效期", "更新时间"]],
  ["审批审计", "审批ID", ["命令ID", "故障ID", "动作", "状态", "请求人", "审批人", "原因", "过期时间", "审批时间", "创建时间"]],
  ["临时传输", "传输ID", ["命令ID", "源主机", "目标主机", "状态", "本地包路径", "飞书文件Token", "SHA256", "清单JSON", "过期时间", "验证时间", "更新时间"]],
];

const ASSET_STATUS = ["待建档", "待制作", "生成中", "待审核", "已定稿", "需返工", "阻断", "已归档", "已废弃"];
const ASSET_TYPES = ["项目资料", "人设图", "服装图", "场景图", "道具图", "声音参考", "故事板", "图片", "音频", "视频", "其他"];
const HUES = ["Blue", "Green", "Orange", "Purple", "Red", "Wathet", "Turquoise", "Carmine", "Yellow", "Lime", "Gray"];
let larkProfile = null;

function larkArgs(args) {
  return larkProfile ? ["--profile", larkProfile, ...args] : args;
}

function select(name, options, multiple = false) {
  return { type: "select", name, multiple, options: options.map((value, index) => ({ name: value, hue: HUES[index % HUES.length], lightness: "Lighter" })) };
}

const ASSET_MASTER = {
  name: "资产主表",
  fields: [
    { type: "text", name: "资产ID" },
    { type: "text", name: "项目ID" },
    select("资产类型", ASSET_TYPES),
    { type: "text", name: "资产名称" },
    { type: "number", name: "版本", style: { type: "plain", precision: 0 } },
    { type: "text", name: "SHA256" },
    { type: "checkbox", name: "校验通过" },
    select("工作流状态", ASSET_STATUS),
    select("审核状态", ["待预检", "预检通过", "待人工审核", "通过", "驳回", "阻断"]),
    { type: "text", name: "源表" },
    { type: "text", name: "源资产编号" },
    { type: "text", name: "迁移幂等键" },
    { type: "text", name: "负责人" },
    { type: "attachment", name: "预览" },
    { type: "text", name: "正式原件路径" },
    select("生成平台", ["即梦", "小云雀", "本地", "其他"]),
    { type: "text", name: "源任务ID" },
    { type: "text", name: "项目名称" },
    { type: "text", name: "资产分类" },
    { type: "text", name: "资产定义ID" },
    { type: "text", name: "变体类型" },
    { type: "text", name: "变体标签" },
    { type: "text", name: "覆盖集数" },
    { type: "text", name: "覆盖场次" },
    { type: "text", name: "本地状态" },
    { type: "text", name: "生成提示词" },
    { type: "text", name: "本地更新时间" },
    { type: "created_at", name: "系统创建时间", style: { format: "yyyy-MM-dd HH:mm" } },
    { type: "updated_at", name: "系统更新时间", style: { format: "yyyy-MM-dd HH:mm" } },
  ],
};

const ASSET_LEGACY_TABLES = ["已定素材-人设图", "已定素材-服装图", "已定素材-场景图", "已定素材-道具图", "已定素材-声音参考"];

function parseArgs(argv) {
  const result = { command: "plan", input: null, baseToken: null, name: null, profile: null, identity: "bot", withData: false, withDashboard: true, resume: false, repairDuplicates: false, yes: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (["plan", "provision"].includes(value)) result.command = value;
    else if (value === "--input") result.input = argv[++index];
    else if (value === "--base-token") result.baseToken = argv[++index];
    else if (value === "--name") result.name = argv[++index];
    else if (value === "--profile") result.profile = argv[++index];
    else if (value === "--as") result.identity = argv[++index];
    else if (value === "--with-data") result.withData = true;
    else if (value === "--resume") result.resume = true;
    else if (value === "--repair-duplicates") result.repairDuplicates = true;
    else if (value === "--without-dashboard") result.withDashboard = false;
    else if (value === "--yes") result.yes = true;
    else throw new Error(`未知参数：${value}`);
  }
  if (!result.input) throw new Error("请通过 --input <file.base> 指定源文件");
  if (!["bot", "user"].includes(result.identity)) throw new Error("--as 只能是 bot 或 user");
  return result;
}

function parseJsonOutput(output) {
  const text = String(output ?? "").trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch { /* continue */ }
  for (const line of text.split(/\r?\n/).reverse()) {
    try { return JSON.parse(line); } catch { /* continue */ }
  }
  return { raw: text };
}

function nested(value, paths) {
  for (const path of paths) {
    let current = value;
    for (const key of path.split(".")) current = current?.[key];
    if (current != null) return current;
  }
  return null;
}

function items(value) {
  const found = nested(value, ["items", "data.items", "tables", "data.tables", "fields", "data.fields", "views", "data.views"]);
  return Array.isArray(found) ? found : [];
}

function runLark(args, { allowFailure = false } = {}) {
  const result = spawnSync("lark-cli", larkArgs([...args, "--format", "json"]), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 && !allowFailure) throw new Error(result.stderr?.trim() || result.stdout?.trim() || `lark-cli 退出：${result.status}`);
  return { status: result.status, data: parseJsonOutput(result.stdout), error: result.stderr?.trim() ?? "" };
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function runLarkAfterViewCreate(args) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return runLark(args);
    } catch (error) {
      lastError = error;
      if (!/800030501|not_found/i.test(String(error?.message ?? error)) || attempt === 5) throw error;
      sleepSync(attempt * 1000);
    }
  }
  throw lastError;
}

function requireLarkAuth(identity) {
  const version = spawnSync("lark-cli", ["--version"], { encoding: "utf8" });
  if (version.status !== 0) throw new Error("未安装 lark-cli");
  const result = spawnSync("lark-cli", larkArgs(["auth", "status", "--json"]), { encoding: "utf8" });
  const status = parseJsonOutput(result.stdout);
  if (result.status !== 0 || status?.ok === false) throw new Error("当前 lark-cli 尚未配置；请先运行 lark-cli config init --new 并完成飞书授权");
  const serialized = JSON.stringify(status);
  if (identity === "user" && !/user/i.test(serialized)) throw new Error("当前配置没有可用的 user 身份");
}

function tableId(value) {
  return String(nested(value, ["table.table_id", "table.id", "data.table.table_id", "data.table.id", "table_id", "id"]) ?? "");
}

function baseToken(value) {
  return String(nested(value, ["base.base_token", "base.app_token", "base.token", "data.base.base_token", "data.base.app_token", "base_token", "app_token"]) ?? "");
}

function dashboardId(value) {
  return String(nested(value, ["dashboard_id", "data.dashboard_id", "dashboard.dashboard_id", "data.dashboard.dashboard_id"]) ?? "");
}

function tableItems(value) {
  return items(value).map((item) => ({ name: String(item.table_name ?? item.name ?? ""), id: String(item.table_id ?? item.id ?? "") })).filter((item) => item.name && item.id);
}

function fieldItems(value) {
  return items(value).map((item) => ({ name: String(item.field_name ?? item.name ?? ""), id: String(item.field_id ?? item.id ?? ""), type: item.type })).filter((item) => item.name);
}

function viewItems(value) {
  return items(value).map((item) => ({ name: String(item.view_name ?? item.name ?? ""), id: String(item.view_id ?? item.id ?? "") })).filter((item) => item.name);
}

function textFields(primary, rest) {
  return [primary, ...rest].map((name) => ({ type: "text", name }));
}

function legacyDefinition(table) {
  const byName = new Map(table.fields.map((field) => [field.name, field]));
  const ordered = [byName.get(table.primaryField), ...table.fields.filter((field) => field.name !== table.primaryField)].filter(Boolean).map(fieldForLark);
  ordered.push({ type: "text", name: "迁移幂等键", description: "由离线快照源记录经 SHA-256 生成，用于防止重复导入。" });
  if (ASSET_LEGACY_TABLES.includes(table.name)) ordered.push(select("工作流状态", ASSET_STATUS));
  return { name: table.name, fields: ordered, source: table };
}

async function ensureTables(report, args) {
  let token = args.baseToken;
  if (!token) {
    const created = runLark(["base", "+base-create", "--name", args.name ?? "DramaFlow 短剧资产与生产中枢", "--time-zone", "Asia/Shanghai", "--as", args.identity]).data;
    token = baseToken(created);
    if (!token) throw new Error("创建 Base 后未返回可识别的 base token");
  }
  const listed = runLark(["base", "+table-list", "--base-token", token, "--offset", "0", "--limit", "100", "--as", args.identity]).data;
  const tableMap = new Map(tableItems(listed).map((table) => [table.name, table.id]));
  const definitions = [
    ...report.tables.map(legacyDefinition),
    ASSET_MASTER,
    ...CONTROL_TABLES.map(([name, primary, rest]) => ({ name, fields: textFields(primary, rest) })),
  ];
  for (const definition of definitions) {
    if (tableMap.has(definition.name)) {
      console.error(`[建表] 已存在：${definition.name}`);
      continue;
    }
    const created = runLark([
      "base", "+table-create", "--base-token", token, "--name", definition.name,
      "--fields", JSON.stringify(definition.fields), "--as", args.identity,
    ]).data;
    const id = tableId(created);
    if (!id) throw new Error(`数据表「${definition.name}」创建后未返回 table_id`);
    tableMap.set(definition.name, id);
    console.error(`[建表] 已创建：${definition.name}`);
  }
  return { token, tableMap };
}

function ensureField(token, tableMap, fieldCache, tableName, definition, identity) {
  const table = tableMap.get(tableName);
  if (!table) throw new Error(`找不到数据表：${tableName}`);
  if (!fieldCache.has(tableName)) {
    const listed = runLark(["base", "+field-list", "--base-token", token, "--table-id", table, "--offset", "0", "--limit", "200", "--as", identity]).data;
    fieldCache.set(tableName, new Map(fieldItems(listed).map((field) => [field.name, field])));
  }
  if (fieldCache.get(tableName).has(definition.name)) return;
  const args = ["base", "+field-create", "--base-token", token, "--table-id", table, "--json", JSON.stringify(definition), "--as", identity];
  if (definition.type === "formula") args.push("--i-have-read-guide");
  const created = runLark(args).data;
  const field = nested(created, ["field", "data.field"]) ?? created;
  fieldCache.get(tableName).set(definition.name, { name: definition.name, id: field.field_id ?? field.id ?? "", type: definition.type });
}

function ensureUpgradeFields(token, tableMap, identity) {
  const cache = new Map();
  const link = (name, target) => ({ type: "link", name, link_table: target, bidirectional: false });
  for (const tableName of ASSET_LEGACY_TABLES) ensureField(token, tableMap, cache, tableName, link("资产主记录", "资产主表"), identity);
  ensureField(token, tableMap, cache, "02_上传审核池", link("关联资产", "资产主表"), identity);
  ensureField(token, tableMap, cache, "02_上传审核池", select("审核流程状态", ["待处理", "待预检", "待审核", "通过", "驳回", "阻断"]), identity);
  ensureField(token, tableMap, cache, "03_返工与问题表", link("关联故障", "故障中心"), identity);
  ensureField(token, tableMap, cache, "故障中心", link("资产主记录", "资产主表"), identity);
  ensureField(token, tableMap, cache, "故障中心", select("故障流程状态", ["open", "diagnosing", "awaiting_approval", "resolved", "ignored"]), identity);
  ensureField(token, tableMap, cache, "生产任务镜像", link("输出资产", "资产主表"), identity);
  ensureField(token, tableMap, cache, "生产任务镜像", select("任务流程状态", ["queued", "assigned", "preflight", "submitting", "generating", "downloading", "review", "completed", "blocked", "failed", "cancelled"]), identity);
  for (const [name, target] of [["人设资产", "已定素材-人设图"], ["服装资产", "已定素材-服装图"], ["场景资产", "已定素材-场景图"], ["道具资产", "已定素材-道具图"], ["声音资产", "已定素材-声音参考"]]) {
    ensureField(token, tableMap, cache, "01_制片表-场次资产对照", link(name, target), identity);
  }
  ensureField(token, tableMap, cache, "资产主表", { type: "formula", name: "资产版本键", expression: "[资产ID] & \"@\" & [版本]" }, identity);
  ensureField(token, tableMap, cache, "资产主表", { type: "formula", name: "副本数", expression: "[资产索引].COUNTIF(CurrentValue.[资产ID] = [资产ID])" }, identity);
  ensureField(token, tableMap, cache, "资产主表", { type: "formula", name: "关联故障数", expression: "[故障中心].COUNTIF(CurrentValue.[资产ID] = [资产ID])" }, identity);
}

function allRecords(token, tableIdValue, identity, maximum = 20_000) {
  const records = [];
  for (let offset = 0; offset < maximum; offset += 200) {
    const page = runLark(["base", "+record-list", "--base-token", token, "--table-id", tableIdValue, "--offset", String(offset), "--limit", "200", "--as", identity]).data;
    const batch = normalizeLarkRecordList(page) ?? items(page);
    records.push(...batch);
    if (batch.length < 200) break;
  }
  return records;
}

function repairMigrationDuplicates(report, token, tableMap, identity) {
  let deleted = 0;
  for (const source of report.tables) {
    const tableIdValue = tableMap.get(source.name);
    const seen = new Set();
    const duplicateIds = [];
    for (const record of allRecords(token, tableIdValue, identity)) {
      const fields = record.fields ?? {};
      const key = plain(fields["迁移幂等键"]);
      const id = record.record_id ?? record.id;
      if (!key || !id) continue;
      if (seen.has(key)) duplicateIds.push(String(id));
      else seen.add(key);
    }
    for (let index = 0; index < duplicateIds.length; index += 100) {
      const chunk = duplicateIds.slice(index, index + 100);
      const args = ["base", "+record-delete", "--base-token", token, "--table-id", tableIdValue];
      for (const id of chunk) args.push("--record-id", id);
      args.push("--yes", "--as", identity);
      runLark(args);
      deleted += chunk.length;
    }
    if (duplicateIds.length) console.error(`[去重] ${source.name}：删除 ${duplicateIds.length} 条由本迁移器产生的重复行`);
  }
  return { deleted };
}

function plain(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(plain).join("");
  if (typeof value === "object") return plain(value.text ?? value.value ?? value.name ?? "");
  return "";
}

function migrateRecords(report, token, tableMap, identity, resume = false) {
  let created = 0;
  let updated = 0;
  let skipped = 0;
  for (const source of report.tables) {
    const tableIdValue = tableMap.get(source.name);
    const existing = new Map();
    for (const record of allRecords(token, tableIdValue, identity)) {
      const fields = record.fields ?? record.record?.fields ?? record.data?.fields ?? {};
      const key = plain(fields["迁移幂等键"]);
      const id = record.record_id ?? record.id;
      if (key && id) existing.set(key, String(id));
    }
    for (const record of source.records.filter((item) => !item.empty)) {
      const body = recordForLark(record, source.fields);
      const args = ["base", "+record-upsert", "--base-token", token, "--table-id", tableIdValue, "--json", JSON.stringify(body), "--as", identity];
      const recordId = existing.get(record.migrationKey);
      if (recordId && resume) {
        skipped += 1;
        continue;
      }
      if (recordId) args.splice(args.length - 2, 0, "--record-id", recordId);
      runLark(args);
      if (recordId) updated += 1; else created += 1;
    }
    console.error(`[导入] ${source.name}：${source.records.filter((item) => !item.empty).length} 行`);
  }
  return { created, updated, skipped };
}

function recordIdFromResult(value) {
  return String(nested(value, ["record.record_id", "record.id", "data.record.record_id", "data.record.id", "record_id", "id"]) ?? "");
}

function recordMapByField(token, tableIdValue, fieldName, identity) {
  const result = new Map();
  for (const record of allRecords(token, tableIdValue, identity)) {
    const fields = record.fields ?? record.record?.fields ?? record.data?.fields ?? {};
    const key = plain(fields[fieldName]);
    const id = record.record_id ?? record.id;
    if (key && id) result.set(key, String(id));
  }
  return result;
}

function assetTypeFromTable(tableName) {
  return new Map([
    ["已定素材-人设图", "人设图"],
    ["已定素材-服装图", "服装图"],
    ["已定素材-场景图", "场景图"],
    ["已定素材-道具图", "道具图"],
    ["已定素材-声音参考", "声音参考"],
  ]).get(tableName);
}

function assetName(values, type) {
  const candidates = new Map([
    ["人设图", ["角色名称"]],
    ["服装图", ["服装|状态名称", "角色"]],
    ["场景图", ["场景名称"]],
    ["道具图", ["道具|资产名称"]],
    ["声音参考", ["声音名称", "角色|场景"]],
  ]).get(type) ?? [];
  for (const name of candidates) if (plain(values[name])) return plain(values[name]);
  return plain(values["资产编号"]);
}

function migrateAssetMaster(report, token, tableMap, identity, resume = false) {
  const masterTable = tableMap.get("资产主表");
  const existing = recordMapByField(token, masterTable, "资产ID", identity);
  const legacyIds = new Map(ASSET_LEGACY_TABLES.map((tableName) => [tableName, recordMapByField(token, tableMap.get(tableName), "迁移幂等键", identity)]));
  const desired = [];
  const projectId = report.source.name.split("_")[0] || report.source.name;
  let created = 0;
  let updated = 0;
  let skipped = 0;
  for (const source of report.tables.filter((table) => ASSET_LEGACY_TABLES.includes(table.name))) {
    const type = assetTypeFromTable(source.name);
    for (const record of source.records.filter((item) => !item.empty)) {
      const sourceId = plain(record.values["资产编号"]);
      if (!sourceId) continue;
      const assetId = `${type}:${sourceId}`;
      const sourceStatus = plain(record.values["状态"]);
      const sourceApproval = plain(record.values["审核状态"]);
      const fields = {
        "资产ID": assetId,
        "项目ID": projectId,
        "资产类型": type,
        "资产名称": assetName(record.values, type),
        "版本": 1,
        "校验通过": false,
        "工作流状态": sourceStatus.includes("已定") ? "已定稿" : "待审核",
        "审核状态": sourceApproval === "通过" ? "通过" : sourceApproval ? "待人工审核" : "待预检",
        "源表": source.name,
        "源资产编号": sourceId,
        "迁移幂等键": record.migrationKey,
        "负责人": plain(record.values["资产负责人"]),
      };
      const args = ["base", "+record-upsert", "--base-token", token, "--table-id", masterTable, "--json", JSON.stringify(fields), "--as", identity];
      const currentId = existing.get(assetId);
      if (currentId && resume) {
        skipped += 1;
      } else {
        if (currentId) args.splice(args.length - 2, 0, "--record-id", currentId);
        const result = runLark(args).data;
        const id = currentId || recordIdFromResult(result);
        if (id) existing.set(assetId, id);
        if (currentId) updated += 1; else created += 1;
      }
      desired.push({ sourceTable: source.name, migrationKey: record.migrationKey, assetId });
    }
  }
  const refreshed = recordMapByField(token, masterTable, "资产ID", identity);
  for (const [assetId, recordId] of refreshed) existing.set(assetId, recordId);
  let linked = 0;
  for (const item of desired) {
    const legacyRecordId = legacyIds.get(item.sourceTable)?.get(item.migrationKey);
    const masterRecordId = existing.get(item.assetId);
    if (!legacyRecordId || !masterRecordId) continue;
    runLark([
      "base", "+record-upsert", "--base-token", token, "--table-id", tableMap.get(item.sourceTable),
      "--record-id", legacyRecordId, "--json", JSON.stringify({ "资产主记录": [{ id: masterRecordId }] }), "--as", identity,
    ]);
    linked += 1;
  }
  console.error(`[资产主表] 新建 ${created}，更新 ${updated}，跳过 ${skipped}，回链 ${linked}`);
  return { created, updated, skipped, linked };
}

function ensureViews(token, tableMap, identity) {
  const specs = [
    ["资产主表", [{ name: "资产画廊", type: "gallery" }, { name: "审核看板", type: "kanban", group: "工作流状态" }, { name: "待审核", type: "grid", filter: ["工作流状态", "intersects", ["待审核"]] }]],
    ["02_上传审核池", [{ name: "审核看板", type: "kanban", group: "审核流程状态" }, { name: "待处理", type: "grid", filter: ["审核流程状态", "intersects", ["待处理"]] }]],
    ["故障中心", [{ name: "故障看板", type: "kanban", group: "故障流程状态" }, { name: "重复故障", type: "grid", filter: ["已隔离", "==", "是"] }]],
    ["生产任务镜像", [{ name: "生产看板", type: "kanban", group: "任务流程状态" }, { name: "异常任务", type: "grid", filter: ["错误码", "non_empty", null] }]],
    ["控制命令", [{ name: "待审批命令", type: "grid", filter: ["需要审批", "==", "是"] }]],
  ];
  for (const [tableName, views] of specs) {
    const table = tableMap.get(tableName);
    const listed = runLark(["base", "+view-list", "--base-token", token, "--table-id", table, "--offset", "0", "--limit", "200", "--as", identity]).data;
    const current = new Map(viewItems(listed).map((view) => [view.name, view.id]));
    for (const spec of views) {
      let viewId = current.get(spec.name);
      if (!current.has(spec.name)) {
        const created = runLark(["base", "+view-create", "--base-token", token, "--table-id", table, "--json", JSON.stringify({ name: spec.name, type: spec.type }), "--as", identity]).data;
        viewId = viewItems(created).find((view) => view.name === spec.name)?.id;
        if (!viewId) throw new Error(`视图「${tableName} / ${spec.name}」创建后未返回可识别的 view_id`);
        current.set(spec.name, viewId);
        console.error(`[视图] 已创建：${tableName} / ${spec.name}`);
      }
      if (spec.group) runLarkAfterViewCreate(["base", "+view-set-group", "--base-token", token, "--table-id", table, "--view-id", viewId, "--json", JSON.stringify({ group_config: [{ field: spec.group, desc: false }] }), "--as", identity]);
      if (spec.filter) runLarkAfterViewCreate(["base", "+view-set-filter", "--base-token", token, "--table-id", table, "--view-id", viewId, "--json", JSON.stringify({ logic: "and", conditions: [spec.filter] }), "--as", identity]);
      console.error(`[视图] 已配置：${tableName} / ${spec.name}`);
    }
  }
}

function ensureDashboard(token, identity) {
  const listed = runLark(["base", "+dashboard-list", "--base-token", token, "--page-size", "100", "--as", identity]).data;
  const dashboards = items(listed);
  let dashboard = dashboards.find((item) => (item.name ?? item.dashboard_name) === "片场资产与生产总览");
  let id = dashboard?.dashboard_id ?? dashboard?.id;
  if (!id) {
    const created = runLark(["base", "+dashboard-create", "--base-token", token, "--name", "片场资产与生产总览", "--theme-style", "futuristic", "--as", identity]).data;
    id = dashboardId(created);
  }
  if (!id) return null;
  const blocks = runLark(["base", "+dashboard-block-list", "--base-token", token, "--dashboard-id", String(id), "--page-size", "100", "--as", identity]).data;
  const names = new Set(items(blocks).map((item) => item.name));
  const specs = [
    ["资产总数", "statistics", { table_name: "资产主表", count_all: true }],
    ["资产类型分布", "ring", { table_name: "资产主表", count_all: true, group_by: [{ field_name: "资产类型", mode: "integrated" }] }],
    ["资产流程状态", "column", { table_name: "资产主表", count_all: true, group_by: [{ field_name: "工作流状态", mode: "integrated" }] }],
    ["任务状态", "ring", { table_name: "生产任务镜像", count_all: true, group_by: [{ field_name: "状态", mode: "integrated" }] }],
    ["故障分类", "bar", { table_name: "故障中心", count_all: true, group_by: [{ field_name: "分类", mode: "integrated" }] }],
  ];
  for (const [name, type, config] of specs) {
    if (names.has(name)) continue;
    runLark(["base", "+dashboard-block-create", "--base-token", token, "--dashboard-id", String(id), "--name", name, "--type", type, "--data-config", JSON.stringify(config), "--as", identity]);
  }
  return String(id);
}

function plan(report) {
  const meaningful = report.tables.reduce((sum, table) => sum + table.records.filter((record) => !record.empty).length, 0);
  return {
    source: report.source,
    clone: { tables: report.features.tableCount, fields: report.features.fieldCount, meaningfulRecords: meaningful },
    upgrade: {
      addedTables: ["资产主表", ...CONTROL_TABLES.map(([name]) => name)],
      links: 14,
      formulas: ["资产版本键", "副本数", "关联故障数"],
      views: ["资产画廊", "审核看板", "待审核", "故障看板", "重复故障", "生产看板", "异常任务", "待审批命令"],
      dashboard: "片场资产与生产总览",
      workflowOwner: "DramaFlow 片场引擎（飞书仅做指令、人工决策和镜像）",
    },
    safeguards: ["迁移幂等键", "跳过空白占位行", "不迁移 token/用户ID", "附件不伪造成功", "公式与关联在依赖表完成后串行创建"],
  };
}

try {
  const args = parseArgs(process.argv.slice(2));
  larkProfile = args.profile;
  const report = await inspectFeishuBaseBackup(args.input);
  if (args.command === "plan") {
    console.log(JSON.stringify(plan(report), null, 2));
  } else {
    if (!args.yes) throw new Error("这会创建或修改飞书 Base；确认后请加 --yes");
    requireLarkAuth(args.identity);
    const { token, tableMap } = await ensureTables(report, args);
    ensureUpgradeFields(token, tableMap, args.identity);
    const duplicateRepair = args.repairDuplicates ? repairMigrationDuplicates(report, token, tableMap, args.identity) : { deleted: 0 };
    const migrated = args.withData ? migrateRecords(report, token, tableMap, args.identity, args.resume) : { created: 0, updated: 0, skipped: report.features.meaningfulRecordCount };
    const assetMaster = args.withData ? migrateAssetMaster(report, token, tableMap, args.identity, args.resume) : { created: 0, updated: 0, skipped: 0, linked: 0 };
    ensureViews(token, tableMap, args.identity);
    const dashboard = args.withDashboard ? ensureDashboard(token, args.identity) : null;
    const result = {
      ok: true,
      baseToken: token,
      profile: args.profile,
      url: `https://feishu.cn/base/${token}`,
      tables: tableMap.size,
      migrated,
      duplicateRepair,
      assetMaster,
      dashboard,
      next: "将 DRAMAFLOW_LARK_BASE_TOKEN 设为本次 baseToken，再运行 npm run lark:init 让片场引擎绑定控制表。",
    };
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(`执行失败：${error.message}`);
  process.exitCode = 1;
}
