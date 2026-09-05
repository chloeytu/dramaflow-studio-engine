import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, open, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { normalizeLarkRecordList } from "./lib/feishu-base-backup.mjs";
import {
  EXECUTED_ASSIGNMENT_STATUSES,
  verifyExecutedAssignmentEntry,
} from "./lib/control-execution-ledger.mjs";
import {
  authorizeLeaderTransition,
  canRenewLeader,
  foreignLeaderBlocks,
} from "./lib/control-leader-authorization.mjs";
import { parseLarkCliJsonOutput } from "./lib/lark-cli-output.mjs";
import {
  controlBodyDigest,
  createControlEnvelope,
  parseControlEnvelope,
  verifyControlEnvelope,
} from "./lib/control-envelope.mjs";

const CORE = process.env.DRAMAFLOW_API_BASE ?? "http://127.0.0.1:4317";
const TASKBOARD = process.env.DRAMAFLOW_TASKBOARD_API_BASE ?? "http://127.0.0.1:47824";
const APP_DATA = process.env.DRAMAFLOW_DATA_DIR ?? join(homedir(), "Library", "Application Support", "DramaFlow");
const LARK_PROFILE = process.env.DRAMAFLOW_LARK_PROFILE ?? "";
const PROFILE_FILE = LARK_PROFILE.replace(/[^a-zA-Z0-9._-]+/g, "-");
const CONFIG_PATH = process.env.DRAMAFLOW_LARK_CONFIG_PATH ?? join(APP_DATA, PROFILE_FILE ? `lark-control.${PROFILE_FILE}.json` : "lark-control.json");
const HOST_ID = process.env.DRAMAFLOW_HOST_ID ?? "home";
const HOST_ROLE = process.env.DRAMAFLOW_HOST_ROLE ?? (HOST_ID === "home" ? "home" : HOST_ID === "office" ? "office" : "worker");
const BASE_IDENTITY = process.env.DRAMAFLOW_LARK_BASE_IDENTITY ?? "bot";
const COMMAND = process.argv[2] ?? "status";
const PROVISION_SCHEMA_VERSION = 6;
const CONTROL_ASSIGNMENT_TTL_MS = Math.min(
  5 * 60_000,
  Math.max(30_000, Number(process.env.DRAMAFLOW_CONTROL_ASSIGNMENT_TTL_MS) || 5 * 60_000),
);
const CONTROL_RESULT_TTL_MS = Math.min(
  7 * 24 * 60 * 60_000,
  Math.max(CONTROL_ASSIGNMENT_TTL_MS, Number(process.env.DRAMAFLOW_CONTROL_RESULT_TTL_MS) || 7 * 24 * 60 * 60_000),
);
const CONFIGURED_RECORD_RECONCILE_MS = Number(process.env.DRAMAFLOW_LARK_RECORD_RECONCILE_MS);
const RECORD_MAP_RECONCILE_INTERVAL_MS = Number.isFinite(CONFIGURED_RECORD_RECONCILE_MS)
  ? Math.max(60_000, CONFIGURED_RECORD_RECONCILE_MS)
  : 5 * 60_000;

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
    fields: ["状态", "动作", "风险", "项目ID", "项目编码", "项目名称", "集数JSON", "任务IDJSON", "资产IDJSON", "Provider", "复检凭证IDJSON", "修复已复检", "平台", "账号", "指定主机", "目标主机", "Leader世代", "需要审批", "请求人", "负载JSON", "调度凭证JSON", "审批证据JSON", "结果JSON", "错误", "更新时间", "Worker状态", "Worker结果JSON", "Worker结果凭证JSON", "Worker错误", "Worker更新时间"],
    remoteOwnedFields: ["Worker状态", "Worker结果JSON", "Worker结果凭证JSON", "Worker错误", "Worker更新时间"],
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
    fields: ["记录类型", "主机ID", "主机名", "角色", "状态", "平台", "账号", "账号标签", "负载", "Leader世代", "能力JSON", "最后心跳", "控制凭证JSON"],
  },
  {
    key: "incidents", name: "故障中心", primary: "故障ID",
    fields: ["指纹", "分类", "项目ID", "项目编码", "项目名称", "资产ID", "任务ID", "平台", "阶段", "错误码", "标准消息", "重复次数", "状态", "故障流程状态", "已隔离", "复检凭证ID", "证据JSON", "诊断JSON", "首次出现", "最后出现"],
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
    "素材门禁", "QC状态", "生成提示词", "本地更新时间", "预览",
  ],
};

const TYPED_FIELD_DEFINITIONS = {
  projectAssets: {
    预览: {
      type: "attachment",
      name: "预览",
      description: "仅保存由片场引擎生成的低码率代理；禁止上传正式原件、Cookie或平台凭据。",
    },
  },
};

function fieldCreateDefinition(schema, name) {
  return TYPED_FIELD_DEFINITIONS[schema.key]?.[name] ?? { type: "text", name };
}

function assertManagedFieldType(schema, name, field) {
  const expected = TYPED_FIELD_DEFINITIONS[schema.key]?.[name]?.type;
  if (!expected) return;
  const actual = String(field?.type ?? field?.field_type ?? "");
  const compatible = expected === "attachment"
    ? actual === "attachment" || actual === "17"
    : actual === expected;
  if (!compatible) {
    throw new Error(`飞书字段 ${schema.name}.${name} 必须是 ${expected}，当前为 ${actual || "unknown"}；为避免部分写入已停止初始化`);
  }
}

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
  { schemaKey: "commands", name: "关联资产", targetKey: "projectAssets", reverseName: "关联控制命令" },
  { schemaKey: "incidents", name: "关联项目", targetKey: "projects", reverseName: "关联故障" },
  { schemaKey: "incidents", name: "关联生产任务", targetKey: "tasks", reverseName: "关联故障" },
  { schemaKey: "incidents", name: "关联资产", targetKey: "projectAssets", reverseName: "关联故障" },
  { schemaKey: "approvals", name: "关联命令", targetKey: "commands", reverseName: "关联审批" },
  { schemaKey: "approvals", name: "关联故障", targetKey: "incidents", reverseName: "关联审批" },
  { schemaKey: "transfers", name: "关联命令", targetKey: "commands", reverseName: "关联临时传输" },
  { schemaKey: "collabTasks", name: "关联项目", targetKey: "projects", reverseName: "关联协作任务" },
  { schemaKey: "collabTasks", name: "关联剧集", targetKey: "episodes", reverseName: "关联协作任务" },
  { schemaKey: "collabTasks", name: "关联资产", targetKey: "projectAssets", reverseName: "关联协作任务" },
  { schemaKey: "collabTasks", name: "关联生产任务", targetKey: "tasks", reverseName: "关联协作任务" },
  { schemaKey: "collabTasks", name: "关联故障", targetKey: "incidents", reverseName: "关联协作任务" },
  { schemaKey: "collabTasks", name: "关联审批", targetKey: "approvals", reverseName: "关联协作任务" },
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

