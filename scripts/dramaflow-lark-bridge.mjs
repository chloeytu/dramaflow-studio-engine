import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, open, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { normalizeLarkRecordList } from "./lib/feishu-base-backup.mjs";

const CORE = process.env.DRAMAFLOW_API_BASE ?? "http://127.0.0.1:4317";
const APP_DATA = process.env.DRAMAFLOW_DATA_DIR ?? join(homedir(), "Library", "Application Support", "DramaFlow");
const LARK_PROFILE = process.env.DRAMAFLOW_LARK_PROFILE ?? "";
const PROFILE_FILE = LARK_PROFILE.replace(/[^a-zA-Z0-9._-]+/g, "-");
const CONFIG_PATH = process.env.DRAMAFLOW_LARK_CONFIG_PATH ?? join(APP_DATA, PROFILE_FILE ? `lark-control.${PROFILE_FILE}.json` : "lark-control.json");
const HOST_ID = process.env.DRAMAFLOW_HOST_ID ?? "home";
const HOST_ROLE = process.env.DRAMAFLOW_HOST_ROLE ?? (HOST_ID === "home" ? "home" : HOST_ID === "office" ? "office" : "worker");
const BASE_IDENTITY = process.env.DRAMAFLOW_LARK_BASE_IDENTITY ?? "bot";
const COMMAND = process.argv[2] ?? "status";

function larkArgs(args) {
  return LARK_PROFILE ? ["--profile", LARK_PROFILE, ...args] : args;
}

const TABLE_SCHEMAS = [
  {
    key: "projects", name: "DramaFlow｜短剧项目", primary: "项目ID",
    fields: [
      "项目编码", "项目名称", "中文名称", "项目类型", "制作语言", "目标市场", "集数", "视觉风格",
      "本地根目录", "剧本状态", "资产定义数", "资产变体数", "已定稿资产", "生成中资产", "需返工资产",
      "待制作资产", "已落盘资产", "孤儿输出", "语义冲突", "素材门禁", "素材清单路径",
      "任务总数", "进行中任务", "阻断任务", "片场引擎状态", "操作入口", "最后同步",
    ],
  },
  {
    key: "episodes", name: "DramaFlow｜项目剧集", primary: "剧集ID",
    fields: [
      "项目ID", "项目编码", "项目名称", "集数", "集标题", "剧本状态", "资产需求数", "已定稿资产",
      "生成中资产", "需返工资产", "待制作资产", "本地资产文件数", "Shot任务数", "任务状态", "素材门禁",
      "本地目录", "最后同步",
    ],
  },
  {
    key: "commands", name: "控制命令", primary: "命令ID",
    fields: ["状态", "动作", "风险", "项目ID", "项目编码", "项目名称", "集数JSON", "任务IDJSON", "平台", "账号", "指定主机", "目标主机", "Leader世代", "需要审批", "请求人", "负载JSON", "结果JSON", "错误", "更新时间"],
  },
  {
    key: "tasks", name: "生产任务镜像", primary: "任务ID",
    fields: ["项目ID", "项目编码", "项目名称", "剧集ID", "集标题", "集数", "Shot", "平台", "账号", "状态", "任务流程状态", "进度", "远端链接", "输出路径", "错误码", "错误", "更新时间"],
  },
  {
    key: "assets", name: "资产索引", primary: "副本ID",
    fields: ["资产ID", "项目ID", "项目编码", "项目名称", "版本", "SHA256", "主机", "本地路径", "类型", "状态", "验证时间", "更新时间"],
  },
  {
    key: "assetUsage", name: "DramaFlow｜资产使用明细", primary: "使用ID",
    fields: [
      "项目ID", "项目编码", "项目名称", "剧集ID", "集数", "集标题", "资产ID", "资产定义ID", "资产名称",
      "资产分类", "变体ID", "变体编码", "变体类型", "场次", "证据", "叙事阶段", "连续性状态", "资产状态",
      "本地路径", "最后同步",
    ],
  },
  {
    key: "hosts", name: "主机与账号", primary: "记录ID",
    fields: ["记录类型", "主机ID", "主机名", "角色", "状态", "平台", "账号", "账号标签", "负载", "Leader世代", "能力JSON", "最后心跳"],
  },
  {
    key: "incidents", name: "故障中心", primary: "故障ID",
    fields: ["指纹", "分类", "项目ID", "项目编码", "项目名称", "资产ID", "任务ID", "平台", "阶段", "错误码", "标准消息", "重复次数", "状态", "故障流程状态", "已隔离", "证据JSON", "诊断JSON", "首次出现", "最后出现"],
  },
  {
    key: "playbooks", name: "修复知识库", primary: "规则ID",
    fields: ["故障指纹", "标题", "条件JSON", "动作JSON", "复检JSON", "允许自动", "自动次数上限", "成功次数", "失败次数", "有效期", "更新时间"],
  },
  {
    key: "approvals", name: "审批审计", primary: "审批ID",
    fields: ["命令ID", "故障ID", "动作", "状态", "请求人", "审批人", "原因", "过期时间", "审批时间", "创建时间"],
  },
  {
    key: "transfers", name: "临时传输", primary: "传输ID",
    fields: ["命令ID", "源主机", "目标主机", "状态", "本地包路径", "飞书文件Token", "SHA256", "清单JSON", "过期时间", "验证时间", "更新时间"],
  },
  {
    key: "collabTasks", name: "协作任务", primary: "协作任务ID",
    fields: ["任务编号", "项目ID", "项目编码", "项目名称", "标题", "说明", "状态", "优先级", "负责人类型", "负责人ID", "负责人", "标签JSON", "开始日期", "截止日期", "允许Codex自动执行", "版本", "同步状态", "Codex任务ID", "更新时间"],
  },
  {
    key: "collabComments", name: "任务评论", primary: "评论ID",
    fields: ["协作任务ID", "作者类型", "作者ID", "作者", "评论", "创建时间", "更新时间"],
  },
  {
    key: "collabChanges", name: "任务变更", primary: "变更ID",
    fields: ["协作任务ID", "来源", "类型", "本地版本", "远端版本", "状态", "详情JSON", "创建时间"],
  },
];

const PROJECT_ASSET_SCHEMA = {
  key: "projectAssets",
  name: "资产主表",
  primary: "资产ID",
  fields: [
    "项目ID", "资产类型", "资产名称", "版本", "SHA256", "校验通过", "工作流状态", "审核状态",
    "源表", "源资产编号", "迁移幂等键", "负责人", "正式原件路径", "源任务ID",
    "项目名称", "项目编码", "资产分类", "资产定义ID", "变体类型", "变体标签", "覆盖集数", "覆盖场次",
    "本地状态", "执行阶段", "生成进度", "执行Provider", "远端任务ID", "最后错误", "故障指纹", "最后心跳",
    "素材门禁", "QC状态", "生成提示词", "本地更新时间",
  ],
};

const SYNC_SCHEMAS = [...TABLE_SCHEMAS, PROJECT_ASSET_SCHEMA];

const RELATION_FIELDS = [
  { schemaKey: "episodes", name: "关联项目", targetKey: "projects", reverseName: "关联剧集" },
  { schemaKey: "tasks", name: "关联项目", targetKey: "projects", reverseName: "关联生产任务" },
  { schemaKey: "tasks", name: "关联剧集", targetKey: "episodes", reverseName: "关联Shot任务" },
  { schemaKey: "projectAssets", name: "关联项目", targetKey: "projects", reverseName: "关联资产" },
  { schemaKey: "projectAssets", name: "关联剧集", targetKey: "episodes", reverseName: "关联项目资产" },
  { schemaKey: "assetUsage", name: "关联项目", targetKey: "projects", reverseName: "关联资产使用" },
  { schemaKey: "assetUsage", name: "关联剧集", targetKey: "episodes", reverseName: "关联资产使用" },
  { schemaKey: "assetUsage", name: "关联资产", targetKey: "projectAssets", reverseName: "关联使用明细" },
  { schemaKey: "assets", name: "关联资产", targetKey: "projectAssets", reverseName: "关联主机副本" },
  { schemaKey: "commands", name: "关联项目", targetKey: "projects", reverseName: "关联控制命令" },
  { schemaKey: "incidents", name: "关联项目", targetKey: "projects", reverseName: "关联故障" },
  { schemaKey: "incidents", name: "关联生产任务", targetKey: "tasks", reverseName: "关联故障" },
  { schemaKey: "incidents", name: "关联资产", targetKey: "projectAssets", reverseName: "关联故障" },
  { schemaKey: "approvals", name: "关联命令", targetKey: "commands", reverseName: "关联审批" },
  { schemaKey: "approvals", name: "关联故障", targetKey: "incidents", reverseName: "关联审批" },
  { schemaKey: "transfers", name: "关联命令", targetKey: "commands", reverseName: "关联临时传输" },
  { schemaKey: "collabTasks", name: "关联项目", targetKey: "projects", reverseName: "关联协作任务" },
  { schemaKey: "collabComments", name: "关联协作任务", targetKey: "collabTasks", reverseName: "关联评论" },
  { schemaKey: "collabChanges", name: "关联协作任务", targetKey: "collabTasks", reverseName: "关联变更" },
];

const VIEW_SPECS = [
  { schemaKey: "projects", name: "项目驾驶舱", type: "grid", sort: [{ field: "最后同步", desc: true }] },
  {
    schemaKey: "episodes", name: "LLFLBD｜40集进度", type: "grid",
    filter: { logic: "and", conditions: [["项目编码", "==", "LLFLBD"]] },
    group: [{ field: "素材门禁", desc: false }], sort: [{ field: "集数", desc: false }],
  },
  {
    schemaKey: "projectAssets", name: "LLFLBD｜全部资产", type: "grid",
    filter: { logic: "and", conditions: [["项目编码", "==", "LLFLBD"]] },
    group: [{ field: "资产类型", desc: false }, { field: "工作流状态", desc: false }],
  },
  {
    schemaKey: "projectAssets", name: "LLFLBD｜待处理资产", type: "grid",
    filter: { logic: "and", conditions: [
      ["项目编码", "==", "LLFLBD"], ["工作流状态", "disjoint", ["已定稿", "已归档"]],
    ] },
    group: [{ field: "素材门禁", desc: false }, { field: "执行Provider", desc: false }],
  },
  {
    schemaKey: "projectAssets", name: "LLFLBD｜已定稿画廊", type: "gallery",
    filter: { logic: "and", conditions: [
      ["项目编码", "==", "LLFLBD"], ["工作流状态", "intersects", ["已定稿"]],
    ] },
  },
  {
    schemaKey: "assetUsage", name: "LLFLBD｜按集资产使用", type: "grid",
    filter: { logic: "and", conditions: [["项目编码", "==", "LLFLBD"]] },
    group: [{ field: "集数", desc: false }, { field: "场次", desc: false }],
  },
  {
    schemaKey: "tasks", name: "LLFLBD｜生产任务", type: "grid",
    filter: { logic: "and", conditions: [["项目编码", "==", "LLFLBD"]] },
    group: [{ field: "状态", desc: false }], sort: [{ field: "集数", desc: false }, { field: "Shot", desc: false }],
  },
  {
    schemaKey: "incidents", name: "LLFLBD｜故障与诊断", type: "grid",
    filter: { logic: "and", conditions: [["项目编码", "==", "LLFLBD"]] },
    group: [{ field: "已隔离", desc: true }, { field: "分类", desc: false }], sort: [{ field: "重复次数", desc: true }],
  },
  {
    schemaKey: "commands", name: "LLFLBD｜控制命令", type: "grid",
    filter: { logic: "and", conditions: [["项目编码", "==", "LLFLBD"]] },
    group: [{ field: "状态", desc: false }], sort: [{ field: "更新时间", desc: true }],
  },
];

function larkAvailable() {
  return spawnSync("lark-cli", ["--version"], { stdio: "ignore" }).status === 0;
}

function parseJsonOutput(output) {
  const trimmed = String(output ?? "").trim();
  if (!trimmed) return {};
  try { return JSON.parse(trimmed); } catch { /* fall back to NDJSON/log output */ }
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    try { return JSON.parse(line); } catch { /* keep looking */ }
  }
  return { raw: trimmed };
}

