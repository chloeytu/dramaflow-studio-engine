const CONFIRMED_REMOTE_FAILURE_CODES = new Set([
  "GENERATION_FAILED_CONFIRMED",
  "REMOTE_FAILED_CONFIRMED",
  "REMOTE_TASK_DELETED_CONFIRMED",
]);

export function ageHours(value, nowMs) {
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp)
    ? Math.max(0, (nowMs - timestamp) / 3_600_000)
    : null;
}

export function classifyJimengTask(task, options) {
  const staleHours = options.staleHours ?? 6;
  const taskAgeHours = ageHours(task.updatedAt, options.nowMs);
  const isStaleGenerating = task.status === "generating" &&
    (taskAgeHours == null || taskAgeHours >= staleHours);
  if (task.status !== "needs_reconcile" && !isStaleGenerating) return null;

  const batchLinks = task.batchLinks ?? [];
  const runningBatch = batchLinks.some((batch) => batch.status === "running");
  const evidence = [
    `本地状态=${task.status}`,
    `最后更新=${task.updatedAt ?? "未知"}`,
    `远端ID=${task.remoteId ? "有" : "无"}`,
    `关联运行批次=${runningBatch ? "有" : "无"}`,
    `最后发送前审核=${task.latestAuditStatus ?? "无记录"}`,
  ];

  let category;
  let risk;
  let recommendedHumanAction;
  if (task.outputExists) {
    category = "human_completion_candidate";
    risk = "P1";
    recommendedHumanAction = "人工播放并核对本地成片；确认文件、集数和镜头无误后，再通过现有界面完成状态确认。";
  } else if (CONFIRMED_REMOTE_FAILURE_CODES.has(task.errorCode)) {
    category = "human_failure_candidate";
    risk = "P1";
    recommendedHumanAction = "人工核对远端失败记录；确认确实失败后，再通过现有界面标记失败或创建新的受控重试。";
  } else if (task.remoteId || task.remoteUrl || task.status === "generating") {
    category = "remote_confirmation_required";
    risk = task.status === "needs_reconcile" ? "P0" : "P1";
    recommendedHumanAction = "打开对应即梦画布，按远端ID、提交时间、集数和镜头逐项确认；未确认前禁止重新提交。";
  } else {
    category = "evidence_insufficient";
    risk = "P0";
    recommendedHumanAction = "现有证据无法证明提交成功或失败；先按时间、提示词摘要和画布位置人工查找，未找到也不要直接重提。";
  }

  return {
    taskId: task.id,
    projectId: task.projectId,
    projectName: task.projectName,
    episodeNumber: task.episodeNumber,
    shotNumber: task.shotNumber,
    status: task.status,
    category,
    risk,
    ageHours: taskAgeHours == null ? null : Math.round(taskAgeHours * 10) / 10,
    remoteId: task.remoteId ?? null,
    remoteUrl: task.remoteUrl ?? null,
    errorCode: task.errorCode ?? null,
    errorMessage: task.errorMessage ?? null,
    batchLinks,
    latestAuditStatus: task.latestAuditStatus ?? null,
    latestAuditAt: task.latestAuditAt ?? null,
    evidence,
    recommendedHumanAction,
    automaticAction: "none",
  };
}

export function buildJimengAudit(values) {
  const items = values.tasks
    .map((task) => classifyJimengTask(task, values))
    .filter(Boolean)
    .sort((left, right) =>
      left.risk.localeCompare(right.risk) ||
      left.episodeNumber - right.episodeNumber ||
      left.shotNumber - right.shotNumber,
    );
  const byCategory = Object.fromEntries(
    items.reduce((map, item) => {
      map.set(item.category, (map.get(item.category) ?? 0) + 1);
      return map;
    }, new Map()),
  );
  return {
    schemaVersion: "1.0",
    generatedAt: new Date(values.nowMs).toISOString(),
    readOnly: true,
    platform: "jimeng",
    staleGeneratingHours: values.staleHours,
    platformSession: values.platformSession ?? null,
    runningBatchCount: values.runningBatchCount ?? 0,
    summary: {
      itemCount: items.length,
      byCategory,
      automaticActionCount: 0,
    },
    safety: {
      databaseWrites: false,
      remoteActions: false,
      automaticRetries: false,
      rule: "只生成诊断证据与人工动作建议；任何状态变更、重试或远端提交均须另行人工确认。",
    },
    items,
  };
}

export function formatJimengAuditMarkdown(report) {
  const lines = [
    "# 即梦陈旧任务只读审计",
    "",
    `生成时间：${report.generatedAt}`,
    `待人工核对：${report.summary.itemCount} 项；运行中批次：${report.runningBatchCount} 个。`,
    "",
    "> 本报告没有修改数据库、没有操作即梦、没有自动重试。",
    "",
  ];
  if (!report.items.length) {
    lines.push("当前没有达到审计条件的即梦任务。", "");
    return lines.join("\n");
  }
  for (const item of report.items) {
    lines.push(
      `## ${item.risk} · EP${String(item.episodeNumber).padStart(3, "0")} SH${String(item.shotNumber).padStart(3, "0")}`,
      "",
      `- 任务：\`${item.taskId}\`（${item.projectName}）`,
      `- 分类：\`${item.category}\`；本地状态：\`${item.status}\`；距最后更新：${item.ageHours ?? "未知"} 小时`,
      `- 远端标识：${item.remoteId ?? "无"}；关联批次：${item.batchLinks.length ? item.batchLinks.map((batch) => `${batch.id}:${batch.status}`).join("、") : "无"}`,
      `- 最后错误：${item.errorMessage ?? item.errorCode ?? "无"}`,
      `- 建议人工动作：${item.recommendedHumanAction}`,
      "",
    );
  }
  return lines.join("\n");
}
