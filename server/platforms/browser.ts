import { existsSync, mkdirSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { APP_DATA_DIR, BROWSER_PROFILE_DIR } from "../config.js";
import type { Platform } from "../../shared/types.js";
import type { UiInspection } from "./types.js";

const execFileAsync = promisify(execFile);
const EXTERNAL_CHROME_PORT = 49227;
const MAC_CHROME =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export class BrowserManager {
  private contexts = new Map<string, BrowserContext>();
  private cdpBrowsers = new Map<string, Browser>();
  private externallyManagedProfiles = new Set<string>();
  private platformPages = new Map<string, Page>();
  private taskPages = new Map<string, Page>();
  private sitePages = new Map<string, Page>();

  private profileConfig(profileKey: string) {
    if (profileKey === "xiaoyunque-account2") {
      return {
        port: EXTERNAL_CHROME_PORT + 1,
        directory: join(APP_DATA_DIR, "browser-profile-xiaoyunque-account2"),
      };
    }
    if (profileKey === "soundview") {
      return {
        port: EXTERNAL_CHROME_PORT + 2,
        directory: join(APP_DATA_DIR, "browser-profile-soundview"),
      };
    }
    if (profileKey === "jimeng-account2") {
      return {
        port: EXTERNAL_CHROME_PORT + 3,
        directory: join(APP_DATA_DIR, "browser-profile-jimeng-account2"),
      };
    }
    return { port: EXTERNAL_CHROME_PORT, directory: BROWSER_PROFILE_DIR };
  }

  private async connectExternalChrome(profileKey: string) {
    const profile = this.profileConfig(profileKey);
    const endpoint = `http://127.0.0.1:${profile.port}`;
    try {
      return await chromium.connectOverCDP(endpoint);
    } catch {
      if (process.platform !== "darwin" || !existsSync(MAC_CHROME)) {
        return null;
      }
    }
    const child = spawn(
      MAC_CHROME,
      [
        `--remote-debugging-port=${profile.port}`,
        `--user-data-dir=${profile.directory}`,
        "--disable-features=Translate",
        "--no-first-run",
        "--no-default-browser-check",
      ],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    child.unref();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        return await chromium.connectOverCDP(endpoint);
      } catch {
        // Chrome still starting.
      }
    }
    return null;
  }

  private async ensureContext(profileKey = "default") {
    const existing = this.contexts.get(profileKey);
    if (existing) return existing;
    const profile = this.profileConfig(profileKey);
    mkdirSync(profile.directory, { recursive: true });
    const external = await this.connectExternalChrome(profileKey);
    if (external) {
      const context = external.contexts()[0];
      if (!context) {
        await external.close().catch(() => undefined);
        throw new Error("独立 Chrome 已启动，但没有可复用的浏览器上下文");
      }
      this.cdpBrowsers.set(profileKey, external);
      this.externallyManagedProfiles.add(profileKey);
      this.contexts.set(profileKey, context);
      return context;
    }
    const context = await chromium.launchPersistentContext(profile.directory, {
      channel: "chrome",
      headless: false,
      acceptDownloads: true,
      viewport: { width: 1440, height: 960 },
      args: ["--disable-features=Translate"],
    });
    this.contexts.set(profileKey, context);
    return context;
  }

  private platformDomain(platform: Platform) {
    return platform === "jimeng"
      ? "jimeng.jianying.com"
      : "xyq.jianying.com";
  }

  async page(platform: Platform, profileKey = "default") {
    const pageKey = `${platform}:${profileKey}`;
    const existing = this.platformPages.get(pageKey);
    if (existing && !existing.isClosed()) return existing;
    const context = await this.ensureContext(profileKey);
    const reusable = context
      .pages()
      .find(
        (candidate) =>
          !candidate.isClosed() &&
          candidate.url().includes(this.platformDomain(platform)),
      );
    if (reusable) {
      this.platformPages.set(pageKey, reusable);
      return reusable;
    }
    const page = await context.newPage();
    this.platformPages.set(pageKey, page);
    return page;
  }

  async sitePage(key: string, domain: string, url: string, profileKey = key) {
    const pageKey = `${key}:${profileKey}`;
    const existing = this.sitePages.get(pageKey);
    if (existing && !existing.isClosed()) return existing;
    const context = await this.ensureContext(profileKey);
    const reusable = context.pages().find((candidate) =>
      !candidate.isClosed() && candidate.url().includes(domain));
    const page = reusable ?? await context.newPage();
    this.sitePages.set(pageKey, page);
    if (!page.url().includes(domain)) await page.goto(url, { waitUntil: "domcontentloaded" });
    return page;
  }

  async taskPage(platform: Platform, taskId: string, profileKey = "default") {
    const existing = this.taskPages.get(taskId);
    if (existing && !existing.isClosed()) return existing;
    const page = await this.page(platform, profileKey);
    this.taskPages.set(taskId, page);
    return page;
  }

  bindTaskPage(taskId: string, page: Page) {
    this.taskPages.set(taskId, page);
  }

  existingTaskPage(taskId: string) {
    const page = this.taskPages.get(taskId);
    return page && !page.isClosed() ? page : null;
  }

  async activate(page: Page) {
    await page.bringToFront();
    if (process.platform === "darwin") {
      await execFileAsync("osascript", [
        "-e",
        'tell application "Google Chrome" to activate',
      ]).catch(() => undefined);
    }
  }

  /**
   * Dispatch the final submit gesture through a second CDP connection.
   * Jimeng's Seedance composer occasionally ignores Input events emitted by
   * the long-lived connection that performed hundreds of editor mutations,
   * while the same physical pointer sequence from a fresh CDP client works.
   */
  async physicalClick(
    page: Page,
    profileKey: string,
    x: number,
    y: number,
    _selector?: string,
  ) {
    const profile = this.profileConfig(profileKey);
    const script = fileURLToPath(
      new URL("./jimeng-physical-click.mjs", import.meta.url),
    );
    await execFileAsync(process.execPath, [
      script,
      `http://127.0.0.1:${profile.port}`,
      page.url(),
      String(x),
      String(y),
    ]);
  }

  async inspect(page: Page, platform: Platform): Promise<UiInspection> {
    const directory = join(APP_DATA_DIR, "inspections");
    mkdirSync(directory, { recursive: true });
    const screenshotPath = join(directory, `${platform}-latest.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    const controls = await page
      .locator(
        'button, input, textarea, select, a[href], [role="button"], [role="option"], [role="menuitem"], [data-action], [contenteditable="true"], .node-subject-mention-tag',
      )
      .evaluateAll((elements) =>
        elements
          .filter((element) => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            if (
              element instanceof HTMLInputElement &&
              element.type === "file"
            ) {
              return true;
            }
            return (
              style.visibility !== "hidden" &&
              style.display !== "none" &&
              rect.width > 0 &&
              rect.height > 0
            );
          })
          .slice(0, 300)
          .map((element) => ({
            ...(() => {
              const rect = element.getBoundingClientRect();
              return {
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              };
            })(),
            tag: element.tagName.toLowerCase(),
            text: (element.textContent ?? "").trim().slice(0, 300),
            ariaLabel: element.getAttribute("aria-label") ?? "",
            placeholder: element.getAttribute("placeholder") ?? "",
            role: element.getAttribute("role") ?? "",
            type: element.getAttribute("type") ?? "",
            href:
              element instanceof HTMLAnchorElement ? element.href : "",
            testId: element.getAttribute("data-testid") ?? "",
            className:
              typeof element.className === "string"
                ? element.className.slice(0, 500)
                : "",
            disabled:
              element instanceof HTMLButtonElement ||
              element instanceof HTMLInputElement ||
              element instanceof HTMLTextAreaElement ||
              element instanceof HTMLSelectElement
                ? element.disabled
                : false,
            html: element.outerHTML.slice(0, 1_500),
          })),
      );
    return {
      url: page.url(),
      title: await page.title(),
      text: (await page.locator("body").innerText()).slice(0, 50_000),
      controls,
      screenshotPath,
    };
  }

  async close() {
    for (const [profileKey, context] of this.contexts) {
      if (!this.externallyManagedProfiles.has(profileKey)) {
        await context.close();
      }
    }
    this.contexts.clear();
    this.cdpBrowsers.clear();
    this.externallyManagedProfiles.clear();
    this.platformPages.clear();
    this.taskPages.clear();
    this.sitePages.clear();
  }
}
