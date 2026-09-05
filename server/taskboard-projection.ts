import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

type Row = Record<string, unknown>;

export type TaskboardStatus =
  | "backlog"
  | "todo"
  | "in_progress"
  | "in_review"
  | "blocked"
  | "done"
  | "canceled";

export interface TaskboardResourceLink {
  provider: "dramaflow" | "feishu" | "local";
  entityType: string;
  entityId: string;
  label: string;
  status?: string | null;
  url?: string | null;
  path?: string | null;
  thumbnailUrl?: string | null;
}

export interface TaskboardProjectionItem {
  externalId: string;
  entityType: string;
  entityId: string;
  title: string;
  description: string;
  status: TaskboardStatus;
  priority: "none" | "urgent" | "high" | "medium" | "low";
  labels: string[];
  sourceVersion: string;
  editPolicy: "engine_fact" | "collaboration";
  startDate: string | null;
  dueDate: string | null;
  parentExternalId?: string | null;
  blocksExternalIds?: string[];
  relatedExternalIds?: string[];
  resourceLinks: TaskboardResourceLink[];
}

function rows(database: DatabaseSync, sql: string, ...values: SQLInputValue[]) {
  return database.prepare(sql).all(...values) as Row[];
}

function first(database: DatabaseSync, sql: string, ...values: SQLInputValue[]) {
  return database.prepare(sql).get(...values) as Row | undefined;
}