function runLark(args, { allowFailure = false } = {}) {
  const result = spawnSync("lark-cli", larkArgs([...args, "--format", "json"]), {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(result.stderr?.trim() || result.stdout?.trim() || `lark-cli 退出：${result.status}`);
  }
  return parseJsonOutput(result.stdout);
}

function waitSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

async function core(path, init) {
  const response = await fetch(`${CORE}${path}`, {
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init?.headers,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(payload.error ?? `HTTP ${response.status}`));
  return payload;
}

async function loadConfig() {
  try { return JSON.parse(await readFile(CONFIG_PATH, "utf8")); } catch { return { tables: {}, recordMaps: {}, digests: {} }; }
}

async function saveConfig(config) {
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

async function acquireProcessLock() {
  const lockPath = `${CONFIG_PATH}.lock`;
  await mkdir(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, command: COMMAND, startedAt: new Date().toISOString() })}\n`);
      return async () => {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = JSON.parse(await readFile(lockPath, "utf8").catch(() => "{}"));
      const pid = Number(existing.pid);
      let alive = false;
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      }
      if (alive) throw new Error(`飞书桥接已由 PID ${pid} 执行 ${existing.command ?? "unknown"}，本次 ${COMMAND} 不会重复启动`);
      await unlink(lockPath).catch(() => {});
    }
  }
  throw new Error("无法获取飞书桥接进程锁");
}

function nested(value, paths) {
  for (const path of paths) {
    let current = value;
    for (const key of path.split(".")) current = current?.[key];
    if (current != null) return current;
  }
  return null;
}

function listItems(value) {
  const items = nested(value, ["items", "records", "tables", "fields", "views", "data.items", "data.records", "data.tables", "data.fields", "data.views", "table.items"]);
  return Array.isArray(items) ? items : [];
}

function recordFields(record) {
  return record?.fields ?? record?.record?.fields ?? record?.data?.fields ?? {};
}

function plain(value) {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(plain).join("");
  if (typeof value === "object") return String(value.text ?? value.name ?? value.value ?? value.link ?? JSON.stringify(value));
  return String(value);
}

function tokenFromCreatedBase(value) {
  return nested(value, ["base.base_token", "base.app_token", "base.token", "data.base.base_token", "data.base.app_token", "base_token", "app_token"]);
}

function tableId(value) {
  return nested(value, ["table.id", "table.table_id", "data.table.id", "data.table.table_id", "id", "table_id"]);
}

function fileToken(value) {
  return nested(value, ["file_token", "file.file_token", "data.file_token", "data.file.file_token", "token"]);
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function ensureViews(config, baseToken) {
  config.views ??= {};
  for (const spec of VIEW_SPECS) {
    const table = config.tables?.[spec.schemaKey];
    if (!table) continue;
    const listed = runLark([
      "base", "+view-list", "--base-token", baseToken, "--table-id", table,
      "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const existing = listItems(listed).find((view) => String(view.name ?? view.view_name ?? "") === spec.name);
    let id = existing?.id ?? existing?.view_id ?? null;
    if (!id) {
      const created = runLark([
        "base", "+view-create", "--base-token", baseToken, "--table-id", table,
        "--json", JSON.stringify({ name: spec.name, type: spec.type }), "--as", BASE_IDENTITY,
      ]);
      const view = listItems(created)[0];
      id = view?.id ?? view?.view_id ?? null;
    }
    if (!id) throw new Error(`飞书视图 ${spec.name} 创建后没有返回 view_id`);
    config.views[`${spec.schemaKey}:${spec.name}`] = String(id);
    if (spec.filter) runLark([
      "base", "+view-set-filter", "--base-token", baseToken, "--table-id", table,
      "--view-id", String(id), "--json", JSON.stringify(spec.filter), "--as", BASE_IDENTITY,
    ]);
    if (spec.group) runLark([
      "base", "+view-set-group", "--base-token", baseToken, "--table-id", table,
      "--view-id", String(id), "--json", JSON.stringify({ group_config: spec.group }), "--as", BASE_IDENTITY,
    ]);
    if (spec.sort) runLark([
      "base", "+view-set-sort", "--base-token", baseToken, "--table-id", table,
      "--view-id", String(id), "--json", JSON.stringify({ sort_config: spec.sort }), "--as", BASE_IDENTITY,
    ]);
  }
}

async function provision() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli；请先安装并运行 lark-cli config init --new");
  const config = await loadConfig();
  const createFreshEnterpriseBase = process.env.DRAMAFLOW_LARK_NEW_BASE === "1";
  const requestedBaseToken = process.env.DRAMAFLOW_LARK_BASE_TOKEN ?? null;
  if (createFreshEnterpriseBase && process.env.DRAMAFLOW_LARK_CONFIRM_NEW_BASE !== "1") {
    throw new Error("创建新 Base 会使当前环境退为只读备份；请在核对租户后同时设置 DRAMAFLOW_LARK_CONFIRM_NEW_BASE=1");
  }
  if (requestedBaseToken && config.baseToken && requestedBaseToken !== config.baseToken
      && process.env.DRAMAFLOW_LARK_REBIND_CONFIRM !== "1") {
    throw new Error("请求的 Base 与当前企业绑定不同；请先核对 Base 名称/租户，确认后设置 DRAMAFLOW_LARK_REBIND_CONFIRM=1");
  }
  const rebindExistingBase = Boolean(
    requestedBaseToken && config.baseToken && requestedBaseToken !== config.baseToken,
  );
  if (rebindExistingBase) {
    config.previousEnvironments ??= [];
    config.previousEnvironments = config.previousEnvironments.filter((item) => item.baseToken !== requestedBaseToken);
    if (!config.previousEnvironments.some((item) => item.baseToken === config.baseToken)) {
      config.previousEnvironments.push({
        baseToken: config.baseToken,
        tables: config.tables ?? {},
        retiredAt: new Date().toISOString(),
        mode: "readonly-backup",
      });
    }
    // Record IDs and digests are scoped to one Base. Carrying them across a
    // rebind can update an unrelated record or make a missing row look synced.
    config.tables = {};
    config.recordMaps = {};
    config.digests = {};
    config.fieldValidated = {};
    config.fieldTypes = {};
    config.views = {};
  }
  if (createFreshEnterpriseBase && config.baseToken) {
    config.previousEnvironments ??= [];
    config.previousEnvironments.push({
      baseToken: config.baseToken,
      tables: config.tables ?? {},
      retiredAt: new Date().toISOString(),
      mode: "readonly-backup",
    });
    config.tables = {};
    config.recordMaps = {};
    config.digests = {};
    config.fieldValidated = {};
    config.fieldTypes = {};
    config.views = {};
  }
  let baseToken = requestedBaseToken ?? (createFreshEnterpriseBase ? null : config.baseToken);
  let baseUrl = null;
  if (!baseToken) {
    const created = runLark(["base", "+base-create", "--name", process.env.DRAMAFLOW_LARK_BASE_NAME ?? "DramaFlow 企业协作中枢", "--time-zone", "Asia/Shanghai", "--as", BASE_IDENTITY]);
    baseToken = tokenFromCreatedBase(created);
    baseUrl = nested(created, ["base.url", "data.base.url", "url"]);
    if (!baseToken) throw new Error("飞书 Base 已请求创建，但返回中没有可识别的 Base token");
  }
  const tablesResult = runLark(["base", "+table-list", "--base-token", baseToken, "--offset", "0", "--limit", "100", "--as", BASE_IDENTITY]);
  const existing = new Map(listItems(tablesResult).map((table) => [String(table.name ?? table.table_name), String(table.id ?? table.table_id)]));
  config.tables ??= {};
  config.recordMaps ??= {};
  config.digests ??= {};
  config.fieldValidated ??= {};
  for (const schema of SYNC_SCHEMAS) {
    let id = existing.get(schema.name);
    if (!id) {
      const fields = [
        { type: "text", name: schema.primary },
        ...schema.fields.map((name) => ({ type: "text", name })),
      ];
      const created = runLark([
        "base", "+table-create", "--base-token", baseToken, "--name", schema.name,
        "--fields", JSON.stringify(fields), "--as", BASE_IDENTITY,
      ]);
      id = String(tableId(created) ?? "");
      if (!id) throw new Error(`数据表 ${schema.name} 创建后没有返回 table_id`);
    }
    config.tables[schema.key] = id;
    const fieldResult = runLark([
      "base", "+field-list", "--base-token", baseToken, "--table-id", id,
      "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const fieldNames = new Set(listItems(fieldResult).map((field) => String(field.name ?? field.field_name ?? "")));
    for (const name of [schema.primary, ...schema.fields]) {
      if (fieldNames.has(name)) continue;
      runLark([
        "base", "+field-create", "--base-token", baseToken, "--table-id", id,
        "--json", JSON.stringify({ type: "text", name }), "--as", BASE_IDENTITY,
      ]);
      config.fieldValidated[schema.key] = false;
    }
    await saveConfig({ ...config, baseToken });
  }
  for (const relation of RELATION_FIELDS) {
    const sourceTable = config.tables[relation.schemaKey];
    const targetTable = config.tables[relation.targetKey];
    if (!sourceTable || !targetTable) continue;
    const fieldResult = runLark([
      "base", "+field-list", "--base-token", baseToken, "--table-id", sourceTable,
      "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const fieldNames = new Set(listItems(fieldResult).map((field) => String(field.name ?? field.field_name ?? "")));
    if (fieldNames.has(relation.name)) continue;
    runLark([
      "base", "+field-create", "--base-token", baseToken, "--table-id", sourceTable,
      "--json", JSON.stringify({
        type: "link", name: relation.name, link_table: targetTable, bidirectional: true,
        bidirectional_link_field_name: relation.reverseName,
      }),
      "--as", BASE_IDENTITY,
    ]);
  }
  await ensureViews(config, baseToken);
  config.baseToken = baseToken;
  await saveConfig(config);
  const settingsPatch = {
    enabled: true,
    hostId: HOST_ID,
    hostRole: HOST_ROLE,
    baseToken,
  };
  if (process.env.DRAMAFLOW_LARK_OWNER_OPEN_ID !== undefined) settingsPatch.ownerOpenId = process.env.DRAMAFLOW_LARK_OWNER_OPEN_ID;
  if (process.env.DRAMAFLOW_LARK_CHAT_ID !== undefined) settingsPatch.chatId = process.env.DRAMAFLOW_LARK_CHAT_ID;
  if (process.env.DRAMAFLOW_LARK_DRIVE_FOLDER_TOKEN !== undefined) settingsPatch.driveFolderToken = process.env.DRAMAFLOW_LARK_DRIVE_FOLDER_TOKEN;
  await core("/api/control/settings", {
    method: "PATCH",
    body: JSON.stringify(settingsPatch),
  });
  return { baseToken, baseUrl, tables: config.tables, configPath: CONFIG_PATH, larkProfile: LARK_PROFILE || null, previousEnvironmentCount: config.previousEnvironments?.length ?? 0 };
}

async function existingRecordState(config, schema) {
  const map = {};
  const digests = {};
  for (const record of allBaseRecords(config, config.tables[schema.key])) {
    const key = plain(recordFields(record)[schema.primary]);
    const id = record.id ?? record.record_id;
    if (key && id) {
      map[key] = String(id);
      digests[key] = digest(recordFields(record));
    }
  }
  return { map, digests };
}

function allBaseRecords(config, table, maximum = 10_000) {
  const records = [];
  for (let offset = 0; offset < maximum; offset += 200) {
    const result = runLark([
      "base", "+record-list", "--base-token", config.baseToken, "--table-id", table,
      "--offset", String(offset), "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const page = normalizeLarkRecordList(result) ?? listItems(result);
    records.push(...page);
    if (page.length < 200) break;
  }
  return records;
}

async function upsertRows(config, schemaKey, rows) {
  const schema = SYNC_SCHEMAS.find((item) => item.key === schemaKey);
  if (!schema || !config.tables?.[schemaKey]) return;
  config.fieldValidated ??= {};
  config.fieldTypes ??= {};
  if (!config.fieldValidated[schemaKey]) {
    const fieldResult = runLark([
      "base", "+field-list", "--base-token", config.baseToken, "--table-id", config.tables[schemaKey],
      "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const fields = listItems(fieldResult);
    const fieldNames = new Set(fields.map((field) => String(field.name ?? field.field_name ?? "")));
    const missing = [schema.primary, ...schema.fields].filter((name) => !fieldNames.has(name));
    if (missing.length) throw new Error(`飞书数据表 ${schema.name} 缺少字段：${missing.join("、")}`);
    config.fieldTypes[schemaKey] = Object.fromEntries(fields.map((field) => [
      String(field.name ?? field.field_name ?? ""), String(field.type ?? "text"),
    ]));
    config.fieldValidated[schemaKey] = true;
  }
  const rowKeys = rows.map(({ key }) => String(key));
  const missingRecordMap = rowKeys.some((key) => !config.recordMaps[schemaKey]?.[key]);
  if (!config.recordMaps[schemaKey] || !config.digests[schemaKey] || missingRecordMap) {
    const existing = await existingRecordState(config, schema);
    if (process.env.DRAMAFLOW_LARK_DEBUG === "1") {
      process.stderr.write(`[lark-sync] ${schemaKey}: rows=${rowKeys.length} existing=${Object.keys(existing.map).length} missingMap=${missingRecordMap}\n`);
    }
    config.recordMaps[schemaKey] = { ...existing.map, ...(config.recordMaps[schemaKey] ?? {}) };
    config.digests[schemaKey] = { ...existing.digests, ...(config.digests[schemaKey] ?? {}) };
  }
  const fieldTypes = config.fieldTypes[schemaKey] ?? {};
  const batchFields = (fields) => Object.fromEntries(Object.entries(fields).map(([name, value]) => [
    name,
    fieldTypes[name] === "select" && typeof value === "string" ? [value] : value,
  ]));
  const changedRows = rows.filter(({ key, fields }) => config.digests[schemaKey][key] !== digest(fields));
  const chunks = [];
  for (let index = 0; index < changedRows.length; index += 100) chunks.push(changedRows.slice(index, index + 100));
  for (const chunk of chunks) {
    const creates = chunk.filter(({ key }) => !config.recordMaps[schemaKey][key]);
    const updates = chunk.filter(({ key }) => config.recordMaps[schemaKey][key]);
    if (creates.length) {
      let result;
      let submittedCreates = creates;
      try {
        result = runLark([
          "base", "+record-batch-create", "--base-token", config.baseToken,
          "--table-id", config.tables[schemaKey],
          "--json", JSON.stringify({ create_records: creates.map(({ fields }) => batchFields(fields)) }),
          "--as", BASE_IDENTITY,
        ]);
      } catch (error) {
        if (!/network|timeout|timed out/i.test(String(error?.message ?? error))) throw error;
        waitSync(1500);
        const remoteByKey = new Map(allBaseRecords(config, config.tables[schemaKey]).map((record) => [
          plain(recordFields(record)[schema.primary]), record,
        ]));
        const missing = creates.filter(({ fields }) => !remoteByKey.has(String(fields[schema.primary])));
        if (missing.length) {
          submittedCreates = missing;
          result = runLark([
            "base", "+record-batch-create", "--base-token", config.baseToken,
            "--table-id", config.tables[schemaKey],
            "--json", JSON.stringify({ create_records: missing.map(({ fields }) => batchFields(fields)) }),
            "--as", BASE_IDENTITY,
          ]);
          const createdRecords = listItems(result);
          missing.forEach(({ key }, index) => {
            const id = createdRecords[index]?.id ?? createdRecords[index]?.record_id;
            if (id) config.recordMaps[schemaKey][key] = String(id);
          });
        }
        if (!missing.length) result = null;
        for (const { key, fields } of creates) {
          const remote = remoteByKey.get(String(fields[schema.primary]));
          const id = remote?.id ?? remote?.record_id;
          if (id) config.recordMaps[schemaKey][key] = String(id);
        }
      }
      if (result) {
        const createdRecords = listItems(result);
        submittedCreates.forEach(({ key }, index) => {
          if (config.recordMaps[schemaKey][key]) return;
          const id = createdRecords[index]?.id ?? createdRecords[index]?.record_id;
          if (id) config.recordMaps[schemaKey][key] = String(id);
        });
      }
      const unresolved = creates.filter(({ key }) => !config.recordMaps[schemaKey][key]);
      if (unresolved.length) {
        let remoteByKey = new Map();
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          waitSync(attempt * 500);
          remoteByKey = new Map(allBaseRecords(config, config.tables[schemaKey]).map((record) => [
            plain(recordFields(record)[schema.primary]), record,
          ]));
          if (unresolved.every(({ fields }) => remoteByKey.has(String(fields[schema.primary])))) break;
        }
        for (const { key, fields } of unresolved) {
          const remote = remoteByKey.get(String(fields[schema.primary]));
          const id = remote?.id ?? remote?.record_id;
          if (!id) throw new Error(`飞书批量创建 ${schema.name} 后无法确认记录：${fields[schema.primary]}`);
          config.recordMaps[schemaKey][key] = String(id);
        }
      }
    }
    if (updates.length) {
      runLark([
        "base", "+record-batch-update", "--base-token", config.baseToken,
        "--table-id", config.tables[schemaKey],
        "--json", JSON.stringify({ update_records: Object.fromEntries(updates.map(({ key, fields }) => [
          config.recordMaps[schemaKey][key], batchFields(fields),
        ])) }),
        "--as", BASE_IDENTITY,
      ]);
    }
    for (const { key, fields } of chunk) config.digests[schemaKey][key] = digest(fields);
    await saveConfig(config);
  }
  // Persist after each table so a transient local/API failure does not force a
  // full historical rewrite on the next sync.
  await saveConfig(config);
}

function linkedRecord(config, schemaKey, key) {
  const id = key ? config.recordMaps?.[schemaKey]?.[key] : null;
  return id ? [{ id }] : null;
}

function linkedRecords(config, schemaKey, keys) {
  const ids = [...new Set(keys.map((key) => config.recordMaps?.[schemaKey]?.[key]).filter(Boolean))];
  return ids.length ? ids.map((id) => ({ id })) : null;
}

function fallbackProjectCode(project) {
  const words = String(project.name ?? "").match(/[A-Za-z0-9]+/g) ?? [];
  const initials = words.map((word) => word[0]).join("").toUpperCase();
  return initials.length >= 2 ? initials.slice(0, 12) : `DF-${String(project.id).slice(0, 8).toUpperCase()}`;
}

async function projectMetadata(project) {
  const readmePath = join(project.rootPath, "README.md");
  const readme = await readFile(readmePath, "utf8").catch(() => "");
  const code = readme.match(/项目代号[^\n`]*`([^`]+)`/)?.[1]?.trim() || fallbackProjectCode(project);
  const chineseName = readme.match(/中文项目名[^\n《]*《([^》]+)》/)?.[1]?.trim() || "";
  const shortName = readme.match(/精品短名[^\n*]*\*\*([^*]+)\*\*/)?.[1]?.trim() || "";
  const sourceNames = await readdir(join(project.rootPath, ".dramaflow", "writing", "sources")).catch(() => []);
  const materialManifestPath = join(project.rootPath, ".dramaflow", "material_manifest.json");
  const materialManifest = await readFile(materialManifestPath, "utf8").then(JSON.parse).catch(() => null);
  const scriptedEpisodes = new Set(sourceNames.flatMap((name) => {
    const matched = name.match(/EP(\d{3})/i);
    return matched ? [Number(matched[1])] : [];
  }));
  const overseas = code === "LLFLBD" || (/^[\x00-\x7F]+$/.test(project.name) && /[A-Za-z]/.test(project.name));
  return {
    code,
    chineseName,
    shortName,
    aliases: [...new Set([project.name, chineseName, shortName, code].filter(Boolean))],
    overseas,
    projectType: overseas ? "海外竖屏短剧" : "中文短剧",
    productionLanguage: overseas ? "中文开发稿；英文制作稿待审批" : "中文",
    targetMarket: overseas ? "英语市场" : "中国大陆",
    scriptStatus: /中文开发稿：EP01[—-]40完成/.test(readme)
      ? "中文EP01–40完成；英文/双语待人工授权"
      : scriptedEpisodes.size ? `已登记${scriptedEpisodes.size}集源稿` : "待登记",
    scriptedEpisodes,
    materialManifestPath: materialManifest ? materialManifestPath : "",
    materialSummary: materialManifest?.summary ?? null,
  };
}

function assetStatusCounts(variants) {
  const active = variants.filter((item) => item.status !== "archived");
  return {
    total: active.length,
    ready: active.filter((item) => item.status === "ready").length,
    generating: active.filter((item) => item.status === "generating").length,
    failed: active.filter((item) => item.status === "validation_failed").length,
    pending: active.filter((item) => !["ready", "generating", "validation_failed"].includes(item.status)).length,
    onDisk: active.filter((item) => item.imagePath && existsSync(item.imagePath)).length,
  };
}

async function syncProjectsAndEpisodes(config, dashboard) {
  const synchronizedAt = new Date().toISOString();
  const metadataEntries = await Promise.all((dashboard.projects ?? []).map(async (project) => [
    project.id, await projectMetadata(project),
  ]));
  const metadataByProject = new Map(metadataEntries);
  const projectById = new Map((dashboard.projects ?? []).map((project) => [project.id, project]));
  const episodeById = new Map((dashboard.episodes ?? []).map((episode) => [episode.id, episode]));
  const episodeByProjectNumber = new Map((dashboard.episodes ?? []).map((episode) => [`${episode.projectId}:${episode.number}`, episode]));
  const variantsByProject = new Map();
  for (const variant of dashboard.projectAssetVariants ?? []) {
    const list = variantsByProject.get(variant.projectId) ?? [];
    list.push(variant);
    variantsByProject.set(variant.projectId, list);
  }
  const definitionsByProject = new Map();
  for (const definition of dashboard.projectAssetDefinitions ?? []) {
    const list = definitionsByProject.get(definition.projectId) ?? [];
    list.push(definition);
    definitionsByProject.set(definition.projectId, list);
  }
  const tasksByProject = new Map();
  const tasksByEpisode = new Map();
  for (const task of dashboard.tasks ?? []) {
    const projectTasks = tasksByProject.get(task.projectId) ?? [];
    projectTasks.push(task);
    tasksByProject.set(task.projectId, projectTasks);
    const episodeTasks = tasksByEpisode.get(task.episodeId) ?? [];
    episodeTasks.push(task);
    tasksByEpisode.set(task.episodeId, episodeTasks);
  }
  await upsertRows(config, "projects", (dashboard.projects ?? []).map((project) => {
    const metadata = metadataByProject.get(project.id);
    const variants = variantsByProject.get(project.id) ?? [];
    const counts = assetStatusCounts(variants);
    const tasks = tasksByProject.get(project.id) ?? [];
    const episodes = (dashboard.episodes ?? []).filter((episode) => episode.projectId === project.id);
    const engineState = counts.failed > 0 ? "BLOCKED_ASSET_QC"
      : counts.generating > 0 ? "ASSET_PRODUCTION"
        : tasks.some((task) => ["submitting", "generating", "downloading"].includes(task.status)) ? "VIDEO_PRODUCTION"
          : "READY";
    return {
      key: project.id,
      fields: {
        项目ID: project.id, 项目编码: metadata.code, 项目名称: project.name, 中文名称: metadata.chineseName,
        项目类型: metadata.projectType, 制作语言: metadata.productionLanguage, 目标市场: metadata.targetMarket,
        集数: String(episodes.length), 视觉风格: project.visualStyle, 本地根目录: project.rootPath,
        剧本状态: metadata.scriptStatus,
        资产定义数: String((definitionsByProject.get(project.id) ?? []).filter((item) => item.status !== "archived").length),
        资产变体数: String(counts.total), 已定稿资产: String(counts.ready), 生成中资产: String(counts.generating),
        需返工资产: String(counts.failed), 待制作资产: String(counts.pending), 已落盘资产: String(counts.onDisk),
        孤儿输出: String(metadata.materialSummary?.orphanOutputs ?? 0),
        语义冲突: String(metadata.materialSummary?.semanticCollisions ?? 0),
        素材门禁: metadata.materialSummary?.hardBlocked ? "BLOCKED" : metadata.materialSummary ? "PASSED" : "未生成素材清单",
        素材清单路径: metadata.materialManifestPath,
        任务总数: String(tasks.length), 进行中任务: String(tasks.filter((task) => ["submitting", "generating", "downloading"].includes(task.status)).length),
        阻断任务: String(tasks.filter((task) => ["failed", "blocked", "unknown_submission"].includes(task.status)).length),
        片场引擎状态: engineState, 操作入口: "下单/暂停→控制命令；资产审核→资产主表；异常→故障中心；人工决策→审批审计",
        最后同步: synchronizedAt,
      },
    };
  }));

  const variantById = new Map((dashboard.projectAssetVariants ?? []).map((variant) => [variant.id, variant]));
  const episodeVariantIds = new Map();
  for (const occurrence of dashboard.projectAssetOccurrences ?? []) {
    const key = `${occurrence.projectId}:${occurrence.episodeNumber}`;
    const ids = episodeVariantIds.get(key) ?? new Set();
    ids.add(occurrence.variantId);
    episodeVariantIds.set(key, ids);
  }
  await upsertRows(config, "episodes", (dashboard.episodes ?? []).map((episode) => {
    const project = projectById.get(episode.projectId);
    const metadata = metadataByProject.get(episode.projectId);
    const variantIds = [...(episodeVariantIds.get(`${episode.projectId}:${episode.number}`) ?? [])];
    const variants = variantIds.map((id) => variantById.get(id)).filter((item) => item && item.status !== "archived");
    const counts = assetStatusCounts(variants);
    const tasks = tasksByEpisode.get(episode.id) ?? [];
    const localDir = join(project.rootPath, `EP${String(episode.number).padStart(3, "0")}`);
    const missingDirectory = !existsSync(localDir);
    const gateReasons = [];
    if (missingDirectory) gateReasons.push("剧集目录缺失");
    if (counts.failed) gateReasons.push(`需返工${counts.failed}`);
    if (counts.generating) gateReasons.push(`生成中${counts.generating}`);
    if (counts.pending) gateReasons.push(`待制作${counts.pending}`);
    const projectLink = linkedRecord(config, "projects", episode.projectId);
    return {
      key: episode.id,
      fields: {
        剧集ID: episode.id, 项目ID: episode.projectId, 项目编码: metadata.code, 项目名称: project.name,
        集数: `EP${String(episode.number).padStart(3, "0")}`, 集标题: episode.title ?? `第${episode.number}集`,
        剧本状态: metadata.scriptedEpisodes.has(episode.number) ? "已登记片场源稿" : "未检测到片场源稿",
        资产需求数: String(counts.total), 已定稿资产: String(counts.ready), 生成中资产: String(counts.generating),
        需返工资产: String(counts.failed), 待制作资产: String(counts.pending), 本地资产文件数: String(counts.onDisk),
        Shot任务数: String(tasks.length),
        任务状态: tasks.length ? "已进入片场任务状态机" : "尚未进入视频生成队列",
        素材门禁: gateReasons.length ? `BLOCKED：${gateReasons.join("；")}` : "PASSED",
        本地目录: missingDirectory ? `缺失：${localDir}` : localDir, 最后同步: synchronizedAt,
        ...(projectLink ? { 关联项目: projectLink } : {}),
      },
    };
  }));
  return { metadataByProject, projectById, episodeById, episodeByProjectNumber, variantById };
}

function projectAssetType(definition, variant) {
  if (["character_individual", "character_ensemble", "crowd"].includes(definition.kind)) {
    return variant.variantType === "look" ? "服装图" : "人设图";
  }
  if (definition.kind === "scene") return "场景图";
  if (definition.kind === "prop") return "道具图";
  return "其他";
}

function projectAssetWorkflowStatus(status) {
  if (status === "ready") return "已定稿";
  if (status === "generating") return "生成中";
  if (status === "validation_failed") return "需返工";
  if (status === "archived") return "已归档";
  return "待制作";
}

function projectAssetReviewStatus(status) {
  if (status === "ready") return "通过";
  if (status === "validation_failed") return "驳回";
  return "待预检";
}

function normalizedFailure(message) {
  return String(message ?? "").trim().toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<uuid>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ");
}

function failureFingerprint(provider, message) {
  if (!message) return "";
  return createHash("sha256").update(`${provider ?? "unknown"}|${normalizedFailure(message)}`).digest("hex").slice(0, 24);
}

function projectAssetFields({ config, context, project, definition, variant, occurrences, slot, blockedReference }) {
  const episodes = [...new Set(occurrences.map((item) => Number(item.episodeNumber)))]
    .filter(Number.isFinite).sort((left, right) => left - right);
  const scenes = [...new Set(occurrences.map((item) => String(item.sceneKey ?? "")).filter(Boolean))];
  const projectLink = linkedRecord(config, "projects", variant.projectId);
  const episodeLinks = linkedRecords(config, "episodes", occurrences.map((item) =>
    context.episodeByProjectNumber.get(`${variant.projectId}:${item.episodeNumber}`)?.id,
  ).filter(Boolean));
  const effectiveWorkflowStatus = blockedReference ? "阻断" : projectAssetWorkflowStatus(variant.status);
  const effectiveReviewStatus = blockedReference ? "阻断" : projectAssetReviewStatus(variant.status);
  const hasVerifiedFile = variant.status === "ready" && Boolean(variant.checksum)
    && Boolean(variant.imagePath) && existsSync(variant.imagePath);
  const gate = blockedReference ? "BLOCKED_REFERENCE_CONTENT_MISMATCH"
    : variant.status === "validation_failed" ? "BLOCKED_ASSET_QC"
      : variant.status === "generating" ? "WAITING_GENERATION"
        : hasVerifiedFile ? "PASSED" : variant.status === "archived" ? "ARCHIVED" : "WAITING_ASSET";
  return {
    资产ID: "dramaflow:" + variant.id,
    项目ID: variant.projectId,
    资产类型: projectAssetType(definition, variant),
    资产名称: variant.label ? definition.canonicalName + " · " + variant.label : definition.canonicalName,
    版本: 1,
    SHA256: variant.checksum ?? "",
    校验通过: hasVerifiedFile && !blockedReference,
    工作流状态: effectiveWorkflowStatus,
    审核状态: effectiveReviewStatus,
    源表: "DramaFlow 项目资产",
    源资产编号: variant.variantCode,
    迁移幂等键: "dramaflow:" + variant.id,
    负责人: "",
    正式原件路径: variant.imagePath ?? "",
    源任务ID: variant.sourceSlotId ?? "",
    项目名称: project?.name ?? variant.projectId,
    项目编码: context.metadataByProject.get(variant.projectId)?.code ?? "",
    资产分类: definition.kind,
    资产定义ID: definition.id,
    变体类型: variant.variantType,
    变体标签: variant.label ?? "",
    覆盖集数: episodes.map((episode) => "EP" + String(episode).padStart(2, "0")).join("、"),
    覆盖场次: scenes.join("、"),
    本地状态: variant.status,
    执行阶段: slot?.state ?? variant.status,
    生成进度: slot ? `${Math.max(0, Math.min(100, Number(slot.generationProgress ?? 0)))}%` : "",
    执行Provider: slot?.generationProvider ?? "",
    远端任务ID: slot?.providerTaskId ?? "",
    最后错误: blockedReference ? "继承参考图与其他不同实体共享相同SHA-256，禁止进入正式资产" : slot?.generationError ?? "",
    故障指纹: blockedReference ? "reference-content-mismatch" : failureFingerprint(slot?.generationProvider, slot?.generationError),
    最后心跳: slot?.updatedAt ?? variant.updatedAt ?? "",
    素材门禁: gate,
    QC状态: blockedReference ? "FAIL" : variant.status === "ready" ? "PASS" : variant.status === "validation_failed" ? "FAIL" : "UNKNOWN",
    生成提示词: variant.generationPrompt ?? "",
    本地更新时间: variant.updatedAt ?? "",
    ...(projectLink ? { 关联项目: projectLink } : {}),
    ...(episodeLinks ? { 关联剧集: episodeLinks } : {}),
  };
}

async function syncProjectAssetMaster(config, dashboard, context) {
  if (!config.tables?.projectAssets) throw new Error("企业飞书未绑定资产主表；请先执行 lark:enterprise:init");
  const projects = new Map((dashboard.projects ?? []).map((item) => [item.id, item]));
  const definitions = new Map((dashboard.projectAssetDefinitions ?? []).map((item) => [item.id, item]));
  const occurrences = new Map();
  for (const item of dashboard.projectAssetOccurrences ?? []) {
    const list = occurrences.get(item.variantId) ?? [];
    list.push(item);
    occurrences.set(item.variantId, list);
  }
  const slotsById = new Map((dashboard.storyboardAssetSlots ?? []).map((item) => [item.id, item]));
  const slotsByVariant = new Map();
  for (const slot of dashboard.storyboardAssetSlots ?? []) {
    if (slot.projectAssetVariantId) slotsByVariant.set(slot.projectAssetVariantId, slot);
    if (slot.boundProjectAssetVariantId) slotsByVariant.set(slot.boundProjectAssetVariantId, slot);
  }
  const checksumOwners = new Map();
  for (const variant of dashboard.projectAssetVariants ?? []) {
    if (!variant.checksum) continue;
    const definition = definitions.get(variant.assetId);
    if (!definition) continue;
    const owners = checksumOwners.get(variant.checksum) ?? new Set();
    owners.add(definition.canonicalName);
    checksumOwners.set(variant.checksum, owners);
  }
  const activeRows = [];
  const archivedRows = [];
  for (const variant of dashboard.projectAssetVariants ?? []) {
    const definition = definitions.get(variant.assetId);
    if (!definition) continue;
    const slot = slotsById.get(variant.sourceSlotId) ?? slotsByVariant.get(variant.id) ?? null;
    const blockedReference = Boolean(
      variant.checksum && checksumOwners.get(variant.checksum)?.size > 1
      && (slot?.state === "inherited" || /_reference\.[a-z0-9]+$/i.test(variant.imagePath ?? "")),
    );
    const row = {
      key: "dramaflow:" + variant.id,
      fields: projectAssetFields({
        config,
        context,
        project: projects.get(variant.projectId),
        definition,
        variant,
        occurrences: occurrences.get(variant.id) ?? [],
        slot,
        blockedReference,
      }),
    };
    if (variant.status === "archived" || definition.status === "archived") archivedRows.push(row);
    else activeRows.push(row);
  }
  await upsertRows(config, PROJECT_ASSET_SCHEMA.key, activeRows);
  await upsertRows(config, PROJECT_ASSET_SCHEMA.key, archivedRows);
}

async function syncAssetUsage(config, dashboard, context) {
  if (!config.tables?.assetUsage) throw new Error("企业飞书未绑定资产使用明细表；请先执行 lark:enterprise:init");
  const definitions = new Map((dashboard.projectAssetDefinitions ?? []).map((item) => [item.id, item]));
  const variants = new Map((dashboard.projectAssetVariants ?? []).map((item) => [item.id, item]));
  const synchronizedAt = new Date().toISOString();
  await upsertRows(config, "assetUsage", (dashboard.projectAssetOccurrences ?? []).flatMap((occurrence) => {
    const variant = variants.get(occurrence.variantId);
    const definition = variant ? definitions.get(variant.assetId) : null;
    const project = context.projectById.get(occurrence.projectId);
    const metadata = context.metadataByProject.get(occurrence.projectId);
    const episode = context.episodeByProjectNumber.get(`${occurrence.projectId}:${occurrence.episodeNumber}`);
    if (!variant || !definition || !episode) return [];
    const projectLink = linkedRecord(config, "projects", occurrence.projectId);
    const episodeLink = linkedRecord(config, "episodes", episode.id);
    const assetLink = linkedRecord(config, "projectAssets", `dramaflow:${variant.id}`);
    return [{
      key: occurrence.id,
      fields: {
        使用ID: occurrence.id, 项目ID: occurrence.projectId, 项目编码: metadata?.code ?? "", 项目名称: project?.name ?? occurrence.projectId,
        剧集ID: episode.id, 集数: `EP${String(occurrence.episodeNumber).padStart(3, "0")}`, 集标题: episode.title ?? `第${occurrence.episodeNumber}集`,
        资产ID: `dramaflow:${variant.id}`, 资产定义ID: definition.id,
        资产名称: variant.label ? `${definition.canonicalName} · ${variant.label}` : definition.canonicalName,
        资产分类: definition.kind, 变体ID: variant.id, 变体编码: variant.variantCode, 变体类型: variant.variantType,
        场次: occurrence.sceneKey ?? "", 证据: occurrence.evidence ?? "", 叙事阶段: occurrence.narrativePhase ?? "",
        连续性状态: occurrence.continuityState ?? "", 资产状态: variant.status, 本地路径: variant.imagePath ?? "",
        最后同步: synchronizedAt,
        ...(projectLink ? { 关联项目: projectLink } : {}),
        ...(episodeLink ? { 关联剧集: episodeLink } : {}),
        ...(assetLink ? { 关联资产: assetLink } : {}),
      },
    }];
  }));
}

function j(value) { return JSON.stringify(value ?? null); }
function b(value) { return value ? "是" : "否"; }

const COLLAB_STATUSES = new Set(["backlog", "todo", "in_progress", "in_review", "blocked", "done", "canceled"]);
const COLLAB_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);
function parseJsonList(value) {
  try { const parsed = JSON.parse(value || "[]"); return Array.isArray(parsed) ? parsed.map(String) : []; }
  catch { return []; }
}

function collaborationFields(item, config, context) {
  const project = context.projectById.get(item.projectId);
  const metadata = context.metadataByProject.get(item.projectId);
  const projectLink = linkedRecord(config, "projects", item.projectId);
  return {
    协作任务ID: item.id, 任务编号: item.identifier, 项目ID: item.projectId,
    项目编码: metadata?.code ?? "", 项目名称: project?.name ?? item.projectId, 标题: item.title,
    说明: item.description, 状态: item.status, 优先级: item.priority, 负责人类型: item.assigneeType ?? "",
    负责人ID: item.assigneeId ?? "", 负责人: item.assigneeName ?? "", 标签JSON: j(item.labels),
    开始日期: item.startDate ?? "", 截止日期: item.dueDate ?? "", 允许Codex自动执行: b(item.autoExecute),
    版本: String(item.version), 同步状态: item.syncState, Codex任务ID: item.codexThreadId ?? "", 更新时间: item.updatedAt,
    ...(projectLink ? { 关联项目: projectLink } : {}),
  };
}

function collaborationCommentFields(item, config) {
  const taskLink = linkedRecord(config, "collabTasks", item.workItemId);
  return {
    评论ID: item.id, 协作任务ID: item.workItemId, 作者类型: item.authorType, 作者ID: item.authorId ?? "",
    作者: item.authorName, 评论: item.body, 创建时间: item.createdAt, 更新时间: item.updatedAt,
    ...(taskLink ? { 关联协作任务: taskLink } : {}),
  };
}

async function collaborationSnapshots(dashboard) {
  return Promise.all((dashboard.projects ?? []).map((project) =>
    core(`/api/work-center/snapshot?projectId=${encodeURIComponent(project.id)}`),
  ));
}

async function pollCollaborationEdits(config, dashboard) {
  if (!config.tables?.collabTasks || !config.digests?.collabTasks) return;
  const snapshots = await collaborationSnapshots(dashboard);
  const local = new Map(snapshots.flatMap((snapshot) => snapshot.items).map((item) => [item.id, item]));
  const conflicts = [];
  for (const record of allBaseRecords(config, config.tables.collabTasks)) {
    const fields = recordFields(record);
    const recordId = String(record.id ?? record.record_id ?? "");
    const id = plain(fields.协作任务ID);
    const title = plain(fields.标题).trim();
    const projectId = plain(fields.项目ID).trim();
    if (!id) {
      if (!title || !projectId || !(dashboard.projects ?? []).some((project) => project.id === projectId)) continue;
      const created = await core("/api/work-items", {
        method: "POST",
        body: JSON.stringify({
          projectId, title, description: plain(fields.说明),
          status: COLLAB_STATUSES.has(plain(fields.状态)) ? plain(fields.状态) : "backlog",
          priority: COLLAB_PRIORITIES.has(plain(fields.优先级)) ? plain(fields.优先级) : "medium",
          assigneeType: plain(fields.负责人类型) || null, assigneeId: plain(fields.负责人ID) || null,
          assigneeName: plain(fields.负责人) || null, labels: parseJsonList(plain(fields.标签JSON)),
          startDate: plain(fields.开始日期) || null, dueDate: plain(fields.截止日期) || null,
          autoExecute: plain(fields.允许Codex自动执行) === "是", createdBy: "飞书企业成员",
        }),
      });
      config.recordMaps.collabTasks ??= {};
      if (recordId) config.recordMaps.collabTasks[created.item.id] = recordId;
      await core(`/api/work-items/${created.item.id}/sync`, {
        method: "PATCH", body: JSON.stringify({ larkRecordId: recordId || null, syncState: "pending" }),
      });
      continue;
    }
    const item = local.get(id);
    if (!item) continue;
    const actualDigest = digest(fields);
    const lastOutboundDigest = config.digests.collabTasks[id];
    if (!lastOutboundDigest || actualDigest === lastOutboundDigest) continue;
    const remoteVersion = Number(plain(fields.版本));
    if (remoteVersion !== item.version) {
      await core(`/api/work-items/${id}/sync`, { method: "PATCH", body: JSON.stringify({ syncState: "conflict" }) });
      conflicts.push({
        key: `conflict:${id}:${Date.now()}`,
        fields: {
          变更ID: `conflict:${id}:${Date.now()}`, 协作任务ID: id, 来源: "飞书", 类型: "版本冲突",
          本地版本: String(item.version), 远端版本: String(remoteVersion), 状态: "待人工处理",
          详情JSON: j({ title: plain(fields.标题), status: plain(fields.状态) }), 创建时间: new Date().toISOString(),
        },
      });
      continue;
    }
    const status = plain(fields.状态);
    const priority = plain(fields.优先级);
    await core(`/api/work-items/${id}`, {
      method: "PATCH",
      body: JSON.stringify({
        expectedVersion: item.version, title: title || item.title, description: plain(fields.说明),
        status: COLLAB_STATUSES.has(status) ? status : item.status,
        priority: COLLAB_PRIORITIES.has(priority) ? priority : item.priority,
        assigneeType: plain(fields.负责人类型) || null, assigneeId: plain(fields.负责人ID) || null,
        assigneeName: plain(fields.负责人) || null, labels: parseJsonList(plain(fields.标签JSON)),
        startDate: plain(fields.开始日期) || null, dueDate: plain(fields.截止日期) || null,
        autoExecute: plain(fields.允许Codex自动执行) === "是", actorName: "飞书企业成员",
      }),
    });
  }
  if (conflicts.length) await upsertRows(config, "collabChanges", conflicts);
}

async function syncCollaboration(config, dashboard, context) {
  const snapshots = await collaborationSnapshots(dashboard);
  const items = snapshots.flatMap((snapshot) => snapshot.items);
  const comments = snapshots.flatMap((snapshot) => snapshot.comments);
  await upsertRows(config, "collabTasks", items.map((item) => ({ key: item.id, fields: collaborationFields(item, config, context) })));
  await upsertRows(config, "collabComments", comments.map((item) => ({ key: item.id, fields: collaborationCommentFields(item, config) })));
  for (const item of items) {
    const recordId = config.recordMaps?.collabTasks?.[item.id] ?? null;
    if (recordId && item.syncState !== "conflict") {
      await core(`/api/work-items/${item.id}/sync`, {
        method: "PATCH", body: JSON.stringify({ larkRecordId: recordId, syncState: "synced" }),
      });
    }
  }
}

const CONTROL_ACTION_ALIASES = new Map([
  ["submit_generation", "submit_generation"], ["下单", "submit_generation"], ["生成", "submit_generation"],
  ["pause_batches", "pause_batches"], ["暂停", "pause_batches"],
  ["resume_batches", "resume_batches"], ["恢复", "resume_batches"], ["继续", "resume_batches"],
  ["retry_task", "retry_task"], ["重试", "retry_task"], ["重新生成", "retry_task"],
  ["sync_assets", "sync_assets"], ["同步素材", "sync_assets"],
  ["takeover_leader", "takeover_leader"], ["接管", "takeover_leader"],
]);

function parseEpisodeNumbers(value) {
  const text = plain(value).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return [...new Set(parsed.map(Number).filter((item) => Number.isInteger(item) && item > 0))].slice(0, 100);
  } catch {
    // Accept a compact human-entered range in the Base command ledger.
  }
  const range = /(?:EP|第)?\s*(\d+)\s*(?:[-–—~到至])\s*(\d+)/i.exec(text);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (end >= start && end - start <= 100) return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }
  return [...new Set((text.match(/\d+/g) ?? []).map(Number).filter((item) => item > 0))].slice(0, 100);
}

async function pollControlCommandCreates(config, context) {
  if (!config.tables?.commands) return;
  const settings = await core("/api/control/settings");
  if (!settings.ownerOpenId) return;
  for (const record of allBaseRecords(config, config.tables.commands)) {
    const fields = recordFields(record);
    if (plain(fields.命令ID).trim()) continue;
    const requestedAction = plain(fields.动作).trim();
    const action = CONTROL_ACTION_ALIASES.get(requestedAction);
    if (!action) continue;
    const recordId = String(record.id ?? record.record_id ?? "");
    if (!recordId) continue;
    const projectInput = plain(fields.项目ID).trim() || plain(fields.项目编码).trim() || plain(fields.项目名称).trim();
    const projectMatches = [...context.projectById.values()].filter((project) => {
      const metadata = context.metadataByProject.get(project.id);
      return [project.id, project.name, metadata?.code, metadata?.chineseName, metadata?.shortName]
        .filter(Boolean).some((value) => String(value).toLowerCase() === projectInput.toLowerCase());
    });
    const projectId = projectMatches.length === 1 ? projectMatches[0].id : null;
    const episodeNumbers = parseEpisodeNumbers(fields.集数JSON);
    const taskIds = parseJsonList(plain(fields.任务IDJSON)).filter((item) => /^[0-9a-f-]{36}$/i.test(item));
    const platformText = plain(fields.平台).trim();
    const platform = /小云雀|xiaoyunque/i.test(platformText) ? "xiaoyunque"
      : /即梦|jimeng/i.test(platformText) ? "jimeng" : null;
    const accountText = plain(fields.账号).trim();
    const accountId = /2|二号/.test(accountText) ? "account2" : /1|一号/.test(accountText) ? "account1" : null;
    const hostText = plain(fields.指定主机).trim();
    const requestedHostId = /公司|office/i.test(hostText) ? "office" : /家里|家中|home/i.test(hostText) ? "home" : hostText || null;
    const riskText = plain(fields.风险).trim();
    const risk = ["low", "medium", "high", "paid", "destructive"].includes(riskText) ? riskText : undefined;
    const pendingConfirmation = projectMatches.length > 1
      || (action === "submit_generation" && (!projectId || !episodeNumbers.length || !platform))
      || (action === "retry_task" && !taskIds.length);
    const result = await core("/api/control/commands", {
      method: "POST",
      body: JSON.stringify({
        idempotencyKey: `lark-base:${config.baseToken}:${recordId}`,
        source: "lark_base",
        sourceMessageId: recordId,
        requestedBy: settings.ownerOpenId,
        action,
        ...(risk ? { risk } : {}),
        projectId,
        episodeNumbers,
        taskIds,
        platform,
        accountId,
        requestedHostId,
        pendingConfirmation,
        payload: { sourceRecordId: recordId, rawFields: fields, projectMatches: projectMatches.map((item) => ({ id: item.id, name: item.name })) },
      }),
    });
    config.recordMaps.commands ??= {};
    config.recordMaps.commands[result.command.id] = recordId;
    config.digests.commands ??= {};
    delete config.digests.commands[result.command.id];
  }
  await saveConfig(config);
}

function assetIncidentClassification(message) {
  if (/超时|timeout|reconnect|websocket|transport|network|连接|断线/i.test(message)) {
    return { errorCode: "ASSET_GENERATION_NETWORK_TIMEOUT", category: "network" };
  }
  if (/审核|moderation|违禁|敏感|rejected/i.test(message)) {
    return { errorCode: "ASSET_PROMPT_OR_CONTENT_REJECTED", category: "prompt_compliance" };
  }
  if (/身份|服装|构图|肢体|验收|质量/i.test(message)) {
    return { errorCode: "ASSET_QC_REJECTED", category: "image_semantic_quality" };
  }
  if (/等待|缺少|母版|参考图|文件/i.test(message)) {
    return { errorCode: "ASSET_DEPENDENCY_BLOCKED", category: "input_asset" };
  }
  return { errorCode: "ASSET_GENERATION_FAILED", category: "network" };
}

async function backfillAssetIncidents(dashboard) {
  const failed = (dashboard.storyboardAssetSlots ?? []).filter((slot) =>
    slot.state === "generation_failed" && String(slot.generationError ?? "").trim(),
  );
  for (let index = 0; index < failed.length; index += 20) {
    await Promise.all(failed.slice(index, index + 20).map((slot) => {
      const message = String(slot.generationError);
      const classification = assetIncidentClassification(message);
      const variantId = slot.projectAssetVariantId ?? slot.boundProjectAssetVariantId ?? null;
      const assetId = variantId ? `dramaflow:${variantId}` : "";
      return core("/api/control/incidents/record", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `asset-slot:${slot.id}:${slot.updatedAt}`,
          projectId: slot.projectId,
          taskId: null,
          platform: null,
          stage: "project_asset_generation",
          errorCode: classification.errorCode,
          message,
          category: classification.category,
          notifyLark: false,
          evidence: {
            assetId, slotId: slot.id, entityName: slot.entityName, episodeNumber: slot.episodeNumber,
            provider: slot.generationProvider, providerTaskId: slot.providerTaskId,
            promptPath: slot.generationPromptPath, imagePath: slot.imagePath,
          },
        }),
      });
    }));
  }
}

async function registerReadyAssetReplicas(dashboard) {
  const definitions = new Map((dashboard.projectAssetDefinitions ?? []).map((item) => [item.id, item]));
  const slotsById = new Map((dashboard.storyboardAssetSlots ?? []).map((item) => [item.id, item]));
  const slotsByVariant = new Map();
  for (const slot of dashboard.storyboardAssetSlots ?? []) {
    if (slot.projectAssetVariantId) slotsByVariant.set(slot.projectAssetVariantId, slot);
    if (slot.boundProjectAssetVariantId) slotsByVariant.set(slot.boundProjectAssetVariantId, slot);
  }
  const checksumOwners = new Map();
  for (const variant of dashboard.projectAssetVariants ?? []) {
    if (!variant.checksum) continue;
    const definition = definitions.get(variant.assetId);
    if (!definition) continue;
    const owners = checksumOwners.get(variant.checksum) ?? new Set();
    owners.add(definition.canonicalName);
    checksumOwners.set(variant.checksum, owners);
  }
  const ready = (dashboard.projectAssetVariants ?? []).filter((variant) =>
    variant.status === "ready" && variant.checksum && variant.imagePath,
  );
  for (let index = 0; index < ready.length; index += 20) {
    await Promise.all(ready.slice(index, index + 20).map(async (variant) => {
      const definition = definitions.get(variant.assetId);
      const slot = slotsById.get(variant.sourceSlotId) ?? slotsByVariant.get(variant.id) ?? null;
      const blockedReference = Boolean(
        checksumOwners.get(variant.checksum)?.size > 1
        && (slot?.state === "inherited" || /_reference\.[a-z0-9]+$/i.test(variant.imagePath)),
      );
      const assetId = `dramaflow:${variant.id}`;
      if (!existsSync(variant.imagePath)) {
        await core("/api/control/incidents/record", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `asset-replica-missing:${variant.id}:${variant.updatedAt}`,
            projectId: variant.projectId, stage: "asset_replica_registration", errorCode: "ASSET_FILE_MISSING",
            message: "片场资产标记为ready但本地正式文件不存在", category: "input_asset", notifyLark: false,
            evidence: { assetId, imagePath: variant.imagePath, checksum: variant.checksum },
          }),
        });
        return;
      }
      try {
        await core("/api/control/assets/replicas", {
          method: "POST",
          body: JSON.stringify({
            assetId, version: 1, checksum: variant.checksum, hostId: HOST_ID,
            localPath: variant.imagePath, kind: definition?.kind ?? "image",
            state: blockedReference ? "invalid" : "available",
            verifiedAt: new Date().toISOString(),
          }),
        });
        if (blockedReference) {
          await core("/api/control/incidents/record", {
            method: "POST",
            body: JSON.stringify({
              idempotencyKey: `reference-content-mismatch:${variant.id}:${variant.checksum}`,
              projectId: variant.projectId, stage: "asset_semantic_preflight", errorCode: "REFERENCE_CONTENT_MISMATCH",
              message: "继承参考图与其他不同实体共享相同SHA-256，禁止进入正式生产", category: "input_asset", notifyLark: false,
              evidence: { assetId, entityName: definition?.canonicalName, imagePath: variant.imagePath, checksum: variant.checksum },
            }),
          });
        }
      } catch (error) {
        await core("/api/control/incidents/record", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `asset-replica-invalid:${variant.id}:${variant.updatedAt}`,
            projectId: variant.projectId, stage: "asset_replica_registration", errorCode: "ASSET_REPLICA_PREFLIGHT_FAILED",
            message: String(error?.message ?? error), category: "archive_or_sync", notifyLark: false,
            evidence: { assetId, imagePath: variant.imagePath, checksum: variant.checksum },
          }),
        });
      }
    }));
  }
}

async function syncSnapshot() {
  if (!larkAvailable()) return;
  const config = await loadConfig();
  if (!config.baseToken || !Object.keys(config.tables ?? {}).length) return;
  const dashboard = await core("/api/dashboard");
  try {
    await backfillAssetIncidents(dashboard);
  } catch (error) {
    if (!/Not Found|HTTP 404/i.test(String(error?.message ?? error))) throw error;
  }
  try {
    await registerReadyAssetReplicas(dashboard);
  } catch (error) {
    if (!/Not Found|HTTP 404/i.test(String(error?.message ?? error))) throw error;
  }
  const context = await syncProjectsAndEpisodes(config, dashboard);
  await syncProjectAssetMaster(config, dashboard, context);
  await syncAssetUsage(config, dashboard, context);
  await pollControlCommandCreates(config, context);
  const snapshot = await core("/api/control/snapshot");
  await pollCollaborationEdits(config, dashboard);
  await upsertRows(config, "commands", snapshot.commands.map((item) => {
    const project = context.projectById.get(item.projectId);
    const metadata = context.metadataByProject.get(item.projectId);
    const projectLink = linkedRecord(config, "projects", item.projectId);
    return { key: item.id, fields: {
      命令ID: item.id, 状态: item.status, 动作: item.action, 风险: item.risk,
      项目ID: item.projectId ?? "", 项目编码: metadata?.code ?? "", 项目名称: project?.name ?? "",
      集数JSON: j(item.episodeNumbers), 任务IDJSON: j(item.taskIds),
      平台: item.platform ?? "", 账号: item.accountId ?? "", 指定主机: item.requestedHostId ?? "",
      目标主机: item.assignedHostId ?? "", Leader世代: String(item.leaderEpoch), 需要审批: b(item.requiresApproval),
      请求人: item.requestedBy, 负载JSON: j(item.payload), 结果JSON: j(item.result),
      错误: item.errorMessage ?? "", 更新时间: item.updatedAt,
      ...(projectLink ? { 关联项目: projectLink } : {}),
    } };
  }));
  const latestProgress = new Map();
  for (const event of snapshot.progress) if (!latestProgress.has(event.subjectId)) latestProgress.set(event.subjectId, event);
  await upsertRows(config, "tasks", dashboard.tasks.map((item) => {
    const project = context.projectById.get(item.projectId);
    const metadata = context.metadataByProject.get(item.projectId);
    const episode = context.episodeById.get(item.episodeId);
    const projectLink = linkedRecord(config, "projects", item.projectId);
    const episodeLink = linkedRecord(config, "episodes", item.episodeId);
    return { key: item.id, fields: {
      任务ID: item.id, 项目ID: item.projectId, 项目编码: metadata?.code ?? "", 项目名称: project?.name ?? item.projectId,
      剧集ID: item.episodeId, 集标题: episode?.title ?? "", 集数: String(item.episodeNumber), Shot: String(item.shotNumber),
      平台: item.assignedPlatform ?? item.platform, 账号: item.assignedPlatform === "jimeng" ? item.jimengAccountId : item.xiaoyunqueAccountId,
      状态: item.status, 任务流程状态: item.status, 进度: latestProgress.get(item.id)?.message ?? "", 远端链接: item.remoteUrl ?? "",
      输出路径: item.outputPath ?? "", 错误码: item.errorCode ?? "", 错误: item.errorMessage ?? "", 更新时间: item.updatedAt,
      ...(projectLink ? { 关联项目: projectLink } : {}),
      ...(episodeLink ? { 关联剧集: episodeLink } : {}),
    } };
  }));
  await upsertRows(config, "assets", snapshot.assetReplicas.map((item) => {
    const variantId = item.assetId.startsWith("dramaflow:") ? item.assetId.slice("dramaflow:".length) : null;
    const variant = context.variantById.get(variantId);
    const project = context.projectById.get(variant?.projectId);
    const metadata = context.metadataByProject.get(variant?.projectId);
    const assetLink = linkedRecord(config, "projectAssets", item.assetId);
    return { key: item.id, fields: {
      副本ID: item.id, 资产ID: item.assetId, 项目ID: variant?.projectId ?? "", 项目编码: metadata?.code ?? "",
      项目名称: project?.name ?? "", 版本: String(item.version), SHA256: item.checksum,
      主机: item.hostId, 本地路径: item.localPath, 类型: item.kind, 状态: item.state,
      验证时间: item.verifiedAt ?? "", 更新时间: item.updatedAt,
      ...(assetLink ? { 关联资产: assetLink } : {}),
    } };
  }));
  await upsertRows(config, "hosts", [
    ...(snapshot.leader?.active ? [{
      key: "leader:dramaflow-control",
      fields: {
        记录ID: "leader:dramaflow-control", 记录类型: "Leader租约", 主机ID: snapshot.leader.hostId,
        主机名: "DramaFlow Control Leader", 角色: "leader", 状态: "active", 平台: "", 账号: "",
        账号标签: "", 负载: "", Leader世代: String(snapshot.leader.epoch), 能力JSON: "",
        最后心跳: new Date().toISOString(),
      },
    }] : []),
    ...snapshot.hosts.map((item) => ({
      key: `host:${item.id}`,
      fields: {
        记录ID: `host:${item.id}`, 记录类型: "主机", 主机ID: item.id, 主机名: item.name, 角色: item.role,
        状态: item.status, 平台: "", 账号: "", 账号标签: "", 负载: String(item.activeLoad),
        Leader世代: String(item.leaderEpoch), 能力JSON: j(item.capabilities), 最后心跳: item.lastHeartbeatAt,
      },
    })),
    ...snapshot.accountBindings.map((item) => ({
      key: `account:${item.platform}:${item.accountId}`,
      fields: {
        记录ID: `account:${item.platform}:${item.accountId}`, 记录类型: "账号绑定", 主机ID: item.hostId,
        主机名: "", 角色: "", 状态: item.enabled ? "enabled" : "disabled", 平台: item.platform,
        账号: item.accountId, 账号标签: item.label, 负载: "", Leader世代: "", 能力JSON: "", 最后心跳: item.updatedAt,
      },
    })),
  ]);
  await upsertRows(config, "incidents", snapshot.incidents.map((item) => {
    const evidenceAssetIds = Array.isArray(item.evidence?.assetIds) ? item.evidence.assetIds.map(String) : [];
    const assetId = String(item.evidence?.assetId ?? evidenceAssetIds[0] ?? "");
    const project = context.projectById.get(item.projectId);
    const metadata = context.metadataByProject.get(item.projectId);
    const projectLink = linkedRecord(config, "projects", item.projectId);
    const taskLink = linkedRecord(config, "tasks", item.taskId);
    const assetLink = linkedRecord(config, "projectAssets", assetId);
    return { key: item.id, fields: {
      故障ID: item.id, 指纹: item.fingerprint, 分类: item.category, 项目ID: item.projectId ?? "",
      项目编码: metadata?.code ?? "", 项目名称: project?.name ?? "", 资产ID: assetId,
      任务ID: item.taskId ?? "", 平台: item.platform ?? "", 阶段: item.stage, 错误码: item.errorCode,
      标准消息: item.normalizedMessage, 重复次数: String(item.occurrenceCount), 状态: item.status, 故障流程状态: item.status,
      已隔离: b(item.quarantined), 证据JSON: j(item.evidence), 诊断JSON: j(item.diagnosis),
      首次出现: item.firstSeenAt, 最后出现: item.lastSeenAt,
      ...(projectLink ? { 关联项目: projectLink } : {}),
      ...(taskLink ? { 关联生产任务: taskLink } : {}),
      ...(assetLink ? { 关联资产: assetLink } : {}),
    } };
  }));
  await upsertRows(config, "playbooks", snapshot.playbooks.map((item) => ({
    key: item.id,
    fields: {
      规则ID: item.id, 故障指纹: item.fingerprint, 标题: item.title, 条件JSON: j(item.conditions),
      动作JSON: j(item.action), 复检JSON: j(item.verification), 允许自动: b(item.automatic),
      自动次数上限: String(item.maxAutomaticRuns), 成功次数: String(item.successCount), 失败次数: String(item.failureCount),
      有效期: item.validUntil ?? "", 更新时间: item.updatedAt,
    },
  })));
  await upsertRows(config, "approvals", snapshot.approvals.map((item) => {
    const commandLink = linkedRecord(config, "commands", item.commandId);
    const incidentLink = linkedRecord(config, "incidents", item.incidentId);
    return { key: item.id, fields: {
      审批ID: item.id, 命令ID: item.commandId ?? "", 故障ID: item.incidentId ?? "", 动作: item.action,
      状态: item.status, 请求人: item.requestedBy, 审批人: item.decidedBy ?? "", 原因: item.reason,
      过期时间: item.expiresAt, 审批时间: item.decidedAt ?? "", 创建时间: item.createdAt,
      ...(commandLink ? { 关联命令: commandLink } : {}),
      ...(incidentLink ? { 关联故障: incidentLink } : {}),
    } };
  }));
  await upsertRows(config, "transfers", snapshot.transfers.map((item) => {
    const commandLink = linkedRecord(config, "commands", item.commandId);
    return { key: item.id, fields: {
      传输ID: item.id, 命令ID: item.commandId ?? "", 源主机: item.sourceHostId, 目标主机: item.targetHostId,
      状态: item.status, 本地包路径: item.localPath, 飞书文件Token: item.driveFileToken ?? "", SHA256: item.checksum,
      清单JSON: j(item.manifest), 过期时间: item.expiresAt, 验证时间: item.verifiedAt ?? "", 更新时间: item.updatedAt,
      ...(commandLink ? { 关联命令: commandLink } : {}),
    } };
  }));
  await syncCollaboration(config, dashboard, context);
  config.lastSuccessfulSync = {
    at: new Date().toISOString(),
    projects: dashboard.projects?.length ?? 0,
    episodes: dashboard.episodes?.length ?? 0,
    tasks: dashboard.tasks?.length ?? 0,
    projectAssets: dashboard.projectAssetVariants?.length ?? 0,
    assetUsage: dashboard.projectAssetOccurrences?.length ?? 0,
    assetReplicas: snapshot.assetReplicas?.length ?? 0,
    incidents: snapshot.incidents?.length ?? 0,
  };
  await saveConfig(config);
}

async function syncProjectAssetsOnly() {
  if (!larkAvailable()) return;
  const config = await loadConfig();
  if (!config.baseToken || !config.tables?.projectAssets) return;
  const dashboard = await core("/api/dashboard");
  await backfillAssetIncidents(dashboard);
  await registerReadyAssetReplicas(dashboard);
  const context = await syncProjectsAndEpisodes(config, dashboard);
  await syncProjectAssetMaster(config, dashboard, context);
  await syncAssetUsage(config, dashboard, context);
  config.lastSuccessfulSync = {
    at: new Date().toISOString(), projects: dashboard.projects?.length ?? 0,
    episodes: dashboard.episodes?.length ?? 0, tasks: dashboard.tasks?.length ?? 0,
    projectAssets: dashboard.projectAssetVariants?.length ?? 0,
    assetUsage: dashboard.projectAssetOccurrences?.length ?? 0,
  };
  await saveConfig(config);
}

function attachmentNames(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item?.name ?? item?.file_name ?? "")).filter(Boolean);
}

async function syncProjectPreviews() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli，无法上传飞书资产预览");
  const config = await loadConfig();
  if (!config.baseToken || !config.tables?.projectAssets) throw new Error("企业飞书未绑定资产主表；请先执行 lark:enterprise:init");
  const dashboard = await core("/api/dashboard");
  const context = await syncProjectsAndEpisodes(config, dashboard);
  await syncProjectAssetMaster(config, dashboard, context);
  const definitions = new Map((dashboard.projectAssetDefinitions ?? []).map((item) => [item.id, item]));
  const slotsByVariant = new Map();
  for (const slot of dashboard.storyboardAssetSlots ?? []) {
    if (slot.projectAssetVariantId) slotsByVariant.set(slot.projectAssetVariantId, slot);
    if (slot.boundProjectAssetVariantId) slotsByVariant.set(slot.boundProjectAssetVariantId, slot);
  }
  const checksumOwners = new Map();
  for (const variant of dashboard.projectAssetVariants ?? []) {
    if (!variant.checksum) continue;
    const definition = definitions.get(variant.assetId);
    if (!definition) continue;
    const owners = checksumOwners.get(variant.checksum) ?? new Set();
    owners.add(definition.canonicalName);
    checksumOwners.set(variant.checksum, owners);
  }
  config.previewDigests ??= {};
  const remoteRecords = allBaseRecords(config, config.tables.projectAssets);
  const remoteById = new Map(remoteRecords.map((record) => [String(record.id ?? record.record_id ?? ""), record]));
  const limit = Math.max(1, Number(process.env.DRAMAFLOW_LARK_PREVIEW_LIMIT ?? 500));
  const candidates = (dashboard.projectAssetVariants ?? []).filter((variant) => {
    const slot = slotsByVariant.get(variant.id);
    const blockedReference = Boolean(
      variant.checksum && checksumOwners.get(variant.checksum)?.size > 1
      && (slot?.state === "inherited" || /_reference\.[a-z0-9]+$/i.test(variant.imagePath ?? "")),
    );
    return variant.status === "ready" && variant.checksum && variant.imagePath
      && existsSync(variant.imagePath) && !blockedReference
      && config.previewDigests[`dramaflow:${variant.id}`] !== variant.checksum;
  }).slice(0, limit);
  let uploaded = 0;
  let skippedExisting = 0;
  const failures = [];
  for (const variant of candidates) {
    const key = `dramaflow:${variant.id}`;
    const recordId = config.recordMaps?.projectAssets?.[key];
    if (!recordId) {
      failures.push({ assetId: key, error: "资产主表record_id不存在" });
      continue;
    }
    const previewName = `${variant.id}.jpg`;
    const existingNames = attachmentNames(recordFields(remoteById.get(recordId) ?? {}).预览);
    if (existingNames.includes(previewName)) {
      config.previewDigests[key] = variant.checksum;
      skippedExisting += 1;
      continue;
    }
    const project = context.projectById.get(variant.projectId);
    const cacheDirectory = join(project.rootPath, ".dramaflow", "previews");
    await mkdir(cacheDirectory, { recursive: true });
    const previewPath = join(cacheDirectory, previewName);
    const converted = spawnSync("sips", [
      "-Z", "960", "-s", "format", "jpeg", "-s", "formatOptions", "78",
      variant.imagePath, "--out", previewPath,
    ], { encoding: "utf8" });
    const uploadPath = converted.status === 0 && existsSync(previewPath) ? previewPath : variant.imagePath;
    try {
      runLark([
        "base", "+record-upload-attachment", "--base-token", config.baseToken,
        "--table-id", config.tables.projectAssets, "--record-id", recordId,
        "--field-id", "预览", "--file", uploadPath, "--as", BASE_IDENTITY,
      ]);
      config.previewDigests[key] = variant.checksum;
      uploaded += 1;
      if (uploaded % 5 === 0) await saveConfig(config);
    } catch (error) {
      failures.push({ assetId: key, error: String(error?.message ?? error) });
      if (failures.length >= 3 && uploaded === 0) break;
    }
  }
  await saveConfig(config);
  return { candidates: candidates.length, uploaded, skippedExisting, failures, remaining: Math.max(0, candidates.length - uploaded - skippedExisting) };
}

function sharedLeader(config) {
  if (!config.baseToken || !config.tables?.hosts) return null;
  const records = allBaseRecords(config, config.tables.hosts, 400);
  const candidates = records
    .map((record) => recordFields(record))
    .filter((fields) => plain(fields.记录类型) === "Leader租约")
    .map((fields) => ({
      hostId: plain(fields.主机ID),
      epoch: Number(plain(fields.Leader世代) || 0),
      heartbeatAt: plain(fields.最后心跳),
    }))
    .filter((item) => item.hostId && item.epoch > 0 && Number.isFinite(Date.parse(item.heartbeatAt)))
    .sort((left, right) => right.epoch - left.epoch || Date.parse(right.heartbeatAt) - Date.parse(left.heartbeatAt));
  const leader = candidates[0] ?? null;
  return leader ? { ...leader, active: Date.now() - Date.parse(leader.heartbeatAt) <= 90_000 } : null;
}

async function registerAndHeartbeat() {
  const dashboard = await core("/api/dashboard");
  const platforms = dashboard.platforms ?? [];
  const capabilities = {
    platforms: platforms.map((item) => item.platform),
    cliBackends: ["jimeng", "xiaoyunque"],
    maxConcurrency: Object.fromEntries(platforms.map((item) => [item.platform, item.maxConcurrency])),
  };
  await core("/api/control/hosts/register", {
    method: "POST",
    body: JSON.stringify({ id: HOST_ID, name: `${hostname()} · ${HOST_ID}`, role: HOST_ROLE, capabilities, activeLoad: dashboard.tasks?.filter((item) => ["submitting", "generating", "downloading"].includes(item.status)).length ?? 0 }),
  });
  return capabilities;
}

async function reply(messageId, text, key) {
  runLark(["im", "+messages-reply", "--message-id", messageId, "--text", text, "--idempotency-key", key, "--as", "bot"]);
}

async function replyCard(messageId, card, key) {
  runLark([
    "im", "+messages-reply", "--message-id", messageId,
    "--msg-type", "interactive", "--content", JSON.stringify(card),
    "--idempotency-key", key, "--as", "bot",
  ]);
}

function commandCard(command, approvalId) {
  const waitingApproval = command.status === "awaiting_approval";
  const title = waitingApproval ? "DramaFlow 生产审批" : "DramaFlow 命令需要补充";
  const details = [
    `**命令ID**：${command.id}`,
    `**动作**：${command.action}`,
    `**风险**：${command.risk}`,
    `**项目**：${command.projectId ?? "未确定"}`,
    `**集数**：${command.episodeNumbers?.join("、") || "未确定"}`,
    `**平台/账号**：${command.platform ?? "未确定"} / ${command.accountId ?? "未确定"}`,
    `**目标主机**：${command.requestedHostId ?? "自动路由"}`,
    approvalId ? `**审批ID**：${approvalId}` : "",
    waitingApproval
      ? `回复 \`批准 ${approvalId}\` 或 \`拒绝 ${approvalId}\`；批准后才允许派单。`
      : "请补充项目、集数、平台或账号后重新发送，当前命令不会执行。",
  ].filter(Boolean).join("\n");
  return {
    config: { wide_screen_mode: true },
    header: {
      template: waitingApproval ? "orange" : "yellow",
      title: { tag: "plain_text", content: title },
    },
    elements: [{ tag: "div", text: { tag: "lark_md", content: details } }],
  };
}

