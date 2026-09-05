import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

const FIELD_TYPES = new Map([
  [1, "text"],
  [2, "number"],
  [3, "select"],
  [4, "select"],
  [5, "datetime"],
  [7, "checkbox"],
  [11, "user"],
  [15, "url"],
  [17, "attachment"],
  [18, "created_at"],
  [19, "updated_at"],
  [20, "formula"],
  [21, "link"],
  [22, "lookup"],
]);

const HUES = ["Blue", "Green", "Orange", "Purple", "Red", "Wathet", "Turquoise", "Carmine", "Yellow", "Lime", "Gray"];
const LIGHTNESS = ["Lighter", "Light", "Standard"];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function gunzipJson(container, key) {
  const encoded = container[key];
  if (typeof encoded !== "string" || !encoded) return null;
  return JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8"));
}

function textValue(value) {
  if (value == null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const parts = value.map(textValue).filter((item) => item != null && item !== "");
    if (!parts.length) return null;
    if (parts.every((item) => typeof item === "string")) return parts.join("");
    return parts;
  }
  if (typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.name === "string") return value.name;
    if ("value" in value) return textValue(value.value);
  }
  return null;
}

function hasValue(value) {
  if (value == null || value === "") return false;
  if (Array.isArray(value)) return value.some(hasValue);
  if (typeof value === "object") return Object.values(value).some(hasValue);
  return true;
}

function optionDefinitions(field) {
  return (field.property?.options ?? [])
    .filter((option) => typeof option?.name === "string" && option.name.trim())
    .map((option, index) => ({
      sourceId: option.id,
      name: option.name.trim(),
      hue: HUES[Math.abs(Number(option.color ?? index)) % HUES.length],
      lightness: LIGHTNESS[Math.floor(index / HUES.length) % LIGHTNESS.length],
    }));
}

function publicField(field, isPrimary) {
  const type = FIELD_TYPES.get(field.type) ?? "text";
  const result = {
    name: field.name,
    type,
    primary: isPrimary,
    sourceType: field.type,
  };
  if (type === "select") {
    result.multiple = field.type === 4;
    result.options = optionDefinitions(field).map((option) => ({ name: option.name, hue: option.hue, lightness: option.lightness }));
  }
  return result;
}

function decodeAttachment(value) {
  const entries = Array.isArray(value) ? value : value == null ? [] : [value];
  return entries.map((entry, index) => ({
    name: String(entry?.name ?? entry?.file_name ?? `attachment-${index + 1}`),
    size: Number(entry?.size ?? 0) || null,
    mimeType: entry?.mime_type ?? entry?.type ?? null,
    migrationStatus: "binary-not-contained-in-backup",
  }));
}

function decodeCell(raw, field) {
  if (raw == null) return null;
  const value = raw && typeof raw === "object" && "value" in raw ? raw.value : raw;
  if (value == null) return null;
  const options = new Map(optionDefinitions(field).map((option) => [option.sourceId, option.name]));

  if (field.type === 17) return decodeAttachment(value);
  if (field.type === 3) {
    const id = Array.isArray(value) ? value[0] : value;
    return options.get(id) ?? textValue(id);
  }
  if (field.type === 4) {
    const values = Array.isArray(value) ? value : [value];
    return values.map((item) => options.get(item) ?? textValue(item)).filter(hasValue);
  }
  return textValue(value);
}

function orderedFieldIds(table) {
  const view = table.views.map((viewId) => table.viewMap?.[viewId]).find(Boolean);
  const ids = [table.primaryKey, ...(view?.property?.fields ?? []), ...Object.keys(table.fieldMap ?? {})];
  return [...new Set(ids.filter(Boolean))];
}

function publicView(view, fieldMap) {
  const type = new Map([[1, "grid"], [2, "kanban"], [3, "gallery"], [4, "gantt"], [5, "calendar"]]).get(view.type) ?? "grid";
  return {
    name: view.name,
    type,
    private: Boolean(view.isPrivate),
    fields: (view.property?.fields ?? []).map((id) => fieldMap[id]?.name).filter(Boolean),
    frozenColumns: Number(view.property?.frozenColCount ?? 0),
    rowHeightLevel: Number(view.property?.rowHeightLevel ?? 1),
    filterCount: view.property?.filterInfo?.conditions?.length ?? 0,
    groupCount: view.property?.group?.length ?? 0,
    sortCount: view.property?.sortInfo?.length ?? 0,
  };
}

function parseTable(schema) {
  const table = schema.data?.table;
  if (!table?.meta?.id) return null;
  const name = schema.tableMap?.[table.meta.id]?.name ?? table.meta.name ?? "未命名数据表";
  const fields = orderedFieldIds(table)
    .map((id) => table.fieldMap?.[id] ? publicField(table.fieldMap[id], id === table.primaryKey) : null)
    .filter(Boolean);
  const fieldById = table.fieldMap ?? {};
  const records = [];
  let attachmentCellCount = 0;
  for (const [sourceRecordId, rawRecord] of Object.entries(schema.data?.recordMap ?? {})) {
    const values = {};
    for (const fieldId of orderedFieldIds(table)) {
      const field = fieldById[fieldId];
      if (!field) continue;
      const decoded = decodeCell(rawRecord?.[fieldId], field);
      if (field.type === 17 && Array.isArray(decoded) && decoded.length) attachmentCellCount += 1;
      if (hasValue(decoded)) values[field.name] = decoded;
    }
    const fingerprint = sha256(`${name}\0${sourceRecordId}`).slice(0, 24);
    records.push({ migrationKey: fingerprint, values, empty: !Object.values(values).some(hasValue) });
  }
  return {
    name,
    sourceRecordCount: Number(table.meta.recordsNum ?? records.length),
    primaryField: fieldById[table.primaryKey]?.name ?? fields[0]?.name ?? null,
    fields,
    views: (table.views ?? []).map((id) => table.viewMap?.[id]).filter(Boolean).map((view) => publicView(view, fieldById)),
    records,
    attachmentCellCount,
  };
}