function text(value: unknown) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function number(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function versionOf(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

function episodeExternalId(numberValue: number) {
  return `episode:${String(numberValue).padStart(3, "0")}`;
}

function qaRunExternalId(episodeNumber: number) {
  return `integration_qa:episode:${String(episodeNumber).padStart(3, "0")}`;
}

const qaEventTitles: Record<string, string> = {
  task_created: "创建隔离 QA 任务",
  resources_bound: "绑定真实资源",
  preflight: "预检正式稿校验和",
  mock_submitted: "模拟提交",
  mock_generated: "模拟生成",
  mock_downloaded: "模拟下载",
  review_approved: "审核通过",
  review_rejected: "审核驳回",
  revision_created: "创建返工版本",
  mock_rough_cut_handoff: "模拟粗剪交接",
};

function generationStatus(status: string): TaskboardStatus {
  if (["approved", "accepted", "generated"].includes(status)) return "done";
  if (["archived", "canceled"].includes(status)) return "canceled";
  if (["awaiting_review", "needs_review"].includes(status)) return "in_review";
  if (["submitting", "queued", "generating", "downloading", "validating", "retry_wait"].includes(status)) return "in_progress";
  if (["failed", "blocked", "needs_reconcile", "validation_failed"].includes(status)) return "blocked";
  if (["ready", "prompt_ready"].includes(status)) return "todo";
  return "backlog";
}

function assetStatus(status: string): TaskboardStatus {
  if (status === "ready") return "done";
  if (status === "needs_review") return "in_review";
  if (status === "generating") return "in_progress";
  if (status === "needs_generation") return "backlog";
  if (["validation_failed", "needs_reference"].includes(status)) return "blocked";
  if (status === "archived") return "canceled";
  return "backlog";
}

function jsonObject(value: unknown): Row {
  try {
    const parsed: unknown = JSON.parse(text(value) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : {};
  } catch {
    return {};
  }
}

const assetStateNames: Record<string, string> = {
  needs_generation: "待生成", generating: "正在生成", needs_reference: "缺少参考图",
  needs_review: "等待你验收", validation_failed: "校验未通过", ready: "已就绪", archived: "已归档",
};

function assetName(asset: Row) {
  return [text(asset.canonical_name), text(asset.label) || text(asset.variant_code)].filter(Boolean).join(" · ");
}

function engineUrl(projectId: string, entityType: string, entityId: string) {
  const query = new URLSearchParams({ projectId, entityType, entityId });
  return `http://127.0.0.1:3000/?${query.toString()}`;
}

export function buildTaskboardProjection(database: DatabaseSync, projectId: string) {
  const project = first(
    database,
    "SELECT id, name, root_path, updated_at FROM projects WHERE id = ? AND archived_at IS NULL",
    projectId,
  );
  if (!project) return null;

  const episodes = rows(database, `
    SELECT
      episodes.id,
      episodes.number,
      episodes.title,
      COUNT(DISTINCT storyboard_scopes.id) AS scope_count,
      COUNT(DISTINCT storyboard_shots.id) AS shot_count,
      COUNT(DISTINCT tasks.id) AS generation_task_count,
      COUNT(DISTINCT CASE
        WHEN storyboard_shots.status IN ('generated', 'approved') THEN storyboard_shots.id
      END) AS completed_shot_count,
      COUNT(DISTINCT CASE
        WHEN storyboard_shots.status IN ('blocked', 'failed') THEN storyboard_shots.id
      END) AS blocked_shot_count,
      MAX(COALESCE(storyboard_shots.updated_at, storyboard_scopes.updated_at, projects.updated_at)) AS source_updated_at
    FROM episodes
    JOIN projects ON projects.id = episodes.project_id
    LEFT JOIN storyboard_scopes
      ON storyboard_scopes.episode_id = episodes.id
      AND storyboard_scopes.kind != 'integration_test'
    LEFT JOIN storyboard_shots
      ON storyboard_shots.scope_id = storyboard_scopes.id
    LEFT JOIN tasks
      ON tasks.scope_id = storyboard_scopes.id
    WHERE episodes.project_id = ?
    GROUP BY episodes.id, episodes.number, episodes.title
    ORDER BY episodes.number
  `, projectId);

  const occurrences = rows(database, `
    SELECT
      project_asset_variants.id AS variant_id,
      project_asset_variants.status,
      project_asset_variants.label,
      project_asset_variants.variant_code,
      project_asset_variants.variant_type,
      project_asset_variants.image_path,
      project_asset_variants.checksum,
      project_asset_variants.updated_at,
      project_asset_definitions.id AS definition_id,
      project_asset_definitions.kind,
      project_asset_definitions.canonical_name,
      GROUP_CONCAT(DISTINCT project_asset_occurrences.episode_number) AS episode_numbers
    FROM project_asset_variants
    JOIN project_asset_definitions
      ON project_asset_definitions.id = project_asset_variants.asset_id
    LEFT JOIN project_asset_occurrences
      ON project_asset_occurrences.variant_id = project_asset_variants.id
    WHERE project_asset_variants.project_id = ?
    GROUP BY project_asset_variants.id
    ORDER BY project_asset_definitions.kind, project_asset_definitions.canonical_name, project_asset_variants.variant_code
  `, projectId);

  const shots = rows(database, `
    SELECT storyboard_shots.*, episodes.number AS episode_number
    FROM storyboard_shots
    JOIN storyboard_scopes ON storyboard_scopes.id = storyboard_shots.scope_id
    JOIN episodes ON episodes.id = storyboard_shots.episode_id
    WHERE storyboard_shots.project_id = ? AND storyboard_scopes.kind != 'integration_test'
    ORDER BY episodes.number, storyboard_shots.shot_number
  `, projectId);

  const generationTasks = rows(database, `
    SELECT tasks.*, episodes.number AS episode_number
    FROM tasks
    JOIN storyboard_scopes ON storyboard_scopes.id = tasks.scope_id
    JOIN episodes ON episodes.id = tasks.episode_id
    WHERE tasks.project_id = ? AND storyboard_scopes.kind != 'integration_test'
    ORDER BY episodes.number, tasks.shot_number, tasks.version
  `, projectId);

  const incidents = rows(database, `
    SELECT * FROM incidents
    WHERE project_id = ? AND status NOT IN ('resolved', 'ignored')
    ORDER BY last_seen_at DESC
  `, projectId);
  const pendingApprovals = rows(database, `
    SELECT a.* FROM approval_decisions a
    JOIN incidents i ON i.id = a.incident_id
    WHERE i.project_id = ? AND a.status = 'pending' AND a.expires_at > ?
    ORDER BY a.created_at DESC
  `, projectId, new Date().toISOString());

  const qaRuns = rows(database, `
    SELECT r.*, e.number AS episode_number, s.code AS scope_code
    FROM integration_qa_runs r
    JOIN episodes e ON e.id = r.episode_id
    JOIN storyboard_scopes s ON s.id = r.scope_id
    WHERE r.project_id = ?
    ORDER BY e.number, r.created_at
  `, projectId);

  const qaEvents = rows(database, `
    SELECT q.*, r.episode_id, e.number AS episode_number
    FROM integration_qa_events q
    JOIN integration_qa_runs r ON r.id = q.run_id
    JOIN episodes e ON e.id = r.episode_id
    WHERE r.project_id = ?
    ORDER BY e.number, q.sequence
  `, projectId);

  const items: TaskboardProjectionItem[] = [];
  const pendingAssets = occurrences.filter((item) => [
    "validation_failed", "needs_generation", "needs_reference", "needs_review", "generating",
  ].includes(text(item.status)));
  const activeAssets = occurrences.filter((item) => text(item.status) !== "archived");
  const assetCounts = new Map<string, number>();
  for (const asset of activeAssets) {
    const status = text(asset.status);
    assetCounts.set(status, (assetCounts.get(status) ?? 0) + 1);
  }
  const assetSummary = [...assetCounts].map(([status, count]) => `${assetStateNames[status] || status} ${count} 项`).join(" · ");

  items.push({
    externalId: "stage:asset-qc",
    entityType: "project_stage",
    entityId: `${projectId}:asset-qc`,
    title: `资产准备 · ${assetCounts.get("ready") ?? 0}/${activeAssets.length} 项就绪`,
    description: `${assetSummary || "尚未建立资产计划"}\n\n待生成不等于故障，也不表示已经开始运行。只有缺少参考或需要验收的事项会进入“需要你处理”；校验失败和提交结果不明保留在系统排查中，未经确认不会再次付费生成。`,
    status: assetCounts.get("generating") ? "in_progress" : pendingAssets.length || !activeAssets.length ? "backlog" : "done",
    priority: "none",
    labels: ["片场事实", "资产QC", "制作计划"],
    sourceVersion: versionOf({ project: project.updated_at, assets: occurrences.map((item) => [item.variant_id, item.status, item.updated_at]) }),
    editPolicy: "engine_fact",
    startDate: null,
    dueDate: null,
    resourceLinks: [{
      provider: "dramaflow",
      entityType: "project",
      entityId: projectId,
      label: text(project.name),
      status: pendingAssets.length || !activeAssets.length ? "PREPARING" : "READY",
      url: engineUrl(projectId, "project", projectId),
      path: text(project.root_path),
    }],
  });

  for (const episode of episodes) {
    const episodeNumber = number(episode.number);
    const scopeCount = number(episode.scope_count);
    const shotCount = number(episode.shot_count);
    const completed = number(episode.completed_shot_count);
    const blocked = number(episode.blocked_shot_count);
    const status: TaskboardStatus = !scopeCount
      ? "backlog"
      : blocked > 0
        ? "blocked"
        : shotCount === 0
          ? "backlog"
          : completed === shotCount
            ? "done"
            : "in_progress";
    const externalId = episodeExternalId(episodeNumber);
    const episodeAssets = occurrences.filter((item) => text(item.episode_numbers).split(",").includes(String(episodeNumber)));
    const episodeBroken = episodeAssets.filter((item) => assetStatus(text(item.status)) === "blocked");
    items.push({
      externalId,
      entityType: "episode",
      entityId: text(episode.id),
      title: `EP${String(episodeNumber).padStart(3, "0")} · ${text(episode.title) || `第 ${episodeNumber} 集`}`,
      description: `${scopeCount} 个正式 scope · ${shotCount} 个 Shot · ${number(episode.generation_task_count)} 个生成任务 · ${episodeAssets.length} 个关联资产${episodeBroken.length ? ` · ${episodeBroken.length} 个资产阻塞` : ""}`,
      status,
      priority: status === "blocked" ? "high" : "medium",
      labels: ["片场事实", "剧集", "制作计划", `EP${String(episodeNumber).padStart(3, "0")}`],
      sourceVersion: versionOf(episode),
      editPolicy: "engine_fact",
      startDate: null,
      dueDate: null,
      resourceLinks: [{
        provider: "dramaflow",
        entityType: "episode",
        entityId: text(episode.id),
        label: `EP${String(episodeNumber).padStart(3, "0")}`,
        status,
        url: engineUrl(projectId, "episode", text(episode.id)),
      }],
    });
  }

  for (const asset of pendingAssets) {
    const status = text(asset.status);
    // Ungenerated assets belong to the preparation summary, not hundreds of alerts.
    if (status === "needs_generation") continue;
    const episodeNumbers = text(asset.episode_numbers)
      .split(",")
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0)
      .sort((left, right) => left - right);
    const variantName = text(asset.label) || text(asset.variant_code);
    items.push({
      externalId: `asset_variant:${text(asset.variant_id)}`,
      entityType: "asset_variant",
      entityId: text(asset.variant_id),
      title: `${assetStateNames[status] || "资产待处理"} · ${assetName(asset)}`,
      description: [
        status === "needs_reference" ? "需要你提供或选择正确的参考图，系统不能自行决定角色或道具的外观。"
          : status === "needs_review" ? "图片已进入验收环节，需要你确认外观和连续性是否符合要求。"
            : status === "generating" ? "当前登记为生成中，无需重复点击。系统需要核对原任务结果，未确认前不会重新提交。"
              : "资产校验未通过，保留在系统排查中；这不是一条要求你阅读日志或立即批准重生成的待办。",
        `影响范围：${episodeNumbers.map((value) => `EP${String(value).padStart(3, "0")}`).join("、") || "项目级资产"}`,
        `下一步：${status === "needs_reference" ? "在资产库补充参考图。" : status === "needs_review" ? "在资产库查看图片，再决定通过或返工。" : "先核对现有图片、原始任务结果与校验原因；如确需付费重生成，再单独请求确认。"}`,
      ].join("\n\n"),
      status: assetStatus(status),
      priority: ["needs_reference", "needs_review"].includes(status) ? "high" : "low",
      labels: ["片场事实", ["needs_reference", "needs_review"].includes(status) ? "待你确认" : "系统处理", text(asset.kind)],
      sourceVersion: versionOf([asset.status, asset.checksum, asset.image_path, asset.updated_at]),
      editPolicy: "engine_fact",
      startDate: null,
      dueDate: null,
      parentExternalId: "stage:asset-qc",
      relatedExternalIds: episodeNumbers.map(episodeExternalId),
      resourceLinks: [{
        provider: "dramaflow",
        entityType: "asset_variant",
        entityId: text(asset.variant_id),
        label: `${text(asset.canonical_name)}${variantName ? ` · ${variantName}` : ""}`,
        status,
        url: engineUrl(projectId, "asset_variant", text(asset.variant_id)),
        path: text(asset.image_path) || null,
        thumbnailUrl: text(asset.image_path) ? `http://127.0.0.1:4317/api/project-asset-variants/${encodeURIComponent(text(asset.variant_id))}/file` : null,
      }],
    });
  }

  for (const shot of shots) {
    const status = generationStatus(text(shot.status));
    if (["done", "canceled"].includes(status)) continue;
    const episodeNumber = number(shot.episode_number);
    items.push({
      externalId: `shot:${text(shot.id)}`,
      entityType: "storyboard_shot",
      entityId: text(shot.id),
      title: `EP${String(episodeNumber).padStart(3, "0")} Shot ${String(number(shot.shot_number)).padStart(2, "0")} · ${text(shot.title)}`,
      description: text(shot.generation_error) || text(shot.source_text).slice(0, 1200),
      status,
      priority: status === "blocked" ? "high" : "medium",
      labels: ["片场事实", "Shot", status === "in_review" ? "待你确认" : "系统处理"],
      sourceVersion: versionOf([shot.status, shot.generation_progress, shot.updated_at]),
      editPolicy: "engine_fact",
      startDate: null,
      dueDate: null,
      parentExternalId: episodeExternalId(episodeNumber),
      resourceLinks: [{
        provider: "dramaflow",
        entityType: "storyboard_shot",
        entityId: text(shot.id),
        label: `Shot ${number(shot.shot_number)}`,
        status: text(shot.status),
        url: engineUrl(projectId, "storyboard_shot", text(shot.id)),
        path: text(shot.output_path) || null,
      }],
    });
  }

  for (const task of generationTasks) {
    const status = generationStatus(text(task.status));
    if (["done", "canceled"].includes(status)) continue;
    const episodeNumber = number(task.episode_number);
    items.push({
      externalId: `generation_task:${text(task.id)}`,
      entityType: "generation_task",
      entityId: text(task.id),
      title: `EP${String(episodeNumber).padStart(3, "0")} 生成任务 · Shot ${number(task.shot_number)} · v${number(task.version)}`,
      description: text(task.error_message) || `平台：${text(task.assigned_platform) || text(task.platform)}\n远端任务：${text(task.remote_id) || "尚未提交"}`,
      status,
      priority: status === "blocked" ? "urgent" : "medium",
      labels: ["片场事实", "生成任务", status === "in_review" ? "待你确认" : "系统处理"],
      sourceVersion: versionOf([task.status, task.version, task.updated_at, task.remote_id]),
      editPolicy: "engine_fact",
      startDate: text(task.created_at).slice(0, 10) || null,
      dueDate: null,
      parentExternalId: episodeExternalId(episodeNumber),
      resourceLinks: [{
        provider: "dramaflow",
        entityType: "generation_task",
        entityId: text(task.id),
        label: text(task.id),
        status: text(task.status),
        url: engineUrl(projectId, "generation_task", text(task.id)),
      }],
    });
  }

  const assetsById = new Map(occurrences.map((asset) => [text(asset.variant_id), asset]));
  const tasksById = new Map(rows(database, "SELECT * FROM tasks WHERE project_id = ?", projectId).map((task) => [text(task.id), task]));
  const incidentGroups = new Map<string, { incidents: Row[]; assets: Row[]; human: boolean; historical: boolean; kind: string }>();
  for (const incident of incidents) {
    const evidence = jsonObject(incident.evidence_json);
    const ids = [...new Set([
      text(evidence.assetId),
      ...(Array.isArray(evidence.assetIds) ? evidence.assetIds.map(text) : []),
    ].filter(Boolean).map((id) => id.replace(/^dramaflow:/, "")))];
    const linkedAssets = ids.map((id) => assetsById.get(id));
    const task = tasksById.get(text(incident.task_id));
    const historical = (ids.length > 0 && linkedAssets.every((asset) => asset && (
      asset.status === "archived" || (asset.status === "ready" && Date.parse(text(asset.updated_at)) > Date.parse(text(incident.last_seen_at)))
    ))) || Boolean(task && (
      ["archived", "canceled"].includes(text(task.status))
      || (task.status === "approved" && Date.parse(text(task.updated_at)) > Date.parse(text(incident.last_seen_at)))
    ));
    const approval = pendingApprovals.find((item) => item.incident_id === incident.id);
    const code = text(incident.error_code);
    const category = text(incident.category);
    const kind = approval ? "approval" : code === "REFERENCE_CONTENT_MISMATCH" ? "reference"
      : category === "auth_or_risk_control" ? "login"
        : category === "resource_limit" && /quota|余额|积分|预算|欠费/i.test(`${code} ${text(incident.normalized_message)}`) ? "budget"
          : category === "unknown_submission" || /GENERATION_(FAILED|NETWORK_TIMEOUT)/.test(code) ? "submission"
              : category === "image_semantic_quality" || category === "output_quality" ? "quality" : "technical";
    const human = !historical && ["login", "budget", "approval"].includes(kind);
    // Group only the same cause and decision boundary; keep every original evidence link.
    const key = `${historical ? "history" : human ? "human" : "system"}:${kind}:${category}:${code}:${text(incident.platform)}`;
    const group = incidentGroups.get(key) ?? { incidents: [], assets: [], human, historical, kind };
    group.incidents.push(incident);
    for (const asset of linkedAssets) {
      if (asset && !group.assets.some((item) => item.variant_id === asset.variant_id)) group.assets.push(asset);
    }
    incidentGroups.set(key, group);
  }
  for (const [key, group] of incidentGroups) {
    const { human, historical, kind } = group;
    const title = historical ? "历史故障记录"
      : kind === "reference" ? "参考图绑定待核验"
        : kind === "login" ? "完成平台登录或验证"
          : kind === "budget" ? "确认平台额度或预算"
            : kind === "approval" ? "确认修复方案"
              : kind === "submission" ? "生成结果待核实"
                : kind === "quality" ? "图片校验待排查" : "系统异常待排查";
    const names = [...new Set(group.assets.map(assetName))];
    if (!names.length) {
      for (const incident of group.incidents) {
        const name = text(jsonObject(incident.evidence_json).entityName);
        if (name && !names.includes(name)) names.push(name);
      }
    }
    const impact = names.length ? names.slice(0, 12).join("、") + (names.length > 12 ? `等 ${names.length} 项资产` : "") : "本项目的相关生产任务（影响范围仍需核实）";
    const next = historical ? "关联资产已就绪或归档；保留原始记录供追溯，不要求你重复处理。"
      : kind === "reference" ? "先核对现有图片内容、来源与绑定关系。只有确实缺少可用参考或需要选择外观时，才请你提供或选择图片；不要求你直接处理校验和错误。"
        : kind === "login" ? "打开系统设置，完成对应平台登录或验证。系统不会代替你绕过验证码。"
          : kind === "budget" ? "在平台确认可用额度，再决定是否调整预算或等待额度恢复；这里不会自动充值。"
            : kind === "approval" ? "核对下方仍有效的修复请求，确认影响范围和费用后再审批；打开详情不等于批准。"
              : kind === "submission" ? "先由系统排查原任务记录、已有图片与提交结果。结果未核实前保持暂停，不再盲目提交；确认确需再次付费时才向你申请。"
                : "先按现有规格核查素材和错误原因。暂不需要你阅读技术日志；如确需更换参考、修改要求或付费重生成，再提出明确请求。";
    const approvals = pendingApprovals.filter((approval) => group.incidents.some((incident) => incident.id === approval.incident_id));
    const technical = group.incidents.map((incident) => [
      `记录：${text(incident.id)}`,
      `错误：${text(incident.error_code)} · ${text(incident.stage)}`,
      `原始原因：${text(incident.normalized_message)}`,
      `发生 ${number(incident.occurrence_count)} 次；最后记录 ${text(incident.last_seen_at)}`,
    ].join("\n")).join("\n\n");
    items.push({
      externalId: `incident_group:${versionOf([projectId, key])}`,
      entityType: "incident",
      entityId: text(group.incidents[0].id),
      title: `${title}${names.length ? ` · ${names.length} 项资产` : ` · ${group.incidents.length} 类记录`}`,
      description: [
        historical ? "关联对象已有后续状态，这些旧记录不再作为当前阻碍。"
          : kind === "reference" ? "不同资产共用了同一份参考图片，需要先检查是否绑定错误，目前没有需要你决定的操作。"
            : human ? "这件事需要你的选择或授权，系统无法自行决定。" : "这是待排查的系统事项，目前没有需要你作出的决定；不表示故障已经修复。",
        `影响范围：${impact}`,
        `下一步：${next}`,
        ...(approvals.length ? ["有效审批请求：\n" + approvals.map((approval) => `- ${text(approval.action)}：${text(approval.reason)}（有效至 ${text(approval.expires_at)}）`).join("\n")] : []),
        `已合并 ${group.incidents.length} 条同类记录，累计发生 ${group.incidents.reduce((sum, incident) => sum + number(incident.occurrence_count), 0)} 次。原始故障及审批状态没有被修改。`,
        `## 技术记录\n${technical}`,
      ].join("\n\n"),
      status: historical ? "backlog" : human ? "in_review" : "blocked",
      priority: human ? "high" : "low",
      labels: ["片场事实", historical ? "历史诊断" : human ? "待你确认" : "系统处理"],
      sourceVersion: versionOf([group.incidents, group.assets.map((asset) => [asset.variant_id, asset.status, asset.updated_at]), approvals]),
      editPolicy: "engine_fact",
      startDate: null,
      dueDate: null,
      blocksExternalIds: historical ? [] : group.incidents.filter((incident) => incident.task_id).map((incident) => `generation_task:${text(incident.task_id)}`),
      resourceLinks: [
        ...group.assets.filter((asset) => asset.status !== "archived").map((asset): TaskboardResourceLink => ({
          provider: "dramaflow", entityType: "asset_variant", entityId: text(asset.variant_id),
          label: assetName(asset), status: assetStateNames[text(asset.status)] || text(asset.status),
          url: engineUrl(projectId, "asset_variant", text(asset.variant_id)),
        })),
        ...group.incidents.map((incident): TaskboardResourceLink => ({
          provider: "dramaflow", entityType: "incident", entityId: text(incident.id),
          label: "原始诊断记录", status: "仅供排查",
          // Diagnostic evidence is shown in this detail; do not send the user to an unimplemented incident route.
        })),
      ],
    });
  }

  for (const run of qaRuns) {
    const episodeNumber = number(run.episode_number);
    const runExternalId = qaRunExternalId(episodeNumber);
    const fixture = JSON.parse(text(run.fixture_json) || "{}");
    const runEvents = qaEvents.filter((event) => text(event.run_id) === text(run.id));
    items.push({
      externalId: runExternalId,
      entityType: "integration_qa_run",
      entityId: text(run.id),
      title: `EP${String(episodeNumber).padStart(3, "0")} · 隔离 QA 验证链`,
      description: [
        `Mock provider · ${runEvents.length} 个已保留事件 · 付费调用 ${number((fixture as Row).paidProviderCalls)} 次`,
        `正式稿校验和：${text(run.formal_script_checksum)}`,
        "该任务链默认隐藏于片场生产统计、资产门禁、调度队列和付费执行器。",
      ].join("\n"),
      status: text(run.status) === "completed" ? "done" : "in_progress",
      priority: "low",
      labels: ["片场事实", "QA", "integration_test", `EP${String(episodeNumber).padStart(3, "0")}`],
      sourceVersion: versionOf([run.status, run.fixture_json, run.production_before_json, run.production_after_json, run.updated_at]),
      editPolicy: "engine_fact",
      startDate: text(run.created_at).slice(0, 10) || null,
      dueDate: null,
      relatedExternalIds: [episodeExternalId(episodeNumber)],
      resourceLinks: [{
        provider: "dramaflow",
        entityType: "integration_qa_run",
        entityId: text(run.id),
        label: `${text(run.scope_code)} · mock`,
        status: text(run.status),
        url: engineUrl(projectId, "integration_qa_run", text(run.id)),
      }],
    });

    runEvents.forEach((event, index) => {
      const eventExternalId = `integration_qa_event:${text(event.id)}`;
      const nextEvent = runEvents[index + 1];
      items.push({
        externalId: eventExternalId,
        entityType: "integration_qa_event",
        entityId: text(event.id),
        title: `EP${String(episodeNumber).padStart(3, "0")} QA ${number(event.sequence)} · ${qaEventTitles[text(event.event_type)] || text(event.event_type)}`,
        description: `结果：${text(event.status)}\n${text(event.payload_json)}`,
        status: "done",
        priority: "low",
        labels: ["片场事实", "QA", "integration_test", text(event.event_type), text(event.status)],
        sourceVersion: versionOf([event.sequence, event.event_type, event.status, event.payload_json, event.created_at]),
        editPolicy: "engine_fact",
        startDate: text(event.created_at).slice(0, 10) || null,
        dueDate: null,
        parentExternalId: runExternalId,
        blocksExternalIds: nextEvent ? [`integration_qa_event:${text(nextEvent.id)}`] : [],
        resourceLinks: [{
          provider: "dramaflow",
          entityType: "integration_qa_event",
          entityId: text(event.id),
          label: qaEventTitles[text(event.event_type)] || text(event.event_type),
          status: text(event.status),
          url: engineUrl(projectId, "integration_qa_run", text(run.id)),
        }],
      });
    });
  }

  const coveredAssets = new Set(items
    .filter((item) => item.entityType === "incident" && !item.labels.includes("历史诊断"))
    .flatMap((item) => item.resourceLinks.filter((link) => link.entityType === "asset_variant").map((link) => link.entityId)));
  // The incident already explains the cause and lists these assets; do not count
  // the same failure again on a separate asset card. Keep actual review decisions.
  const projectedItems = items.filter((item) => !(item.entityType === "asset_variant"
    && item.labels.includes("系统处理") && item.status === "blocked" && coveredAssets.has(item.entityId)));
  const projectionVersion = versionOf(projectedItems);
  return {
    schemaVersion: 1,
    origin: "dramaflow-local",
    generatedAt: new Date().toISOString(),
    projectionVersion,
    project: {
      id: text(project.id),
      name: text(project.name),
      workspacePath: text(project.root_path),
    },
    items: projectedItems,
  };
}