async function send(chatId, text, key) {
  runLark(["im", "+messages-send", "--chat-id", chatId, "--text", text, "--idempotency-key", key, "--as", "bot"]);
}

async function approvalFromMessage(event, settings) {
  const match = /^(批准|拒绝)\s*([0-9a-f-]{36})?\s*$/i.exec(event.content.trim());
  if (!match) return null;
  const approvals = await core("/api/control/approvals?status=pending");
  const target = match[2] ? approvals.find((item) => item.id === match[2]) : approvals.length === 1 ? approvals[0] : null;
  if (!target) {
    await reply(event.message_id, "无法唯一确定审批项，请发送“批准 <审批ID>”或“拒绝 <审批ID>”。", `approval-missing:${event.message_id}`);
    return { handled: true, target: null, decision: null };
  }
  const decided = await core(`/api/control/approvals/${target.id}/decision`, {
    method: "POST",
    body: JSON.stringify({ approved: match[1] === "批准", decidedBy: settings.ownerOpenId, reason: "飞书管理员消息决策" }),
  });
  await reply(event.message_id, `审批 ${decided.id} 已${decided.status === "approved" ? "批准" : "拒绝"}。`, `approval:${event.message_id}`);
  return { handled: true, target, decision: decided };
}

async function dispatchQueuedCommands(leader) {
  const queued = await core("/api/control/commands?status=queued");
  for (const pending of queued) {
    const command = await core(`/api/control/commands/${pending.id}/route`, {
      method: "POST",
      body: JSON.stringify({ leaderHostId: HOST_ID, leaderEpoch: leader.epoch }),
    });
    if (command.assignedHostId === HOST_ID && command.status === "assigned") {
      await core(`/api/control/commands/${command.id}/execute`, {
        method: "POST", body: JSON.stringify({ hostId: HOST_ID }),
      });
    }
  }
}

