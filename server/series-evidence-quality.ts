import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { SERIES_FRAME_TIMING_VERSION } from "./series-frame-timing.js";

export const SERIES_EVIDENCE_REVIEW_VERSION = "series-evidence-semantic/v1";
type Data = Record<string, any>;
type Cue = { id: number; text: string; startSeconds: number; endSeconds: number };
type Segment = { evidence: Data; observations: Data };
export type EvidenceQualityInput = { manifest: Data; breakdown: Data; provenance: Data; cues: Cue[]; segments: Segment[]; screenplay?: string };
export type EvidenceQualityIssue = { code: string; location: string; detail: string };
const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
const normalized = (value: unknown) => String(value ?? "").normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "");
const seconds = (value: string) => { const m = /^(\d+):(\d+):(\d+)[.,](\d+)$/.exec(value); return m ? Number(m[1])*3600+Number(m[2])*60+Number(m[3])+Number(`0.${m[4]}`) : NaN; };
const renderBeat = (beat: Data): string => {
  if (beat.type === "dialogue") return `${beat.speaker}${beat.delivery === "vo" ? "(V.O.)" : beat.delivery === "os" ? "(O.S.)" : ""}：${beat.text}`;
  return `${beat.type === "action" ? "△ " : beat.type === "sound" ? "【音效】" : "【字幕】"}${beat.text}`;
};
const cueRefs = (refs: unknown): number[] => [...new Set(list(refs).flatMap(ref => {
  const match = /^cue:(\d+)$/.exec(String(ref));
  return match ? [Number(match[1])] : [];
}))].sort((a, b) => a - b);
function textDistance(a: string,b: string) {
  let row=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=0;i<a.length;i++){const next=[i+1];for(let j=0;j<b.length;j++)next.push(Math.min(next[j]+1,row[j+1]+1,row[j]+(a[i]===b[j]?0:1)));row=next;}
  return row[b.length];
}

