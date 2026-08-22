import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import type { DramaDatabase } from "./database.js";
import { buildLeleContinuityRepairPrompt, buildLelePrompt, cleanupLeleParts, createLeleCharacterRegistry, getLeleSettings, isFatalMultimodalError, LELE_CONTINUITY_CONTRACT_VERSION, leleInstallStatus, mergeLeleScripts, parseLeleMultimodalResponse, prepareLeleParts, registerLeleCharacters, requestLeleScript, testLeleVideoConnection, validateLeleScript, videoDuration, writeLeleScript, type LeleCharacterRecord, type LeleCharacterRegistry, type LeleIdentityLedger } from "./lele-video-script.js";
import type { SeriesAnalysisCapabilities, SeriesAnalysisDepth, SeriesAnalysisEngine, SeriesAnalysisEpisode, SeriesAnalysisJob, SeriesAnalysisStatus } from "../shared/types.js";

const execFileAsync = promisify(execFile);
const MAX_LOG = 100_000;
const TERMINAL = new Set<SeriesAnalysisStatus>(["completed", "partial", "failed", "cancelled", "interrupted"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);

type Row = Record<string, unknown>;
type StartValues = { sourceDir: string; outputDir: string; title?: string; episodeStart?: number; episodeEnd?: number; frameIntervalSeconds?: number; analysisDepth?: SeriesAnalysisDepth; engine?: SeriesAnalysisEngine; whisperModelPath?: string; rightsConfirmed: true; retryOf?: string | null };

function commandExists(path: string) { return path.includes("/") ? existsSync(path) : true; }
function episodeNumber(path: string) {
  const name = basename(path, extname(path));
  const match = /(?:第\s*)?(\d+)\s*集|(?:ep|episode)[-_ ]*(\d+)/i.exec(name);
  return match ? Number(match[1] ?? match[2]) : null;
}

export function discoverSeriesEpisodes(sourceDir: string) {
  if (!existsSync(sourceDir)) throw new Error("漫剧目录不存在");
  return readdirSync(sourceDir, { withFileTypes: true })
    .filter((item) => item.isFile() && VIDEO_EXTENSIONS.has(extname(item.name).toLowerCase()))
    .map((item) => ({ path: join(sourceDir, item.name), episode: episodeNumber(item.name) }))
    .filter((item): item is { path: string; episode: number } => item.episode != null)
    .sort((a, b) => a.episode - b.episode);
}

function sha256(path: string) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function writeAtomic(path: string, content: string) { const temporary = `${path}.tmp-${randomUUID()}`; writeFileSync(temporary, content); renameSync(temporary, path); }
function timecode(seconds: number) { const ms=Math.round(seconds*1000); const h=Math.floor(ms/3_600_000); const m=Math.floor(ms%3_600_000/60_000); const s=Math.floor(ms%60_000/1000); return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}.${String(ms%1000).padStart(3,"0")}`; }
export function frameSampleInterval(durationSeconds: number, requestedSeconds: number, maxFrames=24) { return Math.max(requestedSeconds,durationSeconds/maxFrames); }
export interface SeriesEvidenceCue { id:number; startSeconds:number; endSeconds:number; text:string }
export interface SeriesEvidenceSegment { segment:number; startSeconds:number; endSeconds:number; cueIds:number[]; cues:SeriesEvidenceCue[] }
function parseSrtTime(value:string) { const match=/(\d+):(\d+):(\d+)[,.](\d+)/.exec(value); if(!match)return 0; return Number(match[1])*3600+Number(match[2])*60+Number(match[3])+Number(match[4].padEnd(3,"0").slice(0,3))/1000; }
export function parseSeriesSrt(text:string):SeriesEvidenceCue[] {
  return text.trim().split(/\r?\n\s*\r?\n/).map(block=>block.split(/\r?\n/)).map(lines=>{
    const timing=lines[1]?.split(/\s+-->\s+/); return {id:Number(lines[0]),startSeconds:parseSrtTime(timing?.[0]??""),endSeconds:parseSrtTime(timing?.[1]??""),text:lines.slice(2).join(" ").trim()};
  }).filter(cue=>Number.isInteger(cue.id)&&cue.id>0&&cue.text.length>0);
}
export function buildEvidenceSegments(durationSeconds:number,cues:SeriesEvidenceCue[],segmentSeconds=30):SeriesEvidenceSegment[] {
  const count=Math.max(1,Math.ceil(durationSeconds/segmentSeconds));
  return Array.from({length:count},(_,index)=>{ const start=index*segmentSeconds; const end=Math.min(durationSeconds,(index+1)*segmentSeconds); const selected=cues.filter(cue=>cue.startSeconds>=start&&(index===count-1?cue.startSeconds<=end:cue.startSeconds<end)); return {segment:index+1,startSeconds:start,endSeconds:end,cueIds:selected.map(cue=>cue.id),cues:selected}; });
}
function mapJob(row: Row): SeriesAnalysisJob {
  return {
    id: String(row.id), sourceDir: String(row.source_dir), outputDir: String(row.output_dir), title: String(row.title),
    engine: row.engine === "lele" ? "lele" : "evidence",
    episodeStart: Number(row.episode_start), episodeEnd: Number(row.episode_end), frameIntervalSeconds: Number(row.frame_interval_seconds), analysisDepth: (row.analysis_depth === "standard" ? "standard" : "deep"),
    whisperModelPath: String(row.whisper_model_path), rightsConfirmed: Number(row.rights_confirmed) === 1,
    status: String(row.status) as SeriesAnalysisStatus, progressCurrent: Number(row.progress_current), progressTotal: Number(row.progress_total),
    episodes: JSON.parse(String(row.episodes_json ?? "[]")), outputFiles: JSON.parse(String(row.output_files_json ?? "[]")),
    log: String(row.log ?? ""), error: row.error ? String(row.error) : null, retryOf: row.retry_of ? String(row.retry_of) : null,
    createdAt: String(row.created_at), updatedAt: String(row.updated_at), completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

export class SeriesAnalysisCoordinator {
  private activeJobId: string | null = null;
  private activeProcess: ChildProcess | null = null;
  private activeAbortController: AbortController | null = null;
  private pumping = false;
  readonly ffmpeg = process.env.DRAMAFLOW_FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
  readonly ffprobe = process.env.DRAMAFLOW_FFPROBE ?? "/opt/homebrew/bin/ffprobe";
  readonly whisper = process.env.DRAMAFLOW_WHISPER ?? "/opt/homebrew/bin/whisper-cli";
  readonly codex = process.env.DRAMAFLOW_CODEX_PATH ?? "/Applications/ChatGPT.app/Contents/Resources/codex";
  readonly breakdownSkill = join(homedir(), ".codex/skills/reverse-comic-drama-breakdown");
  readonly screenplaySkill = join(homedir(), ".codex/skills/reverse-comic-drama-screenplay");

  constructor(private readonly database: DramaDatabase) {
    const timestamp = new Date().toISOString();
    database.db.prepare("UPDATE series_analysis_jobs SET status='interrupted', error='片场引擎重启，任务已中断，可点击重试', completed_at=?, updated_at=? WHERE status NOT IN ('completed','partial','failed','cancelled','interrupted','queued')").run(timestamp, timestamp);
    queueMicrotask(() => void this.pump());
  }

  defaultModelPath() { return this.database.setting("whisperModelPath", join(homedir(), "Library/Application Support/DramaFlow/models/whisper/ggml-small.bin")); }
  capabilities(): SeriesAnalysisCapabilities {
    const install=leleInstallStatus(); const settings=getLeleSettings(this.database);
    return { ffmpeg: commandExists(this.ffmpeg), ffprobe: commandExists(this.ffprobe), whisper: commandExists(this.whisper), codex: existsSync(this.codex), defaultWhisperModelPath: this.defaultModelPath(), skills: { breakdown: existsSync(join(this.breakdownSkill, "SKILL.md")), screenplay: existsSync(join(this.screenplaySkill, "SKILL.md")) }, lele:{...install,configured:settings.configured,baseUrl:settings.baseUrl,model:settings.model} };
  }
  list() { return (this.database.db.prepare("SELECT * FROM series_analysis_jobs ORDER BY created_at DESC").all() as Row[]).map(mapJob); }
  get(id: string) { const row = this.database.db.prepare("SELECT * FROM series_analysis_jobs WHERE id=?").get(id) as Row | undefined; return row ? mapJob(row) : null; }
  private update(id: string, patch: Partial<SeriesAnalysisJob>) {
    const columns: Record<string, string> = { status:"status", progressCurrent:"progress_current", progressTotal:"progress_total", episodes:"episodes_json", outputFiles:"output_files_json", log:"log", error:"error", completedAt:"completed_at" };
    const entries = Object.entries(patch).filter(([key, value]) => columns[key] && value !== undefined);
    if (!entries.length) return this.get(id);
    const values = entries.map(([key, value]) => key === "episodes" || key === "outputFiles" ? JSON.stringify(value) : value);
    values.push(new Date().toISOString(), id);
    this.database.db.prepare(`UPDATE series_analysis_jobs SET ${entries.map(([key]) => `${columns[key]}=?`).join(",")}, updated_at=? WHERE id=?`).run(...values as never[]);
    return this.get(id);
  }
  private log(id: string, message: string) { const job = this.get(id); if (job) this.update(id, { log: `${job.log}${message}\n`.slice(-MAX_LOG) }); }

  start(values: StartValues) {
    const sourceDir = resolve(values.sourceDir); const outputDir = resolve(values.outputDir);
    const engine:SeriesAnalysisEngine=values.engine??"evidence";
    const all = discoverSeriesEpisodes(sourceDir); if (!all.length) throw new Error("目录内未发现“第N集.mp4”等可识别视频");
    const start = values.episodeStart ?? all[0].episode; const end = values.episodeEnd ?? all.at(-1)!.episode;
    if (start > end) throw new Error("起始集数不能大于结束集数");
    const selected = all.filter((item) => item.episode >= start && item.episode <= end); if (!selected.length) throw new Error("所选范围内没有视频");
    const model = resolve(values.whisperModelPath || this.defaultModelPath());
    const caps = this.capabilities();
    if(engine==="lele") {
      if(!caps.ffmpeg||!caps.ffprobe||!caps.lele.installed)throw new Error("乐乐组件未安装完整，请先点击“安装乐乐组件”");
      if(!caps.lele.configured)throw new Error("请先在系统设置中配置全模态模型 API 地址和 API Key");
    } else {
      if(!existsSync(model))throw new Error("Whisper 模型不存在，请在设置中选择模型");
      if(!caps.ffmpeg||!caps.ffprobe||!caps.whisper||!caps.codex||!caps.skills.breakdown||!caps.skills.screenplay)throw new Error("解析组件不完整，请检查 ffmpeg、Whisper、Codex 和两套解析技能");
    }
    mkdirSync(outputDir, { recursive: true }); const id = randomUUID(); const timestamp = new Date().toISOString();
    const episodes: SeriesAnalysisEpisode[] = selected.map((item) => ({ episode:item.episode, sourceVideo:item.path, status:"queued", durationSeconds:null, sha256:null, transcriptPath:null, breakdownPath:null, screenplayPath:null, provenancePath:null, framePaths:[], error:null }));
    this.database.db.prepare(`INSERT INTO series_analysis_jobs(id,engine,source_dir,output_dir,title,episode_start,episode_end,frame_interval_seconds,analysis_depth,whisper_model_path,rights_confirmed,status,progress_total,episodes_json,retry_of,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,'queued',?,?,?,?,?)`).run(id, engine, sourceDir, outputDir, values.title?.trim() || basename(sourceDir), start, end, values.frameIntervalSeconds ?? 5, values.analysisDepth ?? "deep", model, selected.length, JSON.stringify(episodes), values.retryOf ?? null, timestamp, timestamp);
    void this.pump(); return this.get(id)!;
  }
  cancel(id: string) { const job = this.get(id); if (!job) return null; if (TERMINAL.has(job.status)) return job; if (this.activeJobId === id) { this.activeAbortController?.abort(); this.activeProcess?.kill("SIGINT"); } return this.update(id, { status:"cancelled", error:"已由用户取消", completedAt:new Date().toISOString() }); }
  retry(id: string) { const job = this.get(id); if (!job) return null; if (!TERMINAL.has(job.status)) throw new Error("任务仍在运行"); return this.start({ sourceDir:job.sourceDir, outputDir:job.outputDir, title:job.title, episodeStart:job.episodeStart, episodeEnd:job.episodeEnd, frameIntervalSeconds:job.frameIntervalSeconds, analysisDepth:job.analysisDepth, engine:job.engine, whisperModelPath:job.whisperModelPath, rightsConfirmed:true, retryOf:id }); }
  stop() { if (this.activeJobId) this.update(this.activeJobId, { status:"interrupted", error:"片场引擎关闭，任务已中断", completedAt:new Date().toISOString() }); this.activeAbortController?.abort(); this.activeProcess?.kill("SIGINT"); }

  private async run(command: string, args: string[], cwd?: string, timeoutMs=0) {
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn(command, args, { cwd, env:{...process.env}, stdio:["ignore","pipe","pipe"] });
      this.activeProcess = child;
      let stdout=""; let stderr=""; let timedOut=false;
      child.stdout?.on("data", c => stdout = `${stdout}${String(c)}`.slice(-8000));
      child.stderr?.on("data", c => stderr = `${stderr}${String(c)}`.slice(-8000));
      const timer = timeoutMs > 0 ? setTimeout(() => {
        timedOut=true; child.kill("SIGINT");
        setTimeout(() => { if (child.exitCode == null) child.kill("SIGKILL"); }, 5000).unref();
      }, timeoutMs) : null;
      child.on("error", error => { if (timer) clearTimeout(timer); reject(error); });
      child.on("close", code => {
        if (timer) clearTimeout(timer); this.activeProcess=null;
        if (timedOut) reject(new Error(`${basename(command)} 超过 ${Math.round(timeoutMs/1000)} 秒无响应，已安全中止`));
        else if (code === 0) resolvePromise();
        else reject(new Error((stderr || stdout).slice(-4000) || `${basename(command)} 退出码 ${code}`));
      });
    });
  }
  async testMultimodalConnection() {
    const root=mkdtempSync(join(tmpdir(),"dramaflow-multimodal-probe-")); const probe=join(root,"probe.mp4");
    try {
      await this.run(this.ffmpeg,["-y","-f","lavfi","-i","color=c=blue:s=160x90:d=0.5","-f","lavfi","-i","anullsrc=r=24000:cl=mono","-shortest","-t","0.5","-c:v","libx264","-preset","ultrafast","-pix_fmt","yuv420p","-c:a","aac",probe],undefined,30_000);
      return await testLeleVideoConnection(getLeleSettings(this.database),probe);
    } finally { rmSync(root,{recursive:true,force:true}); }
  }
  private async validSegmentCheckpoint(observations:string,evidence:string) {
    if(!existsSync(observations)||!existsSync(evidence))return false;
    try { await execFileAsync("python3",[join(this.breakdownSkill,"scripts/validate_segment.py"),"--segment",observations,"--evidence",evidence]); return true; } catch { return false; }
  }
  private normalizeSegmentObservations(path:string) {
    if(!existsSync(path))return;
    try {
      const data=JSON.parse(readFileSync(path,"utf8")) as {observations?:Array<{timeSeconds?:number}>};
      if(!Array.isArray(data.observations))return;
      data.observations=data.observations.map((item,index)=>({item,index})).sort((a,b)=>(Number(a.item.timeSeconds) || 0)-(Number(b.item.timeSeconds) || 0) || a.index-b.index).map(entry=>entry.item);
      writeAtomic(path,JSON.stringify(data,null,2));
    } catch { /* 交给校验器报告损坏或非 JSON 产物 */ }
  }
  private async validEpisodeCheckpoint(breakdown:string,screenplay:string,provenance:string,transcript:string) {
    if(!existsSync(breakdown)||!existsSync(breakdown.replace(/\.json$/, ".md"))||!existsSync(screenplay)||!existsSync(provenance))return false;
    try {
      await execFileAsync("python3",[join(this.breakdownSkill,"scripts/validate_breakdown.py"),"--breakdown",breakdown,"--srt",transcript]);
      await execFileAsync("python3",[join(this.screenplaySkill,"scripts/validate_screenplay.py"),"--screenplay",screenplay,"--provenance",provenance,"--breakdown",breakdown]);
      return true;
    } catch { return false; }
  }
  private async prepareDeepSegments(job:SeriesAnalysisJob,ep:SeriesAnalysisEpisode,epDir:string) {
    const cues=parseSeriesSrt(readFileSync(ep.transcriptPath!,"utf8")); const segments=buildEvidenceSegments(ep.durationSeconds??0,cues); const root=join(epDir,"segments"); mkdirSync(root,{recursive:true});
    const observationPaths:string[]=[]; const contactSheets:string[]=[];
    for(const segment of segments) {
      if(this.get(job.id)?.status==="cancelled")throw new Error("任务已取消");
      const tag=`SEG${String(segment.segment).padStart(3,"0")}`; const segmentDir=join(root,tag); mkdirSync(segmentDir,{recursive:true});
      const sheet=join(segmentDir,"contact-sheet.jpg"); const evidence=join(segmentDir,`${tag}-evidence.json`); const observations=join(segmentDir,`${tag}-observations.json`); const duration=Math.max(.1,segment.endSeconds-segment.startSeconds); const gridCount=Math.min(16,Math.max(1,Math.ceil(duration/2)));
      await this.run(this.ffmpeg,["-y","-ss",String(segment.startSeconds),"-t",String(duration),"-i",ep.sourceVideo,"-vf","fps=1/2,scale=320:-2,tile=4x4:padding=4:margin=4:color=black","-frames:v","1",sheet]);
      const manifest={schema:"dramaflow-segment-evidence/v1",episode:ep.episode,segment:segment.segment,sourceSha256:ep.sha256,startSeconds:segment.startSeconds,endSeconds:segment.endSeconds,cueIds:segment.cueIds,cues:segment.cues,contactSheet:sheet,frameGrid:Array.from({length:gridCount},(_,index)=>({index:index+1,timeSeconds:Math.min(segment.endSeconds,segment.startSeconds+index*2),timecode:timecode(Math.min(segment.endSeconds,segment.startSeconds+index*2))})),rules:{linearOrder:true,dialogueDelivery:["on_camera","os","vo","unknown"],unknownIdentity:"角色甲/角色乙"}};
      writeAtomic(evidence,JSON.stringify(manifest,null,2)); contactSheets.push(sheet); observationPaths.push(observations);
      this.normalizeSegmentObservations(observations);
      if(await this.validSegmentCheckpoint(observations,evidence)){this.log(job.id,`${tag} 检查点有效，跳过重复分析`);continue;}
      this.log(job.id,`${tag} 深度观察 ${timecode(segment.startSeconds)}—${timecode(segment.endSeconds)}`);
      const outputSchema=join(segmentDir,"segment-output-schema.json");
      writeAtomic(outputSchema,JSON.stringify({type:"object",additionalProperties:false,required:["schema","episode","segment","sourceSha256","startSeconds","endSeconds","observations","cueCoverage","continuityIn","continuityOut","uncertainties"],properties:{schema:{type:"string",const:"dramaflow-reverse-segment/v1"},episode:{type:"integer"},segment:{type:"integer"},sourceSha256:{type:"string"},startSeconds:{type:"number"},endSeconds:{type:"number"},observations:{type:"array",items:{type:"object",additionalProperties:false,required:["timeSeconds","type","speaker","delivery","text","cueIds","evidence","confidence","inference"],properties:{timeSeconds:{type:"number"},type:{type:"string",enum:["action","dialogue","sound","onscreen_text"]},speaker:{type:["string","null"]},delivery:{enum:["on_camera","os","vo","unknown",null]},text:{type:"string"},cueIds:{type:"array",items:{type:"integer"}},evidence:{type:"array",minItems:1,items:{type:"string"}},confidence:{type:"number",minimum:0,maximum:1},inference:{type:"boolean"}}}},cueCoverage:{type:"object",additionalProperties:false,required:["total","used","uncertain","nonDialogue"],properties:{total:{type:"array",items:{type:"integer"}},used:{type:"array",items:{type:"integer"}},uncertain:{type:"array",items:{type:"integer"}},nonDialogue:{type:"array",items:{type:"integer"}}}},continuityIn:{type:"string"},continuityOut:{type:"string"},uncertainties:{type:"array",items:{type:"string"}}}},null,2));
      const prompt=`你是成片证据记录员。只根据下方证据 JSON 和附件联系表输出约束 JSON，不读取任何技能或其他文件，不调用工具。observations 须按时间升序交错写 action/dialogue/sound/onscreen_text。对白必须绑定 cueIds，speaker 看不出则写“角色甲/角色乙”，delivery 只能为 on_camera/os/vo/unknown；非对白的 speaker 和 delivery 填 null。不把字幕文字反推成未观察到的动作，不猜人名。cueCoverage 的 used/uncertain/nonDialogue 必须互斥且完整覆盖 total。每条 evidence 使用 cue:N 或 segment-frame:${tag}:N。证据 JSON：\n${JSON.stringify(manifest)}`;
      await this.run(this.codex,["exec","--skip-git-repo-check","--ignore-user-config","--ignore-rules","--sandbox","read-only","--ephemeral","-c",'model_reasoning_effort="low"',"--output-schema",outputSchema,"--output-last-message",observations,"-C",segmentDir,prompt,"-i",sheet],segmentDir,240_000);
      this.normalizeSegmentObservations(observations);
      if(!await this.validSegmentCheckpoint(observations,evidence))throw new Error(`${tag} 分段观察未通过证据校验`);
    }
    return {observationPaths,contactSheets};
  }
  private restoreLeleCheckpoint(job:SeriesAnalysisJob,ep:SeriesAnalysisEpisode,registry:LeleCharacterRegistry,writeLog=true) {
    const stem=basename(ep.sourceVideo,extname(ep.sourceVideo)); const scriptPath=join(job.outputDir,`${stem}.txt`); const provenancePath=join(job.outputDir,`${stem}-乐乐执行依据.json`);
    if(!existsSync(scriptPath)||!existsSync(provenancePath))return false;
    try {
      const provenance=JSON.parse(readFileSync(provenancePath,"utf8"));
      if(provenance.continuityContractVersion!==LELE_CONTINUITY_CONTRACT_VERSION){if(writeLog)this.log(job.id,`第 ${ep.episode} 集是旧版独立解析检查点，将按跨集角色锁定规则重新解析`);return false;}
      validateLeleScript(readFileSync(scriptPath,"utf8")); const lockedCharacters=provenance.continuity?.lockedCharacters as LeleCharacterRecord[]|undefined;
      if(!Array.isArray(lockedCharacters)||lockedCharacters.some(item=>!item?.name||!Number.isInteger(item.firstSeenEpisode)||!Array.isArray(item.evidence)))return false;
      registry.characters=lockedCharacters.map(item=>({...item,evidence:item.evidence.map(evidence=>({...evidence}))})); ep.screenplayPath=scriptPath; ep.provenancePath=provenancePath; ep.status="completed";
      ep.durationSeconds=Number(provenance.durationSeconds)||null;ep.sha256=typeof provenance.sourceSha256==="string"?provenance.sourceSha256:null;
      if(writeLog)this.log(job.id,`第 ${ep.episode} 集全模态检查点有效，跳过重复请求`); return true;
    } catch { return false; }
  }
  private async analyzeLeleEpisode(job:SeriesAnalysisJob,ep:SeriesAnalysisEpisode,registry:LeleCharacterRegistry) {
    const outputName=`${basename(ep.sourceVideo,extname(ep.sourceVideo))}.txt`;
    const scriptPath=join(job.outputDir,outputName);
    const provenancePath=join(job.outputDir,`${basename(ep.sourceVideo,extname(ep.sourceVideo))}-乐乐执行依据.json`);
    if(this.restoreLeleCheckpoint(job,ep,registry))return;
    ep.durationSeconds=await videoDuration(this.ffprobe,ep.sourceVideo); ep.sha256=sha256(ep.sourceVideo);
    ep.status="extracting"; this.update(job.id,{status:"extracting",episodes:job.episodes});
    const settings=getLeleSettings(this.database); const parts=await prepareLeleParts({inputPath:ep.sourceVideo,duration:ep.durationSeconds,ffmpeg:this.ffmpeg,run:(command,args,timeoutMs)=>this.run(command,args,undefined,timeoutMs),log:message=>this.log(job.id,message)});
    const controller=new AbortController(); this.activeAbortController=controller;
    try {
      const scripts:string[]=[]; const workingRegistry:LeleCharacterRegistry={characters:registry.characters.map(item=>({...item,evidence:item.evidence.map(evidence=>({...evidence}))}))}; const continuityReplacements:Record<string,string>[]=[]; const identityEvidenceLedgers:LeleIdentityLedger[]=[]; ep.status="analyzing"; this.update(job.id,{status:"analyzing",episodes:job.episodes});
      for(const part of parts) {
        if(this.get(job.id)?.status==="cancelled")throw new Error("用户停止");
        const prompt=buildLelePrompt(settings,ep.sourceVideo,ep.episode,part,workingRegistry);
        let raw=await requestLeleScript(settings,part.path,prompt,controller.signal,message=>this.log(job.id,message)); let parsed;
        try { parsed=parseLeleMultimodalResponse(raw,workingRegistry,ep.episode,part); }
        catch(error) {
          const issue=error instanceof Error?error.message:String(error); this.log(job.id,`第 ${ep.episode} 集角色证据校验未通过：${issue}，正在带视频返修`);
          const repairPrompt=buildLeleContinuityRepairPrompt(prompt,raw,[issue]); raw=await requestLeleScript(settings,part.path,repairPrompt,controller.signal,message=>this.log(job.id,message)); parsed=parseLeleMultimodalResponse(raw,workingRegistry,ep.episode,part);
        }
        const continuity=parsed.continuity;
        if(continuity.suspiciousGenericNames.length)throw new Error(`角色名一致性校验失败：${continuity.suspiciousGenericNames.join("、")} 仍使用无证据泛称`);
        if(Object.keys(continuity.replacements).length)this.log(job.id,`第 ${ep.episode} 集身份归并证据通过：${Object.entries(continuity.replacements).map(([alias,name])=>`${alias}→${name}`).join("、")}`);
        if(continuity.similarNameConflicts.length)this.log(job.id,`第 ${ep.episode} 集发现近似姓名但未自动归并：${continuity.similarNameConflicts.map(item=>`${item.name}≠${item.existing}`).join("、")}`);
        continuityReplacements.push(continuity.replacements); identityEvidenceLedgers.push(parsed.identityLedger); registerLeleCharacters(workingRegistry,continuity,ep.episode); scripts.push(parsed.script);
      }
      const script=scripts.length===1?scripts[0]:scripts.map((text,index)=>`\n【连续视频段 ${index+1}/${scripts.length}】\n${text.trim()}`).join("\n");
      ep.status="validating"; this.update(job.id,{status:"validating",episodes:job.episodes}); validateLeleScript(script);
      writeLeleScript(scriptPath,script);
      const install=leleInstallStatus();
      writeAtomic(provenancePath,JSON.stringify({schema:"dramaflow-lele-video-script/v1",engine:"lele",episode:ep.episode,sourceVideo:ep.sourceVideo,sourceSha256:ep.sha256,durationSeconds:ep.durationSeconds,scriptPath,createdAt:new Date().toISOString(),continuityContractVersion:LELE_CONTINUITY_CONTRACT_VERSION,continuity:{roleConvention:{vo:"旁白/叙述性解说",os:"角色心里话/内心独白"},identityRule:"人名相似、同姓或家族关系不是身份同一证据；alias 必须有点名证据 + 身份承接证据",lockedCharacters:workingRegistry.characters,identityEvidenceLedgers,replacements:continuityReplacements},component:{product:install.attribution.product,organization:install.attribution.organization,contact:install.attribution.contact,originalVersion:install.originalVersion,originalExeSha256:install.originalExeSha256,nativeBridgeVersion:install.nativeBridgeVersion},request:{baseUrl:settings.baseUrl,model:settings.model,promptSha256:createHash("sha256").update(settings.prompt).digest("hex"),videoFps:1,maxTokens:32000,thinking:false},parts:parts.map(part=>({index:part.index,count:part.count,startSeconds:part.startSeconds,endSeconds:part.endSeconds,uploadedFile:basename(part.path)}))},null,2));
      registry.characters=workingRegistry.characters;
      ep.screenplayPath=scriptPath; ep.provenancePath=provenancePath; ep.status="completed";
    } finally { cleanupLeleParts(parts); if(this.activeAbortController===controller)this.activeAbortController=null; }
  }
  private async analyzeEpisode(job: SeriesAnalysisJob, ep: SeriesAnalysisEpisode,leleRegistry?:LeleCharacterRegistry) {
    if(job.engine==="lele")return this.analyzeLeleEpisode(job,ep,leleRegistry??createLeleCharacterRegistry());
    const epDir = join(job.outputDir, `EP${String(ep.episode).padStart(3,"0")}`); const framesDir = join(epDir,"frames"); mkdirSync(framesDir,{recursive:true});
    const prefix = join(epDir,"transcript"); const wav = join(epDir,"audio.wav");
    const { stdout } = await execFileAsync(this.ffprobe,["-v","error","-show_entries","format=duration","-of","default=noprint_wrappers=1:nokey=1",ep.sourceVideo]);
    ep.durationSeconds = Number(stdout.trim()); ep.sha256 = sha256(ep.sourceVideo); ep.status="extracting"; this.update(job.id,{status:"extracting",episodes:job.episodes});
    await this.run(this.ffmpeg,["-y","-i",ep.sourceVideo,"-vn","-ac","1","-ar","16000",wav]);
    const sampleInterval=frameSampleInterval(ep.durationSeconds??0,job.frameIntervalSeconds);
    await this.run(this.ffmpeg,["-y","-i",ep.sourceVideo,"-vf",`fps=1/${sampleInterval},scale=640:-2`,"-frames:v","24",join(framesDir,"frame-%04d.jpg")]);
    ep.framePaths = readdirSync(framesDir).filter(x=>x.endsWith(".jpg")).sort().map(x=>join(framesDir,x)); ep.status="transcribing"; this.update(job.id,{status:"transcribing",episodes:job.episodes});
    await this.run(this.whisper,["-m",job.whisperModelPath,"-f",wav,"-l","zh","-osrt","-ojf","-of",prefix]);
    ep.transcriptPath = `${prefix}.srt`;
    const manifest = { schema:"dramaflow-series-evidence/v1", episode:ep.episode, title:job.title, analysisDepth:job.analysisDepth, sourceVideo:{path:ep.sourceVideo,sha256:ep.sha256,durationSeconds:ep.durationSeconds}, rightsStatus:"confirmed", tools:{ffmpeg:this.ffmpeg,ffprobe:this.ffprobe,whisper:this.whisper,codex:this.codex}, transcript:{srt:ep.transcriptPath,json:`${prefix}.json`}, frames:ep.framePaths.map((path,index)=>({path,timeSeconds:index*sampleInterval,timecode:timecode(index*sampleInterval)})), requestedFrameIntervalSeconds:job.frameIntervalSeconds, effectiveFrameIntervalSeconds:sampleInterval };
    writeAtomic(join(epDir,"evidence-manifest.json"),JSON.stringify(manifest,null,2)); ep.status="analyzing"; this.update(job.id,{status:"analyzing",episodes:job.episodes});
    const deep=job.analysisDepth==="deep"?await this.prepareDeepSegments(job,ep,epDir):null;
    const breakdown = join(epDir,`EP${String(ep.episode).padStart(3,"0")}-拆解.json`); const breakdownMarkdown=breakdown.replace(/\.json$/, ".md"); const screenplay = join(epDir,`EP${String(ep.episode).padStart(3,"0")}-还原剧本.md`); const provenance = join(epDir,`EP${String(ep.episode).padStart(3,"0")}-还原依据.json`);
    if(await this.validEpisodeCheckpoint(breakdown,screenplay,provenance,ep.transcriptPath!)) {
      this.log(job.id,`第 ${ep.episode} 集整集检查点有效，跳过重复综合`);
      ep.breakdownPath=breakdown; ep.screenplayPath=screenplay; ep.provenancePath=provenance; ep.status="completed";
      return;
    }
    const prompt = deep
      ? `使用 $reverse-comic-drama-breakdown 和 $reverse-comic-drama-screenplay。执行深度整集综合：读取 evidence-manifest.json、transcript.srt、transcript.json，以及 segments 下全部已校验的 SEGxxx-evidence.json 与 SEGxxx-observations.json。按时间轴合并所有证据段，核对相邻 continuityOut/continuityIn，去除边界重复但不得漏掉任何 cue。动作、对白、音效、画面文字必须按实际先后交错；对白明确区分 O.S./V.O.，不确定则待复核。完成第${ep.episode}集拆解和固定格式剧本，剧名《${job.title}》。写出 ${basename(breakdown)}、${basename(breakdownMarkdown)}、${basename(screenplay)}、${basename(provenance)}，运行两套整集校验器并修正到通过。`
      : `使用 $reverse-comic-drama-breakdown 和 $reverse-comic-drama-screenplay。读取当前目录 evidence-manifest.json、transcript.srt、transcript.json 与已附图片，完成第${ep.episode}集证据拆解和固定格式剧本还原。按时间轴交错记录动作、对白、音效和画面文字，明确 O.S./V.O.，不确定内容待复核。剧名为《${job.title}》。严格遵守技能合同，不臆造。必须写出 ${basename(breakdown)}、${basename(breakdownMarkdown)}、${basename(screenplay)}、${basename(provenance)}。完成前运行两套技能校验器并修正所有错误。`;
    const imageArgs = (deep?.contactSheets??ep.framePaths).flatMap(path=>["-i",path]);
    await this.run(this.codex,["exec","--skip-git-repo-check","--sandbox","workspace-write","--ephemeral","-c",'model_reasoning_effort="low"',"-C",epDir,prompt,...imageArgs],epDir,900_000);
    for (const required of [breakdown,breakdownMarkdown,screenplay,provenance]) if (!existsSync(required)) throw new Error(`技能产物缺失：${basename(required)}`);
    ep.status="validating"; this.update(job.id,{status:"validating",episodes:job.episodes});
    await this.run("python3",[join(this.breakdownSkill,"scripts/validate_breakdown.py"),"--breakdown",breakdown,"--srt",ep.transcriptPath]);
    await this.run("python3",[join(this.screenplaySkill,"scripts/validate_screenplay.py"),"--screenplay",screenplay,"--provenance",provenance,"--breakdown",breakdown]);
    ep.breakdownPath=breakdown; ep.screenplayPath=screenplay; ep.provenancePath=provenance; ep.status="completed";
  }
  private async runJob(job: SeriesAnalysisJob) {
    this.activeJobId=job.id; this.log(job.id,job.engine==="lele"?"开始全模态解析：视频预检 → 6MB/300秒分段 → 跨集角色锁定 → VO/OS 语义校验 → 合并剧本":job.analysisDepth==="deep"?"开始深度解析：整集总览 → Whisper → 30秒证据段 → 逐段校验 → 跨段综合 → 剧本校验":"开始标准解析：抽帧 → Whisper 转写 → 证据拆解 → 固定格式还原"); let failed=0; let stopForFatal=false; let lastFailureFingerprint=""; let consecutiveFailures=0; const leleRegistry=createLeleCharacterRegistry();
    if(job.engine==="lele") {
      for(const episode of job.episodes)this.restoreLeleCheckpoint(job,episode,leleRegistry,true);
      this.update(job.id,{episodes:job.episodes,progressCurrent:job.episodes.filter(item=>item.status==="completed").length});
      if(job.episodes.some(episode=>episode.status!=="completed")) {
      try { const result=await this.testMultimodalConnection(); this.log(job.id,`全模态模型启动前视频探活通过：${result.message}`); }
      catch(error) {
        const message=error instanceof Error?error.message:String(error); this.log(job.id,`全模态模型启动前探活失败：${message}`);
        if(isFatalMultimodalError(error)) {
          const pending=job.episodes.filter(episode=>episode.status!=="completed"); for(const episode of pending){episode.status="failed";episode.error=`未执行：${message}`;}
          failed=pending.length; stopForFatal=true; this.update(job.id,{episodes:job.episodes,progressCurrent:job.progressTotal,error:`模型接口不可用，任务已在上传正式视频前停止：${message}`});
        }
      }
      }
    }
    for (const ep of job.episodes) {
      if(stopForFatal)break;
      if(ep.status==="completed")continue;
      if (this.get(job.id)?.status === "cancelled") break;
      try { this.log(job.id,`解析第 ${ep.episode} 集…`); await this.analyzeEpisode(job,ep,leleRegistry); consecutiveFailures=0; lastFailureFingerprint=""; this.log(job.id,`第 ${ep.episode} 集角色名与 VO/OS 校验通过`); }
      catch (error) {
        if(this.get(job.id)?.status==="cancelled"){ep.status="cancelled";ep.error="已由用户取消";}
        else {
          ep.status="failed"; ep.error=error instanceof Error?error.message:String(error); failed++; this.log(job.id,`第 ${ep.episode} 集失败：${ep.error}`);
          const fingerprint=ep.error.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi,"<request-id>");
          consecutiveFailures=fingerprint===lastFailureFingerprint?consecutiveFailures+1:1; lastFailureFingerprint=fingerprint;
          const fatalModelError=job.engine==="lele"&&isFatalMultimodalError(error); const repeatedModelError=job.engine==="lele"&&consecutiveFailures>=3;
          if(fatalModelError||repeatedModelError) {
            const remaining=job.episodes.filter(item=>item.status==="queued");
            for(const item of remaining){item.status="failed";item.error=`未执行：模型接口已熔断；${ep.error}`;}
            failed+=remaining.length; stopForFatal=true; this.log(job.id,`${fatalModelError?"检测到账户、密钥或模型权限错误":"同一模型错误已连续出现 3 集"}，已熔断队列，阻止后续 ${remaining.length} 集继续压缩和上传。`);
          }
        }
      }
      this.update(job.id,{episodes:job.episodes,progressCurrent:job.episodes.filter(x=>TERMINAL.has(x.status)).length});
      if(stopForFatal)break;
    }
    const current=this.get(job.id); if (current?.status !== "cancelled") {
      const completed=job.episodes.filter(x=>x.status==="completed");
      const outputs=completed.flatMap(x=>[x.breakdownPath,x.screenplayPath,x.provenancePath].filter(Boolean) as string[]);
      if (completed.length) {
        if(job.engine==="lele") {
          const merged=mergeLeleScripts(completed.map(ep=>({sourceVideo:ep.sourceVideo,scriptPath:ep.screenplayPath!})),join(job.outputDir,"合并剧本.txt")); outputs.push(merged);
        } else {
          const fullBreakdown=join(job.outputDir,"完整拆解.md"); const fullScreenplay=join(job.outputDir,"完整还原剧本.md"); const evidenceIndex=join(job.outputDir,"完整证据索引.json");
          const breakdownText=completed.map(ep=>readFileSync(ep.breakdownPath!.replace(/\.json$/, ".md"),"utf8").replace(/^#\s+/m,"## ")).join("\n\n");
          const screenplayText=completed.map(ep=>readFileSync(ep.screenplayPath!,"utf8").replace(/^# 《.+?》第(\d+)集《(.+?)》\s*$/m,"## 第$1集《$2》")).join("\n\n");
          writeAtomic(fullBreakdown,`# 《${job.title}》成片逐集拆解\n\n${breakdownText}\n`); writeAtomic(fullScreenplay,`# 《${job.title}》成片还原剧本\n\n${screenplayText}\n`);
          writeAtomic(evidenceIndex,JSON.stringify({schema:"dramaflow-series-evidence-index/v1",engine:job.engine,title:job.title,analysisDepth:job.analysisDepth,rightsStatus:"confirmed",episodes:completed.map(ep=>({episode:ep.episode,sourceVideo:ep.sourceVideo,sha256:ep.sha256,transcriptPath:ep.transcriptPath,breakdownPath:ep.breakdownPath,screenplayPath:ep.screenplayPath,provenancePath:ep.provenancePath}))},null,2));
          outputs.push(fullBreakdown,fullScreenplay,evidenceIndex);
        }
      }
      this.update(job.id,{status:failed?(completed.length?"partial":"failed"):"completed",outputFiles:outputs,error:failed?`${failed} 集解析失败，请查看逐集错误`:null,completedAt:new Date().toISOString()});
    }
    this.activeJobId=null;
  }
  private async pump() { if(this.pumping)return; this.pumping=true; try { while(!this.activeJobId){ const row=this.database.db.prepare("SELECT * FROM series_analysis_jobs WHERE status='queued' ORDER BY created_at LIMIT 1").get() as Row|undefined; if(!row)break; const job=mapJob(row); this.update(job.id,{status:"extracting"}); await this.runJob(job); } } finally { this.pumping=false; } }
}