async function handleMessage(event, settings, leader, takeoverOnly = false) {
  if (event.type !== "im.message.receive_v1" || event.message_type !== "text") return leader;
  if (event.sender_id !== settings.ownerOpenId) return leader;
  if (settings.chatId && event.chat_id && event.chat_id !== settings.chatId) return leader;
  const approval = await approvalFromMessage(event, settings);
  if (approval?.handled) {
    if (approval.decision?.status === "approved" && approval.target?.action === "takeover_leader") {
      const takeoverCommand = (await core("/api/control/commands"))
        .find((item) => item.id === approval.target.commandId);
      if (takeoverCommand?.requestedHostId && takeoverCommand.requestedHostId !== HOST_ID) {
        const assigned = await core(`/api/control/commands/${takeoverCommand.id}/route`, {
          method: "POST",
          body: JSON.stringify({ leaderHostId: HOST_ID, leaderEpoch: leader.epoch }),
        });
        await reply(
          event.message_id,
          `接管审批已写入命令账本并分配给 ${assigned.assignedHostId}；备机将生成新Leader世代。`,
          `takeover-assigned:${event.message_id}`,
        );
        await syncSnapshot();
        return leader;
      }
      const takeover = await core("/api/control/leader/takeover", {
        method: "POST",
        body: JSON.stringify({
          hostId: HOST_ID, expectedEpoch: leader.epoch, approvedBy: settings.ownerOpenId,
          approvalId: approval.target.id, ttlSeconds: 90,
        }),
      });
      await core(`/api/control/commands/${approval.target.commandId}/complete-takeover`, {
        method: "POST",
        body: JSON.stringify({
          hostId: HOST_ID, leaderEpoch: takeover.epoch, approvalId: approval.target.id,
        }),
      });
      await reply(event.message_id, `控制中枢已由 ${HOST_ID} 接管，Leader世代 ${takeover.epoch}。`, `takeover:${event.message_id}`);
      await syncSnapshot();
      return takeover;
    }
    return leader;
  }
  if (takeoverOnly && !/接管/.test(event.content)) {
    await reply(event.message_id, "默认中枢已离线，备机当前只接受“接管控制中枢”和对应审批。", `takeover-only:${event.message_id}`);
    return leader;
  }
  const result = await core("/api/control/commands/parse-lark-message", {
    method: "POST",
    body: JSON.stringify({ text: event.content, messageId: event.message_id, requestedBy: event.sender_id }),
  });
  let command = result.command;
  if (command.status === "queued" && command.action !== "takeover_leader") {
    command = await core(`/api/control/commands/${command.id}/route`, {
      method: "POST",
      body: JSON.stringify({ leaderHostId: HOST_ID, leaderEpoch: leader.epoch }),
    });
  }
  if (["pending_confirmation", "awaiting_approval"].includes(command.status)) {
    const approvalId = command.status === "awaiting_approval"
      ? (await core("/api/control/approvals?status=pending"))
        .find((item) => item.commandId === command.id)?.id ?? null
      : null;
    await replyCard(event.message_id, commandCard(command, approvalId), `command-card:${command.id}`);
  } else {
    await reply(
      event.message_id,
      `命令 ${command.id} 已分配到 ${command.assignedHostId ?? "调度队列"}。`,
      `command-reply:${command.id}`,
    );
  }
  if (command.assignedHostId === HOST_ID && command.status === "assigned") {
    await core(`/api/control/commands/${command.id}/execute`, { method: "POST", body: JSON.stringify({ hostId: HOST_ID }) });
  }
  await syncSnapshot();
  return leader;
}

