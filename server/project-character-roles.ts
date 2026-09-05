import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type {
  Project,
  ProjectAssetDefinition,
  ProjectCharacterDisplayRole,
} from "../shared/types.js";

const MAX_DEPTH = 5;
const MAX_FILES = 48;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 15_000;
const roleSourceName = /人物小传|人物声音卡|角色.*(?:小传|设定|资料|圣经|阵容)|cast[-_ ]?plan|character[-_ ]?(?:bible|bio|cast)/i;
const ignoredDirectory = /^(?:node_modules|\.git|\.next|dist|build-local|视频|成片|封面库|场景库|道具库)$/i;
const roleCache = new Map<string, { expiresAt: number; roles: Map<string, ProjectCharacterDisplayRole> }>();

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function candidateRoleSources(rootPath: string) {
  const paths: string[] = [];
  let bytes = 0;
  const visit = (directory: string, depth: number) => {
    if (depth > MAX_DEPTH || paths.length >= MAX_FILES || bytes >= MAX_SOURCE_BYTES) return;
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (paths.length >= MAX_FILES || bytes >= MAX_SOURCE_BYTES) break;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirectory.test(entry.name) && !entry.name.startsWith(".")) visit(path, depth + 1);
        continue;
      }
      if (!entry.isFile() || ![".txt", ".md", ".json"].includes(extname(entry.name).toLowerCase()) || !roleSourceName.test(entry.name)) continue;
      try {
        const size = statSync(path).size;
        if (size <= 0 || size > 2 * 1024 * 1024 || bytes + size > MAX_SOURCE_BYTES) continue;
        paths.push(path);
        bytes += size;
      } catch { /* A disappearing optional source should not block the library. */ }
    }
  };
  visit(rootPath, 0);
  return paths.sort((left, right) => Number(!/人物小传/.test(basename(left))) - Number(!/人物小传/.test(basename(right))) || left.localeCompare(right));
}

function explicitRole(text: string): ProjectCharacterDisplayRole | null {
  if (/(?:核心反派|主要反派|终极\s*BOSS|核心对手|阶段对手|反派定位|反派团)/i.test(text)) return "antagonist";
  if (/(?:全剧唯一核心|事实上的[「“\"]?第二主角|核心主角|女主(?:角)?|男主(?:角)?|主角定位|主角团)/i.test(text)) return "lead";
  return null;
}

export function inferProjectCharacterDisplayRoles(
  project: Pick<Project, "rootPath">,
  definitions: ProjectAssetDefinition[],
) {
  const cached = roleCache.get(project.rootPath);
  if (cached && cached.expiresAt > Date.now()) return cached.roles;

  const characters = definitions.filter((definition) => definition.kind === "character_individual");
  const roles = new Map<string, ProjectCharacterDisplayRole>();
  for (const definition of characters) {
    const metadataRole = explicitRole(`${definition.description}\n${definition.evidence.join("\n")}`);
    if (definition.tier === "hero") roles.set(definition.canonicalName, "lead");
    else if (metadataRole) roles.set(definition.canonicalName, metadataRole);
  }

  for (const path of candidateRoleSources(project.rootPath)) {
    let lines: string[];
    try { lines = readFileSync(path, "utf8").split(/\r?\n/); }
    catch { continue; }
    let sectionRole: ProjectCharacterDisplayRole | null = null;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line) continue;
      if (/(?:主角团|核心主角阵容)/.test(line)) sectionRole = "lead";
      else if (/(?:反派团|对手团)/.test(line) || /角色\s*[|｜].*恶行.*被打脸/.test(line)) sectionRole = "antagonist";
      else if (/(?:师父与助力团|配角团)/.test(line) || /动物\s*[|｜].*人设/.test(line)) sectionRole = "supporting";

      for (const definition of characters) {
        const name = definition.canonicalName;
        const startsCharacterEntry = new RegExp(`^(?:[>#*+\\-\\s|｜\"]*)${escapeRegExp(name)}(?=\\s|[（(｜|：:\"'])`).test(line);
        if (!startsCharacterEntry) continue;
        const nextLines: string[] = [];
        for (let cursor = index; cursor < Math.min(lines.length, index + 14); cursor += 1) {
          const candidateLine = lines[cursor].trim();
          if (cursor > index && (/(?:主角团|核心主角阵容|反派团|对手团|师父与助力团|配角团)/.test(candidateLine) || /(?:角色|动物)\s*[|｜].*人设/.test(candidateLine))) break;
          if (cursor > index && characters.some((candidate) => new RegExp(`^(?:[>#*+\\-\\s|｜\"]*)${escapeRegExp(candidate.canonicalName)}(?=\\s|[（(｜|：:\"'])`).test(candidateLine))) break;
          nextLines.push(lines[cursor]);
        }
        const resolved = explicitRole(nextLines.join("\n")) ?? sectionRole;
        if (!resolved) continue;
        const current = roles.get(name);
        if (current !== "lead" || resolved === "lead") roles.set(name, resolved);
      }
    }
  }

  for (const definition of characters) {
    if (!roles.has(definition.canonicalName)) roles.set(definition.canonicalName, "supporting");
  }
  roleCache.set(project.rootPath, { expiresAt: Date.now() + CACHE_TTL_MS, roles });
  return roles;
}

export function withProjectCharacterDisplayRoles(
  project: Pick<Project, "rootPath">,
  definitions: ProjectAssetDefinition[],
) {
  const roles = inferProjectCharacterDisplayRoles(project, definitions);
  return definitions.map((definition) => definition.kind === "character_individual"
    ? { ...definition, displayRole: roles.get(definition.canonicalName) ?? "supporting" }
    : definition);
}
