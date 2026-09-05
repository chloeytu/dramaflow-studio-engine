import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const {
  OVERSEAS_METHOD_SOURCES,
  OVERSEAS_PUBLIC_SKILL_VERSION,
  createOverseasBibleTemplate,
  overseasBibleSchema,
} = await import("../build-local/shared/builder-overseas.js");
const { readOverseasSkillStatus } = await import("../build-local/server/writing/builder-overseas.js");

const requirementId = "123e4567-e89b-42d3-a456-426614174000";

test("overseas project template keeps method sources and production gates explicit", () => {
  const value = createOverseasBibleTemplate(requirementId);
  assert.equal(overseasBibleSchema.parse(value).requirementsId, requirementId);
  assert.equal(OVERSEAS_PUBLIC_SKILL_VERSION, "20260810");
  assert.deepEqual(value.goldenThree.map(item => item.episode), [1, 2, 3]);
  assert.equal(value.actionBible.rules.length, 6);
  assert.equal(value.reviewGates.length, 10);
  assert.deepEqual(value.sources.map(item => item.checksum), OVERSEAS_METHOD_SOURCES.map(item => item.checksum));
  assert.match(value.reviewGates.map(item => item.id).join("\n"), /gate-cloud-retrieval/);
});

test("deployed overseas skill is discoverable at the verified public package version", () => {
  const status = readOverseasSkillStatus();
  assert.equal(status.installed, true);
  assert.equal(status.publicVersion, "20260810");
});

test("overseas template does not copy handbook project names, roles, or example dialogue", () => {
  const serialized = JSON.stringify(createOverseasBibleTemplate(requirementId));
  for (const token of ["暗影分局", "Miles", "Holcomb", "Sorensen", "Jack Reacher", "源晶守护者"]) {
    assert.equal(serialized.includes(token), false, `unexpected handbook-specific token: ${token}`);
  }
});

test("golden-three validation rejects duplicated episode slots", () => {
  const value = createOverseasBibleTemplate(requirementId);
  value.goldenThree[2].episode = 2;
  assert.equal(overseasBibleSchema.safeParse(value).success, false);
});

test("script builder exposes a dedicated overseas track and four-part workspace", () => {
  const workbench = readFileSync(new URL("../app/components/script-builder-workbench.tsx", import.meta.url), "utf8");
  const workspace = readFileSync(new URL("../app/components/builder-overseas-workspace.tsx", import.meta.url), "utf8");
  for (const label of ["海外短剧", "目标国家／地区", "语言工作模式", "改编权利状态"]) assert.match(workbench, new RegExp(label));
  for (const label of ["市场与付费机制", "海外台词圣经", "动作与场景圣经", "质量门与来源", "机制库 {skill.protectedRetrievalAvailable ? \"可用\" : \"未激活\"}"]) {
    assert.equal(workspace.includes(label), true, `missing overseas workspace label: ${label}`);
  }
});