function larkAuthPreflight() {
  if (!larkAvailable()) return { ok: false, message: "lark-cli 未安装" };
  const result = spawnSync("lark-cli", larkArgs(["auth", "status", "--json"]), {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  const payload = parseLarkCliJsonOutput(result.stdout);
  const message = String(
    payload?.error?.message
      ?? result.stderr?.trim()
      ?? (result.status === 0 ? "" : `lark-cli auth status 退出：${result.status}`),
  );
  return { ok: result.status === 0 && payload?.ok !== false, message };
}

function requireLarkAuth() {
  const auth = larkAuthPreflight();
  if (!auth.ok) {
    const profile = LARK_PROFILE ? ` profile=${LARK_PROFILE}` : "";
    throw new Error(`飞书授权不可用（${BASE_IDENTITY}${profile}）：${auth.message}`);
  }
  return auth;
}

function runLark(args, { allowFailure = false, cwd } = {}) {
  const result = spawnSync("lark-cli", larkArgs([...args, "--format", "json"]), {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    ...(cwd ? { cwd } : {}),
  });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(result.stderr?.trim() || result.stdout?.trim() || `lark-cli 退出：${result.status}`);
  }
  return parseLarkCliJsonOutput(result.stdout);
}

function waitSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

let cachedControlSigningSecret;
function controlSigningSecret() {
  if (cachedControlSigningSecret) return cachedControlSigningSecret;
  const inline = process.env.DRAMAFLOW_CONTROL_SIGNING_SECRET?.trim();
  const keyPath = process.env.DRAMAFLOW_CONTROL_SIGNING_KEY_FILE?.trim()
    || join(APP_DATA, "control-signing.key");
  if (!inline && existsSync(keyPath) && process.platform !== "win32") {
    const keyStat = statSync(keyPath);
    if (!keyStat.isFile()) throw new Error(`控制面签名密钥路径不是普通文件：${keyPath}`);
    if ((keyStat.mode & 0o077) !== 0) {
      throw new Error(`控制面签名密钥文件权限必须为0600：${keyPath}`);
    }
  }
  const secret = inline || (existsSync(keyPath) ? readFileSync(keyPath, "utf8").trim() : "");
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error(
      `控制面签名密钥缺失：请在两台主机安全配置同一个至少32字节的 `
      + `DRAMAFLOW_CONTROL_SIGNING_SECRET，或将密钥写入 ${keyPath}（权限0600）；禁止上传飞书`,
    );
  }
  cachedControlSigningSecret = secret;
  return secret;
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

async function taskboard(path, init = {}) {
  const { actorId, actorName, ...requestInit } = init;
  const response = await fetch(`${TASKBOARD}${path}`, {
    ...requestInit,
    headers: {
      ...(requestInit.body ? { "content-type": "application/json" } : {}),
      "x-taskboard-user-id": actorId ?? "feishu-enterprise-member",
      "x-taskboard-user-name": encodeURIComponent(actorName ?? "飞书企业成员"),
      ...(requestInit.headers ?? {}),
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(String(payload?.error?.message ?? payload?.error ?? `Taskboard HTTP ${response.status}`));
  }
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

function createdRecordIds(value) {
  const ids = nested(value, ["record_id_list", "data.record_id_list", "data.data.record_id_list"]);
  if (!Array.isArray(ids)) return [];
  return ids.map((item) => String(item?.id ?? item?.record_id ?? item ?? "")).filter(Boolean);
}

function ignoredFields(value) {
  const fields = nested(value, ["ignored_fields", "data.ignored_fields", "data.data.ignored_fields"]);
  return Array.isArray(fields) ? fields : [];
}

function ignoredFieldsMessage(value) {
  return ignoredFields(value).map((item) => {
    if (typeof item === "string") return item;
    return [item?.name ?? item?.field_name ?? item?.id ?? item?.field_id, item?.reason]
      .filter(Boolean).map(String).join(":");
  }).filter(Boolean).join("、");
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

function recordId(record) {
  return String(record?.id ?? record?.record_id ?? "");
}

function relationNamesForSchema(schemaKey) {
  return RELATION_FIELDS.filter((relation) => relation.schemaKey === schemaKey).map((relation) => relation.name);
}

function managedRecordFields(record, schema) {
  const fields = recordFields(record);
  const remoteOwned = new Set(schema.remoteOwnedFields ?? []);
  return Object.fromEntries(
    [schema.primary, ...schema.fields, ...relationNamesForSchema(schema.key)]
      .filter((name, index, names) => names.indexOf(name) === index && !remoteOwned.has(name) && Object.hasOwn(fields, name))
      .map((name) => [name, fields[name]]),
  );
}

function indexRecordsByPrimary(records, schema, context) {
  const indexed = new Map();
  for (const record of records) {
    const key = plain(recordFields(record)[schema.primary]);
    const id = recordId(record);
    if (!key || !id) continue;
    const previous = indexed.get(key);
    if (previous && recordId(previous) !== id) {
      throw new Error(`飞书数据表 ${schema.name} 主键 ${schema.primary} 重复：${key}（${context}）`);
    }
    indexed.set(key, record);
  }
  return indexed;
}

function isProvisionComplete(config) {
  return config.provisionState?.status === "complete"
    && config.provisionState?.schemaVersion === PROVISION_SCHEMA_VERSION
    && config.provisionState?.baseToken === config.baseToken;
}

function assertProvisionComplete(config) {
  if (!isProvisionComplete(config)) {
    throw new Error("飞书 Base 尚未完成当前关系模型验证；请先执行 lark:enterprise:init");
  }
}

function baseFingerprint(baseToken) {
  return digest(`dramaflow-enterprise:${baseToken}`).slice(0, 24);
}

function assertEnterpriseTarget(config) {
  if (LARK_PROFILE !== "dramaflow-enterprise") {
    throw new Error("所有写同步必须显式使用 DRAMAFLOW_LARK_PROFILE=dramaflow-enterprise");
  }
  const actual = config.baseToken ? baseFingerprint(config.baseToken) : "";
  if (!config.baseFingerprint || config.baseFingerprint !== actual) {
    throw new Error("企业 Base 指纹缺失或不匹配；必须显式重新执行 lark:enterprise:init 核对目标 Base 后才能写入");
  }
  if (config.provisionState?.larkProfile !== "dramaflow-enterprise") {
    throw new Error("当前 Base 不是由 dramaflow-enterprise profile 完成验证，已拒绝写入");
  }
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

function fieldName(field) {
  return String(field?.name ?? field?.field_name ?? "");
}

function fieldDefinition(value) {
  return nested(value, ["field", "data.field", "data.data.field"])
    ?? listItems(value)[0]
    ?? value?.data
    ?? value;
}

function fieldIdentifiers(values) {
  const identifiers = [];
  for (const value of values) {
    if (value == null) continue;
    if (typeof value === "string" || typeof value === "number") identifiers.push(String(value));
    else if (typeof value === "object") {
      for (const key of ["id", "table_id", "name", "table_name", "value"]) {
        if (value[key] != null) identifiers.push(String(value[key]));
      }
    }
  }
  return [...new Set(identifiers.filter(Boolean))];
}

function linkTargetIdentifiers(field) {
  return fieldIdentifiers([
    field?.link_table, field?.link_table_id, field?.target_table, field?.target_table_id, field?.table_id,
    field?.property?.link_table, field?.property?.link_table_id, field?.property?.target_table_id, field?.property?.table_id,
    field?.properties?.link_table, field?.properties?.link_table_id, field?.properties?.target_table_id, field?.properties?.table_id,
  ]);
}

function explicitBidirectional(field) {
  const value = field?.bidirectional ?? field?.property?.bidirectional ?? field?.properties?.bidirectional;
  if (value == null) return null;
  return value === true || String(value).toLowerCase() === "true";
}

function reverseFieldNames(field) {
  return fieldIdentifiers([
    field?.bidirectional_link_field_name, field?.back_field_name,
    field?.property?.bidirectional_link_field_name, field?.property?.back_field_name,
    field?.properties?.bidirectional_link_field_name, field?.properties?.back_field_name,
  ]);
}

function readFieldDefinition(baseToken, table, name) {
  // Newly-created bidirectional link fields are eventually consistent in Base.
  // Resolve the field from the authoritative list first and use its ID; an
  // immediate name-based get can return not_found even though field-list
  // already exposes the field a moment later.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const fields = listItems(runLark([
      "base", "+field-list", "--base-token", baseToken, "--table-id", table,
      "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
    ]));
    const match = fields.find((field) => fieldName(field) === name);
    const id = match?.id ?? match?.field_id;
    if (id) {
      return fieldDefinition(runLark([
        "base", "+field-get", "--base-token", baseToken, "--table-id", table,
        "--field-id", String(id), "--as", BASE_IDENTITY,
      ]));
    }
    if (attempt < 4) waitSync(750);
  }
  throw new Error(`飞书字段 ${name} 创建后未在表 ${table} 中出现`);
}

function assertLinkEndpoint(field, { fieldLabel, targetTable, targetName, reverseName }) {
  const type = String(field?.type ?? field?.field_type ?? "");
  if (type !== "link" && type !== "21") {
    throw new Error(`飞书关系字段 ${fieldLabel} 已存在但类型为 ${type || "unknown"}，不能安全覆盖`);
  }
  const targets = linkTargetIdentifiers(field);
  if (!targets.length || !targets.includes(String(targetTable)) && !targets.includes(String(targetName))) {
    throw new Error(`飞书关系字段 ${fieldLabel} 未指向预期表 ${targetName}（${targetTable}）`);
  }
  if (explicitBidirectional(field) === false) {
    throw new Error(`飞书关系字段 ${fieldLabel} 不是双向链接，无法在原字段上安全改型`);
  }
  const reverseNames = reverseFieldNames(field);
  if (reverseNames.length && !reverseNames.includes(reverseName)) {
    throw new Error(`飞书关系字段 ${fieldLabel} 的反向字段不是 ${reverseName}`);
  }
}

function ensureRelationField(config, baseToken, relation) {
  const sourceTable = config.tables[relation.schemaKey];
  const targetTable = config.tables[relation.targetKey];
  const sourceSchema = SYNC_SCHEMAS.find((schema) => schema.key === relation.schemaKey);
  const targetSchema = SYNC_SCHEMAS.find((schema) => schema.key === relation.targetKey);
  if (!sourceTable || !targetTable || !sourceSchema || !targetSchema) {
    throw new Error(`无法解析飞书关系 ${relation.schemaKey}.${relation.name}`);
  }
  const sourceFields = listItems(runLark([
    "base", "+field-list", "--base-token", baseToken, "--table-id", sourceTable,
    "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
  ]));
  if (!sourceFields.some((field) => fieldName(field) === relation.name)) {
    runLark([
      "base", "+field-create", "--base-token", baseToken, "--table-id", sourceTable,
      "--json", JSON.stringify({
        type: "link", name: relation.name, link_table: targetTable, bidirectional: true,
        bidirectional_link_field_name: relation.reverseName,
      }),
      "--as", BASE_IDENTITY,
    ]);
  }
  const sourceField = readFieldDefinition(baseToken, sourceTable, relation.name);
  assertLinkEndpoint(sourceField, {
    fieldLabel: `${sourceSchema.name}.${relation.name}`,
    targetTable,
    targetName: targetSchema.name,
    reverseName: relation.reverseName,
  });
  const targetFields = listItems(runLark([
    "base", "+field-list", "--base-token", baseToken, "--table-id", targetTable,
    "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
  ]));
  if (!targetFields.some((field) => fieldName(field) === relation.reverseName)) {
    throw new Error(`飞书双向关系 ${sourceSchema.name}.${relation.name} 缺少反向字段 ${targetSchema.name}.${relation.reverseName}`);
  }
  const reverseField = readFieldDefinition(baseToken, targetTable, relation.reverseName);
  assertLinkEndpoint(reverseField, {
    fieldLabel: `${targetSchema.name}.${relation.reverseName}`,
    targetTable: sourceTable,
    targetName: sourceSchema.name,
    reverseName: relation.name,
  });
  config.fieldValidated[relation.schemaKey] = false;
  delete config.fieldTypes?.[relation.schemaKey];
}

function archiveCurrentEnvironment(config) {
  if (!config.baseToken) return;
  config.previousEnvironments = (config.previousEnvironments ?? [])
    .filter((item) => item?.baseToken && item.baseToken !== config.baseToken);
  config.previousEnvironments.push({
    baseToken: config.baseToken,
    tables: config.tables ?? {},
    provisionState: config.provisionState ?? null,
    retiredAt: new Date().toISOString(),
    mode: "readonly-backup",
  });
}

function clearBaseScopedState(config) {
  config.tables = {};
  config.recordMaps = {};
  config.digests = {};
  config.remoteDigests = {};
  config.recordMapVerifiedAt = {};
  config.fieldValidated = {};
  config.fieldTypes = {};
  config.views = {};
  config.previewDigests = {};
  config.assignmentEnvelopes = {};
  config.assignmentApprovalEvidence = {};
  config.resultEnvelopes = {};
  config.executedAssignments = {};
  delete config.lastSuccessfulSync;
  delete config.provisionState;
  delete config.baseFingerprint;
}

async function provision() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli；请先安装并运行 lark-cli config init --new");
  requireLarkAuth();
  const config = await loadConfig();
  const createFreshEnterpriseBase = process.env.DRAMAFLOW_LARK_NEW_BASE === "1";
  const requestedBaseToken = process.env.DRAMAFLOW_LARK_BASE_TOKEN?.trim() || null;
  const enterpriseProfile = LARK_PROFILE === "dramaflow-enterprise";
  const targetConfirmed = process.env.DRAMAFLOW_LARK_TARGET_CONFIRM === "1";
  const rebindConfirmed = process.env.DRAMAFLOW_LARK_REBIND_CONFIRM === "1";
  const expectedBaseName = process.env.DRAMAFLOW_LARK_EXPECTED_BASE_NAME?.trim() || null;
  if (enterpriseProfile && !createFreshEnterpriseBase && !requestedBaseToken) {
    throw new Error("企业版初始化必须显式设置 DRAMAFLOW_LARK_BASE_TOKEN；禁止默认复用旧配置中的 Base");
  }
  if (enterpriseProfile && !targetConfirmed) {
    throw new Error("企业版初始化必须在核对目标 Base 名称/租户后设置 DRAMAFLOW_LARK_TARGET_CONFIRM=1");
  }
  if (enterpriseProfile && !expectedBaseName) {
    throw new Error("企业版初始化必须设置 DRAMAFLOW_LARK_EXPECTED_BASE_NAME，并与飞书实际名称完全一致");
  }
  if (createFreshEnterpriseBase && requestedBaseToken) {
    throw new Error("DRAMAFLOW_LARK_NEW_BASE 与 DRAMAFLOW_LARK_BASE_TOKEN 互斥；请明确选择新建或绑定已有 Base");
  }
  if (createFreshEnterpriseBase && process.env.DRAMAFLOW_LARK_CONFIRM_NEW_BASE !== "1") {
    throw new Error("创建新 Base 会使当前环境退为只读备份；请在核对租户后同时设置 DRAMAFLOW_LARK_CONFIRM_NEW_BASE=1");
  }
  if (requestedBaseToken && config.baseToken && requestedBaseToken !== config.baseToken
      && !rebindConfirmed) {
    throw new Error("请求的 Base 与当前企业绑定不同；请先核对 Base 名称/租户，确认后设置 DRAMAFLOW_LARK_REBIND_CONFIRM=1");
  }
  const rebindExistingBase = Boolean(
    requestedBaseToken && config.baseToken && requestedBaseToken !== config.baseToken,
  );
  if (rebindExistingBase) {
    config.previousEnvironments = (config.previousEnvironments ?? [])
      .filter((item) => item?.baseToken && item.baseToken !== requestedBaseToken);
    archiveCurrentEnvironment(config);
    // Record IDs and digests are scoped to one Base. Carrying them across a
    // rebind can update an unrelated record or make a missing row look synced.
    clearBaseScopedState(config);
  }
  if (createFreshEnterpriseBase) {
    if (config.baseToken) archiveCurrentEnvironment(config);
    clearBaseScopedState(config);
  }
  let baseToken = requestedBaseToken ?? (createFreshEnterpriseBase ? null : config.baseToken);
  let baseUrl = null;
  if (!baseToken) {
    const created = runLark(["base", "+base-create", "--name", expectedBaseName ?? process.env.DRAMAFLOW_LARK_BASE_NAME ?? "DramaFlow 企业协作中枢", "--time-zone", "Asia/Shanghai", "--as", BASE_IDENTITY]);
    baseToken = tokenFromCreatedBase(created);
    baseUrl = nested(created, ["base.url", "data.base.url", "url"]);
    if (!baseToken) throw new Error("飞书 Base 已请求创建，但返回中没有可识别的 Base token");
  }
  if (expectedBaseName) {
    const baseInfo = runLark(["base", "+base-get", "--base-token", baseToken, "--as", BASE_IDENTITY]);
    const actualBaseName = nested(baseInfo, ["base.name", "data.base.name", "name", "data.name"]);
    if (!actualBaseName || String(actualBaseName) !== expectedBaseName) {
      throw new Error(`目标 Base 名称校验失败：期望“${expectedBaseName}”，实际“${actualBaseName || "unknown"}”；未进行任何表结构写入`);
    }
  }
  const tablesResult = runLark(["base", "+table-list", "--base-token", baseToken, "--offset", "0", "--limit", "100", "--as", BASE_IDENTITY]);
  const existing = new Map(listItems(tablesResult).map((table) => [String(table.name ?? table.table_name), String(table.id ?? table.table_id)]));
  config.tables ??= {};
  config.recordMaps ??= {};
  config.digests ??= {};
  config.remoteDigests ??= {};
  config.recordMapVerifiedAt ??= {};
  config.fieldValidated ??= {};
  config.fieldTypes ??= {};
  config.views ??= {};
  config.baseToken = baseToken;
  config.baseFingerprint = baseFingerprint(baseToken);
  config.provisionState = {
    status: "pending",
    schemaVersion: PROVISION_SCHEMA_VERSION,
    baseToken,
    larkProfile: LARK_PROFILE || null,
    identity: BASE_IDENTITY,
    startedAt: new Date().toISOString(),
  };
  await saveConfig(config);
  for (const schema of SYNC_SCHEMAS) {
    let id = existing.get(schema.name);
    if (!id) {
      const fields = [
        fieldCreateDefinition(schema, schema.primary),
        ...schema.fields.map((name) => fieldCreateDefinition(schema, name)),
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
    const listedFields = listItems(fieldResult);
    const fieldsByName = new Map(listedFields.map((field) => [fieldName(field), field]));
    const fieldNames = new Set(fieldsByName.keys());
    for (const name of [schema.primary, ...schema.fields]) {
      if (!fieldNames.has(name)) {
        runLark([
          "base", "+field-create", "--base-token", baseToken, "--table-id", id,
          "--json", JSON.stringify(fieldCreateDefinition(schema, name)), "--as", BASE_IDENTITY,
        ]);
        config.fieldValidated[schema.key] = false;
      }
      if (TYPED_FIELD_DEFINITIONS[schema.key]?.[name]) {
        assertManagedFieldType(schema, name, readFieldDefinition(baseToken, id, name));
      }
    }
    await saveConfig(config);
  }
  for (const relation of RELATION_FIELDS) {
    ensureRelationField(config, baseToken, relation);
  }
  await ensureViews(config, baseToken);
  await saveConfig(config);
  const currentSettings = await core("/api/control/settings");
  const settingsPatch = {
    enabled: Boolean(currentSettings.enabled),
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
  config.provisionState = {
    status: "complete",
    schemaVersion: PROVISION_SCHEMA_VERSION,
    baseToken,
    larkProfile: LARK_PROFILE || null,
    identity: BASE_IDENTITY,
    relations: RELATION_FIELDS.length,
    views: VIEW_SPECS.length,
    startedAt: config.provisionState.startedAt,
    completedAt: new Date().toISOString(),
  };
  await saveConfig(config);
  return {
    baseConfigured: Boolean(baseToken), baseCreated: Boolean(baseUrl),
    baseName: expectedBaseName, tables: Object.keys(config.tables ?? {}), configPath: CONFIG_PATH,
    larkProfile: LARK_PROFILE || null,
    provisionState: {
      status: config.provisionState.status,
      schemaVersion: config.provisionState.schemaVersion,
      relations: config.provisionState.relations,
      views: config.provisionState.views,
      completedAt: config.provisionState.completedAt,
    },
    previousEnvironmentCount: config.previousEnvironments?.length ?? 0,
  };
}

async function existingRecordState(config, schema) {
  const map = {};
  const remoteDigests = {};
  const indexed = indexRecordsByPrimary(
    allBaseRecords(config, config.tables[schema.key]), schema, "全表对账",
  );
  for (const [key, record] of indexed) {
    map[key] = recordId(record);
    remoteDigests[key] = digest(managedRecordFields(record, schema));
  }
  return { map, remoteDigests };
}

function allBaseRecords(config, table, maximum = 100_000) {
  const records = [];
  for (let offset = 0; offset < maximum; offset += 200) {
    const result = runLark([
      "base", "+record-list", "--base-token", config.baseToken, "--table-id", table,
      "--offset", String(offset), "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const page = normalizeLarkRecordList(result) ?? listItems(result);
    records.push(...page);
    if (page.length < 200) return records;
  }
  throw new Error(`飞书数据表 ${table} 记录超过对账上限 ${maximum}，已停止以避免截断后重复创建`);
}

function reconcileRemoteRecordState(config, schemaKey, existing) {
  config.remoteDigests ??= {};
  config.recordMapVerifiedAt ??= {};
  const previousMap = config.recordMaps?.[schemaKey] ?? {};
  const previousDigests = config.digests?.[schemaKey] ?? {};
  const previousRemoteDigests = config.remoteDigests?.[schemaKey] ?? {};
  const nextDigests = {};
  for (const [key, id] of Object.entries(existing.map)) {
    const sameRecord = previousMap[key] === id;
    const remoteChanged = previousRemoteDigests[key]
      && previousRemoteDigests[key] !== existing.remoteDigests[key];
    nextDigests[key] = sameRecord && previousDigests[key] && !remoteChanged
      ? previousDigests[key]
      : existing.remoteDigests[key];
  }
  config.recordMaps[schemaKey] = existing.map;
  config.digests[schemaKey] = nextDigests;
  config.remoteDigests[schemaKey] = existing.remoteDigests;
  config.recordMapVerifiedAt[schemaKey] = new Date().toISOString();
}

async function verifyUpdatedRecords(config, schemaKey, schema, updates) {
  const expectedById = new Map(updates.map(({ key, fields }) => [
    String(config.recordMaps[schemaKey][key]),
    { key: String(key), expectedPrimary: String(fields[schema.primary]) },
  ]));
  const result = runLark([
    "base", "+record-get", "--base-token", config.baseToken, "--table-id", config.tables[schemaKey],
    "--json", JSON.stringify({ record_id_list: [...expectedById.keys()] }),
    "--field-id", schema.primary, "--as", BASE_IDENTITY,
  ]);
  const ignored = ignoredFieldsMessage(result);
  const records = normalizeLarkRecordList(result) ?? listItems(result);
  const byId = new Map(records.map((record) => [recordId(record), record]).filter(([id]) => id));
  const invalid = [];
  for (const [id, { key, expectedPrimary }] of expectedById) {
    const actualPrimary = plain(recordFields(byId.get(id))[schema.primary]);
    if (!byId.has(id) || actualPrimary !== expectedPrimary) invalid.push({ id, key, expectedPrimary });
  }
  if (!ignored && !invalid.length) return;
  config.recordMapVerifiedAt[schemaKey] = null;
  for (const { id, key } of invalid) {
    if (config.recordMaps[schemaKey][key] === id) {
      delete config.recordMaps[schemaKey][key];
      delete config.digests[schemaKey][key];
    }
  }
  await saveConfig(config);
  const details = [
    ignored ? `ignored_fields=${ignored}` : "",
    invalid.length ? `无法读回=${invalid.map((item) => item.expectedPrimary).join("、")}` : "",
  ].filter(Boolean).join("；");
  throw new Error(`飞书批量更新 ${schema.name} 后校验失败：${details}`);
}

async function upsertRows(config, schemaKey, rows) {
  const schema = SYNC_SCHEMAS.find((item) => item.key === schemaKey);
  if (!schema || !config.tables?.[schemaKey]) return;
  config.recordMaps ??= {};
  config.digests ??= {};
  config.fieldValidated ??= {};
  config.fieldTypes ??= {};
  if (!config.fieldValidated[schemaKey]) {
    const fieldResult = runLark([
      "base", "+field-list", "--base-token", config.baseToken, "--table-id", config.tables[schemaKey],
      "--offset", "0", "--limit", "200", "--as", BASE_IDENTITY,
    ]);
    const fields = listItems(fieldResult);
    const fieldNames = new Set(fields.map((field) => String(field.name ?? field.field_name ?? "")));
    const missing = [schema.primary, ...schema.fields, ...relationNamesForSchema(schemaKey)]
      .filter((name) => !fieldNames.has(name));
    if (missing.length) throw new Error(`飞书数据表 ${schema.name} 缺少字段：${missing.join("、")}`);
    config.fieldTypes[schemaKey] = Object.fromEntries(fields.map((field) => [
      String(field.name ?? field.field_name ?? ""), String(field.type ?? "text"),
    ]));
    config.fieldValidated[schemaKey] = true;
  }
  const rowKeys = rows.map(({ key }) => String(key));
  if (new Set(rowKeys).size !== rowKeys.length) {
    throw new Error(`片场引擎待同步数据 ${schema.name} 存在重复主键`);
  }
  const primaryKeys = rows.map(({ fields }) => String(fields[schema.primary] ?? ""));
  if (primaryKeys.some((key) => !key)) {
    throw new Error(`片场引擎待同步数据 ${schema.name} 存在空主键 ${schema.primary}`);
  }
  if (new Set(primaryKeys).size !== primaryKeys.length) {
    throw new Error(`片场引擎待同步数据 ${schema.name} 的字段 ${schema.primary} 存在重复值`);
  }
  const mismatchedKey = rows.find(({ key, fields }) => String(key) !== String(fields[schema.primary]));
  if (mismatchedKey) {
    throw new Error(`片场引擎待同步数据 ${schema.name} 的内部键与 ${schema.primary} 不一致：${mismatchedKey.key}`);
  }
  const missingRecordMap = rowKeys.some((key) => !config.recordMaps[schemaKey]?.[key]);
  const lastVerifiedAt = Date.parse(config.recordMapVerifiedAt?.[schemaKey] ?? "");
  const reconcileDue = !Number.isFinite(lastVerifiedAt)
    || Date.now() - lastVerifiedAt >= RECORD_MAP_RECONCILE_INTERVAL_MS;
  if (!config.recordMaps[schemaKey] || !config.digests[schemaKey] || missingRecordMap || reconcileDue) {
    const existing = await existingRecordState(config, schema);
    if (process.env.DRAMAFLOW_LARK_DEBUG === "1") {
      process.stderr.write(`[lark-sync] ${schemaKey}: rows=${rowKeys.length} existing=${Object.keys(existing.map).length} missingMap=${missingRecordMap}\n`);
    }
    reconcileRemoteRecordState(config, schemaKey, existing);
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
      const createIssues = [];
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
        const remoteByKey = indexRecordsByPrimary(
          allBaseRecords(config, config.tables[schemaKey]), schema, "创建结果不确定对账",
        );
        const missing = creates.filter(({ fields }) => !remoteByKey.has(String(fields[schema.primary])));
        if (missing.length) {
          submittedCreates = missing;
          result = runLark([
            "base", "+record-batch-create", "--base-token", config.baseToken,
            "--table-id", config.tables[schemaKey],
            "--json", JSON.stringify({ create_records: missing.map(({ fields }) => batchFields(fields)) }),
            "--as", BASE_IDENTITY,
          ]);
        }
        if (!missing.length) result = null;
        for (const { key, fields } of creates) {
          const remote = remoteByKey.get(String(fields[schema.primary]));
          const id = remote?.id ?? remote?.record_id;
          if (id) config.recordMaps[schemaKey][key] = String(id);
        }
      }
      if (result) {
        const ids = createdRecordIds(result);
        submittedCreates.forEach(({ key }, index) => {
          if (config.recordMaps[schemaKey][key]) return;
          const id = ids[index];
          if (id) config.recordMaps[schemaKey][key] = String(id);
        });
        if (ids.length && ids.length !== submittedCreates.length) {
          createIssues.push(`record_id_list=${ids.length}/${submittedCreates.length}`);
        }
        const ignored = ignoredFieldsMessage(result);
        if (ignored) createIssues.push(`ignored_fields=${ignored}`);
      }
      const unresolved = creates.filter(({ key }) => !config.recordMaps[schemaKey][key]);
      if (unresolved.length) {
        let remoteByKey = new Map();
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          waitSync(attempt * 500);
          remoteByKey = indexRecordsByPrimary(
            allBaseRecords(config, config.tables[schemaKey]), schema, `创建读回第${attempt}次`,
          );
          if (unresolved.every(({ fields }) => remoteByKey.has(String(fields[schema.primary])))) break;
        }
        for (const { key, fields } of unresolved) {
          const remote = remoteByKey.get(String(fields[schema.primary]));
          const id = remote?.id ?? remote?.record_id;
          if (!id) throw new Error(`飞书批量创建 ${schema.name} 后无法确认记录：${fields[schema.primary]}`);
          config.recordMaps[schemaKey][key] = String(id);
        }
      }
      if (createIssues.length) {
        config.recordMapVerifiedAt[schemaKey] = null;
        await saveConfig(config);
        throw new Error(`飞书批量创建 ${schema.name} 返回不完整：${createIssues.join("；")}`);
      }
    }
    if (updates.length) {
      const result = runLark([
        "base", "+record-batch-update", "--base-token", config.baseToken,
        "--table-id", config.tables[schemaKey],
        "--json", JSON.stringify({ update_records: Object.fromEntries(updates.map(({ key, fields }) => [
          config.recordMaps[schemaKey][key], batchFields(fields),
        ])) }),
        "--as", BASE_IDENTITY,
      ]);
      const ignored = ignoredFieldsMessage(result);
      if (ignored) {
        await saveConfig(config);
        throw new Error(`飞书批量更新 ${schema.name} 忽略了字段：${ignored}`);
      }
      await verifyUpdatedRecords(config, schemaKey, schema, updates);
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
  const normalizedKeys = [...new Set(keys.filter(Boolean).map(String))];
  const missing = normalizedKeys.filter((key) => !config.recordMaps?.[schemaKey]?.[key]);
  if (missing.length) {
    throw new Error(`飞书关联记录不完整：${schemaKey} 缺少 ${missing.length} 个 record_id（${missing.slice(0, 5).join("、")}）`);
  }
  const ids = [...new Set(normalizedKeys.map((key) => config.recordMaps[schemaKey][key]))];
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
  // The dashboard hides archived projects but retains their episode history.
  // Mirror only episodes whose project is present; never remove that history.
  const visibleEpisodes = (dashboard.episodes ?? []).filter((episode) => projectById.has(episode.projectId));
  const episodeById = new Map(visibleEpisodes.map((episode) => [episode.id, episode]));
  const episodeByProjectNumber = new Map(visibleEpisodes.map((episode) => [`${episode.projectId}:${episode.number}`, episode]));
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
  await upsertRows(config, "episodes", visibleEpisodes.map((episode) => {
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

function latestProgressBySubject(snapshot, subjectType) {
  const latest = new Map();
  for (const event of snapshot?.progress ?? []) {
    if (event.subjectType !== subjectType || !event.subjectId) continue;
    const subjectId = String(event.subjectId);
    const previous = latest.get(subjectId);
    const eventTime = Date.parse(event.createdAt ?? "");
    const previousTime = Date.parse(previous?.createdAt ?? "");
    if (!previous || Number.isFinite(eventTime) && (!Number.isFinite(previousTime) || eventTime > previousTime)) {
      latest.set(subjectId, event);
    }
  }
  return latest;
}

function projectAssetFields({ config, context, project, definition, variant, occurrences, slot, progress, blockedReference }) {
  const episodes = [...new Set(occurrences.map((item) => Number(item.episodeNumber)))]
    .filter(Number.isFinite).sort((left, right) => left - right);
  const scenes = [...new Set(occurrences.map((item) => String(item.sceneKey ?? "")).filter(Boolean))];
  const projectLink = linkedRecord(config, "projects", variant.projectId);
  const episodeLinks = linkedRecords(config, "episodes", occurrences.map((item) =>
    context.episodeByProjectNumber.get(`${variant.projectId}:${item.episodeNumber}`)?.id,
  ).filter(Boolean));
  const progressKind = String(progress?.kind ?? "");
  const executionStarted = ["started", "heartbeat"].includes(progressKind);
  const heartbeatAt = executionStarted ? progress?.createdAt ?? "" : "";
  const heartbeatTime = Date.parse(heartbeatAt);
  const heartbeatLost = variant.status === "generating" && executionStarted && Number.isFinite(heartbeatTime)
    && Date.now() - heartbeatTime > 90_000;
  const effectiveWorkflowStatus = blockedReference || heartbeatLost ? "阻断" : projectAssetWorkflowStatus(variant.status);
  const effectiveReviewStatus = blockedReference || heartbeatLost ? "阻断" : projectAssetReviewStatus(variant.status);
  const hasVerifiedFile = variant.status === "ready" && Boolean(variant.checksum)
    && Boolean(variant.imagePath) && existsSync(variant.imagePath);
  const gate = blockedReference ? "BLOCKED_REFERENCE_CONTENT_MISMATCH"
    : heartbeatLost ? "BLOCKED_AGENT_HEARTBEAT_LOST"
    : variant.status === "validation_failed" ? "BLOCKED_ASSET_QC"
      : variant.status === "generating" ? "WAITING_GENERATION"
        : hasVerifiedFile ? "PASSED" : variant.status === "archived" ? "ARCHIVED" : "WAITING_ASSET";
  const progressCurrent = Number(progress?.current);
  const progressTotal = Number(progress?.total);
  const slotProgress = Number(slot?.generationProgress);
  const progressPercent = progress && Number.isFinite(progressCurrent)
    ? Number.isFinite(progressTotal) && progressTotal > 0
      ? Math.round(100 * progressCurrent / progressTotal)
      : progressCurrent
    : slot && Number.isFinite(slotProgress) ? slotProgress : null;
  const progressStage = String(progress?.metadata?.stage ?? progress?.kind ?? slot?.state ?? variant.status ?? "");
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
    执行阶段: progress?.message ? `${progressStage}｜${progress.message}` : progressStage,
    生成进度: progressPercent == null ? "" : `${Math.max(0, Math.min(100, progressPercent))}%`,
    执行Provider: progress?.metadata?.provider ?? slot?.generationProvider ?? "",
    远端任务ID: slot?.providerTaskId ?? "",
    最后错误: blockedReference ? "继承参考图与其他不同实体共享相同SHA-256，禁止进入正式资产"
      : heartbeatLost ? "Agent已超过90秒未回报进度；飞书素材门禁已阻止下游派单，需要中枢确认"
        : slot?.generationError ?? "",
    故障指纹: blockedReference ? "reference-content-mismatch" : failureFingerprint(slot?.generationProvider, slot?.generationError),
    最后心跳: heartbeatAt,
    素材门禁: gate,
    QC状态: blockedReference ? "FAIL" : variant.status === "ready" ? "PASS" : variant.status === "validation_failed" ? "FAIL" : "UNKNOWN",
    生成提示词: variant.generationPrompt ?? "",
    本地更新时间: variant.updatedAt ?? "",
    ...(projectLink ? { 关联项目: projectLink } : {}),
    ...(episodeLinks ? { 关联剧集: episodeLinks } : {}),
  };
}

async function syncProjectAssetMaster(config, dashboard, context, progressByAsset = new Map()) {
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
        progress: progressByAsset.get(`dramaflow:${variant.id}`) ?? null,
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
const COLLAB_PRIORITIES = new Set(["none", "low", "medium", "high", "urgent"]);
const COLLAB_INBOUND_FIELDS = new Set([
  "标题", "说明", "状态", "优先级", "负责人", "负责人ID", "标签JSON", "开始日期", "截止日期",
]);
const COLLAB_FORBIDDEN_INBOUND_FIELDS = new Set([
  "生产状态", "资产状态", "自动执行", "付费生成", "删除", "删除指令",
]);
function parseJsonList(value) {
  try { const parsed = JSON.parse(value || "[]"); return Array.isArray(parsed) ? parsed.map(String) : []; }
  catch { return []; }
}

function collaborationFields(item, config, context) {
  const project = context.projectById.get(item.projectId);
  const metadata = context.metadataByProject.get(item.projectId);
  const projectLink = linkedRecord(config, "projects", item.projectId);
  const resourceLinks = Array.isArray(item.resourceLinks) ? item.resourceLinks : [];
  const relation = (schemaKey, entityType, transform = (value) => value) => {
    const ids = resourceLinks
      .filter((link) => link.entityType === entityType)
      .map((link) => config.recordMaps?.[schemaKey]?.[transform(link.entityId)])
      .filter(Boolean);
    return ids.length ? [...new Set(ids)].map((id) => ({ id })) : null;
  };
  const episodeLinks = relation("episodes", "episode");
  const assetLinks = relation("projectAssets", "asset_variant", (id) => `dramaflow:${id}`);
  const productionTaskLinks = relation("tasks", "generation_task");
  const incidentLinks = relation("incidents", "incident");
  const approvalLinks = relation("approvals", "approval");
  return {
    协作任务ID: item.id, 任务编号: item.identifier, 项目ID: item.projectId,
    项目编码: metadata?.code ?? "", 项目名称: project?.name ?? item.projectName ?? item.projectId, 标题: item.title,
    说明: item.description, 状态: item.status, 优先级: item.priority, 负责人类型: item.assigneeType ?? "",
    负责人ID: item.assigneeId ?? "", 负责人: item.assigneeName ?? "", 标签JSON: j(item.labels),
    开始日期: item.startDate ?? "", 截止日期: item.dueDate ?? "", 允许Codex自动执行: "否",
    版本: String(item.version), 同步状态: "synced", Codex任务ID: item.codexThreadId ?? "", 更新时间: item.updatedAt,
    ...(projectLink ? { 关联项目: projectLink } : {}),
    ...(episodeLinks ? { 关联剧集: episodeLinks } : {}),
    ...(assetLinks ? { 关联资产: assetLinks } : {}),
    ...(productionTaskLinks ? { 关联生产任务: productionTaskLinks } : {}),
    ...(incidentLinks ? { 关联故障: incidentLinks } : {}),
    ...(approvalLinks ? { 关联审批: approvalLinks } : {}),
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

async function collaborationSnapshots() {
  const { projects } = await taskboard("/api/projects");
  return Promise.all((projects ?? []).filter((project) => project.source !== "jira").map(async (project) => {
    const { tasks } = await taskboard(`/api/tasks?projectId=${encodeURIComponent(project.id)}&archived=false`);
    const items = (tasks ?? []).filter((item) => item.editPolicy !== "engine_fact").map((item) => ({
      ...item,
      projectName: project.name,
      assigneeType: item.assignee?.type ?? "",
      assigneeId: item.assignee?.id ?? "",
      assigneeName: item.assignee?.name ?? "",
      codexThreadId: item.threadId ?? null,
    }));
    const commentGroups = await Promise.all(items.map(async (item) => {
      const { comments } = await taskboard(`/api/tasks/${encodeURIComponent(item.id)}/comments`);
      return (comments ?? []).map((comment) => ({ ...comment, workItemId: item.id }));
    }));
    return { project, items, comments: commentGroups.flat() };
  }));
}

async function collaborationContext(dashboard) {
  const metadataEntries = await Promise.all((dashboard.projects ?? []).map(async (project) => [
    project.id, await projectMetadata(project),
  ]));
  const visibleProjectIds = new Set((dashboard.projects ?? []).map((project) => project.id));
  return {
    metadataByProject: new Map(metadataEntries),
    projectById: new Map((dashboard.projects ?? []).map((project) => [project.id, project])),
    episodeById: new Map((dashboard.episodes ?? [])
      .filter((episode) => visibleProjectIds.has(episode.projectId))
      .map((episode) => [episode.id, episode])),
  };
}

function collaborationConflictRow(id, type, localVersion, remoteVersion, details) {
  const changeId = `conflict:${digest({ id, type, localVersion, remoteVersion, details }).slice(0, 32)}`;
  return {
    key: changeId,
    fields: {
      变更ID: changeId, 协作任务ID: id, 来源: "飞书", 类型: type,
      本地版本: String(localVersion ?? ""), 远端版本: String(remoteVersion ?? ""),
      状态: "已拒绝并留痕", 详情JSON: j(details), 创建时间: new Date().toISOString(),
    },
  };
}

function collaborationEditableValues(fields) {
  return Object.fromEntries([...COLLAB_INBOUND_FIELDS].map((name) => [name, plain(fields[name])]));
}

function collaborationLocalEditableValues(item) {
  return collaborationEditableValues({
    标题: item.title, 说明: item.description, 状态: item.status, 优先级: item.priority,
    负责人: item.assigneeName ?? "", 负责人ID: item.assigneeId ?? "", 标签JSON: j(item.labels),
    开始日期: item.startDate ?? "", 截止日期: item.dueDate ?? "",
  });
}

function preserveCollaborationConflict(config, item, fields, recordId, reason) {
  const snapshot = {
    taskId: item.id, recordId, reason, localVersion: item.version,
    remoteVersion: plain(fields.版本),
    local: collaborationLocalEditableValues(item), remote: collaborationEditableValues(fields),
  };
  const snapshotId = digest(snapshot);
  config.collaborationConflictSnapshots ??= {};
  config.activeCollaborationConflicts ??= {};
  // Keep both complete texts locally even if the remote conflict ledger is unavailable.
  config.collaborationConflictSnapshots[snapshotId] ??= {
    ...snapshot, capturedAt: new Date().toISOString(),
  };
  config.activeCollaborationConflicts[item.id] = { snapshotId, recordId, reason };
  const row = collaborationConflictRow(item.id, reason, item.version, plain(fields.版本), {
    localSnapshotId: snapshotId, recordId, title: plain(fields.标题),
    localDescriptionDigest: digest(item.description ?? ""),
    remoteDescriptionDigest: digest(plain(fields.说明)),
    note: "两边完整可编辑内容已保留本地；本行暂停向飞书覆盖，合并后一致才恢复。",
  });
  row.fields.状态 = "待合并，已保留两份";
  return row;
}

async function pollCollaborationEdits(config) {
  if (!config.tables?.collabTasks) return;
  const snapshots = await collaborationSnapshots();
  const knownProjectIds = new Set(snapshots.map((snapshot) => snapshot.project.id));
  const local = new Map(snapshots.flatMap((snapshot) => snapshot.items).map((item) => [item.id, item]));
  const conflicts = [];
  let conflictStateChanged = false;
  for (const record of allBaseRecords(config, config.tables.collabTasks)) {
    const fields = recordFields(record);
    const recordId = String(record.id ?? record.record_id ?? "");
    const id = plain(fields.协作任务ID);
    const title = plain(fields.标题).trim();
    const projectId = plain(fields.项目ID).trim();
    if (!["", "否"].includes(plain(fields.允许Codex自动执行))) {
      conflicts.push(collaborationConflictRow(
        id || `record:${recordId}`,
        "禁止的自动执行字段",
        local.get(id)?.version ?? "",
        plain(fields.版本),
        { field: "允许Codex自动执行", attemptedValue: plain(fields.允许Codex自动执行) },
      ));
    }
    for (const field of COLLAB_FORBIDDEN_INBOUND_FIELDS) {
      const attemptedValue = plain(fields[field]).trim();
      if (!attemptedValue || attemptedValue === "否") continue;
      conflicts.push(collaborationConflictRow(
        id || `record:${recordId}`,
        "禁止的生产控制字段",
        local.get(id)?.version ?? "",
        plain(fields.版本),
        { field, attemptedValue, allowedFields: [...COLLAB_INBOUND_FIELDS] },
      ));
    }
    if (!id) {
      if (!title || !projectId || !knownProjectIds.has(projectId)) continue;
      const created = await taskboard("/api/tasks", {
        method: "POST",
        actorId: plain(fields.负责人ID) || "feishu-enterprise-member",
        actorName: plain(fields.负责人) || "飞书企业成员",
        body: JSON.stringify({
          projectId, title, description: plain(fields.说明),
          status: COLLAB_STATUSES.has(plain(fields.状态)) ? plain(fields.状态) : "backlog",
          priority: COLLAB_PRIORITIES.has(plain(fields.优先级)) ? plain(fields.优先级) : "medium",
          assigneeTarget: "current-user", labels: parseJsonList(plain(fields.标签JSON)),
          startDate: plain(fields.开始日期) || null, dueDate: plain(fields.截止日期) || null,
        }),
      });
      config.recordMaps.collabTasks ??= {};
      if (recordId) config.recordMaps.collabTasks[created.task.id] = recordId;
      continue;
    }
    const item = local.get(id);
    if (!item) continue;
    const activeConflict = config.activeCollaborationConflicts?.[id];
    // Equal editable content is safe to acknowledge even when only the version differs.
    if (digest(collaborationEditableValues(fields)) === digest(collaborationLocalEditableValues(item))) {
      if (activeConflict) {
        delete config.activeCollaborationConflicts[id];
        conflictStateChanged = true;
      }
      continue;
    }
    const actualDigest = digest(fields);
    const lastOutboundDigest = config.digests?.collabTasks?.[id];
    if (!activeConflict && lastOutboundDigest && actualDigest === lastOutboundDigest) continue;
    const remoteVersion = Number(plain(fields.版本));
    if (activeConflict || !lastOutboundDigest || remoteVersion !== item.version) {
      conflicts.push(preserveCollaborationConflict(config, item, fields, recordId,
        activeConflict?.reason ?? (lastOutboundDigest ? "版本冲突" : "缺少同步基线")));
      conflictStateChanged = true;
      continue;
    }
    const status = plain(fields.状态);
    const priority = plain(fields.优先级);
    await taskboard(`/api/tasks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      actorId: plain(fields.负责人ID) || "feishu-enterprise-member",
      actorName: plain(fields.负责人) || "飞书企业成员",
      body: JSON.stringify({
        version: item.version, title: title || item.title, description: plain(fields.说明),
        status: COLLAB_STATUSES.has(status) ? status : item.status,
        priority: COLLAB_PRIORITIES.has(priority) ? priority : item.priority,
        assigneeTarget: "current-user", labels: parseJsonList(plain(fields.标签JSON)),
        startDate: plain(fields.开始日期) || null, dueDate: plain(fields.截止日期) || null,
      }),
    });
  }
  // Persist before any Lark write: a ledger write failure must not discard the phone draft.
  if (conflictStateChanged) await saveConfig(config);
  if (conflicts.length) await upsertRows(config, "collabChanges", conflicts);
}

async function pollCollaborationComments(config, snapshots) {
  if (!config.tables?.collabComments) return;
  const localComments = new Map(snapshots.flatMap((snapshot) => snapshot.comments).map((item) => [item.id, item]));
  const taskIds = new Set(snapshots.flatMap((snapshot) => snapshot.items).map((item) => item.id));
  config.feishuCommentRecordMap ??= {};
  config.recordMaps.collabComments ??= {};
  for (const record of allBaseRecords(config, config.tables.collabComments)) {
    const fields = recordFields(record);
    const recordId = String(record.id ?? record.record_id ?? "");
    const taskId = plain(fields.协作任务ID).trim();
    const body = plain(fields.评论).trim();
    const statedId = plain(fields.评论ID).trim();
    const mappedId = config.feishuCommentRecordMap[recordId] || statedId;
    if (!recordId || !taskId || !taskIds.has(taskId) || !body) continue;
    const existing = localComments.get(mappedId);
    if (!existing) {
      if (config.feishuCommentRecordMap[recordId]) continue;
      const created = await taskboard(`/api/tasks/${encodeURIComponent(taskId)}/comments`, {
        method: "POST",
        actorId: plain(fields.作者ID) || "feishu-enterprise-member",
        actorName: plain(fields.作者) || "飞书企业成员",
        body: JSON.stringify({ body }),
      });
      config.feishuCommentRecordMap[recordId] = created.comment.id;
      config.recordMaps.collabComments[created.comment.id] = recordId;
      continue;
    }
    const lastOutbound = config.digests?.collabComments?.[existing.id];
    if (!lastOutbound || digest(fields) === lastOutbound || body === existing.body) continue;
    await taskboard(`/api/comments/${encodeURIComponent(existing.id)}`, {
      method: "PATCH",
      actorId: plain(fields.作者ID) || "feishu-enterprise-member",
      actorName: plain(fields.作者) || "飞书企业成员",
      body: JSON.stringify({ version: existing.version, body }),
    });
  }
  await saveConfig(config);
}

async function syncCollaboration(config, dashboard, context) {
  // Other tables can take time to mirror; consume phone edits again immediately before this table.
  await pollCollaborationEdits(config);
  let snapshots = await collaborationSnapshots();
  await pollCollaborationComments(config, snapshots);
  // The inbound comment pass may have changed local text/version; never echo its stale snapshot.
  snapshots = await collaborationSnapshots();
  const items = snapshots.flatMap((snapshot) => snapshot.items)
    .filter((item) => !config.activeCollaborationConflicts?.[item.id]);
  const comments = snapshots.flatMap((snapshot) => snapshot.comments);
  await upsertRows(config, "collabTasks", items.map((item) => ({ key: item.id, fields: collaborationFields(item, config, context) })));
  await upsertRows(config, "collabComments", comments.map((item) => ({ key: item.id, fields: collaborationCommentFields(item, config) })));
}

const CONTROL_ACTION_ALIASES = new Map([
  ["submit_generation", "submit_generation"], ["下单", "submit_generation"], ["生成", "submit_generation"],
  ["pause_batches", "pause_batches"], ["暂停", "pause_batches"],
  ["resume_batches", "resume_batches"], ["恢复", "resume_batches"], ["继续", "resume_batches"],
  ["retry_task", "retry_task"], ["重试", "retry_task"], ["重新生成", "retry_task"],
  ["generate_project_assets", "generate_project_assets"], ["生成项目资产", "generate_project_assets"], ["生成资产图", "generate_project_assets"],
  ["retry_project_assets", "retry_project_assets"], ["重试项目资产", "retry_project_assets"], ["重生失败资产", "retry_project_assets"],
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

function parseJsonValue(value, fallback = null) {
  try { return JSON.parse(plain(value) || "null") ?? fallback; }
  catch { return fallback; }
}

function assignmentBodyFromCommand(config, command) {
  return {
    baseToken: config.baseToken,
    commandId: command.id,
    requestedBy: command.requestedBy,
    action: command.action,
    risk: command.risk,
    projectId: command.projectId ?? null,
    episodeNumbers: (command.episodeNumbers ?? []).map(Number),
    taskIds: (command.taskIds ?? []).map(String),
    platform: command.platform ?? null,
    accountId: command.accountId ?? null,
    requestedHostId: command.requestedHostId ?? null,
    assignedHostId: command.assignedHostId,
    leaderEpoch: Number(command.leaderEpoch),
    requiresApproval: Boolean(command.requiresApproval),
    payload: command.payload ?? {},
    approvalEvidence: config.assignmentApprovalEvidence?.[command.id] ?? null,
  };
}

function assignmentBodyFromFields(config, fields) {
  return {
    baseToken: config.baseToken,
    commandId: plain(fields.命令ID),
    requestedBy: plain(fields.请求人),
    action: plain(fields.动作),
    risk: plain(fields.风险),
    projectId: plain(fields.项目ID) || null,
    episodeNumbers: parseEpisodeNumbers(fields.集数JSON),
    taskIds: parseJsonList(plain(fields.任务IDJSON)),
    platform: plain(fields.平台) || null,
    accountId: plain(fields.账号) || null,
    requestedHostId: plain(fields.指定主机) || null,
    assignedHostId: plain(fields.目标主机),
    leaderEpoch: Number(plain(fields.Leader世代)),
    requiresApproval: plain(fields.需要审批) === "是",
    payload: parseJsonValue(fields.负载JSON, {}),
    approvalEvidence: parseJsonValue(fields.审批证据JSON, null),
  };
}

function assignmentEnvelopeForCommand(config, command) {
  config.assignmentEnvelopes ??= {};
  config.assignmentApprovalEvidence ??= {};
  if (!Object.hasOwn(config.assignmentApprovalEvidence, command.id)) {
    config.assignmentApprovalEvidence[command.id] = command.result ?? null;
  }
  const body = assignmentBodyFromCommand(config, command);
  const cached = config.assignmentEnvelopes[command.id];
  const verification = cached ? verifyControlEnvelope({
    kind: "assignment", body, envelope: cached, secret: controlSigningSecret(),
  }) : { ok: false };
  if (verification.ok) return cached;
  const envelope = createControlEnvelope({
    kind: "assignment",
    body,
    secret: controlSigningSecret(),
    issuedAt: new Date().toISOString(),
    ttlMs: CONTROL_ASSIGNMENT_TTL_MS,
  });
  config.assignmentEnvelopes[command.id] = envelope;
  return envelope;
}

function resultBodyFromFields(config, fields, assignmentEnvelope) {
  const parsedAssignment = parseControlEnvelope(assignmentEnvelope);
  return {
    baseToken: config.baseToken,
    assignmentBodySha256: String(parsedAssignment?.bodySha256 ?? ""),
    commandId: plain(fields.命令ID),
    assignedHostId: plain(fields.目标主机),
    leaderEpoch: Number(plain(fields.Leader世代)),
    status: plain(fields.Worker状态),
    result: parseJsonValue(fields.Worker结果JSON, null),
    errorMessage: plain(fields.Worker错误) || null,
  };
}

function hostHeartbeatBodyFromHost(config, host) {
  return {
    baseToken: config.baseToken,
    hostId: host.id,
    name: host.name,
    role: host.role,
    status: host.status,
    capabilities: host.capabilities ?? { platforms: [], cliBackends: [], maxConcurrency: {} },
    activeLoad: Number(host.activeLoad ?? 0),
    leaderEpoch: Number(host.leaderEpoch ?? 0),
    heartbeatAt: host.lastHeartbeatAt,
  };
}

function hostHeartbeatBodyFromFields(config, fields) {
  return {
    baseToken: config.baseToken,
    hostId: plain(fields.主机ID),
    name: plain(fields.主机名),
    role: plain(fields.角色),
    status: plain(fields.状态),
    capabilities: parseJsonValue(fields.能力JSON, { platforms: [], cliBackends: [], maxConcurrency: {} }),
    activeLoad: Number(plain(fields.负载) || 0),
    leaderEpoch: Number(plain(fields.Leader世代) || 0),
    heartbeatAt: plain(fields.最后心跳),
  };
}

function verifyExecutedAssignment(config, commandId, entry) {
  return verifyExecutedAssignmentEntry({
    entry,
    commandId,
    baseToken: config.baseToken,
    hostId: HOST_ID,
    secret: controlSigningSecret(),
  });
}

function refreshExecutedAssignmentReceipt(entry) {
  const freshness = verifyControlEnvelope({
    kind: "result",
    body: entry.resultBody,
    envelope: entry.resultEnvelope,
    secret: controlSigningSecret(),
  });
  if (freshness.ok) return false;
  if (!/过期/.test(String(freshness.error ?? ""))) {
    throw new Error(`本地终态账本无法刷新：${freshness.error}`);
  }
  const refreshedAt = new Date().toISOString();
  entry.resultEnvelope = createControlEnvelope({
    kind: "result",
    body: entry.resultBody,
    secret: controlSigningSecret(),
    issuedAt: refreshedAt,
    ttlMs: CONTROL_RESULT_TTL_MS,
  });
  entry.refreshedAt = refreshedAt;
  return true;
}

function restoreWorkerReceiptFromLedger(config, record, entry) {
  const id = recordId(record);
  if (!id) throw new Error("无法恢复Worker终态回执：飞书记录ID缺失");
  const result = runLark([
    "base", "+record-batch-update", "--base-token", config.baseToken,
    "--table-id", config.tables.commands,
    "--json", JSON.stringify({ update_records: {
      [id]: {
        Worker状态: entry.resultBody.status,
        Worker结果JSON: j(entry.resultBody.result),
        Worker结果凭证JSON: j(entry.resultEnvelope),
        Worker错误: entry.resultBody.errorMessage ?? "",
        Worker更新时间: entry.refreshedAt ?? entry.recordedAt ?? entry.resultEnvelope.issuedAt,
      },
    } }),
    "--as", BASE_IDENTITY,
  ]);
  const ignored = ignoredFieldsMessage(result);
  if (ignored) throw new Error(`Worker终态回执恢复忽略了字段：${ignored}`);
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
    const variantIds = parseJsonList(plain(fields.资产IDJSON))
      .map((item) => item.replace(/^dramaflow:/, ""))
      .filter((item) => /^[0-9a-f-]{36}$/i.test(item));
    const providerText = plain(fields.Provider).trim().toLowerCase();
    const provider = ["auto", "codex", "grsai"].includes(providerText) ? providerText : "auto";
    const repairVerificationIds = parseJsonList(plain(fields.复检凭证IDJSON))
      .filter((item) => /^[0-9a-f-]{36}$/i.test(item));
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
      || (action === "retry_task" && !taskIds.length)
      || (["generate_project_assets", "retry_project_assets"].includes(action) && !projectId);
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
        payload: {
          sourceRecordId: recordId, rawFields: fields,
          projectMatches: projectMatches.map((item) => ({ id: item.id, name: item.name })),
          variantIds, provider, repairVerificationIds,
        },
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
  if (/超时|超过\s*\d+(?:\.\d+)?\s*分钟|timeout|reconnect|websocket|transport|network|连接|断线/i.test(message)) {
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
          assetId: assetId || null,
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
            projectId: variant.projectId, assetId, stage: "asset_replica_registration", errorCode: "ASSET_FILE_MISSING",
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
              projectId: variant.projectId, assetId, stage: "asset_semantic_preflight", errorCode: "REFERENCE_CONTENT_MISMATCH",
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
            projectId: variant.projectId, assetId, stage: "asset_replica_registration", errorCode: "ASSET_REPLICA_PREFLIGHT_FAILED",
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
  assertEnterpriseTarget(config);
  assertProvisionComplete(config);
  await importRemoteHostHeartbeats(config);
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
  // Mobile screenplay editing must remain available even when a downstream
  // production mirror has a stale schema or select option. Pull edits first,
  // then publish collaboration rows before any production-table writes.
  await pollCollaborationEdits(config);
  await syncCollaboration(config, dashboard, await collaborationContext(dashboard));
  const context = await syncProjectsAndEpisodes(config, dashboard);
  await pollControlCommandCreates(config, context);
  const snapshot = await core("/api/control/snapshot");
  await syncProjectAssetMaster(
    config, dashboard, context, latestProgressBySubject(snapshot, "project_asset"),
  );
  await syncAssetUsage(config, dashboard, context);
  await upsertRows(config, "commands", snapshot.commands.map((item) => {
    const project = context.projectById.get(item.projectId);
    const metadata = context.metadataByProject.get(item.projectId);
    const projectLink = linkedRecord(config, "projects", item.projectId);
    const commandAssetIds = (Array.isArray(item.payload?.variantIds) ? item.payload.variantIds : [])
      .map(String).map((id) => id.startsWith("dramaflow:") ? id : `dramaflow:${id}`);
    const assetLinks = linkedRecords(config, "projectAssets", commandAssetIds);
    if (commandAssetIds.length && (!assetLinks || assetLinks.length !== commandAssetIds.length)) {
      throw new Error(`控制命令 ${item.id} 的资产关联不完整，已停止同步以避免产生假链接`);
    }
    const repairVerificationIds = Array.isArray(item.payload?.repairVerificationIds)
      ? item.payload.repairVerificationIds.map(String)
      : typeof item.payload?.repairVerificationId === "string" ? [item.payload.repairVerificationId] : [];
    const assignmentEnvelope = item.status === "assigned"
      ? assignmentEnvelopeForCommand(config, item)
      : config.assignmentEnvelopes?.[item.id] ?? null;
    return { key: item.id, fields: {
      命令ID: item.id, 状态: item.status, 动作: item.action, 风险: item.risk,
      项目ID: item.projectId ?? "", 项目编码: metadata?.code ?? "", 项目名称: project?.name ?? "",
      集数JSON: j(item.episodeNumbers), 任务IDJSON: j(item.taskIds),
      资产IDJSON: j(item.payload?.variantIds ?? []), Provider: String(item.payload?.provider ?? ""),
      复检凭证IDJSON: j(repairVerificationIds), 修复已复检: b(repairVerificationIds.length > 0),
      平台: item.platform ?? "", 账号: item.accountId ?? "", 指定主机: item.requestedHostId ?? "",
      目标主机: item.assignedHostId ?? "", Leader世代: String(item.leaderEpoch), 需要审批: b(item.requiresApproval),
      请求人: item.requestedBy, 负载JSON: j(item.payload), 调度凭证JSON: assignmentEnvelope ? j(assignmentEnvelope) : "",
      审批证据JSON: j(config.assignmentApprovalEvidence?.[item.id] ?? null),
      结果JSON: j(item.result),
      错误: item.errorMessage ?? "", 更新时间: item.updatedAt,
      ...(projectLink ? { 关联项目: projectLink } : {}),
      ...(assetLinks ? { 关联资产: assetLinks } : {}),
    } };
  }));
  const latestProgress = latestProgressBySubject(snapshot, "task");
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
  const leaderHeartbeatAt = new Date().toISOString();
  const leaderEnvelope = snapshot.leader?.active ? createControlEnvelope({
    kind: "leader",
    body: {
      baseToken: config.baseToken,
      hostId: snapshot.leader.hostId,
      epoch: Number(snapshot.leader.epoch),
      heartbeatAt: leaderHeartbeatAt,
    },
    secret: controlSigningSecret(),
    issuedAt: leaderHeartbeatAt,
    ttlMs: 90_000,
  }) : null;
  await upsertRows(config, "hosts", [
    ...(snapshot.leader?.active ? [{
      key: "leader:dramaflow-control",
      fields: {
        记录ID: "leader:dramaflow-control", 记录类型: "Leader租约", 主机ID: snapshot.leader.hostId,
        主机名: "DramaFlow Control Leader", 角色: "leader", 状态: "active", 平台: "", 账号: "",
        账号标签: "", 负载: "", Leader世代: String(snapshot.leader.epoch), 能力JSON: "",
        最后心跳: leaderHeartbeatAt, 控制凭证JSON: leaderEnvelope ? j(leaderEnvelope) : "",
      },
    }] : []),
    // Each host owns its own heartbeat row. A Leader must not overwrite a
    // remote Worker's signed status with its stale local mirror.
    ...snapshot.hosts.filter((item) => item.id === HOST_ID).map((item) => ({
      key: `host:${item.id}`,
      fields: {
        记录ID: `host:${item.id}`, 记录类型: "主机", 主机ID: item.id, 主机名: item.name, 角色: item.role,
        状态: item.status, 平台: "", 账号: "", 账号标签: "", 负载: String(item.activeLoad),
        Leader世代: String(item.leaderEpoch), 能力JSON: j(item.capabilities), 最后心跳: item.lastHeartbeatAt,
        控制凭证JSON: "",
      },
    })),
    ...snapshot.accountBindings.map((item) => ({
      key: `account:${item.platform}:${item.accountId}`,
      fields: {
        记录ID: `account:${item.platform}:${item.accountId}`, 记录类型: "账号绑定", 主机ID: item.hostId,
        主机名: "", 角色: "", 状态: item.enabled ? "enabled" : "disabled", 平台: item.platform,
        账号: item.accountId, 账号标签: item.label, 负载: "", Leader世代: "", 能力JSON: "", 最后心跳: item.updatedAt,
        控制凭证JSON: "",
      },
    })),
  ]);
  await upsertRows(config, "incidents", snapshot.incidents.map((item) => {
    const evidenceAssetIds = Array.isArray(item.evidence?.assetIds) ? item.evidence.assetIds.map(String) : [];
    const assetIds = [...new Set([item.assetId, item.evidence?.assetId, ...evidenceAssetIds].filter(Boolean).map(String))];
    const project = context.projectById.get(item.projectId);
    const metadata = context.metadataByProject.get(item.projectId);
    const projectLink = linkedRecord(config, "projects", item.projectId);
    const taskLink = linkedRecord(config, "tasks", item.taskId);
    const assetLink = linkedRecords(config, "projectAssets", assetIds);
    return { key: item.id, fields: {
      故障ID: item.id, 指纹: item.fingerprint, 分类: item.category, 项目ID: item.projectId ?? "",
      项目编码: metadata?.code ?? "", 项目名称: project?.name ?? "", 资产ID: assetIds.join("、"),
      任务ID: item.taskId ?? "", 平台: item.platform ?? "", 阶段: item.stage, 错误码: item.errorCode,
      标准消息: item.normalizedMessage, 重复次数: String(item.occurrenceCount), 状态: item.status, 故障流程状态: item.status,
      已隔离: b(item.quarantined), 复检凭证ID: String(item.evidence?.repairVerificationId ?? ""),
      证据JSON: j(item.evidence), 诊断JSON: j(item.diagnosis),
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
  config.lastSuccessfulSync = {
    at: new Date().toISOString(),
    baseToken: config.baseToken,
    schemaVersion: PROVISION_SCHEMA_VERSION,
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
  assertEnterpriseTarget(config);
  assertProvisionComplete(config);
  const dashboard = await core("/api/dashboard");
  await backfillAssetIncidents(dashboard);
  await registerReadyAssetReplicas(dashboard);
  const context = await syncProjectsAndEpisodes(config, dashboard);
  const snapshot = await core("/api/control/snapshot");
  await syncProjectAssetMaster(
    config, dashboard, context, latestProgressBySubject(snapshot, "project_asset"),
  );
  await syncAssetUsage(config, dashboard, context);
  config.lastSuccessfulSync = {
    at: new Date().toISOString(), baseToken: config.baseToken, schemaVersion: PROVISION_SCHEMA_VERSION,
    projects: dashboard.projects?.length ?? 0,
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
  assertEnterpriseTarget(config);
  assertProvisionComplete(config);
  assertManagedFieldType(
    PROJECT_ASSET_SCHEMA,
    "预览",
    readFieldDefinition(config.baseToken, config.tables.projectAssets, "预览"),
  );
  const dashboard = await core("/api/dashboard");
  const context = await syncProjectsAndEpisodes(config, dashboard);
  const snapshot = await core("/api/control/snapshot");
  await syncProjectAssetMaster(
    config, dashboard, context, latestProgressBySubject(snapshot, "project_asset"),
  );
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
    const previewName = `${variant.id}_${String(variant.checksum).slice(0, 16)}.jpg`;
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
    if (converted.status !== 0 || !existsSync(previewPath)) {
      failures.push({
        assetId: key,
        error: `低码率预览转码失败，已禁止回退上传正式原件：${String(converted.stderr || converted.stdout || "sips failed").slice(0, 500)}`,
      });
      continue;
    }
    try {
      runLark([
        "base", "+record-upload-attachment", "--base-token", config.baseToken,
        "--table-id", config.tables.projectAssets, "--record-id", recordId,
        "--field-id", "预览", "--file", `./${basename(previewPath)}`, "--as", BASE_IDENTITY,
      ], { cwd: cacheDirectory });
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

async function importRemoteHostHeartbeats(config) {
  if (!config.baseToken || !config.tables?.hosts) return { imported: 0, rejected: 0 };
  let imported = 0;
  let rejected = 0;
  for (const record of allBaseRecords(config, config.tables.hosts, 400)) {
    const fields = recordFields(record);
    if (plain(fields.记录类型) !== "主机" || plain(fields.主机ID) === HOST_ID) continue;
    const body = hostHeartbeatBodyFromFields(config, fields);
    const envelopeText = plain(fields.控制凭证JSON);
    if (!envelopeText) continue; // Pre-v5/migration rows are inert until their Worker refreshes them.
    const verification = verifyControlEnvelope({
      kind: "host_heartbeat",
      body,
      envelope: envelopeText,
      secret: controlSigningSecret(),
    });
    const heartbeatTime = Date.parse(String(body.heartbeatAt ?? ""));
    const envelopeTime = Date.parse(String(verification.envelope?.issuedAt ?? ""));
    const shapeValid = body.hostId && body.name
      && ["home", "office", "worker"].includes(body.role)
      && ["online", "stale", "offline", "blocked"].includes(body.status)
      && Number.isFinite(body.activeLoad) && body.activeLoad >= 0
      && Number.isFinite(body.leaderEpoch) && body.leaderEpoch >= 0
      && Array.isArray(body.capabilities?.platforms)
      && Array.isArray(body.capabilities?.cliBackends)
      && body.capabilities?.maxConcurrency && typeof body.capabilities.maxConcurrency === "object"
      && Number.isFinite(heartbeatTime)
      && Number.isFinite(envelopeTime)
      && Math.abs(envelopeTime - heartbeatTime) <= 2 * 60_000;
    if (!verification.ok || !shapeValid) {
      // An expired heartbeat is normal offline detection. Other signed-shape or
      // authentication failures are security incidents on the Leader only.
      if (!/过期/.test(String(verification.error ?? ""))) {
        await core("/api/control/incidents/record", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `control-host-heartbeat:${body.hostId || "unknown"}:${digest(envelopeText).slice(0, 24)}`,
            stage: "remote_host_authentication",
            errorCode: "CONTROL_HOST_HEARTBEAT_INVALID",
            message: `Leader拒绝未签名、被篡改或结构异常的远程主机心跳：${verification.error ?? "心跳字段不合法"}`,
            category: "auth_or_risk_control",
            notifyLark: true,
            evidence: { hostId: body.hostId || null, recordId: recordId(record) || null },
          }),
        });
      }
      rejected += 1;
      continue;
    }
    await core("/api/control/hosts/import-heartbeat", {
      method: "POST",
      body: JSON.stringify({
        ...body,
        heartbeatEnvelope: parseControlEnvelope(envelopeText),
      }),
    });
    imported += 1;
  }
  return { imported, rejected };
}

function sharedLeader(config) {
  if (!config.baseToken || !config.tables?.hosts) return null;
  const records = allBaseRecords(config, config.tables.hosts, 400);
  const candidates = records
    .map((record) => recordFields(record))
    .filter((fields) => plain(fields.记录类型) === "Leader租约")
    .flatMap((fields) => {
      const item = {
        hostId: plain(fields.主机ID),
        epoch: Number(plain(fields.Leader世代) || 0),
        heartbeatAt: plain(fields.最后心跳),
      };
      const verification = verifyControlEnvelope({
        kind: "leader",
        body: {
          baseToken: config.baseToken,
          hostId: item.hostId,
          epoch: item.epoch,
          heartbeatAt: item.heartbeatAt,
        },
        envelope: plain(fields.控制凭证JSON),
        secret: controlSigningSecret(),
        // Expiry controls liveness, not epoch memory. Retain the last signed
        // generation so an old Leader cannot restart at an earlier epoch.
        allowExpired: true,
      });
      if (!verification.ok) {
        if (process.env.DRAMAFLOW_LARK_DEBUG === "1") {
          process.stderr.write(`[lark-control] 已忽略未签名或被篡改的Leader租约：${verification.error}\n`);
        }
        return [];
      }
      return [item];
    })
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

async function approvalFromMessage(event, settings, takeoverOnly = false) {
  const match = /^(批准|拒绝)\s*([0-9a-f-]{36})?\s*$/i.exec(event.content.trim());
  if (!match) return null;
  const pendingApprovals = await core("/api/control/approvals?status=pending");
  const approvals = takeoverOnly
    ? pendingApprovals.filter((item) => item.action === "takeover_leader")
    : pendingApprovals;
  const target = match[2] ? approvals.find((item) => item.id === match[2]) : approvals.length === 1 ? approvals[0] : null;
  if (!target) {
    await reply(event.message_id, "无法唯一确定审批项，请发送“批准 <审批ID>”或“拒绝 <审批ID>”。", `approval-missing:${event.message_id}`);
    return { handled: true, target: null, decision: null };
  }
  const decided = await core(`/api/control/approvals/${target.id}/decision`, {
    method: "POST",
    body: JSON.stringify({ approved: match[1] === "批准", decidedBy: settings.ownerOpenId, reason: "飞书管理员消息决策" }),
  });
  let responseText = `审批 ${decided.id} 已${decided.status === "approved" ? "批准" : "拒绝"}。`;
  if (decided.status === "approved" && target.incidentId) {
    responseText += "\n修复候选已获批准，但故障仍保持隔离。请先实际应用修复并完成复检，由片场引擎登记一次性复检凭证；之后在 retry_project_assets 命令中填入资产ID与复检凭证ID。手填“已复检”不会解除隔离，付费重生成仍需单独审批。";
  }
  await reply(event.message_id, responseText, `approval:${event.message_id}`);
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
  const approval = await approvalFromMessage(event, settings, takeoverOnly);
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
  if (!takeoverOnly) await syncSnapshot();
  return leader;
}

async function flushOutbox(settings) {
  if (!settings.chatId) return;
  const config = await loadConfig();
  let notificationStateChanged = false;
  const [outbox, snapshot] = await Promise.all([core("/api/control/outbox?limit=100"), core("/api/control/snapshot")]);
  for (const item of outbox) {
    try {
      const payload = JSON.parse(String(item.payload_json ?? "{}"));
      let text = `DramaFlow：${item.event_type}`;
      let humanTask = false;
      let shouldSend = item.event_type !== "progress";
      if (item.event_type === "progress") {
        const progress = snapshot.progress.find((event) => event.id === payload.progressEventId);
        if (progress) {
          text = `[${progress.kind}] ${progress.message}\n对象：${progress.subjectType}/${progress.subjectId}${progress.hostId ? `\n主机：${progress.hostId}` : ""}`;
          const subjectKey = `${progress.subjectType}/${progress.subjectId}`;
          const kind = String(progress.kind ?? "");
          const state = (config.notificationState ??= { active: {}, warned: {} });
          state.active ??= {};
          state.warned ??= {};

          // 飞书只承担“人在场时需要知道什么”的职责：开始与完成各一次，
          // 同一轮运行的警告只一次。高频心跳、旧快照缺失和中间状态不刷屏。
          if (kind === "started") {
            shouldSend = !state.active[subjectKey];
            state.active[subjectKey] = true;
            notificationStateChanged = true;
          } else if (kind === "completed") {
            shouldSend = Boolean(state.active[subjectKey]);
            delete state.active[subjectKey];
            // 只有一次完整成功后，才把后续新一轮运行视为新的告警周期；
            // 自动重试的再次 started/failed 不会反复打扰用户。
            delete state.warned[subjectKey];
            notificationStateChanged = true;
          } else if (["blocked", "approval_required", "failed"].includes(kind)) {
            shouldSend = !state.warned[subjectKey];
            state.warned[subjectKey] = true;
            humanTask = shouldSend;
            notificationStateChanged = true;
          } else {
            shouldSend = false;
          }
        }
      } else if (item.event_type === "leader.takeover") {
        text = `DramaFlow 控制中枢已由 ${payload.hostId} 人工接管，Leader世代 ${payload.epoch}。`;
      }
      if (shouldSend) {
        await send(settings.chatId, text, String(item.idempotency_key));
        if (humanTask) {
          runLark([
            "task", "+create", "--summary", `DramaFlow 需要处理：${text.split("\n")[0].slice(0, 80)}`,
            "--description", text, "--assignee", settings.ownerOpenId,
            "--idempotency-key", String(item.idempotency_key), "--as", "user",
          ], { allowFailure: true });
        }
      }
      await core(`/api/control/outbox/${item.id}/ack`, { method: "POST", body: "{}" });
    } catch (error) {
      await core(`/api/control/outbox/${item.id}/fail`, { method: "POST", body: JSON.stringify({ message: error.message }) });
    }
  }
  if (notificationStateChanged) await saveConfig(config);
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
  assertProvisionComplete(config);
  let takeover = null;
  let configChanged = false;
  for (const record of allBaseRecords(config, config.tables.commands)) {
    const fields = recordFields(record);
    if (plain(fields.目标主机) !== HOST_ID || plain(fields.状态) !== "assigned") continue;
    const id = plain(fields[schema.primary]);
    if (!id) continue;
    const assignmentEnvelope = plain(fields.调度凭证JSON);
    const assignmentVerification = verifyControlEnvelope({
      kind: "assignment",
      body: assignmentBodyFromFields(config, fields),
      envelope: assignmentEnvelope,
      secret: controlSigningSecret(),
    });
    if (!assignmentVerification.ok) {
      await core("/api/control/incidents/record", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `control-assignment-envelope:${id}:${digest(assignmentEnvelope).slice(0, 24)}`,
          projectId: plain(fields.项目ID) || null,
          stage: "remote_command_authentication",
          errorCode: "CONTROL_ASSIGNMENT_SIGNATURE_INVALID",
          message: `Worker拒绝未签名、过期或被篡改的飞书派单：${assignmentVerification.error}`,
          category: "auth_or_risk_control",
          notifyLark: true,
          evidence: { commandId: id, targetHostId: HOST_ID, leaderEpoch: Number(plain(fields.Leader世代)) },
        }),
      });
      continue;
    }
    config.assignmentEnvelopes ??= {};
    config.assignmentEnvelopes[id] = parseControlEnvelope(assignmentEnvelope);
    configChanged = true;
    const priorWorkerStatus = plain(fields.Worker状态);
    config.executedAssignments ??= {};
    const ledgerEntry = config.executedAssignments[id];
    if (ledgerEntry) {
      const ledgerVerification = verifyExecutedAssignment(config, id, ledgerEntry);
      const sameAssignment = ledgerVerification.ok
        && ledgerEntry.assignmentBodySha256 === assignmentVerification.envelope.bodySha256;
      const receiptRefreshed = sameAssignment
        ? refreshExecutedAssignmentReceipt(ledgerEntry)
        : false;
      if (receiptRefreshed) {
        config.resultEnvelopes ??= {};
        config.resultEnvelopes[id] = ledgerEntry.resultEnvelope;
        await saveConfig(config);
      }
      const baseResultBody = resultBodyFromFields(config, fields, assignmentEnvelope);
      const baseReceipt = EXECUTED_ASSIGNMENT_STATUSES.has(priorWorkerStatus)
        ? verifyControlEnvelope({
            kind: "result",
            body: baseResultBody,
            envelope: plain(fields.Worker结果凭证JSON),
            secret: controlSigningSecret(),
            allowExpired: true,
          })
        : { ok: false, error: "Base终态字段被清空或改回非终态" };
      const sameReceipt = baseReceipt.ok && ledgerVerification.ok
        && controlBodyDigest(baseResultBody) === controlBodyDigest(ledgerEntry.resultBody);
      if (!ledgerVerification.ok || !sameAssignment || !sameReceipt) {
        const reason = !ledgerVerification.ok
          ? ledgerVerification.error
          : !sameAssignment
            ? "同一命令ID出现了不同派单摘要"
            : baseReceipt.error || "Base回执与本地终态账本不一致";
        await core("/api/control/incidents/record", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `control-assignment-replay:${id}:${digest(`${ledgerEntry.assignmentBodySha256}:${assignmentVerification.envelope.bodySha256}:${reason}`).slice(0, 24)}`,
            projectId: plain(fields.项目ID) || null,
            stage: "remote_command_replay_guard",
            errorCode: "CONTROL_ASSIGNMENT_REPLAY_BLOCKED",
            message: `Worker本地终态账本已记录该命令，已禁止再次付费执行：${reason}`,
            category: "auth_or_risk_control",
            notifyLark: true,
            evidence: {
              commandId: id,
              targetHostId: HOST_ID,
              ledgerAssignmentBodySha256: ledgerEntry.assignmentBodySha256 ?? null,
              remoteAssignmentBodySha256: assignmentVerification.envelope.bodySha256,
              priorWorkerStatus: priorWorkerStatus || null,
            },
          }),
        });
      }
      if (ledgerVerification.ok && sameAssignment && (!sameReceipt || receiptRefreshed)) {
        // Fail closed and restore only Worker-owned fields. Leader-owned routing
        // fields remain untouched, so a Base replay cannot resurrect execution.
        restoreWorkerReceiptFromLedger(config, record, ledgerEntry);
      }
      continue;
    }
    if (["completed", "failed", "blocked"].includes(priorWorkerStatus)) {
      const priorResultEnvelope = plain(fields.Worker结果凭证JSON);
      const priorResultBody = resultBodyFromFields(config, fields, assignmentEnvelope);
      const priorResult = verifyControlEnvelope({
        kind: "result",
        body: priorResultBody,
        envelope: priorResultEnvelope,
        secret: controlSigningSecret(),
        allowExpired: true,
      });
      if (!priorResult.ok) {
        await core("/api/control/incidents/record", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `control-worker-replay-receipt:${id}:${digest(priorResultEnvelope).slice(0, 24)}`,
            projectId: plain(fields.项目ID) || null,
            stage: "remote_command_replay_guard",
            errorCode: "CONTROL_RESULT_SIGNATURE_INVALID",
            message: `Worker发现终态回执但验签失败，已禁止重放付费命令：${priorResult.error}`,
            category: "auth_or_risk_control",
            notifyLark: true,
            evidence: { commandId: id, workerStatus: priorWorkerStatus, targetHostId: HOST_ID },
          }),
        });
      } else {
        config.resultEnvelopes ??= {};
        config.resultEnvelopes[id] = parseControlEnvelope(priorResultEnvelope);
        config.executedAssignments[id] = {
          commandId: id,
          assignmentBodySha256: assignmentVerification.envelope.bodySha256,
          resultBody: priorResultBody,
          resultEnvelope: parseControlEnvelope(priorResultEnvelope),
          recordedAt: plain(fields.Worker更新时间) || priorResult.envelope.issuedAt,
        };
        const receiptRefreshed = refreshExecutedAssignmentReceipt(config.executedAssignments[id]);
        if (receiptRefreshed) {
          config.resultEnvelopes[id] = config.executedAssignments[id].resultEnvelope;
        }
        // Persist the recovered replay guard before handling any later record.
        await saveConfig(config);
        if (receiptRefreshed) {
          restoreWorkerReceiptFromLedger(config, record, config.executedAssignments[id]);
        }
      }
      continue;
    }
    const approvalResult = JSON.parse(plain(fields.审批证据JSON) || "null");
    const payload = JSON.parse(plain(fields.负载JSON) || "{}");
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
        requiresApproval: plain(fields.需要审批) === "是",
        payload,
        approvalEvidence: approvalResult,
        assignmentEnvelope: parseControlEnvelope(assignmentEnvelope),
      }),
    });
    if (imported.command.status === "assigned") {
      if (imported.command.action === "takeover_leader") {
        const result = await core(`/api/control/commands/${id}/takeover-assigned`, {
          method: "POST",
          body: JSON.stringify({
            hostId: HOST_ID,
            approvedBy: settings.ownerOpenId,
            approvalId: imported.command.payload.remoteApprovalId,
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
  if (configChanged) await saveConfig(config);
  return takeover;
}

async function reconcileRemoteResults(config) {
  if (!config.baseToken || !config.tables?.commands) return;
  const localCommands = new Map((await core("/api/control/commands")).map((item) => [item.id, item]));
  let configChanged = false;
  for (const record of allBaseRecords(config, config.tables.commands)) {
    const fields = recordFields(record);
    const id = plain(fields.命令ID);
    const remoteStatus = plain(fields.Worker状态);
    const local = localCommands.get(id);
    if (!local || plain(fields.目标主机) === HOST_ID || !["completed", "failed", "blocked"].includes(remoteStatus)) continue;
    if (["completed", "failed", "cancelled"].includes(local.status)) continue;
    if (local.status === remoteStatus) continue;
    const assignmentEnvelope = plain(fields.调度凭证JSON);
    const resultEnvelope = plain(fields.Worker结果凭证JSON);
    const remoteAssignmentBody = assignmentBodyFromFields(config, fields);
    const remoteAssignment = verifyControlEnvelope({
      kind: "assignment",
      body: remoteAssignmentBody,
      envelope: assignmentEnvelope,
      secret: controlSigningSecret(),
      allowExpired: true,
    });
    // The approval evidence is immutable and already covered by the verified
    // assignment. Recover it after a leader restart before reconstructing the
    // local body; never overwrite an existing local value with Base data.
    config.assignmentApprovalEvidence ??= {};
    if (remoteAssignment.ok && !Object.hasOwn(config.assignmentApprovalEvidence, id)) {
      config.assignmentApprovalEvidence[id] = remoteAssignmentBody.approvalEvidence;
      configChanged = true;
    }
    const localAssignment = verifyControlEnvelope({
      kind: "assignment",
      body: assignmentBodyFromCommand(config, local),
      envelope: assignmentEnvelope,
      secret: controlSigningSecret(),
      allowExpired: true,
    });
    const remoteResult = verifyControlEnvelope({
      kind: "result",
      body: resultBodyFromFields(config, fields, assignmentEnvelope),
      envelope: resultEnvelope,
      secret: controlSigningSecret(),
    });
    if (!remoteAssignment.ok || !localAssignment.ok || !remoteResult.ok) {
      const reason = [remoteAssignment, localAssignment, remoteResult]
        .filter((item) => !item.ok).map((item) => item.error).join("；");
      await core("/api/control/incidents/record", {
        method: "POST",
        body: JSON.stringify({
          idempotencyKey: `control-result-envelope:${id}:${digest(resultEnvelope).slice(0, 24)}`,
          projectId: local.projectId,
          stage: "remote_result_authentication",
          errorCode: "CONTROL_RESULT_SIGNATURE_INVALID",
          message: `Leader拒绝未签名、过期或被篡改的Worker结果：${reason}`,
          category: "auth_or_risk_control",
          notifyLark: true,
          evidence: { commandId: id, assignedHostId: plain(fields.目标主机), leaderEpoch: Number(plain(fields.Leader世代)) },
        }),
      });
      continue;
    }
    config.assignmentEnvelopes ??= {};
    config.resultEnvelopes ??= {};
    config.assignmentEnvelopes[id] = parseControlEnvelope(assignmentEnvelope);
    config.resultEnvelopes[id] = parseControlEnvelope(resultEnvelope);
    configChanged = true;
    await core(`/api/control/commands/${id}/reconcile-remote`, {
      method: "POST",
      body: JSON.stringify({
        assignedHostId: plain(fields.目标主机),
        leaderEpoch: Number(plain(fields.Leader世代)),
        status: remoteStatus,
        result: JSON.parse(plain(fields.Worker结果JSON) || "null"),
        errorMessage: plain(fields.Worker错误) || null,
        approvalEvidence: remoteAssignmentBody.approvalEvidence,
        assignmentEnvelope: parseControlEnvelope(assignmentEnvelope),
        resultEnvelope: parseControlEnvelope(resultEnvelope),
      }),
    });
  }
  if (configChanged) await saveConfig(config);
}

async function syncWorkerState() {
  const config = await loadConfig();
  assertEnterpriseTarget(config);
  assertProvisionComplete(config);
  const snapshot = await core("/api/control/snapshot");
  const commandSchema = SYNC_SCHEMAS.find((item) => item.key === "commands");
  const remoteCommands = indexRecordsByPrimary(
    allBaseRecords(config, config.tables.commands), commandSchema, "Worker结果回写",
  );
  const updates = [];
  let executionLedgerChanged = false;
  config.executedAssignments ??= {};
  for (const command of snapshot.commands.filter((item) => item.assignedHostId === HOST_ID)) {
    const remote = remoteCommands.get(command.id);
    if (!remote) continue;
    const remoteFields = recordFields(remote);
    const assignmentEnvelope = plain(remoteFields.调度凭证JSON);
    const assignmentVerification = verifyControlEnvelope({
      kind: "assignment",
      body: assignmentBodyFromFields(config, remoteFields),
      envelope: assignmentEnvelope,
      secret: controlSigningSecret(),
      allowExpired: true,
    });
    if (!assignmentVerification.ok) {
      process.stderr.write(`[lark-worker] 命令 ${command.id} 派单凭证无效，已禁止回写：${assignmentVerification.error}\n`);
      continue;
    }
    let workerStatus = command.status;
    let workerResult = command.result;
    let workerError = command.errorMessage ?? null;
    let workerUpdatedAt = command.updatedAt;
    let resultEnvelope = null;
    const existingLedger = config.executedAssignments[command.id];
    if (existingLedger) {
      const ledgerVerification = verifyExecutedAssignment(config, command.id, existingLedger);
      if (!ledgerVerification.ok
          || existingLedger.assignmentBodySha256 !== assignmentVerification.envelope.bodySha256) {
        const reason = !ledgerVerification.ok
          ? ledgerVerification.error
          : "同一命令ID出现了不同派单摘要";
        await core("/api/control/incidents/record", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `control-worker-ledger-conflict:${command.id}:${digest(reason).slice(0, 24)}`,
            projectId: command.projectId,
            stage: "remote_command_replay_guard",
            errorCode: "CONTROL_ASSIGNMENT_REPLAY_BLOCKED",
            message: `Worker终态账本冲突，已禁止状态降级或再次回写：${reason}`,
            category: "auth_or_risk_control",
            notifyLark: true,
            evidence: {
              commandId: command.id,
              targetHostId: HOST_ID,
              ledgerAssignmentBodySha256: existingLedger.assignmentBodySha256 ?? null,
              remoteAssignmentBodySha256: assignmentVerification.envelope.bodySha256,
            },
          }),
        });
        continue;
      }
      // A terminal local ledger is monotonic: a rebuilt database or mutated
      // Base row cannot downgrade it back to assigned/running/blocked.
      workerStatus = existingLedger.resultBody.status;
      workerResult = existingLedger.resultBody.result;
      workerError = existingLedger.resultBody.errorMessage;
      workerUpdatedAt = existingLedger.refreshedAt ?? existingLedger.recordedAt ?? existingLedger.resultEnvelope.issuedAt;
      if (refreshExecutedAssignmentReceipt(existingLedger)) {
        resultEnvelope = existingLedger.resultEnvelope;
        workerUpdatedAt = existingLedger.refreshedAt;
        config.resultEnvelopes ??= {};
        config.resultEnvelopes[command.id] = resultEnvelope;
        executionLedgerChanged = true;
      }
      resultEnvelope = existingLedger.resultEnvelope;
    }
    const nextFields = {
      ...remoteFields,
      Worker状态: workerStatus,
      Worker结果JSON: j(workerResult),
      Worker错误: workerError ?? "",
      Worker更新时间: workerUpdatedAt,
    };
    if (!existingLedger && EXECUTED_ASSIGNMENT_STATUSES.has(command.status)) {
      const resultBody = resultBodyFromFields(config, nextFields, assignmentEnvelope);
      const recordedAt = new Date().toISOString();
      resultEnvelope = createControlEnvelope({
        kind: "result",
        body: resultBody,
        secret: controlSigningSecret(),
        issuedAt: recordedAt,
        ttlMs: CONTROL_RESULT_TTL_MS,
      });
      config.executedAssignments[command.id] = {
        commandId: command.id,
        assignmentBodySha256: assignmentVerification.envelope.bodySha256,
        resultBody,
        resultEnvelope,
        recordedAt,
      };
      workerUpdatedAt = recordedAt;
      nextFields.Worker更新时间 = recordedAt;
      executionLedgerChanged = true;
      config.resultEnvelopes ??= {};
      config.resultEnvelopes[command.id] = resultEnvelope;
    }
    config.assignmentEnvelopes ??= {};
    config.assignmentEnvelopes[command.id] = parseControlEnvelope(assignmentEnvelope);
    updates.push({
      recordId: recordId(remote),
      fields: {
        Worker状态: workerStatus,
        Worker结果JSON: j(workerResult),
        Worker结果凭证JSON: resultEnvelope ? j(resultEnvelope) : plain(remoteFields.Worker结果凭证JSON),
        Worker错误: workerError ?? "",
        Worker更新时间: workerUpdatedAt,
      },
    });
  }
  // Persist terminal receipts locally before any Base write. This survives a
  // Core database rebuild and prevents a cleared Base row from charging again.
  if (executionLedgerChanged) await saveConfig(config);
  for (let index = 0; index < updates.length; index += 100) {
    const chunk = updates.slice(index, index + 100);
    const result = runLark([
      "base", "+record-batch-update", "--base-token", config.baseToken,
      "--table-id", config.tables.commands,
      "--json", JSON.stringify({ update_records: Object.fromEntries(
        chunk.map((item) => [item.recordId, item.fields]),
      ) }),
      "--as", BASE_IDENTITY,
    ]);
    const ignored = ignoredFieldsMessage(result);
    if (ignored) throw new Error(`Worker命令回写忽略了字段：${ignored}`);
  }
  const host = snapshot.hosts.find((item) => item.id === HOST_ID);
  if (host) {
    const hostHeartbeatBody = hostHeartbeatBodyFromHost(config, host);
    const hostHeartbeatEnvelope = createControlEnvelope({
      kind: "host_heartbeat",
      body: hostHeartbeatBody,
      secret: controlSigningSecret(),
      issuedAt: host.lastHeartbeatAt,
      ttlMs: 2 * 60_000,
    });
    await upsertRows(config, "hosts", [{
      key: `host:${host.id}`,
      fields: {
        记录ID: `host:${host.id}`, 记录类型: "主机", 主机ID: host.id, 主机名: host.name,
        角色: host.role, 状态: host.status, 平台: "", 账号: "", 账号标签: "",
        负载: String(host.activeLoad), Leader世代: String(host.leaderEpoch),
        能力JSON: j(host.capabilities), 最后心跳: host.lastHeartbeatAt, 控制凭证JSON: j(hostHeartbeatEnvelope),
      },
    }]);
  }
  await saveConfig(config);
}

async function runLeader() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli，无法启动飞书事件桥接");
  requireLarkAuth();
  const config = await loadConfig();
  assertEnterpriseTarget(config);
  assertProvisionComplete(config);
  controlSigningSecret();
  const settings = await core("/api/control/settings");
  if (!settings.enabled || !settings.ownerOpenId) throw new Error("请先配置并启用飞书控制，且必须设置唯一管理员 open_id");
  const capabilities = await registerAndHeartbeat();
  const shared = sharedLeader(config);
  if (shared?.epoch) {
    await core("/api/control/leader/observe", { method: "POST", body: JSON.stringify({ epoch: shared.epoch }) });
  }
  if (foreignLeaderBlocks({ hostId: HOST_ID, sharedLeader: shared })) {
    throw new Error(
      `共享控制面的最新已签名Leader为 ${shared.hostId}（世代 ${shared.epoch}，`
      + `${shared.active ? "活跃" : "已过期"}）；本机必须经飞书人工接管生成新世代，禁止自动复活`,
    );
  }
  let leader = await core("/api/control/leader/acquire", { method: "POST", body: JSON.stringify({ hostId: HOST_ID, ttlSeconds: 90 }) });
  if (!leader.acquired) throw new Error(`当前Leader为 ${leader.hostId}，本机不会强开第二个飞书事件订阅`);
  await importRemoteHostHeartbeats(config);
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
  let timerRunning = false;
  const timer = setInterval(async () => {
    if (timerRunning) return;
    timerRunning = true;
    try {
      await core(`/api/control/hosts/${HOST_ID}/heartbeat`, {
        method: "POST", body: JSON.stringify({ capabilities, status: "online" }),
      });
      const cycleConfig = await loadConfig();
      const remoteLeader = sharedLeader(cycleConfig);
      if (foreignLeaderBlocks({ hostId: HOST_ID, sharedLeader: remoteLeader })) {
        if (remoteLeader.epoch > Number(leader.epoch ?? 0)) {
          await core("/api/control/leader/observe", {
            method: "POST", body: JSON.stringify({ epoch: remoteLeader.epoch }),
          });
        }
        throw new Error(
          `Leader租约已丢失，共享控制面的最新已签名Leader为 ${remoteLeader.hostId}`
          + `（世代 ${remoteLeader.epoch}），停止飞书事件订阅`,
        );
      }
      leader = await core("/api/control/leader/acquire", { method: "POST", body: JSON.stringify({ hostId: HOST_ID, ttlSeconds: 90 }) });
      if (!leader.acquired) throw new Error("Leader租约已丢失，停止飞书事件订阅");
      await importRemoteHostHeartbeats(cycleConfig);
      await reconcileRemoteResults(cycleConfig);
      await dispatchQueuedCommands(leader);
      await uploadPreparedTransfers(settings);
      await deleteExpiredDriveTransfers();
      await flushOutbox(settings);
      await syncSnapshot();
    } catch (error) {
      process.stderr.write(`[lark-bridge] ${error.message}\n`);
      if (/Leader租约已丢失/.test(error.message)) child.kill("SIGTERM");
    } finally {
      timerRunning = false;
    }
  }, 30_000);
  await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 || code === null ? resolvePromise() : reject(new Error(`事件订阅退出：${code}`)));
  }).finally(() => clearInterval(timer));
}

async function runTakeoverListener(settings, capabilities, previousLeader, initiallyAuthorized = false) {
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
  let leaderAuthorized = initiallyAuthorized;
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
        const priorEpoch = Number(leader.epoch ?? 0);
        const nextLeader = await handleMessage(
          JSON.parse(line), settings, leader, !leaderAuthorized,
        );
        if (authorizeLeaderTransition({
          alreadyAuthorized: leaderAuthorized,
          hostId: HOST_ID,
          priorEpoch,
          nextLeader,
        })) {
          // Only handleMessage's human-approved takeover path can produce this
          // local higher-epoch active lease while in takeover-only mode.
          leaderAuthorized = true;
        }
        leader = nextLeader;
      }).catch((error) => process.stderr.write(`[lark-takeover] ${error.message}\n`));
    }
  });
  let timerRunning = false;
  const timer = setInterval(async () => {
    if (timerRunning) return;
    timerRunning = true;
    try {
      await core(`/api/control/hosts/${HOST_ID}/heartbeat`, {
        method: "POST", body: JSON.stringify({ capabilities, status: "online" }),
      });
      if (canRenewLeader({ authorized: leaderAuthorized, hostId: HOST_ID, leader })) {
        const cycleConfig = await loadConfig();
        const remoteLeader = sharedLeader(cycleConfig);
        if (foreignLeaderBlocks({ hostId: HOST_ID, sharedLeader: remoteLeader })) {
          if (remoteLeader.epoch > Number(leader.epoch ?? 0)) {
            await core("/api/control/leader/observe", {
              method: "POST", body: JSON.stringify({ epoch: remoteLeader.epoch }),
            });
          }
          throw new Error(
            `备机接管后的Leader租约已丢失：共享控制面最新Leader为 ${remoteLeader.hostId}`
            + `（世代 ${remoteLeader.epoch}）`,
          );
        }
        leader = await core("/api/control/leader/acquire", {
          method: "POST", body: JSON.stringify({ hostId: HOST_ID, ttlSeconds: 90 }),
        });
        if (!leader.acquired) throw new Error("备机接管后的Leader租约已丢失");
        await importRemoteHostHeartbeats(cycleConfig);
        await reconcileRemoteResults(cycleConfig);
        await dispatchQueuedCommands(leader);
        await uploadPreparedTransfers(settings);
        await deleteExpiredDriveTransfers();
        await flushOutbox(settings);
        await syncSnapshot();
      } else {
        const current = sharedLeader(await loadConfig());
        if (current?.active && current.hostId !== HOST_ID) child.kill("SIGTERM");
        await pollAssignments(settings);
        await syncWorkerState();
      }
    } catch (error) {
      process.stderr.write(`[lark-takeover] ${error.message}\n`);
      if (/Leader租约已丢失/.test(error.message)) {
        leaderAuthorized = false;
        child.kill("SIGTERM");
      }
    } finally {
      timerRunning = false;
    }
  }, 30_000);
  await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 || code === null ? resolvePromise() : reject(new Error(`备机事件订阅退出：${code}`)));
  }).finally(() => clearInterval(timer));
}

async function runWorker() {
  if (!larkAvailable()) throw new Error("未安装 lark-cli，无法启动飞书Worker");
  requireLarkAuth();
  const config = await loadConfig();
  assertEnterpriseTarget(config);
  assertProvisionComplete(config);
  controlSigningSecret();
  const settings = await core("/api/control/settings");
  if (!settings.enabled || !settings.ownerOpenId) throw new Error("请先配置飞书控制和唯一管理员 open_id");
  const capabilities = await registerAndHeartbeat();
  for (;;) {
    try {
      await core(`/api/control/hosts/${HOST_ID}/heartbeat`, { method: "POST", body: JSON.stringify({ capabilities, status: "online" }) });
      const takeover = await pollAssignments(settings);
      await syncWorkerState();
      const current = sharedLeader(await loadConfig());
      if (takeover) {
        await runTakeoverListener(settings, capabilities, takeover, true);
      } else if (current?.active && current.hostId === HOST_ID) {
        const localLeader = (await core("/api/control/snapshot")).leader;
        const locallyAuthorized = localLeader?.active
          && localLeader.hostId === HOST_ID
          && Number(localLeader.epoch) === Number(current.epoch);
        if (locallyAuthorized) {
          await runTakeoverListener(settings, capabilities, current, true);
        } else {
          process.stderr.write(
            `[lark-worker] 共享表声称本机为Leader，但本地缺少同世代租约/已验签接管结果，禁止自动获取领导权\n`,
          );
        }
      } else if (!current?.active) {
        // Preserve the last signed epoch even when the lease is inactive. The
        // listener remains takeover-only and can advance the epoch only after
        // a verified human approval; it never self-acquires from Base state.
        await runTakeoverListener(settings, capabilities, current ?? null, false);
      }
    } catch (error) {
      process.stderr.write(`[lark-worker] ${error.message}\n`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30_000));
  }
}

async function status() {
  const [settings, snapshot, config] = await Promise.all([
    core("/api/control/settings"), core("/api/control/snapshot"), loadConfig(),
  ]);
  const requiredTables = SYNC_SCHEMAS.map((schema) => schema.key);
  const missingTables = requiredTables.filter((key) => !config.tables?.[key]);
  const missingViews = VIEW_SPECS
    .map((spec) => `${spec.schemaKey}:${spec.name}`)
    .filter((key) => !config.views?.[key]);
  const auth = larkAuthPreflight();
  let signingError = null;
  try { controlSigningSecret(); } catch (error) { signingError = String(error?.message ?? error); }
  const settingsBaseMismatch = Boolean(config.baseToken && settings.baseToken !== config.baseToken);
  const fingerprintMismatch = Boolean(
    config.baseToken
    && config.baseFingerprint !== baseFingerprint(config.baseToken),
  );
  const degradedReasons = [
    ...(missingTables.length ? [`未绑定表：${missingTables.join("、")}`] : []),
    ...(!isProvisionComplete(config) ? ["当前 Base 未完成关系字段/视图验证，需重新执行 lark:enterprise:init"] : []),
    ...(missingViews.length ? [`未验证视图：${missingViews.join("、")}`] : []),
    ...(settingsBaseMismatch ? ["片场引擎控制设置与桥接配置绑定了不同 Base"] : []),
    ...(fingerprintMismatch ? ["企业 Base 指纹缺失或不匹配，写同步已锁定"] : []),
    ...(!auth.ok ? [`lark-cli 授权不可用：${auth.message}`] : []),
    ...(signingError ? [signingError] : []),
    ...(!settings.ownerOpenId ? ["未配置企业管理员open_id"] : []),
    ...(!settings.chatId ? ["未配置控制群chat_id，主动消息暂停"] : []),
    ...(!settings.driveFolderToken ? ["未配置临时云空间folder_token，素材包/预览上传暂停"] : []),
  ];
  const safeProvisionState = config.provisionState ? {
    status: config.provisionState.status,
    schemaVersion: config.provisionState.schemaVersion,
    larkProfile: config.provisionState.larkProfile ?? null,
    identity: config.provisionState.identity ?? null,
    relations: config.provisionState.relations ?? 0,
    views: config.provisionState.views ?? 0,
    baseMatchesConfig: config.provisionState.baseToken === config.baseToken,
    startedAt: config.provisionState.startedAt ?? null,
    completedAt: config.provisionState.completedAt ?? null,
  } : null;
  const safeLastSuccessfulSync = { ...(config.lastSuccessfulSync ?? {}) };
  delete safeLastSuccessfulSync.baseToken;
  return {
    larkCliInstalled: larkAvailable(),
    larkAuth: auth,
    health: degradedReasons.length ? "degraded" : "healthy",
    degradedReasons,
    settings: {
      enabled: Boolean(settings.enabled),
      hostId: settings.hostId,
      hostRole: settings.hostRole,
      baseConfigured: Boolean(settings.baseToken),
      ownerConfigured: Boolean(settings.ownerOpenId),
      chatConfigured: Boolean(settings.chatId),
      driveFolderConfigured: Boolean(settings.driveFolderToken),
      controlSigningConfigured: !signingError,
    },
    hostId: HOST_ID,
    hostRole: HOST_ROLE,
    leader: snapshot.leader,
    pendingCommands: snapshot.commands.filter((item) => !["completed", "failed", "cancelled"].includes(item.status)).length,
    openIncidents: snapshot.incidents.filter((item) => !["resolved", "ignored"].includes(item.status)).length,
    pendingApprovals: snapshot.approvals.filter((item) => item.status === "pending").length,
    provisionState: safeProvisionState,
    tableBindings: {
      required: requiredTables.length, missing: missingTables, bound: Object.keys(config.tables ?? {}),
      requiredViews: VIEW_SPECS.length, missingViews,
    },
    lastSuccessfulSync: Object.keys(safeLastSuccessfulSync).length ? safeLastSuccessfulSync : null,
  };
}

let releaseProcessLock = null;
try {
  if (COMMAND !== "status" && LARK_PROFILE !== "dramaflow-enterprise") {
    throw new Error("写同步必须显式设置 DRAMAFLOW_LARK_PROFILE=dramaflow-enterprise");
  }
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
