import { homedir } from "node:os";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const POLICY = JSON.parse(
  await readFile(join(REPO_ROOT, "ops", "openclaw", "policy.json"), "utf8"),
);
const STATE_PATH = join(process.env.DRAMAFLOW_DATA_DIR ?? join(homedir(), "Library", "Application Support", "DramaFlow"), "openclaw", "video-archive-state.json");
const MAX_PER_RUN = POLICY.videoArchive?.maximumDownloadsPerRun ?? 8;

async function json(path, options) {
  const response = await fetch(`${POLICY.apiBaseUrl}${path}`, options);
  if (!response.ok) {
    throw new Error(`${options?.method ?? "GET"} ${path}：HTTP ${response.status} ${await response.text()}`);
  }
  return response.json();
}

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_PATH, "utf8"));
  } catch {
    return { schemaVersion: 1, sources: {} };
  }
}

async function writeState(state) {
  await mkdir(dirname(STATE_PATH), { recursive: true });
  const staging = `${STATE_PATH}.${process.pid}.partial`;
  await writeFile(staging, `${JSON.stringify(state, null, 2)}\n`);
  await rename(staging, STATE_PATH);
}

function nextArchivePath(root, episode, shot) {
  const folder = join(root, String(episode));
  const base = `${episode}-shot ${String(shot).padStart(2, "0")}`;
  return { folder, base };
}

async function availablePath(root, episode, shot) {
  const { folder, base } = nextArchivePath(root, episode, shot);
  await mkdir(folder, { recursive: true });
  for (let copy = 0; copy < 10_000; copy += 1) {
    const suffix = copy ? `.${copy}` : "";
    const candidate = join(folder, `${base}${suffix}.mp4`);
    try {
      await stat(candidate);
    } catch (error) {
      if (error?.code === "ENOENT") return candidate;
      throw error;
    }
  }
  throw new Error(`${base} 的归档版本过多`);
}

function taskFor(dashboard, projectId, episode, shot) {
  return dashboard.tasks
    .filter(
      (task) =>
        task.projectId === projectId &&
        task.episodeNumber === episode &&
        task.shotNumber === shot &&
        task.errorCode !== "QUALITY_REJECTED",
    )
    .sort((left, right) => {
      const leftNeedsFile = left.outputPath ? 0 : 1;
      const rightNeedsFile = right.outputPath ? 0 : 1;
      return rightNeedsFile - leftNeedsFile || right.version - left.version;
    })[0];
}

