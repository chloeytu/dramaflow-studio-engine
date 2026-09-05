import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2];
if (!new Set(["leader", "worker"]).has(mode)) {
  throw new Error("用法：node scripts/install-lark-control-job.mjs <leader|worker>");
}
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDirectory, "..");
const node = process.execPath;
const bridge = join(repositoryRoot, "scripts", "dramaflow-lark-bridge.mjs");
const diagnoser = join(repositoryRoot, "scripts", "dramaflow-codex-diagnoser.mjs");
const hostId = process.env.DRAMAFLOW_HOST_ID?.trim() || (mode === "leader" ? "home" : "office");
const hostRole = process.env.DRAMAFLOW_HOST_ROLE?.trim() || (mode === "leader" ? "home" : "office");
const larkProfile = process.env.DRAMAFLOW_LARK_PROFILE?.trim() || "";
const larkBaseIdentity = process.env.DRAMAFLOW_LARK_BASE_IDENTITY?.trim() || "bot";
const agentsDirectory = join(homedir(), "Library", "LaunchAgents");
const logsDirectory = join(homedir(), "Library", "Logs", "DramaFlow");

if (!existsSync(bridge)) throw new Error(`飞书桥接脚本不存在：${bridge}`);
await mkdir(agentsDirectory, { recursive: true });
await mkdir(logsDirectory, { recursive: true });

function xml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const domain = `gui/${process.getuid()}`;

async function installJob({ label, script, command, logName }) {
  const plistPath = join(agentsDirectory, `${label}.plist`);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(node)}</string><string>${xml(script)}</string><string>${command}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(repositoryRoot)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>DRAMAFLOW_HOST_ID</key><string>${xml(hostId)}</string>
    <key>DRAMAFLOW_HOST_ROLE</key><string>${xml(hostRole)}</string>
    ${larkProfile ? `<key>DRAMAFLOW_LARK_PROFILE</key><string>${xml(larkProfile)}</string>` : ""}
    <key>DRAMAFLOW_LARK_BASE_IDENTITY</key><string>${xml(larkBaseIdentity)}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>${xml(join(logsDirectory, `${logName}.out.log`))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logsDirectory, `${logName}.err.log`))}</string>
</dict></plist>
`;
  await writeFile(plistPath, plist, { mode: 0o600 });
  try {
    execFileSync("/bin/launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
  } catch { /* not loaded yet */ }
  // A deliberately disabled safety gate must be lifted before bootstrap.
  // Bootstrapping first causes launchctl error 5 and leaves the bridge off.
  execFileSync("/bin/launchctl", ["enable", `${domain}/${label}`]);
  execFileSync("/bin/launchctl", ["bootstrap", domain, plistPath]);
  process.stdout.write(`已安装常驻任务：${plistPath}\n`);
}

await installJob({
  label: `com.dramaflow.lark-control.${hostId}`,
  script: bridge,
  command: mode === "leader" ? "run" : "worker",
  logName: `${hostId}-lark-control`,
});
if (mode === "leader") {
  if (!existsSync(diagnoser)) throw new Error(`Codex诊断脚本不存在：${diagnoser}`);
  await installJob({
    label: `com.dramaflow.codex-diagnoser.${hostId}`,
    script: diagnoser,
    command: "run",
    logName: `${hostId}-codex-diagnoser`,
  });
}
