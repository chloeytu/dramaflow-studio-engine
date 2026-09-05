import { chromium } from "playwright-core";

const [endpoint, targetUrl, fallbackX, fallbackY] = process.argv.slice(2);
if (!endpoint || !targetUrl) {
  throw new Error("缺少即梦物理点击参数");
}

const browser = await chromium.connectOverCDP(endpoint);
const targetPath = new URL(targetUrl).pathname;
const page = browser
  .contexts()
  .flatMap((context) => context.pages())
  .find((candidate) => {
    try {
      return new URL(candidate.url()).pathname === targetPath;
    } catch {
      return false;
    }
  });
if (!page) throw new Error("独立点击进程未找到即梦画布");

await page.bringToFront();
const buttons = page.locator(
  'button[class*="submit-button"]:not([class*="collapsed-submit-button"])',
);
const expectedX = Number(fallbackX);
const expectedY = Number(fallbackY);
const candidates = [];
for (let index = 0; index < (await buttons.count()); index += 1) {
  const button = buttons.nth(index);
  if (!(await button.isVisible().catch(() => false))) continue;
  const box = await button.boundingBox().catch(() => null);
  if (!box || !(await button.isEnabled().catch(() => false))) continue;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  candidates.push({
    x,
    y,
    distance:
      Number.isFinite(expectedX) && Number.isFinite(expectedY)
        ? Math.abs(x - expectedX) + Math.abs(y - expectedY)
        : -y,
  });
}
candidates.sort((left, right) => left.distance - right.distance);
const button = candidates[0];
if (!button) throw new Error("独立点击进程未找到可用的即梦发送箭头");

// Re-arm the guard in this page realm. The main service and this short-lived
// CDP client share the DOM but Jimeng may replace the window realm between
// preflight and click; without this, the capture listener can cancel the
// delayed form submission after the editor has already collapsed.
await page.evaluate(() => {
  if (window.__dramaflowSubmissionGuard) {
    window.__dramaflowSubmissionGuard.armed = true;
  }
});
await page.mouse.move(button.x, button.y, { steps: 2 });
await page.mouse.down();
await page.waitForTimeout(80);
await page.mouse.up();
// Jimeng clears the editor synchronously but dispatches the actual generation
// request on a delayed task. Keep this short-lived CDP client alive long
// enough for that async submission to complete before dropping the socket.
await page.waitForTimeout(5_000);
// Do not call browser.close(): for connectOverCDP it would close the user's
// Chrome. Exiting the short-lived process drops only this client connection.
process.exit(0);
