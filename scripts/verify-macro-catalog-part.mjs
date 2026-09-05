#!/usr/bin/env node
import { readFileSync } from "node:fs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`缺少 --${name}`);
  return process.argv[index + 1];
}

const packet = JSON.parse(readFileSync(argument("packet"), "utf8"));
const catalog = JSON.parse(readFileSync(argument("catalog"), "utf8"));
const sourceIds = new Set(packet.events.map((event) => event.id));
const assigned = new Map();
const issues = [];
const macroEvents = catalog.macroEvents ?? catalog.macroEventCatalog ?? catalog.candidates ?? [];
const omissions = catalog.omissions ?? catalog.macroEventOmissions ?? [];
const requiredText = ["title", "boundaryReason", "plotAdvance"];
const completeFields = ["setup", "trigger", "protagonistGoal", "opposition", "choice", "climax", "outcome", "aftermath"];
const scoreFields = ["protagonistRelevance", "causalReach", "plotAdvance", "conflictStrength", "choiceAndCost", "emotionalImpact", "gratification", "hookPotential", "visualPotential", "adaptationYield", "productionFeasibility"];

for (const [index, macro] of macroEvents.entries()) {
  const label = macro.id ?? macro.macroEventId ?? macro.title ?? `macro-${index + 1}`;
  const ids = macro.sourceEventIds ?? macro.atomicEventIds ?? [];
  const complete = macro.completeEvent ?? macro;
  if (!Array.isArray(ids) || ids.length === 0) issues.push(`${label}: sourceEventIds为空`);
  for (const field of requiredText) {
    const value = field === "boundaryReason" ? macro.boundaryReason ?? macro.chapterRange : macro[field];
    if (!String(value ?? "").trim()) issues.push(`${label}: 缺少${field}`);
  }
  for (const field of completeFields) if (!String(complete[field] ?? "").trim()) issues.push(`${label}: completeEvent缺少${field}`);
  if (!Array.isArray(complete.escalation) || complete.escalation.length === 0) issues.push(`${label}: 缺少升级链`);
  for (const id of ids) {
    if (!sourceIds.has(id)) issues.push(`${label}: 越界事件${id}`);
    if (assigned.has(id)) issues.push(`${label}: 事件重复分配${id}（已在${assigned.get(id)}）`);
    assigned.set(id, label);
  }
  const chapters = ids.map((id) => packet.events.find((event) => event.id === id)?.chapter).filter(Number.isFinite);
  const rangeMatch = String(macro.chapterRange ?? "").match(/(\d+)\D+(\d+)/);
  const declaredStart = Number(macro.chapterStart ?? rangeMatch?.[1]);
  const declaredEnd = Number(macro.chapterEnd ?? rangeMatch?.[2]);
  if (chapters.length && (Math.min(...chapters) !== declaredStart || Math.max(...chapters) !== declaredEnd)) issues.push(`${label}: 章节边界与事件不一致`);
  const scores = macro.scores ?? macro.scoring ?? {};
  const scoreAliases = { conflictStrength: ["conflict", "conflictIntensity"], choiceAndCost: ["choiceCost"], emotionalImpact: ["emotion"], hookPotential: ["hook", "hookStrength"], visualPotential: ["visual"], productionFeasibility: ["productionFeasibility"] };
  const parts = scoreFields.map((field) => Number(scores[field] ?? (scoreAliases[field] ?? []).map((alias) => scores[alias]).find((value) => value != null)));
  if (parts.some((score) => !Number.isInteger(score) || score < 0 || score > 5)) issues.push(`${label}: 11项评分无效`);
  if (parts.every(Number.isFinite) && parts.reduce((sum, score) => sum + score, 0) !== Number(scores.total)) issues.push(`${label}: 总分不等于分项和`);
  const conflict = macro.conflictSystem ?? {};
  const conflictAliases = { counterWant: ["pressureCarrier", "opponentCounterWant"], contestedStake: ["contestedObject"], whyBothCannotWin: ["mutualExclusivity", "mutualExclusion"], reversalOpportunity: ["turningOpportunity"], visibleReactionTarget: ["visibleReaction"] };
  for (const field of ["protagonistWant", "counterWant", "contestedStake", "whyBothCannotWin", "protagonistChoice", "reversalOpportunity", "visibleReactionTarget", "residualConsequence"]) {
    const aliasValue = (conflictAliases[field] ?? []).map((alias) => conflict[alias]).find((value) => value != null);
    if (!String(conflict[field] ?? aliasValue ?? "").trim()) issues.push(`${label}: 冲突系统缺少${field}`);
  }
  const gratification = macro.gratificationEngine ?? {};
  const gratificationAliases = { oppression: ["pressure", "suppression"], protagonistLeverage: ["existingLeverage"], reversal: ["turnaround"], pricePaid: ["cost", "price"] };
  for (const field of ["oppression", "audienceMisread", "protagonistLeverage", "reversal", "visibleReaction", "pricePaid"]) {
    const aliasValue = (gratificationAliases[field] ?? []).map((alias) => gratification[alias]).find((value) => value != null);
    if (!String(gratification[field] ?? aliasValue ?? "").trim()) issues.push(`${label}: 爽点链缺少${field}`);
  }
}

for (const omission of omissions) {
  const id = omission.sourceEventId ?? omission.atomicEventId;
  if (!sourceIds.has(id)) issues.push(`omission越界：${id}`);
  if (assigned.has(id)) issues.push(`事件同时入目录和删除：${id}`);
  if (!String(omission.explanation ?? omission.specificReason ?? omission.reason ?? "").trim()) issues.push(`omission缺少解释：${id}`);
  assigned.set(id, "omission");
}
for (const id of sourceIds) if (!assigned.has(id)) issues.push(`事件未处理：${id}`);

if (issues.length) {
  console.error(JSON.stringify({ ok: false, macroEventCount: macroEvents.length, omissionCount: omissions.length, assignedCount: assigned.size, issueCount: issues.length, issues: issues.slice(0, 100) }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, macroEventCount: macroEvents.length, omissionCount: omissions.length, assignedCount: assigned.size }));