async function flushOutbox(settings) {
  if (!settings.chatId) return;
  const [outbox, snapshot] = await Promise.all([core("/api/control/outbox?limit=100"), core("/api/control/snapshot")]);
  for (const item of outbox) {
    try {
      const payload = JSON.parse(String(item.payload_json ?? "{}"));
      let text = `DramaFlow：${item.event_type}`;
      let humanTask = false;
      if (item.event_type === "progress") {
        const progress = snapshot.progress.find((event) => event.id === payload.progressEventId);
        if (progress) {
          text = `[${progress.kind}] ${progress.message}\n对象：${progress.subjectType}/${progress.subjectId}${progress.hostId ? `\n主机：${progress.hostId}` : ""}`;
          humanTask = ["blocked", "approval_required", "failed"].includes(progress.kind);
        }
      } else if (item.event_type === "leader.takeover") {
        text = `DramaFlow 控制中枢已由 ${payload.hostId} 人工接管，Leader世代 ${payload.epoch}。`;
      }
      await send(settings.chatId, text, String(item.idempotency_key));
      if (humanTask) {
        runLark([
          "task", "+create", "--summary", `DramaFlow 需要处理：${text.split("\n")[0].slice(0, 80)}`,
          "--description", text, "--assignee", settings.ownerOpenId,
          "--idempotency-key", String(item.idempotency_key), "--as", "user",
        ], { allowFailure: true });
      }
      await core(`/api/control/outbox/${item.id}/ack`, { method: "POST", body: "{}" });
    } catch (error) {
      await core(`/api/control/outbox/${item.id}/fail`, { method: "POST", body: JSON.stringify({ message: error.message }) });
    }
  }
}

