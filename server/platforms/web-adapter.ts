import { existsSync } from "node:fs";
import type { Locator, Page } from "playwright-core";
import type {
  GenerationTask,
  Platform,
  PlatformSession,
  XiaoyunqueAccountId,
} from "../../shared/types.js";
import type {
  PlatformAdapter,
  PollResult,
  SubmitResult,
} from "./types.js";
import { PlatformError } from "./types.js";
import { BrowserManager } from "./browser.js";
import { auditTaskPackage } from "../submission-audit.js";

export const XIAOYUNQUE_STANDARD_MODEL = "Seedance 2.0";
export const XIAOYUNQUE_SEEDANCE25_MODEL = "Seedance 2.5";
export const XIAOYUNQUE_DURATION_SECONDS = 15;
export const XIAOYUNQUE_STANDARD_COST = 120;
const XIAOYUNQUE_CANVAS_LABEL =
  process.env.DRAMAFLOW_XIAOYUNQUE_CANVAS_LABEL?.trim() || "项目画布";

export interface XiaoyunqueReferencePlanItem {
  type: "image" | "audio";
  entityName: string;
  path?: string;
  assetLibraryLabel?: string;
  section: "storyboard" | "scene" | "cast" | "props";
  anchorLabel?: string;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function xiaoyunqueDialogueCharacters(prompt: string, names: string[]) {
  return names.filter((name) => {
    const escaped = escapeRegExp(name);
    return (
      new RegExp(`(?:^|\\n)\\s*(?:\\*\\*)?${escaped}(?:\\*\\*)?\\s*[：:]`, "m").test(
        prompt,
      ) ||
      new RegExp(`对白[^\\n]{0,40}${escaped}\\s*[：:]`).test(prompt)
    );
  });
}

export function buildXiaoyunqueReferencePlan(task: GenerationTask) {
  const stagingLabel = "角色站位参考图：";
  const storyboardLabel = task.prompt.includes(stagingLabel)
    ? stagingLabel
    : "故事分镜参考图：";
  const images: XiaoyunqueReferencePlanItem[] = task.assets.map((asset) => ({
    type: "image",
    entityName: (
      asset.entityName ??
      (asset.kind === "primary" ? storyboardLabel.replace(/：$/, "") : "")
    ).trim(),
    path: asset.path,
    section:
      asset.kind === "primary"
        ? "storyboard"
        : asset.kind === "scene"
          ? "scene"
          : asset.kind === "prop"
            ? "props"
            : "cast",
    anchorLabel: asset.kind === "primary" ? storyboardLabel : undefined,
  }));
  const characterNames = task.assets
    .filter((asset) => asset.kind === "character")
    .map((asset) => asset.entityName?.trim() ?? "")
    .filter(Boolean);
  const audio: XiaoyunqueReferencePlanItem[] = xiaoyunqueDialogueCharacters(
    task.prompt,
    characterNames,
  ).map((entityName) => ({
    type: "audio",
    entityName,
    assetLibraryLabel: `${entityName}声音`,
    section: "cast",
  }));
  return { images, audio, all: [...images, ...audio] };
}

interface AdapterConfig {
  platform: Platform;
  homeUrl: string;
  createUrl: string;
  loginUrl: string;
  createLabels: readonly string[];
  promptPlaceholders: readonly string[];
  submitLabels: readonly string[];
}

async function firstVisible(locators: Locator[]) {
  for (const locator of locators) {
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return null;
}

async function visibleCount(locator: Locator) {
  let count = 0;
  for (let index = 0; index < (await locator.count()); index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) count += 1;
  }
  return count;
}

function isSameCanvas(current: string, target: string) {
  try {
    const currentUrl = new URL(current);
    const targetUrl = new URL(target);
    if (
      currentUrl.origin !== targetUrl.origin ||
      currentUrl.pathname.replace(/\/$/, "") !==
        targetUrl.pathname.replace(/\/$/, "")
    ) {
      return false;
    }
    for (const key of ["projectId", "canvasId"]) {
      const expected = targetUrl.searchParams.get(key);
      if (expected && currentUrl.searchParams.get(key) !== expected) {
        return false;
      }
    }
    return true;
  } catch {
    return current.replace(/\/$/, "") === target.replace(/\/$/, "");
  }
}

export class WebPlatformAdapter implements PlatformAdapter {
  readonly platform: Platform;
  private readonly submissionQueues = new Map<string, Promise<SubmitResult>>();

  constructor(
    private readonly browsers: BrowserManager,
    private readonly config: AdapterConfig,
    private readonly maxConcurrency: () => number,
    private readonly canvasUrl?: (
      projectId?: string,
      xiaoyunqueAccountId?: XiaoyunqueAccountId,
    ) => string,
    private readonly profileKey?: (
      xiaoyunqueAccountId: XiaoyunqueAccountId,
    ) => string,
  ) {
    this.platform = config.platform;
  }

  private accountId(value?: XiaoyunqueAccountId): XiaoyunqueAccountId {
    return value === "account2" ? "account2" : "account1";
  }

  private browserProfile(value?: XiaoyunqueAccountId) {
    return this.platform === "xiaoyunque"
      ? this.profileKey?.(this.accountId(value)) ?? "default"
      : "default";
  }

  async openLogin(
    projectId?: string,
    xiaoyunqueAccountId?: XiaoyunqueAccountId,
  ) {
    const accountId = this.accountId(xiaoyunqueAccountId);
    const page = await this.browsers.page(
      this.platform,
      this.browserProfile(accountId),
    );
    const canvas = this.canvasUrl?.(projectId, accountId).trim() ?? "";
    const target = canvas || this.config.loginUrl;
    const targetOrigin = new URL(target).origin;
    const alreadyThere = canvas
      ? isSameCanvas(page.url(), canvas)
      : page.url().startsWith(targetOrigin);
    if (!alreadyThere) {
      await page.goto(target, {
        waitUntil: "commit",
        timeout: 15_000,
      });
    }
    await this.browsers.activate(page);
  }

  private async appearsLoggedOut(page: Page) {
    const url = page.url();
    if (/login|passport/i.test(url)) return true;
    const login = page.getByText("登录", { exact: true });
    return (await login.count()) > 0 && (await login.first().isVisible().catch(() => false));
  }

