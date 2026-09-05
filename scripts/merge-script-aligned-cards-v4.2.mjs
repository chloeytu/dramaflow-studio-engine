#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  base: { type: "string" }, aligned: { type: "string" },
  output: { type: "string", default: ".tmp-graph-v2/corrected-episode-content-cards-ep036-100-v4.2.json" },
} });
if (!values.base || !values.aligned) throw new Error("必须提供 --base 与 --aligned");
const base = JSON.parse(readFileSync(values.base, "utf8"));
const aligned = JSON.parse(readFileSync(values.aligned, "utf8"));
if (!Array.isArray(aligned) || aligned.length !== 10 || aligned.some((item, index) => Number(item.episode) !== index + 36)) {
  throw new Error("同步卡必须连续覆盖EP36–45");
}
const byEpisode = new Map(aligned.map((item) => [Number(item.episode), item]));
for (const unit of base.units) {
  unit.episodes = unit.episodes.map((episode) => byEpisode.get(Number(String(episode.episode).replace(/\D/g, ""))) ?? episode);
}
base.schemaVersion = "4.2";
base.scriptAlignment = {
  episodes: [36, 45],
  status: "aligned_to_revised_txt",
  rule: "EP36–45卡片逐项取自证据绑定返修后的真实TXT；EP46–100保持原著监督版内容卡。",
};
const all = base.units.flatMap((unit) => unit.episodes);
if (all.length !== 65 || all.some((episode, index) => Number(String(episode.episode).replace(/\D/g, "")) !== index + 36)) {
  throw new Error("合并后集卡不连续");
}
for (const episode of all) {
  if (typeof episode.contentCard !== "string" || episode.contentCard.length < 220 || episode.contentCard.length > 700) {
    throw new Error(`EP${episode.episode} contentCard长度不合规`);
  }
}
writeFileSync(values.output, JSON.stringify(base, null, 2), { flag: "wx" });
console.log(JSON.stringify({ output: values.output, episodes: all.length, alignedEpisodes: aligned.length }, null, 2));
