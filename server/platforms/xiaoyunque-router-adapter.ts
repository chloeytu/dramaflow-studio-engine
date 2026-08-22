import type { GenerationTask, PlatformAccountId } from "../../shared/types.js";
import type { PlatformAdapter } from "./types.js";
import { isPippitCliTask } from "./xiaoyunque-cli-adapter.js";

export type XiaoyunqueBackend = "canvas" | "cli";

export class XiaoyunqueRouterAdapter implements PlatformAdapter {
  readonly platform = "xiaoyunque" as const;

  constructor(
    private readonly canvas: PlatformAdapter,
    private readonly cli: PlatformAdapter,
    private readonly backend: () => XiaoyunqueBackend,
  ) {}

  private selected() {
    return this.backend() === "cli" ? this.cli : this.canvas;
  }

  private forTask(task: GenerationTask) {
    if (!task.remoteId) return this.requestedForTask(task);
    return isPippitCliTask(task) ? this.cli : this.canvas;
  }

  private requestedForTask(task: GenerationTask) {
    return task.params.executionBackend === "cli"
      ? this.cli
      : task.params.executionBackend === "canvas"
        ? this.canvas
        : this.selected();
  }

  openLogin(projectId?: string, accountId?: PlatformAccountId) {
    return this.selected().openLogin(projectId, accountId);
  }

  inspectCapacity(localActive: number, projectId?: string, accountId?: PlatformAccountId) {
    return this.selected().inspectCapacity(localActive, projectId, accountId);
  }

  auditSubmission(task: GenerationTask) {
    return this.requestedForTask(task).auditSubmission(task);
  }

  submit(task: GenerationTask) {
    return this.requestedForTask(task).submit(task);
  }

  reconcile(task: GenerationTask) {
    return this.forTask(task).reconcile?.(task) ?? Promise.resolve(null);
  }

  retryGeneration(task: GenerationTask) {
    return this.forTask(task).retryGeneration?.(task) ?? Promise.resolve(false);
  }

  poll(task: GenerationTask) {
    return this.forTask(task).poll(task);
  }

  download(task: GenerationTask, targetPath: string) {
    return this.forTask(task).download(task, targetPath);
  }

  captureFailure(task: GenerationTask, path: string) {
    return this.forTask(task).captureFailure(task, path);
  }

  inspectUi(projectId?: string, view?: string, accountId?: PlatformAccountId) {
    return this.selected().inspectUi?.(projectId, view, accountId) ??
      Promise.reject(new Error("CLI 后端没有网页检查界面"));
  }

  syncAssetLibrary(task: GenerationTask) {
    return this.forTask(task).syncAssetLibrary?.(task) ??
      Promise.resolve({ reused: [], uploaded: [], assets: [] });
  }

  prepareSubmission(task: GenerationTask) {
    return this.forTask(task).prepareSubmission?.(task) ?? Promise.resolve({
      url: "https://xyq.jianying.com/",
      assetLabels: [],
      tokenCount: task.prompt.length,
    });
  }

  createCanvas(title: string) {
    const target = this.cli.createCanvas;
    if (!target) return Promise.reject(new Error("小云雀 CLI 不支持创建画布"));
    return target.call(this.cli, title);
  }
}
