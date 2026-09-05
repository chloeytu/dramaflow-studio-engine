import fs from "node:fs/promises";
import { SpreadsheetFile, Workbook } from "@oai/artifact-tool";

const [inputPath, outputPath, previewPath, verificationPath] = process.argv.slice(2);
if (!inputPath || !outputPath || !previewPath || !verificationPath) {
  throw new Error("Usage: build-director-workbook <input.json> <output.xlsx> <preview.png> <verification.json>");
}

const payload = JSON.parse(await fs.readFile(inputPath, "utf8"));
const shots = Array.isArray(payload.shots) ? payload.shots : [];
if (!shots.length) throw new Error("分镜数据为空，无法生成导演交付表");

const workbook = Workbook.create();
const storyboard = workbook.worksheets.add("九列分镜表");
storyboard.mergeCells("A1:I1");
storyboard.getRange("A1").values = [[payload.title || "AI 短片导演分镜表"]];
storyboard.getRange("A1:I1").format = {
  fill: "#241B35",
  font: { bold: true, color: "#FFFFFF", size: 16 },
  verticalAlignment: "center",
};
storyboard.getRange("A1:I1").format.rowHeight = 34;

storyboard.mergeCells("A2:I2");
storyboard.getRange("A2").values = [[
  `画幅 ${payload.production?.aspectRatio || "-"}  ·  媒介 ${payload.production?.visualMedium || "-"}  ·  标准切片 ${payload.production?.clipDurationSeconds || "-"}秒  ·  总时长 ${shots.reduce((sum, shot) => sum + Number(shot.durationSeconds || 0), 0).toFixed(1)}秒`,
]];
storyboard.getRange("A2:I2").format = {
  fill: "#F1EDF8",
  font: { color: "#645675", size: 10 },
  verticalAlignment: "center",
};
storyboard.getRange("A2:I2").format.rowHeight = 24;

const headers = ["镜号", "时长", "摄影角度", "景别", "画面内容", "场景", "声音", "备注", "叙事目的"];
storyboard.getRange("A4:I4").values = [headers];
storyboard.getRange("A4:I4").format = {
  fill: "#6D4BC3",
  font: { bold: true, color: "#FFFFFF" },
  horizontalAlignment: "center",
  verticalAlignment: "center",
  wrapText: true,
};
storyboard.getRange("A4:I4").format.rowHeight = 28;

const rows = shots.map((shot) => [
  String(shot.shotNumber || ""),
  Number(shot.durationSeconds || 0),
  shot.cameraAngle || "",
  shot.shotSize || "",
  shot.visual || "",
  shot.scene || "",
  shot.sound || "",
  shot.notes || "",
  shot.narrativePurpose || "",
]);
storyboard.getRange(`A5:I${rows.length + 4}`).values = rows;
storyboard.getRange(`A5:I${rows.length + 4}`).format = {
  verticalAlignment: "top",
  wrapText: true,
  borders: {
    top: { style: "thin", color: "#DED8E6" },
    bottom: { style: "thin", color: "#DED8E6" },
    left: { style: "thin", color: "#DED8E6" },
    right: { style: "thin", color: "#DED8E6" },
  },
};
storyboard.getRange(`A5:I${rows.length + 4}`).format.rowHeight = 64;
storyboard.getRange(`A5:A${rows.length + 4}`).format.horizontalAlignment = "center";
storyboard.getRange(`B5:B${rows.length + 4}`).format.numberFormat = '0.0" 秒"';
storyboard.getRange(`B5:D${rows.length + 4}`).format.horizontalAlignment = "center";
[
  ["A:A", 9], ["B:B", 10], ["C:C", 13], ["D:D", 11], ["E:E", 48],
  ["F:F", 22], ["G:G", 28], ["H:H", 28], ["I:I", 32],
].forEach(([range, width]) => { storyboard.getRange(range).format.columnWidth = width; });
storyboard.freezePanes.freezeRows(4);

const packageSheet = workbook.worksheets.add("AI生成包");
const packageHeaders = [
  "镜号", "镜头组", "时长", "连续性锚点", "资产依赖", "视频生成提示词", "负面约束", "转场/尾帧接力",
];
packageSheet.getRange("A1:H1").values = [packageHeaders];
packageSheet.getRange("A1:H1").format = {
  fill: "#174E63",
  font: { bold: true, color: "#FFFFFF" },
  horizontalAlignment: "center",
  verticalAlignment: "center",
  wrapText: true,
};
packageSheet.getRange("A1:H1").format.rowHeight = 30;
const packageRows = shots.map((shot) => [
  String(shot.shotNumber || ""),
  shot.shotGroup || "",
  Number(shot.durationSeconds || 0),
  shot.continuityAnchor || "",
  Array.isArray(shot.assetDependencies) ? shot.assetDependencies.join(" / ") : "",
  shot.generationPrompt || "",
  shot.negativePrompt || "",
  shot.transition || "",
]);
packageSheet.getRange(`A2:H${packageRows.length + 1}`).values = packageRows;
packageSheet.getRange(`A2:H${packageRows.length + 1}`).format = {
  verticalAlignment: "top",
  wrapText: true,
  borders: {
    top: { style: "thin", color: "#D7E2E7" },
    bottom: { style: "thin", color: "#D7E2E7" },
    left: { style: "thin", color: "#D7E2E7" },
    right: { style: "thin", color: "#D7E2E7" },
  },
};
packageSheet.getRange(`A2:H${packageRows.length + 1}`).format.rowHeight = 72;
packageSheet.getRange(`C2:C${packageRows.length + 1}`).format.numberFormat = '0.0" 秒"';
[
  ["A:A", 9], ["B:B", 15], ["C:C", 10], ["D:D", 34], ["E:E", 24],
  ["F:F", 64], ["G:G", 40], ["H:H", 30],
].forEach(([range, width]) => { packageSheet.getRange(range).format.columnWidth = width; });
packageSheet.freezePanes.freezeRows(1);

const xlsx = await SpreadsheetFile.exportXlsx(workbook);
await xlsx.save(outputPath);
const preview = await workbook.render({
  sheetName: "九列分镜表",
  range: `A1:I${Math.min(rows.length + 4, 12)}`,
  scale: 1,
  format: "png",
});
await fs.writeFile(previewPath, new Uint8Array(await preview.arrayBuffer()));
const inspection = await workbook.inspect({
  kind: "table",
  range: `九列分镜表!A4:I${Math.min(rows.length + 4, 10)}`,
  include: "values,formulas",
  tableMaxRows: 10,
  tableMaxCols: 9,
});
await fs.writeFile(verificationPath, JSON.stringify({
  sheetCount: 2,
  shotCount: shots.length,
  totalDurationSeconds: shots.reduce((sum, shot) => sum + Number(shot.durationSeconds || 0), 0),
  inspection: inspection.ndjson,
}, null, 2));