  async inspectCapacity(
    localActive: number,
    projectId?: string,
    xiaoyunqueAccountId?: XiaoyunqueAccountId,
  ): Promise<PlatformSession> {
    const accountId = this.accountId(xiaoyunqueAccountId);
    const page = await this.browsers.page(
      this.platform,
      this.browserProfile(accountId),
    );
    try {
      const canvas = this.canvasUrl?.(projectId, accountId).trim() ?? "";
      if (this.canvasUrl && !canvas) {
        return {
          platform: this.platform,
          status: "blocked",
          maxConcurrency: this.maxConcurrency(),
          activeCount: localActive,
          lastCheckedAt: new Date().toISOString(),
          message: `请先设置${this.platform === "xiaoyunque" ? "小云雀" : "平台"}固定画布链接`,
        };
      }
      const target = canvas || this.config.homeUrl;
      if (
        !page.url() ||
        page.url() === "about:blank" ||
        (canvas && !isSameCanvas(page.url(), canvas))
      ) {
        await page.goto(target, { waitUntil: "domcontentloaded" });
      }
      if (await this.appearsLoggedOut(page)) {
        return {
          platform: this.platform,
          status: "needs_login",
          maxConcurrency: this.maxConcurrency(),
          activeCount: localActive,
          lastCheckedAt: new Date().toISOString(),
          message: "请在独立浏览器中完成登录",
        };
      }
      const captchaText = await page
        .getByText(/验证码|安全验证|拖动滑块/)
        .count()
        .catch(() => 0);
      if (captchaText > 0) {
        return {
          platform: this.platform,
          status: "blocked",
          maxConcurrency: this.maxConcurrency(),
          activeCount: localActive,
          lastCheckedAt: new Date().toISOString(),
          message: "网站要求人工完成安全验证",
        };
      }
      const visibleRemote = canvas
        ? await visibleCount(
            page
              .locator(
                [
                  "[data-node-id]",
                  "[data-node-type]",
                  '[class*="canvas"][class*="node"]',
                  '[class*="node"][class*="wrapper"]',
                ].join(","),
              )
              .filter({ hasText: /生成中|排队中|处理中/ }),
          )
        : await visibleCount(page.getByText(/生成中|排队中|处理中/));
      const activeCount = Math.max(localActive, visibleRemote);
      return {
        platform: this.platform,
        status:
          activeCount >= this.maxConcurrency() ? "busy" : "ready",
        maxConcurrency: this.maxConcurrency(),
        activeCount,
        lastCheckedAt: new Date().toISOString(),
        message: null,
      };
    } catch (error) {
      return {
        platform: this.platform,
        status: "offline",
        maxConcurrency: this.maxConcurrency(),
        activeCount: localActive,
        lastCheckedAt: new Date().toISOString(),
        message: error instanceof Error ? error.message : "无法连接网站",
      };
    }
  }

  async auditSubmission(task: GenerationTask) {
    return auditTaskPackage(task);
  }

  private async installSubmissionGuard(page: Page) {
    await page.evaluate(
      "globalThis.__name ||= (target) => target;",
    );
    await page.evaluate(() => {
      type GuardWindow = Window & {
        __dramaflowWebSubmissionGuard?: { armed: boolean };
        __dramaflowWebSubmissionGuardInstalled?: boolean;
      };
      const guardedWindow = window as GuardWindow;
      const state =
        guardedWindow.__dramaflowWebSubmissionGuard ?? { armed: false };
      state.armed = false;
      guardedWindow.__dramaflowWebSubmissionGuard = state;
      if (guardedWindow.__dramaflowWebSubmissionGuardInstalled) return;
      guardedWindow.__dramaflowWebSubmissionGuardInstalled = true;
      const inEditor = (target: EventTarget | null) =>
        target instanceof Element &&
        Boolean(
          target.closest(
            '[contenteditable="true"], textarea, input[type="text"]',
          ),
        );
      document.addEventListener(
        "keydown",
        (event) => {
          if (!state.armed && event.key === "Enter" && inEditor(event.target)) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
      document.addEventListener(
        "submit",
        (event) => {
          if (!state.armed) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true,
      );
    });
  }

  private async setSubmissionGuard(page: Page, armed: boolean) {
    await page.evaluate((next) => {
      const guardedWindow = window as Window & {
        __dramaflowWebSubmissionGuard?: { armed: boolean };
      };
      if (!guardedWindow.__dramaflowWebSubmissionGuard) {
        throw new Error("DramaFlow 发送锁尚未安装");
      }
      guardedWindow.__dramaflowWebSubmissionGuard.armed = next;
    }, armed);
  }

  private async reachCreateSurface(
    page: Page,
    projectId?: string,
    xiaoyunqueAccountId?: XiaoyunqueAccountId,
  ) {
    const canvas =
      this.canvasUrl?.(projectId, this.accountId(xiaoyunqueAccountId)).trim() ??
      "";
    const target = canvas || this.config.createUrl;
    if (
      canvas
        ? !isSameCanvas(page.url(), target)
        : page.url().replace(/\/$/, "") !== target.replace(/\/$/, "")
    ) {
      await page.goto(target, { waitUntil: "domcontentloaded" });
    }
    if (await this.appearsLoggedOut(page)) {
      throw new PlatformError("LOGIN_REQUIRED", "账号登录已失效");
    }
    if (this.platform === "xiaoyunque" && canvas) {
      const canvasError = await firstVisible([
        page.getByText("Canvas 页面遇到问题", { exact: true }),
      ]);
      if (canvasError) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(4_000);
        if (
          await page
            .getByText("Canvas 页面遇到问题", { exact: true })
            .first()
            .isVisible()
            .catch(() => false)
        ) {
          await page.goto(this.config.loginUrl, {
            waitUntil: "domcontentloaded",
          });
          await this.browsers.activate(page);
          throw new PlatformError(
            "LOGIN_REQUIRED",
            `小云雀账号${this.accountId(xiaoyunqueAccountId) === "account2" ? "2" : "1"}的画布会话已失效；已打开登录页，请重新登录并从主页选择“${XIAOYUNQUE_CANVAS_LABEL}”画布`,
          );
        }
      }
      return;
    }
    const fileInputs = page.locator('input[type="file"]');
    if ((await fileInputs.count()) > 0) return;
    const createEntry = await firstVisible(
      this.config.createLabels.map((label) =>
        page.getByText(label, { exact: true }),
      ),
    );
    if (createEntry) {
      await createEntry.click();
      await page.waitForTimeout(800);
    }
  }

  private async ensureXiaoyunqueAgentPanel(page: Page) {
    const openPanel = await firstVisible([
      page.getByRole("button", { name: "打开对话面板", exact: true }),
    ]);
    if (openPanel) {
      await openPanel.click();
      await page.waitForTimeout(350);
    }
    const editor = await firstVisible([
      page.locator('[contenteditable="true"].ag-ui-editor'),
    ]);
    if (!editor) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到小云雀固定画布的 Agent 对话输入框",
      );
    }
  }

