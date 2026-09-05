#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";

const path = process.argv[2];
if (!path) throw new Error("usage: normalize-v4-adaptation-strategy.mjs <artifact.json>");

const envelope = JSON.parse(readFileSync(path, "utf8"));
const data = envelope.data ?? {};
const compact = (value, max = 1900) => {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 0);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
};

const visual = data.visualPerformancePolicy ?? {};
const visualRules = [
  visual.blockingRule,
  visual.psychologyRule,
  visual.technologyRule,
  visual.verticalFrameRule,
  visual.fightResultRule,
  visual.runtimeRule,
  visual.contentSafety,
  ...(Array.isArray(visual.requiredSceneFields) ? visual.requiredSceneFields : []),
].filter(Boolean).map((item) => compact(item, 500));

envelope.data = {
  ...data,
  sourceLoyalty: compact(data.sourceLoyaltyRule),
  conflictEngine: compact(data.conflictEngine),
  payoffEngine: compact({
    hookRule: data.dramatizationRule?.hookRule,
    eventLifetimeTable: data.eventLifetimeTable,
    downstreamBlockingRules: data.downstreamBlockingRules,
  }),
  dialogueVoice: compact(data.dialogueVoicePolicy),
  visualRules: visualRules.length >= 3 ? visualRules : [
    "每场登记稳定地点、人物站位、移动路线与出口。",
    "抽象心理转成视线、呼吸、握力、停顿和身体反应。",
    "关键动作必须包含对手反动作、道具状态变化和可见结果。",
  ],
  actionGranularity: "director_detailed",
};

writeFileSync(path, `${JSON.stringify(envelope, null, 2)}\n`);
