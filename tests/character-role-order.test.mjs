import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inferProjectCharacterDisplayRoles } from "../build-local/server/project-character-roles.js";

test("legacy biography sections backfill lead antagonist and supporting display roles", () => {
  const root = mkdtempSync(join(tmpdir(), "dramaflow-character-roles-"));
  const records = join(root, "角色资产", "记录");
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, "人物小传读取.txt"), [
    "主角团",
    "芽芽（女主）",
    "定位：全剧唯一核心。",
    "苏晚（养母）",
    "定位：全剧安全感来源。",
    "师父与助力团",
    "钱老板（酒楼老板）",
    "定位：生意线助推器。",
    "反派团（打脸对象）",
    "角色 | 人设 | 恶行 | 被打脸名场面",
    "王氏（奶奶） | 偏心婆婆 | 克扣口粮 | 被拆穿",
    "黑狼（土匪头领） | 终极BOSS | 袭村 | 败退",
  ].join("\n"));
  const definitions = ["芽芽", "苏晚", "钱老板", "王氏", "黑狼"].map((canonicalName) => ({
    canonicalName,
    kind: "character_individual",
    tier: "supporting",
    description: "剧情定位以正式剧本为准",
    evidence: [],
  }));
  const roles = inferProjectCharacterDisplayRoles({ rootPath: root }, definitions);
  assert.equal(roles.get("芽芽"), "lead");
  assert.equal(roles.get("苏晚"), "lead");
  assert.equal(roles.get("钱老板"), "supporting");
  assert.equal(roles.get("王氏"), "antagonist");
  assert.equal(roles.get("黑狼"), "antagonist");
});