async function uploadPreparedTransfers(settings) {
  if (!settings.driveFolderToken) return;
  const snapshot = await core("/api/control/snapshot");
  for (const transfer of snapshot.transfers.filter((item) => item.status === "prepared" && existsSync(item.localPath))) {
    const result = runLark([
      "drive", "+upload", "--file", transfer.localPath, "--folder-token", settings.driveFolderToken,
      "--name", `DramaFlow-${transfer.id}.zip`, "--as", "bot",
    ]);
    const token = fileToken(result);
    if (!token) throw new Error(`临时素材包 ${transfer.id} 上传后没有返回 file_token`);
    await core(`/api/control/transfers/${transfer.id}/mark-uploaded`, {
      method: "POST", body: JSON.stringify({ driveFileToken: token }),
    });
  }
}

async function deleteExpiredDriveTransfers() {
  const snapshot = await core("/api/control/snapshot");
  const currentTime = Date.now();
  for (const transfer of snapshot.transfers.filter((item) =>
    item.status !== "expired" && item.driveFileToken && Date.parse(item.expiresAt) <= currentTime
  )) {
    // The token comes only from a package uploaded by this bridge. This deletes
    // the temporary Drive copy, never the local source asset or installed replica.
    runLark([
      "drive", "+delete", "--file-token", transfer.driveFileToken,
      "--type", "file", "--yes", "--as", "bot",
    ]);
    await core(`/api/control/transfers/${transfer.id}/mark-expired`, {
      method: "POST", body: "{}",
    });
  }
}

