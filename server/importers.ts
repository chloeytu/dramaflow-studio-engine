import { readFileSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { parse } from "csv-parse/sync";
import { unzipSync } from "fflate";
import { z } from "zod";
import type { TaskInput } from "../shared/types.js";
import type { Project } from "../shared/types.js";

const rowSchema = z.object({
  episode: z.coerce.number().int().positive(),
  shot: z.coerce.number().int().positive(),
  prompt: z.string().min(1),
  platform: z.enum(["jimeng", "xiaoyunque", "auto"]).default("auto"),
  primary_reference: z.string().optional().default(""),
  character_references: z.string().optional().default(""),
  scene_references: z.string().optional().default(""),
  prop_references: z.string().optional().default(""),
  model: z.string().optional(),
  aspect_ratio: z.string().optional(),
  duration: z.coerce.number().optional(),
  resolution: z.string().optional(),
});

function resolvePath(project: Project, path: string) {
  if (!path) return undefined;
  return isAbsolute(path) ? path : resolve(project.rootPath, path);
}

function splitPaths(value: string) {
  return value
    .split(/[|;]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeRows(
  rows: Array<Record<string, unknown>>,
  project: Project,
): TaskInput[] {
  return rows.map((source, index) => {
    const normalized = Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key.trim().toLowerCase(),
        value == null ? "" : String(value).trim(),
      ]),
    );
    const result = rowSchema.safeParse(normalized);
    if (!result.success) {
      throw new Error(
        `导入文件第 ${index + 2} 行格式错误：${result.error.issues[0]?.message ?? "未知错误"}`,
      );
    }
    const row = result.data;
    const supplementalReferences: NonNullable<
      TaskInput["supplementalReferences"]
    > = [];
    for (const [kind, value] of [
      ["character", row.character_references],
      ["scene", row.scene_references],
      ["prop", row.prop_references],
    ] as const) {
      for (const path of splitPaths(value)) {
        supplementalReferences.push({
          kind,
          path: resolvePath(project, path)!,
        });
      }
    }
    return {
      projectId: project.id,
      episodeNumber: row.episode,
      shotNumber: row.shot,
      prompt: row.prompt,
      platform: row.platform,
      primaryReference: resolvePath(project, row.primary_reference),
      supplementalReferences,
      params: {
        model: row.model || undefined,
        aspectRatio: row.aspect_ratio || undefined,
        duration: row.duration,
        resolution: row.resolution || undefined,
      },
    };
  });
}

function decodeXml(value: string) {
  return value
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function textNodes(xml: string) {
  return [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
    .map((match) => decodeXml(match[1]))
    .join("");
}

function columnIndex(reference: string) {
  const letters = reference.match(/[A-Z]+/i)?.[0]?.toUpperCase() ?? "A";
  let index = 0;
  for (const letter of letters) {
    index = index * 26 + letter.charCodeAt(0) - 64;
  }
  return index - 1;
}

function readXlsxRows(path: string): Array<Record<string, unknown>> {
  const files = unzipSync(readFileSync(path));
  const asText = (name: string) =>
    files[name] ? Buffer.from(files[name]).toString("utf8") : "";
  const sharedXml = asText("xl/sharedStrings.xml");
  const sharedStrings = [...sharedXml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map(
    (match) => textNodes(match[1]),
  );
  const sheetName = Object.keys(files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort()[0];
  if (!sheetName) throw new Error("XLSX 中没有可读取的工作表");
  const sheetXml = asText(sheetName);
  const matrix: string[][] = [];
  for (const rowMatch of sheetXml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const cellMatch of rowMatch[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];
      const reference = attrs.match(/\br="([^"]+)"/)?.[1] ?? "A1";
      const type = attrs.match(/\bt="([^"]+)"/)?.[1] ?? "";
      const raw = body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
      const value =
        type === "s"
          ? (sharedStrings[Number(raw)] ?? "")
          : type === "inlineStr"
            ? textNodes(body)
            : decodeXml(raw);
      row[columnIndex(reference)] = value;
    }
    matrix.push(row);
  }
  const headers = matrix.shift() ?? [];
  return matrix
    .filter((row) => row.some((value) => value != null && value !== ""))
    .map((row) =>
      Object.fromEntries(
        headers.map((header, index) => [header, row[index] ?? ""]),
      ),
    );
}

export async function importManifest(
  path: string,
  project: Project,
): Promise<TaskInput[]> {
  const extension = extname(path).toLowerCase();
  if (extension === ".json") {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const rows = Array.isArray(parsed) ? parsed : parsed.tasks;
    if (!Array.isArray(rows)) throw new Error("JSON 必须是任务数组或包含 tasks 数组");
    return normalizeRows(rows, project);
  }
  if (extension === ".csv") {
    const rows = parse(readFileSync(path), {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      trim: true,
    }) as Array<Record<string, unknown>>;
    return normalizeRows(rows, project);
  }
  if (extension === ".xlsx") {
    return normalizeRows(readXlsxRows(path), project);
  }
  throw new Error("仅支持 CSV、XLSX 或 JSON 清单");
}
