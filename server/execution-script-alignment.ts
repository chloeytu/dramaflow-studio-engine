import { createHash } from "node:crypto";

export interface ExecutionDialogueLine {
  key: string;
  episodeNumber: number;
  sceneKey: string;
  speaker: string;
  ordinal: number;
  performance: string;
  developmentText: string;
  executionText: string;
}

export interface ExecutionAlignmentResult {
  passed: boolean;
  developmentChecksum: string;
  executionChecksum: string;
  dialogueLanguage: "en-US" | "unknown";
  dialogueLines: ExecutionDialogueLine[];
  errors: Array<{ line: number; code: string; expected: string; actual: string }>;
}

function checksum(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

const EPISODE = /^##\s*第\s*([零〇一二两三四五六七八九十百千\d]+)\s*集/;
const SCENE = /^###\s*(\d+-\d+)\s+/;
const DIALOGUE = /^([^△#【\s][^：:\n]{0,60}?)(（[^）]+）)[：:]\s*(.+)$/;

function episodeNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (value === "十") return 10;
  const ten = value.indexOf("十");
  if (ten >= 0) return (ten ? digits[value[0]] ?? 0 : 1) * 10 + (value[ten + 1] ? digits[value[ten + 1]] ?? 0 : 0);
  return Number([...value].map((item) => digits[item] ?? 0).join(""));
}

function lines(value: string) {
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
}

export function validateExecutionScriptAlignment(
  developmentText: string,
  executionText: string,
): ExecutionAlignmentResult {
  const development = lines(developmentText);
  const execution = lines(executionText);
  const errors: ExecutionAlignmentResult["errors"] = [];
  const dialogueLines: ExecutionDialogueLine[] = [];
  let currentEpisode = 0;
  let currentScene = "";
  const ordinals = new Map<string, number>();
  const count = Math.max(development.length, execution.length);
  for (let index = 0; index < count; index += 1) {
    const expected = development[index] ?? "<EOF>";
    const actual = execution[index] ?? "<EOF>";
    const episode = EPISODE.exec(expected);
    if (episode) currentEpisode = episodeNumber(episode[1]);
    const scene = SCENE.exec(expected);
    if (scene) currentScene = scene[1];
    const expectedDialogue = DIALOGUE.exec(expected);
    const actualDialogue = DIALOGUE.exec(actual);
    if (expectedDialogue) {
      if (!actualDialogue) {
        errors.push({ line: index + 1, code: "dialogue_missing", expected, actual });
        continue;
      }
      const expectedPrefix = `${expectedDialogue[1].trim()}${expectedDialogue[2]}`;
      const actualPrefix = `${actualDialogue[1].trim()}${actualDialogue[2]}`;
      if (expectedPrefix !== actualPrefix) {
        errors.push({ line: index + 1, code: "speaker_or_performance_changed", expected: expectedPrefix, actual: actualPrefix });
        continue;
      }
      const speaker = expectedDialogue[1].trim();
      const ordinalKey = `${currentEpisode}:${currentScene}:${speaker}`;
      const ordinal = (ordinals.get(ordinalKey) ?? 0) + 1;
      ordinals.set(ordinalKey, ordinal);
      dialogueLines.push({
        key: `EP${String(currentEpisode).padStart(3, "0")}:${currentScene}:${speaker}:${String(ordinal).padStart(3, "0")}`,
        episodeNumber: currentEpisode,
        sceneKey: currentScene,
        speaker,
        ordinal,
        performance: expectedDialogue[2].slice(1, -1),
        developmentText: expectedDialogue[3].trim(),
        executionText: actualDialogue[3].trim(),
      });
      continue;
    }
    if (actualDialogue) {
      errors.push({ line: index + 1, code: "dialogue_added", expected, actual });
      continue;
    }
    if (expected !== actual) {
      errors.push({ line: index + 1, code: "structure_or_action_changed", expected, actual });
    }
  }
  const dialogueBody = dialogueLines.map((item) => item.executionText).join(" ");
  const latinWords = dialogueBody.match(/\b[A-Za-z]+(?:['’-][A-Za-z]+)?\b/g)?.length ?? 0;
  return {
    passed: errors.length === 0 && dialogueLines.length > 0,
    developmentChecksum: checksum(developmentText),
    executionChecksum: checksum(executionText),
    dialogueLanguage: latinWords >= Math.max(4, dialogueLines.length) ? "en-US" : "unknown",
    dialogueLines,
    errors,
  };
}