/** Deterministic consistency checks, not a claim that a model's visual reading is correct. */
export function evaluateSeriesEvidence(input: EvidenceQualityInput) {
  const { manifest, breakdown, provenance, cues, segments } = input;
  const issues: EvidenceQualityIssue[] = [];
  const add = (code: string, location: string, detail: string) => issues.push({ code, location, detail });
  const cueMap = new Map(cues.map(cue => [cue.id, cue]));
  const hash = manifest.sourceVideo?.sha256;
  if (!hash || breakdown.sourceVideo?.sha256 !== hash) add("source_hash", "sourceVideo", "整集拆解与证据清单不是同一源视频");
  if(manifest.frameTimingVersion!==SERIES_FRAME_TIMING_VERSION)add("frame_timing","manifest","抽帧尚未关联实际源PTS，不得把fps输出时间当成源时间");
  const validRefs = new Set(cues.map(cue => `cue:${cue.id}`));
  const timedRefs = new Set<string>();
  const hasSourceTiming = (frame: Data) => {
    const candidates=list(frame.sourceTimeCandidates);
    return typeof frame.pixelChecksum==="string" && frame.pixelChecksum.trim().length>0 &&
      candidates.length>0 && candidates.every(time=>typeof time==="number"&&Number.isFinite(time)&&time>=0&&time<=Number(manifest.sourceVideo?.durationSeconds??Infinity)+.002) &&
      candidates.some(time=>Math.abs(time-Number(frame.timeSeconds))<.002) &&
      typeof frame.timeUncertaintySeconds==="number" && Number.isFinite(frame.timeUncertaintySeconds) && frame.timeUncertaintySeconds>=0 &&
      frame.timeUncertaintySeconds>=Math.max(...candidates)-Math.min(...candidates)-.00001;
  };
  const frameTimes = list(manifest.frames).map(frame => Number(frame.timeSeconds));
  for(const frame of list(manifest.frames))if(hasSourceTiming(frame))timedRefs.add(`frame:${Number(frame.timeSeconds).toFixed(3)}`);
  for (const { evidence, observations } of segments) {
    const tag = `SEG${String(evidence.segment).padStart(3, "0")}`;
    if(evidence.frameTimingVersion!==SERIES_FRAME_TIMING_VERSION)add("frame_timing",tag,"分段联系表尚未关联实际源PTS");
    if (evidence.sourceSha256 !== hash || observations.sourceSha256 !== hash) add("source_hash", tag, "分段证据/观察哈希不一致");
    for (const frame of list(evidence.frameGrid)) {
      const ref=`segment-frame:${tag}:${frame.index}`;
      validRefs.add(ref);
      if(hasSourceTiming(frame))timedRefs.add(ref);
    }
  }
  const canonicalRef = (ref: unknown): string | null => {
    if (typeof ref !== "string") return null;
    if (validRefs.has(ref)) return ref;
    if (ref.startsWith("frame:")) {
      const time = seconds(ref.slice(6));
      const actual = frameTimes.find(t => Math.abs(t-time) < .002);
      if (actual != null) return `frame:${actual.toFixed(3)}`;
    }
    return null;
  };
  const checkRefs = (refs: unknown, location: string, inference = false) => {
    const checked = list(refs).map(ref => canonicalRef(ref));
    if (!checked.length || checked.some(ref => ref == null)) add("evidence_coordinate", location, "证据编号不存在于本集真实 cue / 抽帧清单，或证据为空");
    if (checked.some(ref=>ref&&!ref.startsWith("cue:")&&!timedRefs.has(ref))) add("frame_source_timing",location,"引用帧缺少源像素校验及真实PTS范围；不能把请求时间和零误差声明当成已验证出处。使用本机补帧工具或逐字节旧帧复核工具确认源时间");
    if (inference && new Set(checked.filter(Boolean)).size < 2) add("independent_evidence", location, "推断必须有至少两条不同的真实证据，不能重复编号凑数");
    return checked.filter((ref): ref is string => ref != null);
  };
  let previousSceneEnd=0;
  for(const scene of list(breakdown.scenes)) {
    const start=Number(scene.startSeconds),end=Number(scene.endSeconds);
    if(!Number.isFinite(start)||!Number.isFinite(end)||start<previousSceneEnd-.002||end<=start)add("scene_time",String(scene.sceneNumber),"场景须按源时间顺序排列且不得重叠");
    if(Number.isFinite(end))previousSceneEnd=end;
    for(const beat of list(scene.beats)) {
      const time=seconds(String(beat.timecode??""));
      if(!Number.isFinite(time)||time<start-.002||time>end+.002)add("beat_scene_time",`${scene.sceneNumber} ${beat.timecode}`,"节拍不在所属场景源时间内；不能在最后一场重复收进整集节拍，也不能挪动时间码掩盖重复");
    }
  }
  const beats: Data[] = list(breakdown.scenes).flatMap(scene => list(scene.beats));
  const dialogues = beats.filter(beat => beat.type === "dialogue");
  const coverage = breakdown.transcriptCoverage ?? {};
  const uncertain = new Set<number>(list(coverage.uncertainCueIds));
  const nonDialogue = new Set<number>(list(coverage.nonDialogueCueIds));
  const used = new Set<number>(list(coverage.usedCueIds));
  const totalIds = list(coverage.totalCueIds);
  const classifiedIds = [...list(coverage.usedCueIds), ...list(coverage.uncertainCueIds), ...list(coverage.nonDialogueCueIds)];
  if (totalIds.length !== cues.length || new Set(totalIds).size !== cues.length || totalIds.some(id => !cueMap.has(id)) ||
      classifiedIds.length !== cues.length || new Set(classifiedIds).size !== cues.length || classifiedIds.some(id => !cueMap.has(id))) {
    add("cue_partition", "transcriptCoverage", "每个真实cue必须且只能归入used、uncertain、nonDialogue之一；total不得缺号、重复或含未知编号");
  }
  const resolutions = list(breakdown.identityResolutions);
  const corrections = list(breakdown.transcriptCorrections);
  const repeatedAsrIds=new Set<number>();
  let repetition:Cue[]=[];
  const finishRepetition=()=>{if(repetition.length>=4)for(const cue of repetition)repeatedAsrIds.add(cue.id);};
  for(const cue of cues) {
    const previous=repetition.at(-1);
    if(!previous||normalized(cue.text)!==normalized(previous.text)||normalized(cue.text).length<6||cue.startSeconds-previous.endSeconds>3) {
      finishRepetition();repetition=[];
    }
    repetition.push(cue);
  }
  finishRepetition();
  if (breakdown.semanticReviewVersion !== SERIES_EVIDENCE_REVIEW_VERSION) add("review_version", "breakdown", "旧稿未经过本版身份映射与ASR纠错复核，不可直接复用");
  const byCue = new Map<number, Data[]>();
  for (const beat of beats) {
    const location = `${beat.timecode ?? "?"} ${beat.type}`;
    checkRefs(beat.evidence, location, beat.inference === true);
    if (beat.type !== "dialogue") continue;
    const ids = list(beat.cueIds) as number[];
    for (const id of ids) {
      if (!cueMap.has(id)) add("unknown_cue", location, `cue:${id} 不在本集转写中`);
      byCue.set(id, [...(byCue.get(id) ?? []), beat]);
      if (nonDialogue.has(id)) add("non_dialogue_rendered", `cue:${id}`, "已排除为非对白的cue仍被写成对白");
      if (uncertain.has(id) && beat.reviewRequired !== true) add("uncertain_as_fact", `cue:${id}`, "待核cue进入正文时必须明确标记reviewRequired，不能作为确定事实");
      if (beat.reviewRequired === true && !uncertain.has(id)) add("review_coverage", `cue:${id}`, "待核正文必须计入uncertain覆盖账本");
      if(repeatedAsrIds.has(id)&&beat.reviewRequired!==true&&!corrections.some(c=>c.cueId===id))add("asr_repetition",`cue:${id}`,"ASR连续多次重复相同长句，须逐cue独立核对并留下纠错/确认出处，或保留待核，不能自动当作真实重复对白");
    }
    if (beat.delivery === "unknown" && beat.reviewRequired !== true) add("unknown_delivery", location, "声源未定的正文须标待复核，不能冒充已验证对白");
    // Text changes are permitted, but require a visible correction ledger instead of silent ASR replacement.
    const expected = ids.map(id => corrections.find(c => c.cueId === id)?.correctedText ?? cueMap.get(id)?.text ?? "").join("");
    if (beat.reviewRequired !== true && normalized(beat.text) !== normalized(expected)) add("unlogged_transcript_change", location, `cue:${ids.join(",")} 正文与ASR/有据纠错账本不一致`);
  }
  for (const id of used) if (!(byCue.get(id)?.length)) add("missing_used_cue", `cue:${id}`, "标记used但整集没有对应对白");
  for (const correction of corrections) {
    const location = `transcriptCorrections cue:${correction.cueId}`;
    const refs = checkRefs(correction.evidence, location);
    if (!cueMap.has(correction.cueId) || correction.rawText !== cueMap.get(correction.cueId)?.text || !String(correction.correctedText ?? "").trim() || !String(correction.reason ?? "").trim()) add("correction_ledger", location, "纠错必须保留准确rawText、correctedText与复核理由");
    if (!refs.some(ref => !ref.startsWith("cue:"))) add("correction_visual_evidence", location, "ASR不能自证纠错，必须附真实可回看的字幕/画面证据；缺证据则标待核");
  }
  // A nearby, almost identical subtitle with different glyphs is a review trigger, not an automatic correction.
  for(const beat of dialogues.filter(b=>b.reviewRequired!==true)) {
    const text=normalized(beat.text);
    if(text.length<6||list(beat.cueIds).some(id=>corrections.some(c=>c.cueId===id)))continue;
    const conflict=beats.find(other=>{
      if(other.type!=="onscreen_text"||Math.abs(seconds(other.timecode)-seconds(beat.timecode))>3)return false;
      const caption=normalized(other.text);
      return caption!==text&&caption.length>=6&&Math.abs(caption.length-text.length)<=2&&textDistance(caption,text)/Math.max(caption.length,text.length)<=.4;
    });
    if(conflict)add("asr_caption_conflict",String(beat.timecode),`ASR/对白与附近可见文字冲突：“${beat.text}” / “${conflict.text}”；需回看并留纠错记录，或标待核，不能自动选择一方`);
  }
  // Placeholders are scoped to a segment. Never replace a generic name globally across the episode.
  for (const { evidence, observations } of segments) {
    const segment = Number(evidence.segment);
    for (const observation of list(observations.observations).filter(o => o.type === "dialogue")) {
      for (const id of list(observation.cueIds)) for (const beat of byCue.get(id) ?? []) {
        if (beat.reviewRequired === true || observation.speaker === beat.speaker) continue;
        const resolution = resolutions.find(r => r.segment === segment && r.localSpeaker === observation.speaker && r.canonicalSpeaker === beat.speaker && list(r.cueIds).includes(id));
        if (!resolution) add("speaker_mapping", `SEG${String(segment).padStart(3,"0")} cue:${id}`, `${observation.speaker}→${beat.speaker} 缺少段内有证据身份映射；禁止按邻近姓名/全局替换猜说话人`);
      }
    }
  }
  for (const resolution of resolutions) {
    const location = `identityResolutions SEG${resolution.segment} ${resolution.localSpeaker}`;
    checkRefs(resolution.evidence, location, true);
    const segment = segments.find(s => s.evidence.segment === resolution.segment);
    if (!segment || !list(resolution.cueIds).length || !String(resolution.reason ?? "").trim() || !String(resolution.canonicalSpeaker ?? "").trim()) add("identity_ledger", location, "身份映射必须指定真实分段、cue范围、目标说话人与理由");
    for (const id of list(resolution.cueIds)) {
      if (!list(segment?.observations.observations).some(o => o.speaker === resolution.localSpeaker && list(o.cueIds).includes(id))) add("identity_scope", location, `cue:${id} 不属于该段该说话人`);
      const peers = resolutions.filter(r => r.segment === resolution.segment && r.localSpeaker === resolution.localSpeaker && list(r.cueIds).includes(id));
      if (new Set(peers.map(r => r.canonicalSpeaker)).size > 1) add("identity_conflict", `cue:${id}`, "同一段同一cue存在互相冲突的身份映射");
    }
  }
  // Cross-check actual script line ownership, not merely the presence of a cue reference.
  for (const line of list(provenance.lines)) {
    const location = `provenance ${line.line}`;
    checkRefs(line.evidence, location);
    if (line.kind !== "dialogue") continue;
    const ids = list(line.evidence).flatMap(ref => { const m=/^cue:(\d+)$/.exec(String(ref));return m?[Number(m[1])]:[]; });
    const matching = dialogues.filter(b => ids.some(id => list(b.cueIds).includes(id))).find(b => {
      const suffix = b.delivery === "vo" ? "(V.O.)" : b.delivery === "os" ? "(O.S.)" : "";
      return normalized(line.text) === normalized(`${b.speaker}${suffix}：${b.text}`);
    });
    if (!matching) add("script_dialogue_mismatch", location, "剧本台词/说话人与其cue对应拆解不一致");
    else if (matching.reviewRequired === true && line.reviewRequired !== true) add("provenance_review", location, "待核对白在逐行来源中也必须标reviewRequired");
  }
  // A line-to-source check alone accepts a six-line script for 141 beats.
  // Match occurrences in both directions, preserving order and evidence ownership.
  // Uncertain events retained as beats still need a flagged body line; events
  // excluded from the body belong in the uncertainty ledger, not hidden beats.
  const lines: Data[] = list(provenance.lines);
  const consumed = new Set<number>();
  let previousLine = -1;
  for (const beat of beats) {
    const location = `${beat.timecode ?? "?"} ${beat.type}`;
    const expected = normalized(renderBeat(beat));
    const refs = list(beat.evidence).map(canonicalRef).filter(Boolean);
    const ids = [...new Set(list(beat.cueIds))].sort((a, b) => a - b);
    const index = lines.findIndex((line, index) => !consumed.has(index) && line.kind === beat.type && normalized(line.text) === expected &&
      (beat.type === "dialogue" ? JSON.stringify(cueRefs(line.evidence)) === JSON.stringify(ids) :
        list(line.evidence).some(ref => refs.includes(canonicalRef(ref)))));
    if (index < 0) {
      add("missing_script_beat", location, "拆解节拍没有对应的正文来源行，或正文借用了另一条节拍的出处；不得漏写对白、动作、声音或画面文字");
      continue;
    }
    consumed.add(index);
    if (index < previousLine) add("script_beat_order", location, "剧本来源行未保持拆解的时间顺序，不能把动作和对白分类汇总");
    previousLine = index;
    if (beat.reviewRequired === true && lines[index].reviewRequired !== true) add("provenance_review", location, "待核节拍的正文来源行也必须保留reviewRequired");
  }
  for (const [index, line] of lines.entries()) if (!consumed.has(index)) add("unmapped_script_line", `provenance ${line.line}`, "正文来源行没有一一对应的拆解节拍；不能重复正文或补写未拆解事件");
  if (input.screenplay !== undefined) {
    const body = input.screenplay.split(/^## 待人工复核\s*$/m, 1)[0].split(/\r?\n/).map(line => line.trim()).filter(line =>
      /^(?:△\s|【(?:音效|字幕)】)/u.test(line) || (!line.startsWith("人物：") && /^[^#△\s][^：\n]{0,30}：.+/u.test(line)));
    if (body.length !== lines.length || body.some((text, index) => text !== lines[index]?.text)) {
      add("script_body_sequence", "screenplay", "剧本正文与逐行来源的文字、次数和顺序必须完全一致；不能只核对文字是否出现过");
    }
  }
  for (const id of uncertain) {
    if (!(byCue.get(id)?.length)) continue;
    const declared = list(provenance.unresolved).some(item => list(item?.cueIds).includes(id) || String(typeof item === "string" ? item : JSON.stringify(item)).includes(`cue:${id}`));
    if (!declared) add("unresolved_ledger", `cue:${id}`, "正文中的待核cue须进入provenance.unresolved，写明未确定的是文字/声源/身份");
  }
  return { schema: SERIES_EVIDENCE_REVIEW_VERSION, passed: issues.length === 0, sourceSha256: hash ?? null, issues, reviewedCueCount: cues.length, pendingCueIds: [...uncertain].sort((a,b) => a-b) };
}

export function readSeriesEvidenceQuality(episodeDir: string, breakdownPath: string, provenancePath: string, cues: Cue[]) {
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const root = join(episodeDir, "segments");
  const segments: Segment[] = existsSync(root) ? readdirSync(root).filter(name => /^SEG\d+$/.test(name)).sort().map(name => ({ evidence: json(join(root, name, `${name}-evidence.json`)), observations: json(join(root, name, `${name}-observations.json`)) })) : [];
  const screenplayPath = join(episodeDir, basename(breakdownPath).replace(/-拆解\.json$/, "-还原剧本.md"));
  return evaluateSeriesEvidence({ manifest: json(join(episodeDir,"evidence-manifest.json")), breakdown: json(breakdownPath), provenance: json(provenancePath), cues, segments,
    screenplay: existsSync(screenplayPath) ? readFileSync(screenplayPath, "utf8") : "" });
}

/** Content-addressed, immutable snapshot of derived text. Never copy or modify source videos. */
export function preserveSeriesEvidenceVersion(episodeDir: string, paths: string[]) {
  const files = paths.filter(existsSync).map(path => ({ path, bytes: readFileSync(path) }));
  if (!files.length) return null;
  const fingerprint = createHash("sha256").update(files.map(file => `${basename(file.path)}:${createHash("sha256").update(file.bytes).digest("hex")}`).join("\n")).digest("hex");
  const dir = join(episodeDir, ".history", fingerprint);
  mkdirSync(dir, { recursive: true });
  for (const file of files) if (!existsSync(join(dir, basename(file.path)))) copyFileSync(file.path, join(dir, basename(file.path)), constants.COPYFILE_EXCL);
  const manifest = join(dir, "snapshot.json");
  if (!existsSync(manifest)) writeFileSync(manifest, JSON.stringify({ schema: "series-evidence-history/v1", fingerprint, createdAt: new Date().toISOString(), files: files.map(file => ({ name: basename(file.path), sha256: createHash("sha256").update(file.bytes).digest("hex") })) }, null, 2), { flag: "wx" });
  return dir;
}

export const SERIES_EVIDENCE_PRECISION_RULES = `证据精度附加合同（不是新提取方式）：
1. 拆解JSON增加semanticReviewVersion:"${SERIES_EVIDENCE_REVIEW_VERSION}"、identityResolutions与transcriptCorrections数组。先阅读现有semantic-quality.json中的失败项，有prior-review.md时一并核查。
2. identityResolutions每项为{segment:整数,localSpeaker:段内原名,canonicalSpeaker:集内说话人,cueIds:[整数],evidence:[至少两条真实独立出处],reason:理由}。仅在改变分段speaker时填写。段内角色不能因邻近字幕或全局字符串替换而变成另一个人物；若原观察确实混人，按cue范围分开有据纠正，解释原因。对白中被称呼的名字不等于说话人。不能把姓名条自动当成当前旁白身份。
3. 外部SRT是待校验字幕，不是已验证台词。逐句与真实硬字幕核对；有据纠错填写transcriptCorrections:[{cueId,rawText:原始cue全文,correctedText:该cue校正后全文,evidence:[真实frame或segment-frame坐标],reason}]。不要改原始SRT或SEG观察来消除比较差异，也不能删除原始证据；纠错仅写入整集账本，禁止拿候选稿自证。每个beat.text须等于其cue原文或纠错后正文（可调整标点）。拆解中的onscreen_text与同一时点字幕矛盾时必须回看，不能同时当成真话。
4. uncertain cue若保留正文，beat与provenance.line都加reviewRequired:true，coverage仍计uncertain，并在provenance.unresolved写{cueIds:[编号],issue,handling}及剧本末尾待人工复核；声源unknown也如此。无法确定可留待核，不为过门编造名字/对白或强行设on_camera。used cue必须实际有对白，nonDialogue不能写成对白。
5. 每条出处必须在本集manifest或segment evidence中真实存在；不得伪造坐标、复制同一证据凑数或将inference强改false。定点回看时可用本机FFmpeg新增抽帧，并把path/timeSeconds/timecode/sha256追加evidence-manifest.frames后用frame:HH:MM:SS.mmm引用；图片须在本集派生目录，重试才可校验复用。timeSeconds是源帧时间，nominalTimeSeconds仅为fps过滤器重标的输出时间，不能混用；timeUncertaintySeconds非零的静态重复帧须注明时间范围，不冒充精确瞬间。严禁全局人名替换、将“背对镜头”替成“背对房门”或把景别描述改成不存在的动作。不要使用synthesize-series-analysis-fallback.mjs。
6. ASR连续重复四次以上同一长句时是复核警报，不直接认定视频真的重复，也不直接删除为非对白。逐cue依真实字幕/音轨核对并留纠错或确认出处；无法核实的重复进入uncertain和unresolved，优先留在复核附录，不机械堆进可用正文。局部转写只能另存为候选证据，不能覆盖原SRT；时间漂移不能按全局常数挪移来掩盖。
7. 逐行来源中的说话人、文字、O.S./V.O.必须与对应beat一致。所有不确定项只陈述不确定点，不能一处断言甲说、另一处断言乙说。只有真实证据能消除待核，不得删疑点来冒充精度通过。
8. 每个beat的源时间必须落在所属场景startSeconds/endSeconds之内，换场后不能重新收入整集开头的节拍。按真实先后归场并移除确证的重复收录，不篡改时间码；镜头描述应回到可见动作重写，不能删关键词留下“俯视其中”“侧面其中”等残句。
9. 每条beat都必须按时间顺序生成对应正文行及provenance行，三者一一对应，文字、说话人、cue范围及出处一致。不得只输出每场最后一个beat，也不能因两句文字相同而合并不同时间的出现次数。待核beat若留在正文，逐行来源必须保留reviewRequired；不纳入正文的疑点明确记录在uncertainties与unresolved，不靠漏写已保留的beat解决。核验拆解节拍数、正文行数、来源行数及逐项顺序。`;