  private async setXiaoyunqueRatio(page: Page) {
    await page.keyboard.press("Escape").catch(() => undefined);
    const ratio = await firstVisible([
      page.getByRole("button", { name: /比例:/ }),
    ]);
    if (!ratio) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到小云雀 Agent 的比例设置",
      );
    }
    if (/9:16/.test((await ratio.getAttribute("aria-label")) ?? "")) {
      return;
    }
    await ratio.click();
    await page.waitForTimeout(200);
    const portrait = await firstVisible([
      page.getByText("9:16（竖屏）", { exact: true }),
      page.getByText("9:16", { exact: true }),
    ]);
    if (!portrait) {
      throw new PlatformError(
        "SITE_CHANGED",
        "小云雀 Agent 的比例菜单中没有 9:16",
      );
    }
    await portrait.click();
    await page.waitForTimeout(200);
  }

  private async setXiaoyunqueModel(page: Page) {
    await page.keyboard.press("Escape").catch(() => undefined);
    const modelPreference = await firstVisible([
      page.getByRole("button", { name: "自动", exact: true }),
      page.getByRole("button", { name: /Seedance\s*2\.0/i }),
    ]);
    if (!modelPreference) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到小云雀 Agent 的模型偏好按钮",
      );
    }
    const currentLabel = [
      await modelPreference.getAttribute("aria-label"),
      await modelPreference.innerText().catch(() => ""),
    ].join(" ");
    if (
      /Seedance\s*2\.0/i.test(currentLabel) &&
      !/VIP|Mini|Fast/i.test(currentLabel)
    ) {
      return;
    }

    await modelPreference.click();
    await page.waitForTimeout(250);
    await this.chooseXiaoyunqueVideoTab(page);
    const expand = await firstVisible([
      page.getByRole("button", { name: "展开更多模型", exact: true }),
      page.getByText("展开更多 Seedance 2.0 模型", { exact: true }),
    ]);
    if (expand) {
      await expand.click();
      await page.waitForTimeout(150);
    }
    const standard = await firstVisible([
      page.getByText(XIAOYUNQUE_STANDARD_MODEL, { exact: true }),
    ]);
    if (!standard) {
      throw new PlatformError(
        "SITE_CHANGED",
        "小云雀模型列表中没有标准 Seedance 2.0（非 VIP／Mini／Fast）",
      );
    }
    await standard.click();
    await page.waitForTimeout(250);
    await page.keyboard.press("Escape").catch(() => undefined);
  }

  private async chooseXiaoyunqueVideoTab(page: Page) {
    const videoTab = await firstVisible([
      page.getByRole("tab", { name: "视频", exact: true }),
    ]);
    if (videoTab) {
      const selected = (await videoTab.getAttribute("aria-selected")) === "true";
      if (!selected) {
        await videoTab.click();
        await page.waitForTimeout(150);
      }
    }
  }

  private async createXiaoyunqueVideoNode(page: Page) {
    await page.keyboard.press("Escape").catch(() => undefined);
    const closeAgent = await firstVisible([
      page.getByRole("button", { name: "关闭对话面板", exact: true }),
    ]);
    if (closeAgent) {
      await closeAgent.click();
      await page.waitForTimeout(200);
    }
    await page
      .getByRole("button", { name: "添加节点", exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 12_000 })
      .catch(() => undefined);
    const existingIds = new Set<string>();
    const existingNodes = page.locator(".react-flow__node-biz\\/video");
    for (let index = 0; index < (await existingNodes.count()); index += 1) {
      const id = await existingNodes.nth(index).getAttribute("data-id");
      if (id) existingIds.add(id);
    }
    const addNode = await firstVisible([
      page.getByRole("button", { name: "添加节点", exact: true }),
    ]);
    if (!addNode) {
      throw new PlatformError("SITE_CHANGED", "未找到小云雀的添加节点按钮");
    }
    let videoItem: Locator | null = null;
    for (let attempt = 0; attempt < 2 && !videoItem; attempt += 1) {
      await addNode.click();
      await page.waitForTimeout(150);
      videoItem = await firstVisible([
        page.getByRole("menuitem", { name: "视频", exact: true }),
        page.locator('[role="menu"]').getByText("视频", { exact: true }),
      ]);
    }
    if (!videoItem) {
      throw new PlatformError("SITE_CHANGED", "添加节点菜单中没有视频节点");
    }
    await videoItem.click();
    await page.waitForTimeout(350);

    const nodes = page.locator(".react-flow__node-biz\\/video");
    let newNodeId = "";
    for (let attempt = 0; attempt < 30 && !newNodeId; attempt += 1) {
      for (let index = 0; index < (await nodes.count()); index += 1) {
        const id = (await nodes.nth(index).getAttribute("data-id")) ?? "";
        if (id && !existingIds.has(id)) newNodeId = id;
      }
      if (!newNodeId) await page.waitForTimeout(100);
    }
    const newNode = newNodeId
      ? page.locator(`.react-flow__node-biz\\/video[data-id="${newNodeId}"]`)
      : page.locator(".react-flow__node-biz\\/video.selected").last();
    if ((await newNode.count()) === 1) {
      await newNode.dblclick({ force: true }).catch(() => undefined);
    }
    let editor: Locator | null = null;
    for (let attempt = 0; attempt < 30 && !editor; attempt += 1) {
      editor = await firstVisible([
        page.locator(".xyq-canvas-rich-prompt-editor"),
      ]);
      if (!editor) await page.waitForTimeout(100);
    }
    if (!editor) {
      if ((await newNode.count()) === 1) {
        await newNode.dblclick();
        await page.waitForTimeout(250);
        editor = await firstVisible([
          newNode.locator(".xyq-canvas-rich-prompt-editor"),
          page.locator(".xyq-canvas-rich-prompt-editor"),
        ]);
      }
    }
    if (!editor) {
      throw new PlatformError(
        "SITE_CHANGED",
        "新建视频节点后未找到直接视频提示词编辑器",
      );
    }
    const panel = editor.locator(
      'xpath=ancestor::section[contains(@class,"panel-")][1]',
    );
    if ((await panel.count()) === 0) {
      throw new PlatformError("SITE_CHANGED", "未找到小云雀视频生成面板");
    }
    return { editor, panel: panel.first(), newNodeId };
  }

  private async setXiaoyunqueDirectModel(
    panel: Locator,
    page: Page,
    task: GenerationTask,
  ) {
    const seedance25 = task.params.workflow === "video_2_5_30s" ||
      task.params.duration === 30;
    const expectedModel = seedance25
      ? XIAOYUNQUE_SEEDANCE25_MODEL
      : XIAOYUNQUE_STANDARD_MODEL;
    const toolbar = panel.locator('[class*="visibleRow-"]');
    const control = await firstVisible([
      toolbar.locator('[data-action="select-video-model"]'),
    ]);
    if (!control) {
      throw new PlatformError("SITE_CHANGED", "未找到视频节点的模型选择框");
    }
    const current = (await control.innerText().catch(() => "")).trim();
    if (
      new RegExp(seedance25 ? "2\\.5" : "2\\.0").test(current) &&
      (seedance25 || !/VIP|Mini|Fast/i.test(current))
    ) return;

    await control.evaluate((element) => (element as HTMLElement).click());
    let expand: Locator | null = null;
    for (let attempt = 0; attempt < 10 && !expand; attempt += 1) {
      await page.waitForTimeout(150);
      expand = await firstVisible([
        page.getByRole("button", { name: "展开更多模型", exact: true }),
        page.getByText("展开更多 Seedance 2.0 模型", { exact: true }),
      ]);
    }
    if (expand) {
      await expand.click({ force: true });
    }
    let selectedModel: Locator | null = null;
    for (let attempt = 0; attempt < 15 && !selectedModel; attempt += 1) {
      await page.waitForTimeout(150);
      selectedModel = await firstVisible([
        page.getByText(expectedModel, { exact: true }),
      ]);
    }
    if (!selectedModel) {
      throw new PlatformError(
        "SITE_CHANGED",
        `模型菜单中没有 ${expectedModel}`,
      );
    }
    await selectedModel.click();
    await page.waitForTimeout(250);
    const selected = (await control.innerText().catch(() => "")).trim();
    if (
      !new RegExp(seedance25 ? "2\\.5" : "2\\.0").test(selected) ||
      (!seedance25 && /VIP|Mini|Fast/i.test(selected))
    ) {
      throw new PlatformError(
        "PARAMETER",
        `模型选择错误：${selected || "无法读取"}；要求 ${expectedModel}`,
      );
    }
  }

  private async setXiaoyunqueDirectParameters(
    panel: Locator,
    page: Page,
    task: GenerationTask,
  ) {
    const seedance25 = task.params.workflow === "video_2_5_30s" ||
      task.params.duration === 30;
    const durationSeconds = seedance25 ? 30 : XIAOYUNQUE_DURATION_SECONDS;
    const resolutionLabel = seedance25 ? "480P" : "720P";
    await this.setXiaoyunqueDirectModel(panel, page, task);
    const toolbar = panel.locator('[class*="visibleRow-"]');

    const ratio = await firstVisible([
      toolbar.locator('[data-action="open-video-ratio-settings"]'),
    ]);
    if (!ratio) {
      throw new PlatformError("SITE_CHANGED", "未找到视频节点比例设置");
    }
    if (!/9:16/.test(await ratio.innerText().catch(() => ""))) {
      await ratio.evaluate((element) => (element as HTMLElement).click());
      const portrait = await firstVisible([
        page.getByText("9:16（竖屏）", { exact: true }),
        page.getByText("9:16", { exact: true }),
      ]);
      if (!portrait) {
        throw new PlatformError("SITE_CHANGED", "比例菜单中没有 9:16");
      }
      await portrait.click();
    }

    const resolution = await firstVisible([
      toolbar.locator('[data-action="select-video-resolution"]'),
    ]);
    if (!resolution) {
      throw new PlatformError("SITE_CHANGED", "未找到视频节点分辨率设置");
    }
    if (!new RegExp(resolutionLabel, "i").test(await resolution.innerText().catch(() => ""))) {
      await resolution.evaluate((element) => (element as HTMLElement).click());
      const hd = await firstVisible([
        page.getByText(resolutionLabel, { exact: true }),
      ]);
      if (!hd) {
        throw new PlatformError("SITE_CHANGED", `分辨率菜单中没有 ${resolutionLabel}`);
      }
      await hd.click();
    }

    const duration = await firstVisible([
      panel.locator(
        '[class*="visibleRow-"] [data-generation-toolbar-item-id="duration"] [data-action="open-video-duration-settings"]',
      ),
      toolbar.locator('[data-action="open-video-duration-settings"]'),
    ]);
    if (
      duration &&
      !new RegExp(`${durationSeconds}s`, "i").test(
        await duration.innerText().catch(() => ""),
      )
    ) {
      await duration.evaluate((element) => (element as HTMLElement).click());
      const durationInput = await firstVisible([
        page.getByLabel("视频时长秒数", { exact: true }),
      ]);
      if (durationInput) {
        await durationInput.fill(String(durationSeconds));
        await durationInput.press("Tab").catch(() => undefined);
        await page.waitForTimeout(250);
      }
      const durationOption = await firstVisible([
        page.getByText(`${durationSeconds}s`, { exact: true }),
        page.getByText(`${durationSeconds}秒`, { exact: true }),
      ]);
      if (!durationInput && !durationOption) {
        throw new PlatformError("SITE_CHANGED", `时长菜单中没有 ${durationSeconds} 秒`);
      }
      await durationOption?.click();
      if (!new RegExp(`${durationSeconds}s`, "i").test(await duration.innerText().catch(() => ""))) {
        throw new PlatformError("PARAMETER", `小云雀视频时长未成功设置为 ${durationSeconds} 秒`);
      }
    }
  }

  private async placeXiaoyunqueCaret(
    page: Page,
    editor: Locator,
    reference: XiaoyunqueReferencePlanItem,
  ) {
    const point = await editor.evaluate(
      async (root, target) => {
        if (target.type === "image" && target.section === "cast") {
          const audioLabel = `${target.entityName}声音`;
          const audioMention = Array.from(
            root.querySelectorAll(".xyq-canvas-rich-prompt-asset-mention"),
          ).find((node) => node.getAttribute("data-label") === audioLabel);
          if (audioMention) {
            audioMention.scrollIntoView({ block: "center", inline: "nearest" });
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            );
            const range = document.createRange();
            range.setStartAfter(audioMention);
            range.collapse(true);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            (root as HTMLElement).focus();
            document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
            const rect = range.getBoundingClientRect();
            return { x: rect.x, y: rect.y, height: rect.height };
          }
        }
        const headings: Record<string, [string, string | null]> = {
          storyboard: [target.anchorLabel ?? "故事分镜参考图：", null],
          scene: ["【场景描述】", "【出场人物】"],
          cast: ["【出场人物】", "【出场道具】"],
          props: ["【出场道具】", "【人物位置】"],
        };
        const [startLabel, endLabel] = headings[target.section];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        let fullText = "";
        let node = walker.nextNode();
        while (node) {
          nodes.push(node as Text);
          fullText += node.textContent ?? "";
          node = walker.nextNode();
        }
        const sectionStart = fullText.indexOf(startLabel);
        if (sectionStart < 0) return false;
        const searchStart =
          target.section === "storyboard"
            ? sectionStart
            : sectionStart + startLabel.length;
        const sectionEnd = endLabel
          ? fullText.indexOf(endLabel, searchStart)
          : fullText.length;
        const needle =
          target.section === "storyboard" ? startLabel : target.entityName;
        const found = fullText.indexOf(needle, searchStart);
        const caretOffset =
          found >= 0 && found < sectionEnd
            ? found + needle.length
            : target.section === "scene"
              ? searchStart
              : -1;
        if (caretOffset < 0) return false;
        let consumed = 0;
        for (const textNode of nodes) {
          const length = textNode.textContent?.length ?? 0;
          if (caretOffset <= consumed + length) {
            textNode.parentElement?.scrollIntoView({
              block: "center",
              inline: "nearest",
            });
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            );
            const range = document.createRange();
            range.setStart(textNode, Math.max(0, caretOffset - consumed));
            range.collapse(true);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            (root as HTMLElement).focus();
            document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
            const rect = range.getBoundingClientRect();
            return { x: rect.x, y: rect.y, height: rect.height };
          }
          consumed += length;
        }
        return false;
      },
      reference,
    );
    if (!point) {
      throw new PlatformError(
        "PARAMETER",
        `提示词中找不到“${reference.entityName}”的${reference.section}引用位置`,
      );
    }
    // TipTap's mention plugin only reacts reliably to a native caret change.
    // Re-click the measured text position so opening @ uses the intended anchor.
    await page.mouse.click(point.x + 1, point.y + Math.max(2, point.height / 2));
    await page.waitForTimeout(100);
  }

  private async insertNewestXiaoyunqueReference(
    panel: Locator,
    editor: Locator,
    reference: XiaoyunqueReferencePlanItem,
    previousImageCount: number,
  ) {
    const page = panel.page();
    const currentEditor = await firstVisible([
      page.locator(".xyq-canvas-rich-prompt-editor"),
    ]);
    if (!currentEditor) {
      throw new PlatformError("SITE_CHANGED", "上传参考图后提示词编辑器已关闭");
    }
    const currentPanel = currentEditor
      .locator('xpath=ancestor::section[contains(@class,"panel-")][1]')
      .first();
    const imagePreviews = currentPanel.locator('[aria-label="预览参考图片"]');
    await imagePreviews
      .nth(previousImageCount)
      .waitFor({ state: "attached", timeout: 30_000 });
    const uploading = panel.locator('[class*="referenceUploading-"]');
    if ((await uploading.count()) > 0) {
      await uploading
        .last()
        .waitFor({ state: "hidden", timeout: 30_000 })
        .catch(() => undefined);
    }
    await this.placeXiaoyunqueCaret(page, currentEditor, reference);
    const clicked = await currentEditor.evaluate((root, imageIndex) => {
      const container = root.closest('section[class*="panel-"]');
      const preview = container?.querySelectorAll<HTMLElement>(
        '[aria-label="预览参考图片"]',
      )[imageIndex];
      const chip = preview?.closest('div[class*="referenceChip-"]');
      const button = chip?.querySelector<HTMLButtonElement>(
        'button[aria-label="将参考素材插入输入框"]',
      );
      button?.click();
      return Boolean(button);
    }, previousImageCount);
    if (!clicked) {
      throw new PlatformError("SITE_CHANGED", "已上传参考图没有可用的 @ 插入按钮");
    }
  }

  private async uploadXiaoyunqueImageReference(
    page: Page,
    panel: Locator,
    editor: Locator,
    reference: XiaoyunqueReferencePlanItem,
  ) {
    if (!reference.path || !existsSync(reference.path)) {
      throw new PlatformError(
        "PARAMETER",
        `缺少可读取的参考图：${reference.entityName}`,
      );
    }
    const before = await panel.locator('[aria-label="预览参考图片"]').count();
    const directInput = panel.locator(
      'input[type="file"]:not([accept=".json"])',
    ).first();
    if ((await directInput.count()) > 0) {
      await directInput.setInputFiles(reference.path);
      await this.insertNewestXiaoyunqueReference(
        panel,
        editor,
        reference,
        before,
      );
      return;
    }
    const upload = await firstVisible([
      panel
        .locator('[class*="visibleRow-"]')
        .locator('[data-action="upload-reference-material"]'),
      panel.getByRole("button", { name: "上传参考素材", exact: true }),
    ]);
    if (!upload) {
      throw new PlatformError("SITE_CHANGED", "未找到视频节点参考素材上传按钮");
    }
    const chooserPromise = page
      .waitForEvent("filechooser", { timeout: 2_000 })
      .catch(() => null);
    await upload.click();
    let chooser = await chooserPromise;
    if (!chooser) {
      const local = await firstVisible([
        page.getByRole("button", { name: "本地上传", exact: true }),
      ]);
      if (!local) {
        throw new PlatformError("SITE_CHANGED", "参考素材菜单中没有本地上传");
      }
      const retryChooser = page
        .waitForEvent("filechooser", { timeout: 5_000 })
        .catch(() => null);
      await local.click();
      chooser = await retryChooser;
      if (!chooser) {
        throw new PlatformError("SITE_CHANGED", "本地上传没有打开文件选择器");
      }
    }
    await chooser.setFiles(reference.path);
    await this.insertNewestXiaoyunqueReference(
      panel,
      editor,
      reference,
      before,
    );
  }

  private async addXiaoyunqueAudioReference(
    page: Page,
    panel: Locator,
    editor: Locator,
    reference: XiaoyunqueReferencePlanItem,
    _newNodeId: string,
  ) {
    const label = reference.assetLibraryLabel ?? `${reference.entityName}声音`;
    const inserted = editor.locator(
      `.xyq-canvas-rich-prompt-asset-mention[data-label="${label}"]`,
    );
    const before = await inserted.count();
    await page.waitForTimeout(800);
    await page
      .locator('[data-testid="rf__wrapper"][data-canvas-scrollbar-scrolling="true"]')
      .waitFor({ state: "hidden", timeout: 5_000 })
      .catch(() => undefined);
    await this.placeXiaoyunqueCaret(page, editor, reference);
    const mention = await firstVisible([
      panel.locator('[data-action="insert-video-reference-mention"]'),
    ]);
    if (!mention) {
      throw new PlatformError("SITE_CHANGED", "未找到提示词的 @ 素材引用按钮");
    }
    await mention.click();
    let dropdown: Locator | null = null;
    for (let attempt = 0; attempt < 100 && !dropdown; attempt += 1) {
      await page.waitForTimeout(100);
      dropdown = await firstVisible([
        page.locator(".xyq-canvas-mention-dropdown"),
      ]);
    }
    if (!dropdown) {
      throw new PlatformError("SITE_CHANGED", "@ 素材菜单没有打开");
    }
    const audioMenus = dropdown
      .locator(".xyq-canvas-mention-source-menu-item")
      .filter({ hasText: "音频" });
    let audioMenu: Locator | null = null;
    for (let index = 0; index < (await audioMenus.count()); index += 1) {
      const candidate = audioMenus.nth(index);
      if ((await candidate.innerText()).trim().startsWith("音频")) {
        audioMenu = candidate;
        break;
      }
    }
    if (!audioMenu) {
      const menuText = await dropdown.innerText().catch(() => "");
      throw new PlatformError(
        "SITE_CHANGED",
        `@ 素材菜单中没有音频分类：${menuText.slice(0, 300)}`,
      );
    }
    await audioMenu.scrollIntoViewIfNeeded();
    await audioMenu.evaluate((element) => (element as HTMLElement).click());
    const flyout = page.locator(".xyq-canvas-mention-source-flyout");
    await flyout.waitFor({ state: "visible", timeout: 5_000 });
    const candidates = flyout
      .locator(".xyq-canvas-mention-asset-item")
      .filter({ hasText: label });
    const exact: Locator[] = [];
    for (let index = 0; index < (await candidates.count()); index += 1) {
      const candidate = candidates.nth(index);
      if ((await candidate.innerText()).trim() === label) exact.push(candidate);
    }
    if (exact.length !== 1) {
      await page.keyboard.press("Escape").catch(() => undefined);
      throw new PlatformError(
        "PARAMETER",
        `音频素材库中找不到唯一的“${label}”`,
      );
    }
    await exact[0].scrollIntoViewIfNeeded();
    await exact[0].click();
    await inserted.nth(before).waitFor({ state: "attached", timeout: 8_000 });
  }

  private async auditXiaoyunqueInlineReferences(
    editor: Locator,
    referencePlan: ReturnType<typeof buildXiaoyunqueReferencePlan>,
  ) {
    const failures = await editor.evaluate((root, plan) => {
      const result: string[] = [];
      const paragraphs = Array.from(root.querySelectorAll("p"));
      const castStart = paragraphs.findIndex((paragraph) =>
        (paragraph.textContent ?? "").includes("【出场人物】"),
      );
      const castEnd = paragraphs.findIndex(
        (paragraph, index) =>
          index > castStart &&
          (paragraph.textContent ?? "").includes("【出场道具】"),
      );
      const castParagraphs = paragraphs.slice(
        Math.max(0, castStart + 1),
        castEnd < 0 ? paragraphs.length : castEnd,
      );
      const speaking = new Set(plan.audio.map((item) => item.entityName));
      for (const character of plan.images.filter(
        (item) => item.section === "cast",
      )) {
        const paragraph = castParagraphs.find((candidate) =>
          (candidate.textContent ?? "").includes(character.entityName),
        );
        if (!paragraph) {
          result.push(`人物行缺少${character.entityName}`);
          continue;
        }
        const labels = Array.from(
          paragraph.querySelectorAll(
            ".xyq-canvas-rich-prompt-asset-mention",
          ),
        ).map((node) => node.getAttribute("data-label") ?? "");
        const audioLabel = `${character.entityName}声音`;
        const audioIndex = labels.indexOf(audioLabel);
        const imageIndex = labels.findIndex(
          (label) => label !== audioLabel && !label.endsWith("声音"),
        );
        if (speaking.has(character.entityName) && audioIndex < 0) {
          result.push(`${character.entityName}后缺少${audioLabel}`);
        }
        if (!speaking.has(character.entityName) && audioIndex >= 0) {
          result.push(`${character.entityName}不应插入音频`);
        }
        if (imageIndex < 0) {
          result.push(`${character.entityName}后缺少角色参考图`);
        }
        if (
          speaking.has(character.entityName) &&
          audioIndex >= 0 &&
          imageIndex >= 0 &&
          audioIndex > imageIndex
        ) {
          result.push(`${character.entityName}应先放音频、再放角色参考图`);
        }
      }
      for (const audio of plan.audio) {
        const label = audio.assetLibraryLabel ?? `${audio.entityName}声音`;
        const count = root.querySelectorAll(
          `.xyq-canvas-rich-prompt-asset-mention[data-label="${label}"]`,
        ).length;
        if (count !== 1) result.push(`${label}引用应为1个，实际${count}个`);
      }
      const inlineCount = root.querySelectorAll(
        ".xyq-canvas-rich-prompt-asset-mention",
      ).length;
      if (inlineCount !== plan.all.length) {
        result.push(`提示词内引用应为${plan.all.length}个，实际${inlineCount}个`);
      }
      return result;
    }, referencePlan);
    if (failures.length) {
      throw new PlatformError(
        "PARAMETER",
        `小云雀提示词引用预检未通过：${failures.join("；")}`,
      );
    }
  }

  private async auditXiaoyunqueDirectPanel(
    panel: Locator,
    editor: Locator,
    expectedImageReferences: number,
    task: GenerationTask,
  ) {
    const seedance25 = task.params.workflow === "video_2_5_30s" ||
      task.params.duration === 30;
    const modelPattern = seedance25 ? /2\.5/ : /2\.0/;
    const resolutionPattern = seedance25 ? /480P/i : /720P/i;
    const durationPattern = seedance25 ? /30s|30秒/i : /15s|15秒/i;
    const text = await panel.innerText();
    const promptText = await editor.innerText();
    const failures: string[] = [];
    if (!modelPattern.test(text) || (!seedance25 && /2\.0\s*(?:VIP|Mini|Fast)/i.test(text))) {
      failures.push(`模型不是 ${seedance25 ? "Seedance 2.5" : "标准 Seedance 2.0"}`);
    }
    if (!/9:16/.test(text)) failures.push("比例不是 9:16");
    if (!resolutionPattern.test(text)) failures.push(`分辨率不是 ${seedance25 ? "480P" : "720P"}`);
    if (!durationPattern.test(text)) failures.push(`时长不是 ${seedance25 ? 30 : 15} 秒`);
    if (!seedance25) {
      const expectedCost = panel.getByText(String(XIAOYUNQUE_STANDARD_COST), {
        exact: true,
      });
      let visibleExpectedCost = false;
      for (let index = 0; index < (await expectedCost.count()); index += 1) {
        if (await expectedCost.nth(index).isVisible().catch(() => false)) {
          visibleExpectedCost = true;
          break;
        }
      }
      if (!visibleExpectedCost) {
        failures.push(`预计积分不是 ${XIAOYUNQUE_STANDARD_COST}`);
      }
    }
    for (const marker of [
      "【场景描述】",
      "【出场人物】",
      seedance25
        ? "【30秒分秒运镜及切镜视频提示词】"
        : "【15秒分秒运镜及切镜视频提示词】",
      seedance25 ? "角色站位参考图：" : "故事分镜参考图：",
    ]) {
      if (!promptText.includes(marker)) failures.push(`提示词缺少${marker}`);
    }
    const referenceCount = await panel
      .getByRole("button", {
        name: "将参考素材插入输入框",
        exact: true,
      })
      .count();
    if (referenceCount !== expectedImageReferences) {
      failures.push(
        `图片参考素材应为 ${expectedImageReferences} 个，实际 ${referenceCount} 个`,
      );
    }
    if (failures.length) {
      throw new PlatformError(
        "PARAMETER",
        `小云雀发送前预检未通过：${failures.join("；")}`,
      );
    }
  }

  private async prepareXiaoyunqueDirectSubmission(
    page: Page,
    task: GenerationTask,
  ) {
    const audit = await this.auditSubmission(task);
    if (!audit.passed) {
      throw new PlatformError(
        "PARAMETER",
        `发送前审核未通过：${audit.checks
          .filter((item) => !item.passed)
          .map((item) => item.message)
          .join("；")}`,
      );
    }
    const primary = task.assets.find((asset) => asset.kind === "primary");
    if (!primary || !existsSync(primary.path)) {
      throw new PlatformError(
        "PARAMETER",
        `缺少可读取的${task.params.duration === 30 ? "角色站位" : "八宫格分镜"}参考图`,
      );
    }
    const { editor, panel, newNodeId } = await this.createXiaoyunqueVideoNode(page);
    try {
      await editor.fill(task.prompt);
      await this.setXiaoyunqueDirectParameters(panel, page, task);
      const referencePlan = buildXiaoyunqueReferencePlan(task);
      for (const reference of referencePlan.audio) {
        await this.addXiaoyunqueAudioReference(
          page,
          panel,
          editor,
          reference,
          newNodeId,
        );
      }
      for (const reference of referencePlan.images) {
        await this.uploadXiaoyunqueImageReference(
          page,
          panel,
          editor,
          reference,
        );
      }
      await this.auditXiaoyunqueInlineReferences(editor, referencePlan);
      await this.auditXiaoyunqueDirectPanel(
        panel,
        editor,
        referencePlan.images.length,
        task,
      );
      return { audit, editor, panel, newNodeId, referencePlan };
    } catch (error) {
      await this.deleteXiaoyunqueVideoNode(page, newNodeId).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private async deleteXiaoyunqueVideoNode(page: Page, nodeId: string) {
    if (!nodeId) return;
    await page.keyboard.press("Escape").catch(() => undefined);
    const node = page.locator(
      `.react-flow__node-biz\\/video[data-id="${nodeId}"]`,
    );
    if ((await node.count()) !== 1) return;
    await node.click({ force: true, position: { x: 12, y: 12 } });
    await page.keyboard.press("Delete");
    await node.waitFor({ state: "detached", timeout: 5_000 });
  }

  async prepareSubmission(task: GenerationTask) {
    if (this.platform !== "xiaoyunque" || !this.canvasUrl) {
      throw new PlatformError(
        "PARAMETER",
        "此适配器不支持小云雀视频节点预检",
      );
    }
    const accountId = this.accountId(task.xiaoyunqueAccountId);
    const page = await this.browsers.page(
      this.platform,
      this.browserProfile(accountId),
    );
    this.browsers.bindTaskPage(task.id, page);
    await this.reachCreateSurface(page, task.projectId, accountId);
    await this.installSubmissionGuard(page);
    const prepared = await this.prepareXiaoyunqueDirectSubmission(page, task);
    const result = {
      url: page.url(),
      assetLabels: prepared.referencePlan.images.map((item) => item.entityName),
      audioCharacterLabels: prepared.referencePlan.audio.map(
        (item) => item.entityName,
      ),
      imageReferenceLabels: prepared.referencePlan.images.map(
        (item) => item.entityName,
      ),
      tokenCount: task.prompt.length,
      audit: prepared.audit,
    };
    await this.deleteXiaoyunqueVideoNode(page, prepared.newNodeId);
    await this.browsers.activate(page);
    return result;
  }

  async submit(task: GenerationTask): Promise<SubmitResult> {
    const queueKey = this.browserProfile(task.xiaoyunqueAccountId);
    const previous = this.submissionQueues.get(queueKey);
    const queued = (previous
      ? previous.catch(() => undefined)
      : Promise.resolve()
    ).then(() => this.submitUnlocked(task));
    this.submissionQueues.set(queueKey, queued);
    try {
      return await queued;
    } finally {
      if (this.submissionQueues.get(queueKey) === queued) {
        this.submissionQueues.delete(queueKey);
      }
    }
  }

  private async submitUnlocked(task: GenerationTask): Promise<SubmitResult> {
    const accountId = this.accountId(task.xiaoyunqueAccountId);
    const profileKey = this.browserProfile(accountId);
    const page = this.canvasUrl
      ? await this.browsers.page(this.platform, profileKey)
      : await this.browsers.taskPage(this.platform, task.id, profileKey);
    if (this.canvasUrl) this.browsers.bindTaskPage(task.id, page);
    await this.reachCreateSurface(page, task.projectId, accountId);
    await this.installSubmissionGuard(page);
    const audit = await this.auditSubmission(task);
    if (!audit.passed) {
      throw new PlatformError(
        "PARAMETER",
        `发送前审核未通过：${audit.checks
          .filter((item) => !item.passed)
          .map((item) => item.message)
          .join("；")}`,
      );
    }
    const primary = task.assets.find((asset) => asset.kind === "primary");
    if (!primary || !existsSync(primary.path)) {
      throw new PlatformError("PARAMETER", "缺少可读取的主参考图");
    }
    const allAssets = [
      primary,
      ...task.assets.filter((asset) => asset.kind !== "primary"),
    ];
    if (this.platform === "xiaoyunque" && this.canvasUrl) {
      const { panel } = await this.prepareXiaoyunqueDirectSubmission(page, task);
      const create = await firstVisible([
        panel
          .locator('[class*="visibleRow-"]')
          .locator('[data-action="create-video"]'),
        panel.locator("button.xyq-canvas-generation-create-button"),
      ]);
      if (!create) {
        throw new PlatformError("SITE_CHANGED", "未找到视频节点生成按钮");
      }
      if (!(await create.isEnabled())) {
        throw new PlatformError(
          "PARAMETER",
          "视频节点生成按钮不可用，请检查素材引用与提示词",
        );
      }
      await this.setSubmissionGuard(page, true);
      try {
        await create.click({ force: true });
      } finally {
        await this.setSubmissionGuard(page, false).catch(() => undefined);
      }

      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(500);
        const pageText = await page.locator("body").innerText().catch(() => "");
        if (/额度不足|积分不足|次数已用完/.test(pageText)) {
          throw new PlatformError("QUOTA", "小云雀额度或积分不足");
        }
        if (/验证码|安全验证|滑块/.test(pageText)) {
          throw new PlatformError(
            "CAPTCHA",
            "小云雀要求人工完成安全验证",
          );
        }
        const panelText = await panel.innerText().catch(() => "");
        if (
          /生成中|正在生成|任务已提交|已开始/.test(panelText) ||
          !(await create.isEnabled().catch(() => true))
        ) {
          return {
            remoteId: `xiaoyunque-canvas-${task.id}-${Date.now()}`,
            remoteUrl: page.url(),
          };
        }
      }
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        "已点击视频节点生成，但 45 秒内未确认小云雀已接收；已停止继续补位以避免重复提交",
      );
    }

    const fileInput = page.locator('input[type="file"]');
    const inputCount = await fileInput.count();
    if (inputCount === 0) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到参考图上传入口，网站页面可能已改版",
      );
    }
    const input = fileInput.first();
    const supportsMultiple = await input.getAttribute("multiple");
    if (allAssets.length > 1 && supportsMultiple == null) {
      throw new PlatformError(
        "PARAMETER",
        `当前${this.platform === "jimeng" ? "即梦" : "小云雀"}页面只接受一张参考图，请移除附加资产图`,
      );
    }
    await input.setInputFiles(allAssets.map((asset) => asset.path));

    const prompt = await firstVisible([
      ...this.config.promptPlaceholders.map((placeholder) =>
        page.getByPlaceholder(placeholder),
      ),
      page.locator("textarea"),
      page.locator('[contenteditable="true"]'),
    ]);
    if (!prompt) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到提示词输入框，网站页面可能已改版",
      );
    }
    await prompt.fill(task.prompt);

    const submit = await firstVisible(
      this.config.submitLabels.map((label) =>
        page.getByText(label, { exact: true }),
      ),
    );
    if (!submit) {
      throw new PlatformError(
        "SITE_CHANGED",
        "未找到生成按钮，网站页面可能已改版",
      );
    }
    if (!(await submit.isEnabled())) {
      throw new PlatformError("PARAMETER", "生成按钮不可用，请检查图片或参数");
    }
    await this.setSubmissionGuard(page, true);
    try {
      await submit.click();
    } finally {
      await this.setSubmissionGuard(page, false).catch(() => undefined);
    }
    await page.waitForTimeout(1200);
    const pageText = await page.locator("body").innerText().catch(() => "");
    if (/额度不足|积分不足|次数已用完/.test(pageText)) {
      throw new PlatformError("QUOTA", "平台额度或积分不足");
    }
    if (/验证码|安全验证|滑块/.test(pageText)) {
      throw new PlatformError("CAPTCHA", "网站要求人工完成安全验证");
    }
    const remoteId = `${this.platform}-${task.id}-${Date.now()}`;
    return { remoteId, remoteUrl: page.url() };
  }

  async poll(task: GenerationTask): Promise<PollResult> {
    const page = this.browsers.existingTaskPage(task.id);
    if (!page) {
      return {
        state: "blocked",
        errorCode: "UNKNOWN_SUBMISSION",
        message: "应用重启后无法确认网页任务，请人工对账后再重试",
      };
    }
    const body = await page.locator("body").innerText().catch(() => "");
    if (/生成失败|生成异常|网络错误|请重试/.test(body)) {
      return {
        state: "failed",
        errorCode: "NETWORK",
        message: "网站报告生成失败",
      };
    }
    if (/审核未通过|内容不合规|无法生成/.test(body)) {
      return {
        state: "failed",
        errorCode: "REJECTED",
        message: "内容审核未通过",
      };
    }
    const download = page.getByText("下载", { exact: true });
    if ((await download.count()) > 0) {
      for (let index = 0; index < (await download.count()); index += 1) {
        if (await download.nth(index).isVisible().catch(() => false)) {
          return { state: "ready" };
        }
      }
    }
    return { state: "generating" };
  }

  async download(task: GenerationTask, targetPath: string) {
    const page = this.browsers.existingTaskPage(task.id);
    if (!page) {
      throw new PlatformError(
        "UNKNOWN_SUBMISSION",
        "找不到任务对应的浏览器标签页",
      );
    }
    const downloadButton = await firstVisible([
      page.getByText("下载", { exact: true }),
      page.locator('a[download], button:has-text("下载")'),
    ]);
    if (!downloadButton) {
      throw new PlatformError("SITE_CHANGED", "未找到视频下载按钮");
    }
    const downloadPromise = page.waitForEvent("download", { timeout: 30_000 });
    await downloadButton.click();
    const download = await downloadPromise;
    await download.saveAs(targetPath);
  }

  async captureFailure(task: GenerationTask, path: string) {
    const page =
      this.browsers.existingTaskPage(task.id) ??
      (await this.browsers.page(
        this.platform,
        this.browserProfile(task.xiaoyunqueAccountId),
      ));
    await page.screenshot({ path, fullPage: false }).catch(() => undefined);
  }

  async inspectUi(
    projectId?: string,
    view?: string,
    xiaoyunqueAccountId?: XiaoyunqueAccountId,
  ) {
    const accountId = this.accountId(xiaoyunqueAccountId);
    await this.openLogin(projectId, accountId);
    const page = await this.browsers.page(
      this.platform,
      this.browserProfile(accountId),
    );
    await page.waitForTimeout(1_000);
    if (this.platform === "xiaoyunque" && view === "recent-arid-island") {
      const title = await firstVisible([
        page.getByText(XIAOYUNQUE_CANVAS_LABEL, { exact: true }),
      ]);
      if (title) {
        const clickable = await firstVisible([
          title.locator(
            'xpath=ancestor-or-self::*[self::button or @role="button"][1]',
          ),
          title,
        ]);
        await clickable?.click();
        await page.waitForTimeout(1_000);
      }
    }
    if (this.platform === "xiaoyunque" && view === "agent-panel") {
      const openPanel = await firstVisible([
        page.getByRole("button", { name: "打开对话面板", exact: true }),
      ]);
      if (openPanel) {
        await openPanel.click();
        await page.waitForTimeout(500);
      }
    }
    if (this.platform === "xiaoyunque" && view === "agent-ratio") {
      const openPanel = await firstVisible([
        page.getByRole("button", { name: "打开对话面板", exact: true }),
      ]);
      await openPanel?.click();
      await page.waitForTimeout(250);
      const ratio = await firstVisible([
        page.getByRole("button", { name: /比例:/ }),
      ]);
      await ratio?.click();
      await page.waitForTimeout(350);
    }
    if (this.platform === "xiaoyunque" && view === "agent-mode") {
      const openPanel = await firstVisible([
        page.getByRole("button", { name: "打开对话面板", exact: true }),
      ]);
      await openPanel?.click();
      await page.waitForTimeout(250);
      const mode = await firstVisible([
        page.getByRole("button", { name: "自动", exact: true }),
      ]);
      await mode?.click();
      await page.waitForTimeout(350);
    }
    if (this.platform === "xiaoyunque" && view === "agent-history") {
      const openPanel = await firstVisible([
        page.getByRole("button", { name: "打开对话面板", exact: true }),
      ]);
      await openPanel?.click();
      await page.waitForTimeout(250);
      const history = await firstVisible([
        page.getByRole("button", { name: "对话历史", exact: true }),
      ]);
      await history?.click();
      await page.waitForTimeout(350);
    }
    if (
      this.platform === "xiaoyunque" &&
      view === "apply-agent-preferences"
    ) {
      await this.ensureXiaoyunqueAgentPanel(page);
      await this.setXiaoyunqueRatio(page);
      await this.setXiaoyunqueModel(page);
    }
    return this.browsers.inspect(page, this.platform);
  }
}

export const platformConfigs = {
  jimeng: {
    platform: "jimeng",
    homeUrl: "https://jimeng.jianying.com/ai-tool/home/",
    createUrl: "https://jimeng.jianying.com/ai-tool/home/",
    loginUrl: "https://jimeng.jianying.com/",
    createLabels: ["视频生成", "Seedance 2.0"],
    promptPlaceholders: ["输入想法、剧本或上传参考", "描述你想生成的视频"],
    submitLabels: ["生成", "立即生成", "开始生成"],
  },
  xiaoyunque: {
    platform: "xiaoyunque",
    homeUrl: "https://xyq.jianying.com/home",
    createUrl: "https://xyq.jianying.com/home",
    loginUrl: "https://xyq.jianying.com/login",
    createLabels: ["图生视频", "视频生成", "开始创作"],
    promptPlaceholders: ["输入你的灵感，即刻开始创作大片", "输入你的灵感"],
    submitLabels: ["开始创作", "生成", "立即生成"],
  },
} as const;