async function pollAssignments(settings) {
  const config = await loadConfig();
  const schema = TABLE_SCHEMAS.find((item) => item.key === "commands");
  if (!config.baseToken || !config.tables?.commands) return null;
  let takeover = null;
  for (const record of allBaseRecords(config, config.tables.commands)) {
    const fields = recordFields(record);
    if (plain(fields.目标主机) !== HOST_ID || plain(fields.状态) !== "assigned") continue;
    const id = plain(fields[schema.primary]);
    const approvalResult = JSON.parse(plain(fields.结果JSON) || "null");
    const payload = {
      ...JSON.parse(plain(fields.负载JSON) || "{}"),
      ...(plain(fields.动作) === "takeover_leader" ? {
        remoteApprovalId: approvalResult?.approvalId,
        remoteApprovalApproved: approvalResult?.approved === true,
      } : {}),
    };
    const imported = await core("/api/control/commands/import-assignment", {
      method: "POST",
      body: JSON.stringify({
        id,
        idempotencyKey: `lark-base:${id}`,
        requestedBy: plain(fields.请求人) || settings.ownerOpenId,
        action: plain(fields.动作),
        risk: plain(fields.风险),
        projectId: plain(fields.项目ID) || null,
        episodeNumbers: JSON.parse(plain(fields.集数JSON) || "[]"),
        taskIds: JSON.parse(plain(fields.任务IDJSON) || "[]"),
        platform: plain(fields.平台) || null,
        accountId: plain(fields.账号) || null,
        requestedHostId: plain(fields.指定主机) || null,
        assignedHostId: HOST_ID,
        leaderEpoch: Number(plain(fields.Leader世代)),
        payload,
      }),
    });
    if (imported.command.status === "assigned") {
      if (imported.command.action === "takeover_leader") {
        const result = await core(`/api/control/commands/${id}/takeover-assigned`, {
          method: "POST",
          body: JSON.stringify({
            hostId: HOST_ID,
            approvedBy: settings.ownerOpenId,
            approvalId: payload.remoteApprovalId,
          }),
        });
        takeover = result.leader;
      } else {
        await core(`/api/control/commands/${id}/execute`, {
          method: "POST", body: JSON.stringify({ hostId: HOST_ID }),
        });
      }
    }
  }
  return takeover;
}