function featureSummary(tables, dashboard) {
  const fields = tables.flatMap((table) => table.fields);
  const counts = Object.fromEntries([...new Set(fields.map((field) => field.type))].sort().map((type) => [type, fields.filter((field) => field.type === type).length]));
  return {
    tableCount: tables.length,
    fieldCount: fields.length,
    viewCount: tables.reduce((sum, table) => sum + table.views.length, 0),
    sourceRecordCount: tables.reduce((sum, table) => sum + table.sourceRecordCount, 0),
    meaningfulRecordCount: tables.reduce((sum, table) => sum + table.records.filter((record) => !record.empty).length, 0),
    attachmentCellCount: tables.reduce((sum, table) => sum + table.attachmentCellCount, 0),
    fieldTypes: counts,
    formulaFields: fields.filter((field) => field.type === "formula").length,
    linkFields: fields.filter((field) => field.type === "link").length,
    lookupFields: fields.filter((field) => field.type === "lookup").length,
    nonGridViews: tables.flatMap((table) => table.views).filter((view) => view.type !== "grid").length,
    dashboardCount: dashboard.length,
    dashboardBlockCount: dashboard.reduce((sum, item) => sum + (Array.isArray(item.charts) ? item.charts.length : 0), 0),
    advancedPermissionsEnabled: dashboard.some((item) => item.isAdvancedPermEnabled === true),
  };
}

export async function inspectFeishuBaseBackup(path) {
  const bytes = await readFile(path);
  const container = JSON.parse(bytes.toString("utf8"));
  const snapshots = gunzipJson(container, "gzipSnapshot");
  if (!Array.isArray(snapshots)) throw new Error("不是可识别的飞书 Base 离线快照：gzipSnapshot 缺失或无效");
  const dashboard = gunzipJson(container, "gzipDashboard") ?? [];
  const extraInfo = gunzipJson(container, "gzipExtraInfo") ?? {};
  const seen = new Set();
  const tables = [];
  for (const item of snapshots) {
    const schema = item?.schema ?? item;
    const sourceId = schema?.data?.table?.meta?.id;
    if (!sourceId || seen.has(sourceId)) continue;
    seen.add(sourceId);
    const parsed = parseTable(schema);
    if (parsed) tables.push(parsed);
  }
  const sourceName = snapshots[0]?.schema?.base?.name ?? snapshots[0]?.base?.name ?? "未命名 Base";
  return {
    format: "feishu-base-offline-snapshot",
    source: {
      name: sourceName,
      sha256: sha256(bytes),
      byteLength: bytes.length,
      structVersion: snapshots[0]?.schema?.structVersion ?? null,
    },
    features: featureSummary(tables, dashboard),
    tables,
    dashboard: {
      version: extraInfo.dashboardVersion?.dashboard_version_flag ?? null,
      count: dashboard.length,
      blocks: dashboard.reduce((sum, item) => sum + (Array.isArray(item.charts) ? item.charts.length : 0), 0),
      advancedPermissionsEnabled: dashboard.some((item) => item.isAdvancedPermEnabled === true),
    },
    warnings: [
      "离线包中的 Base token、用户 ID、记录 ID 和附件 token 不会输出。",
      "附件二进制内容不在该快照中，新 Base 需要从本地正式资产或临时素材包重新绑定。",
      "迁移默认跳过全空占位行，保留有业务内容的记录。",
    ],
  };
}

export function fieldForLark(field) {
  if (field.type === "select") {
    const seen = new Set();
    const options = (field.options ?? [])
      .filter((option) => option?.name && !seen.has(option.name) && seen.add(option.name))
      .map(({ name, hue, lightness }) => ({ name, hue, lightness }));
    return {
      type: "select",
      name: field.name,
      multiple: Boolean(field.multiple),
      options,
    };
  }
  if (field.type === "attachment") return { type: "attachment", name: field.name };
  if (field.type === "number") return { type: "number", name: field.name, style: { type: "plain", precision: 0 } };
  if (field.type === "datetime") return { type: "datetime", name: field.name, style: { format: "yyyy-MM-dd HH:mm" } };
  if (field.type === "checkbox") return { type: "checkbox", name: field.name };
  return { type: "text", name: field.name };
}

export function recordForLark(record, fields) {
  const output = { "迁移幂等键": record.migrationKey };
  const fieldMap = new Map(fields.map((field) => [field.name, field]));
  for (const [name, value] of Object.entries(record.values)) {
    const field = fieldMap.get(name);
    if (!field || field.type === "attachment" || ["formula", "lookup", "created_at", "updated_at"].includes(field.type)) continue;
    if (field.type === "select" && field.multiple) output[name] = Array.isArray(value) ? value : [value];
    else if (field.type === "select") output[name] = Array.isArray(value) ? value[0] : value;
    else output[name] = value;
  }
  return output;
}

export function normalizeLarkRecordList(value) {
  const payload = value?.data?.data && Array.isArray(value.data.data) ? value.data : value?.data;
  if (!Array.isArray(payload?.data) || !Array.isArray(payload?.fields)) return null;
  return payload.data.map((row, index) => ({
    id: payload.record_id_list?.[index] ?? "",
    record_id: payload.record_id_list?.[index] ?? "",
    fields: Object.fromEntries(payload.fields.map((name, fieldIndex) => [name, row?.[fieldIndex] ?? null])),
  }));
}
