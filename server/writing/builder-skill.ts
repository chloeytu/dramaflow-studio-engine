import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./parser.js";
import type { BuilderExecutionStage } from "../../shared/builder-execution.js";

const execute = promisify(execFile);
const SCRIPT_CRAFT_ROOT = "/Users/chloey/.codex/skills/script-craft-core";
const PYTHON = "python3";
const queries: Record<BuilderExecutionStage, string[]> = {
  analysis: ["网文改编 原著证据 欲望 因果 压缩 心理外化", "长篇改编 事件链 关系债 知识变化 取舍"],
  facts_dialogue: ["人物台词 声音 关系接话 潜台词 压力 口读", "人物知识 权力 亲密 危险 声音变化"],
  structure: ["短剧 分集 因果 压力升级 选择 代价 钩子", "网文改编 整季结构 支线压缩 情绪兑现"],
  scenes: ["场景 目标 阻力 策略 变化 退出压力", "心理外化 动作 道具 信息冲突 可拍"],
  prose: ["短剧 正文 台词 战术 对手回应 人物声音", "网文改剧本 原句 口语 动作 潜台词"],
  review: ["剧本 质量审查 因果 连续性 角色声音", "台词 遮名辨声 压力变化 解释性台词 口读"],
  revision: ["剧本 定点修订 上游根因 角色声音 连续性", "对白 修订 目标 战术 回应 不新增事实"],
};

type LocalPolicy = {
  mechanismId: string;
  sourceSkillId: "script-craft-core" | "hit-short-drama-adaptation" | "dialogue-style-bible";
  mechanism: string;
  test: string;
  boundary: string;
};

const commonPolicies: LocalPolicy[] = [
  { mechanismId: "LOCAL-SOURCE-EVIDENCE", sourceSkillId: "hit-short-drama-adaptation",
    mechanism: "先锁定原著事实、因果、人物动机和不可替代结果，再把心理、说明与知识改造成可见动作、冲突中的质疑、试验和后果。",
    test: "关键结果能指回当前项目原著锚点或已批准改编裁决；删除解释后仍可从行动看懂目标、阻力与变化。",
    boundary: "不把改编设计冒充原著，不为刺激擅自新增身份、能力、关系、死亡或关键资源。" },
  { mechanismId: "LOCAL-SCENE-ENGINE", sourceSkillId: "script-craft-core",
    mechanism: "每场以人物目标发动，经策略、有效反制和策略变化，形成不同于入场状态的结果，并给下一场留下压力。",
    test: "逐场可以回答谁要什么、怎么争、对手怎样反制、什么改变、下一步为何发生。",
    boundary: "场数、句长和节拍数字只作诊断，不替代戏剧状态变化。" },
];

const dialoguePolicies: LocalPolicy[] = [
  { mechanismId: "LOCAL-VOICE-EVIDENCE", sourceSkillId: "dialogue-style-bible",
    mechanism: "从本角色当前项目样本拆出词汇域、句式停连、信息控制、说话战术、对象变化、压力变化、语气轨迹和非语言回答；声音是可变化的策略与表演方式，不是气质标签或口头禅。",
    test: "遮住姓名后，关键台词仍能凭关注点、说话策略和语气轨迹区分；换对象或受压时会变，但不会变成另一个人。",
    boundary: "样本不足标暂定；不从职业、年龄、性别或族群推导刻板声线，不靠错字、方言和全员碎句伪造自然。" },
  { mechanismId: "LOCAL-DIALOGUE-ACTION", sourceSkillId: "hit-short-drama-adaptation",
    mechanism: "每句重要对白都服务当下目标，采用施压、试探、遮掩、拒绝、安抚或反击等战术，并引发对方话语或动作回应。",
    test: "能写出目标—战术—回应—局势变化；删掉只讲背景或复述画面的句子后，场面更紧而因果不丢。",
    boundary: "口语化不等于电报体；句长只触发朗读复核，不单独判定质量。" },
  { mechanismId: "LOCAL-REFERENCE-TRANSFER", sourceSkillId: "dialogue-style-bible",
    mechanism: "参考角色只迁移抽象说话机制；必须同时记录目标角色的本项目证据、两者决定性差异、禁止照搬项和本项目压力测试。",
    test: "去掉参考角色名字后规则仍可执行，且测试标准以目标角色导致的对方反应或局势变化为准。",
    boundary: "禁止迁移参考人物的人设、经历、关系、名句、笑点、道具和情节顺序。" },
];

const policiesFor = (stage: BuilderExecutionStage) => {
  const selected = stage === "facts_dialogue" || stage === "prose" || stage === "review" || stage === "revision"
    ? [...commonPolicies, ...dialoguePolicies] : commonPolicies;
  return selected.map(item => ({ ...item, evidence: "本地已审技能契约", score: 1 }));
};

async function retrieve(query: string) {
  const result = await execute(PYTHON, [join(SCRIPT_CRAFT_ROOT, "scripts", "craft_cli.py"), "retrieve",
    "--query", query, "--medium", "vertical_short_drama", "--top", "8"], { timeout: 45_000, maxBuffer: 2_000_000 });
  return JSON.parse(result.stdout) as unknown;
}

function sanitize(result: unknown) {
  if (!Array.isArray(result)) return [];
  return result.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    const id = typeof item.record_id === "string" ? item.record_id : null;
    const mechanism = typeof item.mechanism === "string" ? item.mechanism : null;
    const test = typeof item.test === "string" ? item.test : null;
    const score = typeof item.score === "number" ? item.score : null;
    const pointers = Array.isArray(item.evidence_pointer) ? item.evidence_pointer.filter(value => typeof value === "string") : [];
    if (!id || !mechanism || !test || score == null || !pointers.length) return [];
    return [{ mechanismId: id, sourceSkillId: "script-craft-core", mechanism, test, score,
      evidence: pointers, nextAction: typeof item.next_action === "string" ? item.next_action : "",
      boundary: "只迁移抽象机制；不采用他作人物、场景、对白或事件顺序" }];
  });
}

export async function retrieveBuilderMechanisms(stage: BuilderExecutionStage, directory: string) {
  const searches = [];
  for (const query of queries[stage]) {
    const result = await retrieve(query);
    searches.push({ query, resultCount: Array.isArray(result) ? result.length : 0, adopted: sanitize(result) });
  }
  const adopted = [...policiesFor(stage), ...searches.flatMap(item => item.adopted)]
    .filter((item, index, all) => all.findIndex(candidate => candidate.mechanismId === item.mechanismId) === index);
  const receipt = {
    schema: "builder-skill-intake/v2", stage,
    sources: [
      { skillId: "script-craft-core", mode: "local_retrieval", contractRevision: "builder-local-v2" },
      { skillId: "hit-short-drama-adaptation", mode: "audited_local_contract" },
      { skillId: "dialogue-style-bible", mode: "audited_local_contract" },
    ],
    searches, adopted, status: adopted.length ? "qualified_local_mechanisms_adopted" : "no_qualified_local_mechanisms",
    externalAuthorizationRequired: false, rawSkillFilesSaved: false, createdAt: new Date().toISOString(),
  };
  const path = join(directory, "skill-intake.json");
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
  return { receipt, path, checksum: sha256(JSON.stringify(receipt)) };
}

export type BuilderMechanismRetriever = typeof retrieveBuilderMechanisms;