async function run() {
  if (!POLICY.videoArchive?.enabled) return { skipped: true, reason: "旧项目专属下载配置已退役" };
  const dashboard = await json("/api/dashboard");
  const project = dashboard.projects.find(
    (item) => item.name === POLICY.videoArchive.projectName,
  );
  if (!project?.videoOutputRoot) throw new Error("找不到项目视频素材目录");

  const state = await readState();
  const browser = await chromium.connectOverCDP(POLICY.videoArchive.cdpUrl);
  try {
    const pages = browser.contexts().flatMap((context) => context.pages());
    const jimengPage = pages.find((candidate) =>
      candidate.url().includes("jimeng.jianying.com/ai-tool/canvas/"),
    );
    const xiaoyunquePage = pages.find((candidate) =>
      candidate.url().includes("xyq.jianying.com/project"),
    );
    if (!jimengPage && !xiaoyunquePage) {
      throw new Error("未找到已登录的即梦或小云雀画布");
    }
    const actions = [];
    if (jimengPage) {
      const ids = await jimengPage
        .locator('[data-type="video"]')
        .evaluateAll((nodes) =>
          nodes
            .filter((node) => {
              const hasPoster = node.querySelector("img");
              const hasPlayableVideo = [...node.querySelectorAll("video")].some(
                (video) => {
                  const source =
                    video.currentSrc ||
                    video.getAttribute("src") ||
                    video.querySelector("source")?.getAttribute("src") ||
                    "";
                  return source && !source.includes("loading-animation");
                },
              );
              return Boolean(node.id && (hasPoster || hasPlayableVideo));
            })
            .map((node) => node.id),
        );

      for (const id of [...new Set(ids)]) {
        if (actions.length >= MAX_PER_RUN) break;
        const node = jimengPage.locator(`[id=${JSON.stringify(id)}]`);
        if (!(await node.isVisible().catch(() => false))) continue;
        const sourceKey = createHash("sha256").update(id).digest("hex");
        if (state.sources[sourceKey]) continue;

        const box = await node.boundingBox();
        if (!box) continue;
        // The center contains the play button, which does not select the node.
        // Clicking the upper-left media area selects the corresponding canvas node.
        await jimengPage.mouse.click(box.x + 3, box.y + 3);
        await jimengPage.waitForTimeout(250);
        const downloadControl = jimengPage.locator(
          "#suspend-tool-view-container-id [class*='right-plugins'] [class*='plugin-button-container']",
        );
        if (!(await downloadControl.isVisible().catch(() => false))) {
          throw new Error(`即梦画布节点 ${id} 未出现下载按钮`);
        }
        const downloadEvent = jimengPage.waitForEvent("download", {
          timeout: 20_000,
        });
        await downloadControl.click();
        const download = await downloadEvent;
        const identity = /场景\s*(\d+)-.*?shot\s*0*(\d+)/i.exec(
          download.suggestedFilename(),
        );
        if (!identity) {
          await download.cancel();
          continue;
        }
        const episode = Number(identity[1]);
        const shot = Number(identity[2]);
        if (
          episode < POLICY.videoArchive.episodeFrom ||
          episode > POLICY.videoArchive.episodeTo
        ) {
          await download.cancel();
          continue;
        }
        const task = taskFor(dashboard, project.id, episode, shot);
        if (!task) {
          await download.cancel();
          continue;
        }
        const destination = await availablePath(
          project.videoOutputRoot,
          episode,
          shot,
        );
        const staging = join(
          dirname(destination),
          `.${destination.split("/").at(-1)}.${process.pid}.partial`,
        );
        const downloadFailure = await download.failure();
        if (downloadFailure) {
          throw new Error(`${episode}-shot ${shot} 下载失败：${downloadFailure}`);
        }
        await download.saveAs(staging);
        const body = await readFile(staging);
        if (
          body.length < POLICY.minimumBytes.video ||
          !body.subarray(0, 32).includes(Buffer.from("ftyp"))
        ) {
          throw new Error(`${episode}-shot ${shot} 下载内容不是有效 MP4`);
        }
        await rename(staging, destination);
        await json(`/api/tasks/${task.id}/register-archive`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: destination }),
        });
        state.sources[sourceKey] = {
          platform: "jimeng",
          archivedAt: new Date().toISOString(),
          taskId: task.id,
          episode,
          shot,
          path: destination,
          nodeId: id,
        };
        await writeState(state);
        actions.push(state.sources[sourceKey]);
      }
    }

    if (xiaoyunquePage && actions.length < MAX_PER_RUN) {
      // A reload makes completed nodes expose their signed MP4 URL instead of
      // an in-memory blob URL, while generation continues server-side.
      await xiaoyunquePage
        .reload({ waitUntil: "commit", timeout: 30_000 })
        .catch(() => undefined);
      await xiaoyunquePage.waitForTimeout(3_000);
      const completed = await xiaoyunquePage
        .locator(".react-flow__node-biz\\/video")
        .evaluateAll((nodes) =>
          nodes.flatMap((node) => {
            const title =
              node
                .querySelector("[data-xyq-node-title-text]")
                ?.textContent?.trim() ?? "";
            const identity = /^EP(\d+)_SHOT(\d+)$/i.exec(title);
            const text = node.textContent ?? "";
            const complete =
              Boolean(node.querySelector("[data-xyq-video-static-cover], video")) &&
              !/排队中|生成中|正在生成|生成失败|生成异常/.test(text);
            if (!identity || !complete) return [];
            return [
              {
                id: node.getAttribute("data-id") ?? "",
                title,
                episode: Number(identity[1]),
                shot: Number(identity[2]),
              },
            ];
          }),
        );

      for (const item of completed) {
        if (actions.length >= MAX_PER_RUN) break;
        if (
          !item.id ||
          item.episode < POLICY.videoArchive.episodeFrom ||
          item.episode > POLICY.videoArchive.episodeTo
        ) {
          continue;
        }
        const sourceKey = createHash("sha256")
          .update(`xiaoyunque:${item.id}`)
          .digest("hex");
        if (state.sources[sourceKey]) continue;
        const task = taskFor(
          dashboard,
          project.id,
          item.episode,
          item.shot,
        );
        if (!task) continue;

        const node = xiaoyunquePage.locator(
          `.react-flow__node-biz\\/video[data-id=${JSON.stringify(item.id)}]`,
        );
        const box = await node.boundingBox();
        if (!box) continue;
        await xiaoyunquePage.mouse.click(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        await xiaoyunquePage.waitForTimeout(400);
        let source = "";
        for (let attempt = 0; attempt < 20 && !source; attempt += 1) {
          const video = node.locator("video");
          if ((await video.count()) > 0) {
            source = await video
              .first()
              .evaluate(
                (element) =>
                  element.currentSrc || element.getAttribute("src") || "",
              );
            if (source.startsWith("blob:")) source = "";
          }
          if (!source) await xiaoyunquePage.waitForTimeout(200);
        }
        if (!source) {
          throw new Error(`${item.title} 未暴露可下载的 MP4 地址`);
        }
        const response = await xiaoyunquePage.request.get(source, {
          timeout: 60_000,
        });
        if (!response.ok()) {
          throw new Error(`${item.title} 下载失败：HTTP ${response.status()}`);
        }
        const body = await response.body();
        if (
          body.length < POLICY.minimumBytes.video ||
          !body.subarray(0, 32).includes(Buffer.from("ftyp"))
        ) {
          throw new Error(`${item.title} 下载内容不是有效 MP4`);
        }
        const destination = await availablePath(
          project.videoOutputRoot,
          item.episode,
          item.shot,
        );
        const staging = join(
          dirname(destination),
          `.${destination.split("/").at(-1)}.${process.pid}.partial`,
        );
        await writeFile(staging, body);
        await rename(staging, destination);
        await json(`/api/tasks/${task.id}/register-archive`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: destination }),
        });
        state.sources[sourceKey] = {
          platform: "xiaoyunque",
          archivedAt: new Date().toISOString(),
          taskId: task.id,
          episode: item.episode,
          shot: item.shot,
          path: destination,
          nodeId: item.id,
        };
        await writeState(state);
        actions.push(state.sources[sourceKey]);
      }
    }
    console.log(`ARCHIVE_OK downloaded=${actions.length} files=${actions.map((item) => item.path).join(",")}`);
  } finally {
    await browser.close();
  }
}

await run();
