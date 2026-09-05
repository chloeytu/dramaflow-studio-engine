import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function syntheticManifest() {
  const root = mkdtempSync(join(tmpdir(), "dramaflow-golden-synthetic-"));
  const samples = ["approved_baseline", "known_failure"].map((qualityLabel, index) => {
    const path = join(root, `sample-${index}.txt`), text = `第${index + 1}集\n临时测试角色递出纸条。`;
    writeFileSync(path, text);
    return { id: `synthetic-${index}`, projectId: "synthetic-test-only", episode: index + 1, qualityLabel,
      source: { path, sha256: createHash("sha256").update(text).digest("hex") },
      evidence: { status: "approved", verdict: "changes_requested", synthetic: true },
      expectedHardGates: ["fixture_shape"], knownFailureModes: ["synthetic_missing_hook"] };
  });
  const manifest = { schemaVersion: "1", datasetId: "synthetic-integrity-test", version: 1,
    policy: { contentMode: "reference-only", networkAllowed: false, productionCallsAllowed: false, allowedRoots: [root] },
    selection: { expectedCounts: { approved_baseline: 1, known_failure: 1 } },
    review: { identityBlindingRequired: true, criteria: ["story", "voice", "source", "performance"] }, samples };
  const path = join(root, "manifest.json"); writeFileSync(path, JSON.stringify(manifest)); return path;
}
const scriptPath = fileURLToPath(new URL("../scripts/golden-eval.mjs", import.meta.url));

test("golden dataset manifest passes offline integrity verification", () => {
  const manifestPath = syntheticManifest();
  const output = execFileSync(process.execPath, [scriptPath, "verify", "--manifest", manifestPath], { encoding: "utf8" });
  const result = JSON.parse(output);
  assert.equal(result.passed, true);
  assert.deepEqual(result.counts, { approved_baseline: 1, known_failure: 1 });
  assert.equal(result.sampleResults.length, 2);
  assert.ok(result.sampleResults.every((sample) => sample.passed));
});

test("golden dataset verifier rejects a drifted source hash", () => {
  const manifestPath = syntheticManifest();
  const directory = mkdtempSync(join(tmpdir(), "dramaflow-golden-"));
  const copyPath = join(directory, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.samples[0].source.sha256 = "0".repeat(64);
  writeFileSync(copyPath, JSON.stringify(manifest));
  const result = spawnSync(process.execPath, [scriptPath, "verify", "--manifest", copyPath], { encoding: "utf8" });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, false);
  assert.match(report.errors.join("\n"), /SHA-256 不一致/);
});
