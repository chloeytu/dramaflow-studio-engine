import { API_PORT } from "./config.js";
import { ControlCenter } from "./control-center.js";
import { DramaDatabase } from "./database.js";
import type { Scheduler } from "./scheduler.js";
import type { ControlCommand } from "../shared/types.js";
import type { AssetGenerator } from "./codex-asset-generator.js";

export class ControlCommandExecutor {
  constructor(
    private readonly database: DramaDatabase,
    private readonly control: ControlCenter,
    private readonly scheduler: Scheduler,
    private readonly assetGenerator?: AssetGenerator,
  ) {}

  async execute(commandId: string, hostId: string) {
    const before = this.control.getCommand(commandId);
    if (!before) throw new Error("控制命令不存在");
    const command = before.status === "running"
      ? before
      : this.control.claimCommand(commandId, hostId);
    try {
      let result: Record<string, unknown>;
      switch (command.action) {
        case "pause_batches":
          result = this.pauseBatches(command.projectId);
          break;
        case "resume_batches":
          result = this.resumeBatches(command.projectId);
          break;
        case "retry_task":
          result = this.retryTasks(command);
          break;
        case "generate_project_assets":
          result = this.generateProjectAssets(command, false);
          break;
        case "retry_project_assets":
          result = this.generateProjectAssets(command, true);
          break;
        case "submit_generation":
          result = await this.submitGeneration(command, hostId);
          break;
        case "sync_assets":
          result = this.checkAssets(command, hostId);
          break;
        case "takeover_leader":
          throw new Error("Leader接管必须使用带审批凭据的专用接管接口");
        case "cancel_command":
          result = { cancelled: true };
          break;
      }
      return this.control.completeCommand(command.id, hostId, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.control.failCommand(command.id, hostId, message);
      throw error;
    }
  }

  private batchIds(projectId: string | null, status: "running" | "paused") {
    const rows = projectId
      ? this.database.db.prepare("SELECT id FROM batches WHERE status = ? AND project_id = ?").all(status, projectId)
      : this.database.db.prepare("SELECT id FROM batches WHERE status = ?").all(status);
    return (rows as Array<{ id: string }>).map((row) => row.id);
  }

  private pauseBatches(projectId: string | null) {
    const ids = this.batchIds(projectId, "running");
    for (const id of ids) this.database.setBatchStatus(id, "paused");
    return { pausedBatchIds: ids, count: ids.length };
  }

  private resumeBatches(projectId: string | null) {
    const ids = this.batchIds(projectId, "paused");
    for (const id of ids) this.database.setBatchStatus(id, "running");
    if (ids.length) this.scheduler.start();
    return { resumedBatchIds: ids, count: ids.length };
  }

  private retryTasks(command: ControlCommand) {
    const taskIds = command.taskIds;
    if (!taskIds.length) throw new Error("安全重试命令没有指定任务");
    const tasks = taskIds.map((id) => this.database.getTask(id));
    if (tasks.some((task) => !task)) throw new Error("部分安全重试任务不存在");
    const projectIds = [...new Set(tasks.map((task) => task!.projectId))];
    if (projectIds.length !== 1) throw new Error("一次安全重试只能处理同一项目的任务");
    const quarantined = this.control.listIncidents().filter(
      (incident) => incident.quarantined && incident.taskId && taskIds.includes(incident.taskId),
    );
    const verificationIds = Array.isArray(command.payload.repairVerificationIds)
      ? command.payload.repairVerificationIds.map(String)
      : typeof command.payload.repairVerificationId === "string"
        ? [command.payload.repairVerificationId]
        : [];
    const verifiedPairs = quarantined.map((incident) => {
      const verificationId = verificationIds.find((id) =>
        this.control.getIncidentRepairVerification(id)?.incidentId === incident.id,
      );
      if (!verificationId) throw new Error(`故障 ${incident.id} 缺少未消费的复检凭证`);
      this.control.validateIncidentRepairVerification(incident.id, verificationId);
      return { incidentId: incident.id, verificationId };
    });
    const resolvedIncidentIds: string[] = [];
    const reservedVerificationIds: string[] = [];
    try {
      for (const pair of verifiedPairs) {
        this.control.consumeIncidentRepairVerification(pair.verificationId, command.id);
        reservedVerificationIds.push(pair.verificationId);
        this.control.resolveIncident(pair.incidentId, {
          resolvedBy: command.requestedBy,
          reason: `复检凭证 ${pair.verificationId} 已验真并由付费重试命令 ${command.id} 消费`,
        });
        resolvedIncidentIds.push(pair.incidentId);
      }
      for (const task of tasks) {
        if (task!.status === "needs_reconcile") {
          throw new Error(`任务 ${task!.id} 需要先对账，禁止重新付费提交`);
        }
        this.database.removeTaskFromPausedBatches(task!.id);
        this.database.updateTask(task!.id, {
          status: "ready",
          assignedPlatform: null,
          retryCount: 0,
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          remoteId: null,
          remoteUrl: null,
        });
      }
      const batch = this.database.createBatch(
        projectIds[0],
        `飞书审批安全重试 · ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
        taskIds,
      );
      const running = this.database.setBatchStatus(batch.id, "running");
      if (!running) throw new Error("无法启动安全重试批次");
      this.scheduler.start();
      return { batchId: running.id, taskIds, count: taskIds.length };
    } catch (error) {
      for (const incidentId of resolvedIncidentIds) {
        this.control.reopenIncident(incidentId, {
          reopenedBy: command.requestedBy,
          reason: `安全重试未能启动，已恢复隔离：${error instanceof Error ? error.message : String(error)}`,
        });
      }
      for (const verificationId of reservedVerificationIds) {
        this.control.releaseIncidentRepairVerification(verificationId, command.id);
      }
      throw error;
    }
  }

  private async submitGeneration(command: ControlCommand, hostId: string) {
    if (!command.projectId || !command.platform || !command.episodeNumbers.length) {
      throw new Error("生成命令缺少项目、平台或集数");
    }
    this.assertRequiredAssetsAvailable(command, hostId);
    const bindings = this.control.listAccountBindings().filter((binding) =>
      binding.enabled && binding.hostId === hostId && binding.platform === command.platform
    );
    const accountId = command.accountId ?? (bindings.length === 1 ? bindings[0].accountId : null);
    if (!accountId) {
      throw new Error("目标主机没有唯一可确定的平台账号，必须先绑定或在命令中指定账号");
    }
    if (!bindings.some((binding) => binding.accountId === accountId)) {
      throw new Error("目标主机不拥有命令指定的平台账号，禁止冒用其他主机登录态");
    }
    const results: unknown[] = [];
    for (const episodeNumber of command.episodeNumbers) {
      const response = await fetch(`http://127.0.0.1:${API_PORT}/api/storyboards/send-to-video`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: command.projectId,
          episodeNumber,
          platform: command.platform,
          jimengAccountId: command.platform === "jimeng" ? accountId : "account1",
          xiaoyunqueAccountId: command.platform === "xiaoyunque" ? accountId : "account1",
          scopeId: typeof command.payload.scopeId === "string" ? command.payload.scopeId : undefined,
          shotIds: Array.isArray(command.payload.shotIds) ? command.payload.shotIds : undefined,
          omitPrimaryReference: command.payload.omitPrimaryReference === true,
        }),
      });
      const payload = await response.json() as Record<string, unknown>;
      if (!response.ok) throw new Error(`EP${episodeNumber} 下单失败：${String(payload.error ?? response.status)}`);
      results.push(payload);
      this.control.addProgress({
        subjectType: "command",
        subjectId: command.id,
        kind: "stage_completed",
        current: results.length,
        total: command.episodeNumbers.length,
        message: `EP${episodeNumber} 已进入片场生成队列`,
      });
    }
    return { episodes: command.episodeNumbers, results };
  }

  private generateProjectAssets(command: ControlCommand, retryOnly: boolean) {
    if (!this.assetGenerator) throw new Error("项目资产生成服务尚未启动");
    if (!command.projectId) throw new Error("项目资产生成命令缺少项目");
    const requestedIds = Array.isArray(command.payload.variantIds)
      ? command.payload.variantIds.map(String).map((id) => id.replace(/^dramaflow:/, ""))
      : [];
    const requestedSet = new Set(requestedIds);
    const providerValue = String(command.payload.provider ?? "auto");
    const provider = (["auto", "codex", "grsai"] as const).includes(providerValue as "auto" | "codex" | "grsai")
      ? providerValue as "auto" | "codex" | "grsai"
      : "auto";
    const variants = this.database.listProjectAssetVariants(command.projectId)
      .filter((variant) => variant.status !== "archived")
      .filter((variant) => !requestedSet.size || requestedSet.has(variant.id));
    if (requestedSet.size && variants.length !== requestedSet.size) {
      throw new Error("部分项目资产不存在、已归档或不属于所选项目");
    }
    const eligible = variants.filter((variant) => retryOnly
      ? variant.status === "validation_failed"
      : !["ready", "generating", "validation_failed"].includes(variant.status));
    const slotIds = eligible.flatMap((variant) => variant.sourceSlotId ? [variant.sourceSlotId] : []);
    if (!slotIds.length) {
      return { projectId: command.projectId, provider, retryOnly, count: 0, variantIds: [], skipped: variants.length };
    }
    const temporarilyResolvedIncidents: string[] = [];
    const reservedVerificationIds: string[] = [];
    const verifiedPairs: Array<{ incidentId: string; verificationId: string }> = [];
    if (retryOnly) {
      const failedAssetIds = new Set(eligible.map((variant) => `dramaflow:${variant.id}`));
      const quarantined = this.control.listIncidents().filter((incident) =>
        incident.quarantined && [
          incident.assetId,
          ...(Array.isArray(incident.evidence.assetIds) ? incident.evidence.assetIds.map(String) : []),
        ].some((assetId) => assetId && failedAssetIds.has(assetId)),
      );
      if (quarantined.length) {
        if (!requestedSet.size) throw new Error("隔离资产的安全重试必须明确填入已修复的资产ID，禁止整项目盲重");
        const verificationIds = Array.isArray(command.payload.repairVerificationIds)
          ? command.payload.repairVerificationIds.map(String)
          : typeof command.payload.repairVerificationId === "string"
            ? [command.payload.repairVerificationId]
            : [];
        for (const incident of quarantined) {
          const verificationId = verificationIds.find((id) =>
            this.control.getIncidentRepairVerification(id)?.incidentId === incident.id,
          );
          if (!verificationId) throw new Error(`故障 ${incident.id} 缺少未消费的复检凭证，手填“已复检”不会解除隔离`);
          this.control.validateIncidentRepairVerification(incident.id, verificationId);
          verifiedPairs.push({ incidentId: incident.id, verificationId });
        }
      }
    }
    let count: number;
    try {
      for (const pair of verifiedPairs) {
        this.control.consumeIncidentRepairVerification(pair.verificationId, command.id);
        reservedVerificationIds.push(pair.verificationId);
        this.control.resolveIncident(pair.incidentId, {
          resolvedBy: command.requestedBy,
          reason: `复检凭证 ${pair.verificationId} 已验真并由付费重生成命令 ${command.id} 消费`,
        });
        temporarilyResolvedIncidents.push(pair.incidentId);
      }
      count = this.assetGenerator.enqueueProjectAssets(command.projectId, slotIds, provider);
      if (count <= 0) throw new Error("已验证资产未能进入生成队列");
    } catch (error) {
      for (const incidentId of temporarilyResolvedIncidents) {
        this.control.reopenIncident(incidentId, {
          reopenedBy: command.requestedBy,
          reason: `安全重生成未能入队，已恢复隔离：${error instanceof Error ? error.message : String(error)}`,
        });
      }
      for (const verificationId of reservedVerificationIds) {
        this.control.releaseIncidentRepairVerification(verificationId, command.id);
      }
      throw error;
    }
    return {
      projectId: command.projectId, provider, retryOnly, count,
      variantIds: eligible.map((variant) => variant.id),
      skipped: variants.length - eligible.length,
    };
  }

  private assertRequiredAssetsAvailable(command: ControlCommand, hostId: string) {
    const required = this.control.requiredAssetIdsForCommand(command);
    const available = new Set(
      this.control.listAssetReplicas({ hostId, state: "available" }).map((replica) => replica.assetId),
    );
    const missing = required.filter((assetId) => !available.has(assetId));
    if (missing.length) {
      throw new Error(`当前主机缺少 ${missing.length} 个已校验资产副本：${missing.join("、")}`);
    }
    return required;
  }

  private checkAssets(command: ControlCommand, hostId: string) {
    const required = this.assertRequiredAssetsAvailable(command, hostId);
    if (!required.length) throw new Error("素材校验命令未推导出任何必需资产，已拒绝假成功");
    return { hostId, requiredAssetIds: required, verified: true };
  }
}