async function reconcileRemoteResults(config) {
  if (!config.baseToken || !config.tables?.commands) return;
  const localCommands = new Map((await core("/api/control/commands")).map((item) => [item.id, item]));
  for (const record of allBaseRecords(config, config.tables.commands)) {
    const fields = recordFields(record);
    const id = plain(fields.命令ID);
    const remoteStatus = plain(fields.状态);
    const local = localCommands.get(id);
    if (!local || plain(fields.目标主机) === HOST_ID || !["completed", "failed", "blocked"].includes(remoteStatus)) continue;
    if (["completed", "failed", "cancelled"].includes(local.status)) continue;
    if (local.status === remoteStatus) continue;
    await core(`/api/control/commands/${id}/reconcile-remote`, {
      method: "POST",
      body: JSON.stringify({
        assignedHostId: plain(fields.目标主机),
        leaderEpoch: Number(plain(fields.Leader世代)),
        status: remoteStatus,
        result: JSON.parse(plain(fields.结果JSON) || "null"),
        errorMessage: plain(fields.错误) || null,
      }),
    });
  }
}

async function runLeader() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli，无法启动飞书事件桥接");
  const settings = await core("/api/control/settings");
  if (!settings.enabled || !settings.ownerOpenId) throw new Error("请先配置并启用飞书控制，且必须设置唯一管理员 open_id");
  const capabilities = await registerAndHeartbeat();
  const config = await loadConfig();
  const shared = sharedLeader(config);
  if (shared?.epoch) {
    await core("/api/control/leader/observe", { method: "POST", body: JSON.stringify({ epoch: shared.epoch }) });
  }
  if (shared?.active && shared.hostId !== HOST_ID) {
    throw new Error(`共享控制面显示 ${shared.hostId} 持有活跃Leader租约，本机不会启动第二个事件订阅`);
  }
  let leader = await core("/api/control/leader/acquire", { method: "POST", body: JSON.stringify({ hostId: HOST_ID, ttlSeconds: 90 }) });
  if (!leader.acquired) throw new Error(`当前Leader为 ${leader.hostId}，本机不会强开第二个飞书事件订阅`);
  const child = spawn("lark-cli", larkArgs([
    "event", "+subscribe", "--event-types", "im.message.receive_v1", "--compact", "--quiet",
    "--as", "bot",
  ]), { stdio: ["ignore", "pipe", "inherit"] });
  let buffer = "";
  let queue = Promise.resolve();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      queue = queue.then(async () => {
        const event = JSON.parse(line);
        leader = await handleMessage(event, settings, leader);
      }).catch((error) => process.stderr.write(`[lark-bridge] ${error.message}\n`));
    }
  });
  const timer = setInterval(async () => {
    try {
      await core(`/api/control/hosts/${HOST_ID}/heartbeat`, {
        method: "POST", body: JSON.stringify({ capabilities, status: "online" }),
      });
      const remoteLeader = sharedLeader(await loadConfig());
      if (remoteLeader?.active && remoteLeader.hostId !== HOST_ID && remoteLeader.epoch > leader.epoch) {
        throw new Error("Leader租约已丢失，共享控制面存在更高世代，停止飞书事件订阅");
      }
      leader = await core("/api/control/leader/acquire", { method: "POST", body: JSON.stringify({ hostId: HOST_ID, ttlSeconds: 90 }) });
      if (!leader.acquired) throw new Error("Leader租约已丢失，停止飞书事件订阅");
      await reconcileRemoteResults(await loadConfig());
      await dispatchQueuedCommands(leader);
      await uploadPreparedTransfers(settings);
      await deleteExpiredDriveTransfers();
      await flushOutbox(settings);
      await syncSnapshot();
    } catch (error) {
      process.stderr.write(`[lark-bridge] ${error.message}\n`);
      if (/Leader租约已丢失/.test(error.message)) child.kill("SIGTERM");
    }
  }, 30_000);
  await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 || code === null ? resolvePromise() : reject(new Error(`事件订阅退出：${code}`)));
  }).finally(() => clearInterval(timer));
}

async function runTakeoverListener(settings, capabilities, previousLeader) {
  const observedEpoch = previousLeader?.epoch ?? 0;
  await core("/api/control/leader/observe", {
    method: "POST", body: JSON.stringify({ epoch: observedEpoch }),
  });
  let leader = {
    acquired: false,
    hostId: previousLeader?.hostId ?? null,
    epoch: observedEpoch,
    active: false,
    expiresAt: null,
  };
  const child = spawn("lark-cli", larkArgs([
    "event", "+subscribe", "--event-types", "im.message.receive_v1", "--compact", "--quiet",
    "--as", "bot",
  ]), { stdio: ["ignore", "pipe", "inherit"] });
  let buffer = "";
  let queue = Promise.resolve();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      queue = queue.then(async () => {
        leader = await handleMessage(
          JSON.parse(line), settings, leader, leader.hostId !== HOST_ID,
        );
      }).catch((error) => process.stderr.write(`[lark-takeover] ${error.message}\n`));
    }
  });
  const timer = setInterval(async () => {
    try {
      await core(`/api/control/hosts/${HOST_ID}/heartbeat`, {
        method: "POST", body: JSON.stringify({ capabilities, status: "online" }),
      });
      if (leader.hostId === HOST_ID) {
        leader = await core("/api/control/leader/acquire", {
          method: "POST", body: JSON.stringify({ hostId: HOST_ID, ttlSeconds: 90 }),
        });
        if (!leader.acquired) throw new Error("备机接管后的Leader租约已丢失");
        await reconcileRemoteResults(await loadConfig());
        await dispatchQueuedCommands(leader);
        await uploadPreparedTransfers(settings);
        await deleteExpiredDriveTransfers();
        await flushOutbox(settings);
        await syncSnapshot();
      } else {
        const current = sharedLeader(await loadConfig());
        if (current?.active && current.hostId !== HOST_ID) child.kill("SIGTERM");
        await pollAssignments(settings);
      }
    } catch (error) {
      process.stderr.write(`[lark-takeover] ${error.message}\n`);
    }
  }, 30_000);
  await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 || code === null ? resolvePromise() : reject(new Error(`备机事件订阅退出：${code}`)));
  }).finally(() => clearInterval(timer));
}

async function runWorker() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli，无法启动飞书Worker");
  const settings = await core("/api/control/settings");
  if (!settings.enabled || !settings.ownerOpenId) throw new Error("请先配置飞书控制和唯一管理员 open_id");
  const capabilities = await registerAndHeartbeat();
  for (;;) {
    try {
      await core(`/api/control/hosts/${HOST_ID}/heartbeat`, { method: "POST", body: JSON.stringify({ capabilities, status: "online" }) });
      const takeover = await pollAssignments(settings);
      await flushOutbox(settings);
      await syncSnapshot();
      const current = sharedLeader(await loadConfig());
      if (takeover || current?.hostId === HOST_ID || !current?.active) {
        await runTakeoverListener(settings, capabilities, takeover ?? current);
      }
    } catch (error) {
      process.stderr.write(`[lark-worker] ${error.message}\n`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30_000));
  }
}

async function status() {
  const [settings, snapshot, dashboard, config] = await Promise.all([
    core("/api/control/settings"), core("/api/control/snapshot"), core("/api/dashboard"), loadConfig(),
  ]);
  const requiredTables = SYNC_SCHEMAS.map((schema) => schema.key);
  const missingTables = requiredTables.filter((key) => !config.tables?.[key]);
  const degradedReasons = [
    ...(missingTables.length ? [`未绑定表：${missingTables.join("、")}`] : []),
    ...(!settings.ownerOpenId ? ["未配置企业管理员open_id"] : []),
    ...(!settings.chatId ? ["未配置控制群chat_id，主动消息暂停"] : []),
    ...(!settings.driveFolderToken ? ["未配置临时云空间folder_token，素材包/预览上传暂停"] : []),
  ];
  const testProject = dashboard.projects?.find((project) =>
    project.name === "My Long-Lost First Love Is My Body Double",
  );
  return {
    larkCliInstalled: larkAvailable(),
    health: degradedReasons.length ? "degraded" : "healthy",
    degradedReasons,
    settings,
    hostId: HOST_ID,
    hostRole: HOST_ROLE,
    leader: snapshot.leader,
    pendingCommands: snapshot.commands.filter((item) => !["completed", "failed", "cancelled"].includes(item.status)).length,
    openIncidents: snapshot.incidents.filter((item) => !["resolved", "ignored"].includes(item.status)).length,
    pendingApprovals: snapshot.approvals.filter((item) => item.status === "pending").length,
    tableBindings: { required: requiredTables.length, missing: missingTables, bound: config.tables ?? {} },
    lastSuccessfulSync: config.lastSuccessfulSync ?? null,
    testProject: testProject ? {
      id: testProject.id,
      name: testProject.name,
      episodes: dashboard.episodes?.filter((episode) => episode.projectId === testProject.id).length ?? 0,
      tasks: dashboard.tasks?.filter((task) => task.projectId === testProject.id).length ?? 0,
      assets: dashboard.projectAssetVariants?.filter((asset) => asset.projectId === testProject.id).length ?? 0,
      usage: dashboard.projectAssetOccurrences?.filter((usage) => usage.projectId === testProject.id).length ?? 0,
    } : null,
  };
}

let releaseProcessLock = null;
try {
  if (COMMAND !== "status") releaseProcessLock = await acquireProcessLock();
  let result;
  if (COMMAND === "init") result = await provision();
  else if (COMMAND === "sync") result = await syncSnapshot();
  else if (COMMAND === "sync-assets") result = await syncProjectAssetsOnly();
  else if (COMMAND === "sync-previews") result = await syncProjectPreviews();
  else if (COMMAND === "run") result = await runLeader();
  else if (COMMAND === "worker") result = await runWorker();
  else if (COMMAND === "status") result = await status();
  else throw new Error("用法：node scripts/dramaflow-lark-bridge.mjs <init|status|sync|sync-assets|sync-previews|run|worker>");
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  if (process.env.DRAMAFLOW_LARK_DEBUG === "1" && error instanceof Error && error.stack) {
    process.stderr.write(error.stack + "\n");
  }
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (releaseProcessLock) await releaseProcessLock();
}
