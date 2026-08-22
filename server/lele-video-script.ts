import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DramaDatabase } from "./database.js";

const execFileAsync=promisify(execFile);
const KEYCHAIN_SERVICE="com.dramaflow.lele-video-script.bailian";
const KEYCHAIN_ACCOUNT="bailian-default";
const INSTALL_ROOT=join(homedir(),"Library/Application Support/DramaFlow/tools/lele-video-script");
const DEFAULT_SOURCE_DIR=join(homedir(),"Downloads/乐乐视频批量转剧本");
const INSTALL_MANIFEST=join(INSTALL_ROOT,"install-manifest.json");
export const LELE_BRIDGE_VERSION="1.0.0-dramaflow.2";
export const LELE_CONTINUITY_CONTRACT_VERSION="3.0.0-evidence-gated";
export const LELE_DEFAULT_MODEL="qwen3.5-omni-flash";
export const LELE_DEFAULT_PROMPT=`# 【角色设定】
你是一位拥有千万级爆款作品经验的顶级漫剧/短剧“场记”与“编剧”。你的视觉捕捉和听觉转录能力极强，能够像“复印机”一样，将我提供的【视频文件】深度解析，并严格按照视频播放的**时间轴顺序**，1:1 还原为一份格式严谨的线性剧本。

# 【核心指令：绝对线性还原】
**极其重要，严禁违背：**
必须严格按照视频里【画面 -> 对白 -> 画面 -> 音效】出现的先后顺序进行“流水式”记录。视频里动一下写一行，说一句写一行。**严禁**将动作归为一类，也**严禁**将对白归为一类！必须保持高度同步的图文交织！

# 【剧本五大格式铁律】（必须100%严格遵守，不可遗漏或变形）：

1.【场景题头】:
	- 只要视频中地点或时间发生切换，必须立刻新建场景题头。
	- 格式为：场号 场景名 [内/外] [日/夜]
	- 示例：1-1 废弃仓库 [内] [夜]

2.【画面/动作 (Action)】:
	- 所有的环境描写、人物动作、镜头画面、微表情、道具交互，必须以符号“△”开头，且**独立成行**。
	- **严禁**出现任何心理描写（如“他心里想...”），必须转化为可视化的动作或表情（如“△ 他死死攥紧拳头，眉头紧锁”）。

3.【对白 (Dialogue)】:
	- 采用“紧凑格式”，人名后加冒号。
	- 格式为：角色名：(情绪/动作提示) 台词内容。
	- 每一句台词必须紧跟在触发该台词的动作/画面之后！
	- 示例：陈墨：(冷笑) 你以为你能跑得掉？

4.【特殊音效与视觉】:
	- 重要的声音/音效，使用【音效】标注。
	- 视频画面上的文字/字幕（如微信界面、招牌），使用【字幕】标注。
	- 示例：【音效】手机频繁震动的嗡嗡声。

5.【专业术语】:
	- 旁白、叙述性解说标注为 (V.O.)。
	- 角色心里话、内心独白标注为 (O.S.)。
	- (V.O.) 只能表示旁白，(O.S.) 只能表示角色心里话，不得互换。
	- 示例：旁白(V.O.)：暴雨下了一整夜。赵洛(O.S.)：命比面子重要。

---

# 【任务执行】
1. 请深度分析我发送的视频内容。
2. 识别场景变换，自动生成场次编号。
3. 严格按照以上规则，输出当前集的完整剧本。`;

export interface LeleSettings { baseUrl:string; model:string; prompt:string; retryCount:number; configured:boolean }
export interface LeleInstallStatus { installed:boolean; installRoot:string; sourceDir:string; originalExeSha256:string|null; originalVersion:string; nativeBridgeVersion:string; continuityContractVersion:string; attribution:{product:string;organization:string;contact:string} }
export interface LeleVideoPart { path:string; temporary:boolean; index:number; count:number; startSeconds:number; endSeconds:number }
export type LeleIdentityDecision="locked"|"new_named"|"new_unnamed"|"alias"|"uncertain";
export type LeleIdentityEvidenceKind="spoken_name"|"onscreen_name"|"same_scene_address"|"adjacent_action_continuity"|"visual_continuity"|"visible_role"|"voice_source";
export interface LeleIdentityEvidence { kind:LeleIdentityEvidenceKind; timeSeconds:number; detail:string }
export interface LeleIdentityClaim { scriptName:string; decision:LeleIdentityDecision; canonicalName:string|null; confidence:number; evidence:LeleIdentityEvidence[] }
export interface LeleIdentityLedger { schema:"dramaflow-character-identity/v1"; episode:number; claims:LeleIdentityClaim[]; unresolved:string[] }
export interface LeleCharacterRecord { name:string; firstSeenEpisode:number; sampleLine:string; evidence:Array<LeleIdentityEvidence&{episode:number}> }
export interface LeleCharacterRegistry { characters:LeleCharacterRecord[] }
export interface LeleContinuityResult { text:string; replacements:Record<string,string>; speakers:string[]; newCharacters:string[]; suspiciousGenericNames:string[]; similarNameConflicts:Array<{name:string;existing:string}>; identityLedger:LeleIdentityLedger }
export interface ParsedLeleResponse { script:string; identityLedger:LeleIdentityLedger; continuity:LeleContinuityResult }
type MultimodalApiError=Error&{status?:number;retryAfter?:number;code?:string;fatal?:boolean};

const INNER_VOICE_TERMS=/(?:内心独白|内心旁白|心里话|心声|心理活动|心想|内心)/;
const NARRATION_TERMS=/(?:旁白|解说|叙述|画外旁白|画外音)/;
const NON_SPEAKER_LABELS=new Set(["人物","来源","场景","地点","时间","字幕","音效","备注","镜头"]);
const UNSTABLE_GENERIC_NAME=/^(?:女主|男主|女主人公|男主人公|年轻女子|年轻男子|年轻女人|年轻男人|女子|男子|女人|男人|保姆|总裁|四公子|奶奶|老夫人)$/;
const DIALOGUE_LINE=/^(\s*)([^△【#=\n：:]{1,30}?)(?:\s*(\((?:V\.O\.|O\.S\.)\)))?\s*[：:]\s*(.*)$/;
const IDENTITY_START="<<<DRAMAFLOW_CHARACTER_IDENTITY>>>";
const IDENTITY_END="<<<END_DRAMAFLOW_CHARACTER_IDENTITY>>>";
const IDENTITY_DECISIONS=new Set<LeleIdentityDecision>(["locked","new_named","new_unnamed","alias","uncertain"]);
const IDENTITY_EVIDENCE_KINDS=new Set<LeleIdentityEvidenceKind>(["spoken_name","onscreen_name","same_scene_address","adjacent_action_continuity","visual_continuity","visible_role","voice_source"]);

function writeAtomic(path:string,content:string) { mkdirSync(dirname(path),{recursive:true}); const temp=`${path}.tmp-${randomUUID()}`; writeFileSync(temp,content); renameSync(temp,path); }
function sha256(path:string) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function normalizeDeliveryMarks(text:string) {
  return text
    .replace(/[（(]\s*V\s*[.·]?\s*O\s*[.]?\s*[）)]/gi,"(V.O.)")
    .replace(/[（(]\s*O\s*[.·]?\s*S\s*[.]?\s*[）)]/gi,"(O.S.)");
}
function cleanSpeaker(value:string) { return value.trim().replace(/\s+/g,""); }
function dialogueParts(line:string) {
  const match=DIALOGUE_LINE.exec(line); if(!match)return null;
  const speaker=cleanSpeaker(match[2]); if(!speaker||NON_SPEAKER_LABELS.has(speaker)||/^\d+(?:-\d+)?$/.test(speaker))return null;
  return {indent:match[1],speaker,delivery:match[3]??"",content:match[4]};
}
function levenshtein(a:string,b:string) {
  const previous=Array.from({length:b.length+1},(_,index)=>index);
  for(let i=1;i<=a.length;i++){let diagonal=previous[0];previous[0]=i;for(let j=1;j<=b.length;j++){const saved=previous[j];previous[j]=Math.min(previous[j]+1,previous[j-1]+1,diagonal+(a[i-1]===b[j-1]?0:1));diagonal=saved;}}
  return previous[b.length];
}
function sampleDialogue(text:string,name:string) {
  for(const line of text.split(/\r?\n/)){const parts=dialogueParts(line);if(parts?.speaker===name){const sample=parts.content.replace(/^\s*[（(][^）)]{1,30}[）)]\s*/,"").trim();if(sample)return sample.slice(0,48);}}
  return "";
}

export function createLeleCharacterRegistry():LeleCharacterRegistry { return {characters:[]}; }
export function normalizeLeleScriptConventions(text:string) {
  let clean=normalizeDeliveryMarks(text.trim()).replace(/^```(?:markdown|text)?\s*\n?/i,"").replace(/\n?```$/i,"").trim();
  clean=clean.split(/\r?\n/).map(line=>{
    const parts=dialogueParts(line); if(!parts)return line;
    let delivery=parts.delivery; let content=parts.content;
    const annotation=/^\s*[（(]([^）)]{1,40})[）)]\s*/.exec(content);
    if(annotation){
      const label=annotation[1]; const inner=INNER_VOICE_TERMS.test(label); const narration=NARRATION_TERMS.test(label);
      if(inner||narration){
        delivery=inner?"(O.S.)":"(V.O.)";
        const remaining=label.split(/[\/、，,]/).map(item=>item.trim()).filter(item=>item&&!INNER_VOICE_TERMS.test(item)&&!NARRATION_TERMS.test(item));
        content=`${remaining.length?`(${remaining.join("/")}) `:""}${content.slice(annotation[0].length)}`;
      }
    }
    return `${parts.indent}${parts.speaker}${delivery}：${content.trimStart()}`;
  }).join("\n");
  return clean.trim();
}

function validateIdentityLedger(value:unknown,speakers:string[],registry:LeleCharacterRegistry,episode:number,part?:{startSeconds:number;endSeconds:number}):LeleIdentityLedger {
  if(!value||typeof value!=="object")throw new Error("缺少角色身份证据对象");
  const ledger=value as LeleIdentityLedger; if(ledger.schema!=="dramaflow-character-identity/v1"||ledger.episode!==episode||!Array.isArray(ledger.claims)||!Array.isArray(ledger.unresolved))throw new Error("角色身份证据块结构无效");
  const existing=new Set(registry.characters.map(item=>item.name)); const claims=new Map<string,LeleIdentityClaim>();
  for(const raw of ledger.claims){
    if(!raw||typeof raw!=="object")throw new Error("角色身份证据条目无效"); const claim=raw as LeleIdentityClaim;
    claim.scriptName=cleanSpeaker(String(claim.scriptName??"")); claim.canonicalName=claim.canonicalName==null?null:cleanSpeaker(String(claim.canonicalName));
    if(!claim.scriptName||claims.has(claim.scriptName)||!IDENTITY_DECISIONS.has(claim.decision)||!Number.isFinite(claim.confidence)||claim.confidence<0||claim.confidence>1||!Array.isArray(claim.evidence))throw new Error(`角色“${claim.scriptName||"未知"}”的证据条目无效`);
    for(const evidence of claim.evidence){if(!evidence||!IDENTITY_EVIDENCE_KINDS.has(evidence.kind)||!Number.isFinite(evidence.timeSeconds)||typeof evidence.detail!=="string"||!evidence.detail.trim())throw new Error(`角色“${claim.scriptName}”含无效证据行`);if(part&&(evidence.timeSeconds<part.startSeconds-.5||evidence.timeSeconds>part.endSeconds+.5))throw new Error(`角色“${claim.scriptName}”的证据秒点越出当前视频段`);}
    const direct=claim.evidence.some(item=>item.kind==="spoken_name"||item.kind==="onscreen_name"); const continuity=claim.evidence.some(item=>["same_scene_address","adjacent_action_continuity","visual_continuity"].includes(item.kind)); const kinds=new Set(claim.evidence.map(item=>item.kind));
    if(claim.decision==="locked"&&(!existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName))throw new Error(`角色“${claim.scriptName}”不能无证据声明为已锁定角色`);
    if(claim.decision==="new_named"&&(existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName||!direct))throw new Error(`新姓名“${claim.scriptName}”缺少对白点名或画面姓名证据`);
    if(claim.decision==="new_unnamed"&&(existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName||!claim.evidence.length||UNSTABLE_GENERIC_NAME.test(claim.scriptName)))throw new Error(`未命名角色“${claim.scriptName}”必须使用稳定、非泛称的角色标签并提供证据`);
    if(claim.decision==="alias"&&(!claim.canonicalName||!existing.has(claim.canonicalName)||claim.canonicalName===claim.scriptName||claim.evidence.length<2||kinds.size<2||!direct||!continuity))throw new Error(`“${claim.scriptName}→${claim.canonicalName??"未知"}”缺少两条独立身份归并证据`);
    if(claim.decision==="uncertain"&&(!/^(?:待核角色|未命名.{0,8}角色)\d{2,}$/.test(claim.scriptName)||claim.canonicalName!==null))throw new Error(`身份不确定时必须使用带编号的待核角色名，不能猜名`);
    claims.set(claim.scriptName,claim);
  }
  const missing=speakers.filter(name=>!claims.has(name)); if(missing.length)throw new Error(`角色身份证据缺少说话人：${missing.join("、")}`);
  const extras=[...claims.keys()].filter(name=>!speakers.includes(name)); if(extras.length)throw new Error(`角色身份证据包含剧本中不存在的说话人：${extras.join("、")}`);
  return ledger;
}

export function reconcileLeleCharacterContinuity(text:string,registry:LeleCharacterRegistry,episode:number,identityLedger?:LeleIdentityLedger):LeleContinuityResult {
  let normalized=normalizeLeleScriptConventions(text); const initialSpeakers=[...new Set(normalized.split(/\r?\n/).map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)).map(item=>item.speaker))];
  const existing=new Set(registry.characters.map(item=>item.name)); const replacements:Record<string,string>={}; const ledger=identityLedger??{schema:"dramaflow-character-identity/v1" as const,episode,claims:initialSpeakers.map(scriptName=>({scriptName,decision:existing.has(scriptName)?"locked" as const:"new_unnamed" as const,canonicalName:scriptName,confidence:0,evidence:[]})),unresolved:["未提供可审计的角色身份证据"]};
  for(const claim of ledger.claims)if(claim.decision==="alias"&&claim.canonicalName)replacements[claim.scriptName]=claim.canonicalName;
  if(Object.keys(replacements).length){
    normalized=normalized.split(/\r?\n/).map(line=>{
      let updated=line; for(const [alias,canonical] of Object.entries(replacements))updated=updated.split(alias).join(canonical); return updated;
    }).join("\n");
  }
  const speakers=[...new Set(normalized.split(/\r?\n/).map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)).map(item=>item.speaker))];
  const newCharacters=speakers.filter(name=>!existing.has(name));
  const hasEarlierCharacters=registry.characters.some(item=>item.firstSeenEpisode<episode);
  const suspiciousGenericNames=hasEarlierCharacters?newCharacters.filter(name=>UNSTABLE_GENERIC_NAME.test(name)):[];
  const similarNameConflicts:Array<{name:string;existing:string}>=[];
  for(const name of newCharacters){if(name.length<2||name.length>4||UNSTABLE_GENERIC_NAME.test(name))continue;for(const item of registry.characters)if(item.name.length===name.length&&item.name[0]===name[0]&&levenshtein(item.name,name)===1)similarNameConflicts.push({name,existing:item.name});}
  return {text:normalized,replacements,speakers,newCharacters,suspiciousGenericNames,similarNameConflicts,identityLedger:ledger};
}

export function registerLeleCharacters(registry:LeleCharacterRegistry,result:LeleContinuityResult,episode:number) {
  const existing=new Set(registry.characters.map(item=>item.name));
  for(const name of result.speakers)if(!existing.has(name)){const claim=result.identityLedger.claims.find(item=>(item.canonicalName??item.scriptName)===name);registry.characters.push({name,firstSeenEpisode:episode,sampleLine:sampleDialogue(result.text,name),evidence:(claim?.evidence??[]).map(item=>({...item,episode}))});existing.add(name);}
  return registry;
}

export function parseLeleMultimodalResponse(raw:string,registry:LeleCharacterRegistry,episode:number,part?:{startSeconds:number;endSeconds:number}):ParsedLeleResponse {
  const start=raw.lastIndexOf(IDENTITY_START); const end=raw.lastIndexOf(IDENTITY_END); if(start<0||end<=start)throw new Error("全模态结果缺少角色身份证据块");
  const script=validateLeleScript(raw.slice(0,start).trim()); let parsed:unknown; try{parsed=JSON.parse(raw.slice(start+IDENTITY_START.length,end).trim());}catch{throw new Error("角色身份证据块不是有效 JSON");}
  const speakers=[...new Set(script.split(/\r?\n/).map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)).map(item=>item.speaker))];
  const identityLedger=validateIdentityLedger(parsed,speakers,registry,episode,part); const continuity=reconcileLeleCharacterContinuity(script,registry,episode,identityLedger);
  return {script:continuity.text,identityLedger,continuity};
}

export function buildLeleContinuityRepairPrompt(basePrompt:string,draft:string,issues:string[]) {
  return `${basePrompt}\n\n# 【角色身份与证据返修】\n上一版结果未通过证据门控：${issues.join("、")}。请重新观看当前视频并完整输出“剧本正文 + 角色身份证据块”。同姓、近形字、同音字、职业相同、服装相似都不是身份同一证据，不得据此合并。只有证据块满足系统给出的双证据门槛时才能使用 alias；证据不足就保留为不同角色，或使用带编号的待核角色名，绝不猜测。\n\n上一版草稿仅用于发现问题，不可照抄其中无证据的人名或身份判断：\n---\n${draft.trim()}\n---`;
}
export function validateLeleBaseUrl(value:string) {
  const normalized=value.trim().replace(/\/+$/,""); if(!normalized)throw new Error("请填写全模态模型的 OpenAI 兼容 API 基础地址");
  let url:URL; try { url=new URL(normalized); } catch { throw new Error("请求地址格式无效"); }
  if(url.protocol!=="https:")throw new Error("全模态 API 地址必须使用 HTTPS");
  if(url.username||url.password||url.search||url.hash)throw new Error("API 基础地址不能包含账号、密码、查询参数或锚点");
  if(url.pathname.replace(/\/+$/,"").endsWith("/chat/completions"))throw new Error("请填写 API 基础地址，不要包含 /chat/completions");
  return normalized;
}
export function readLeleApiKey() { try { return execFileSync("/usr/bin/security",["find-generic-password","-a",KEYCHAIN_ACCOUNT,"-s",KEYCHAIN_SERVICE,"-w"],{encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim(); } catch { return ""; } }
export function saveLeleApiKey(value:string) { execFileSync("/usr/bin/security",["add-generic-password","-a",KEYCHAIN_ACCOUNT,"-s",KEYCHAIN_SERVICE,"-w",value,"-U"],{stdio:"ignore"}); }
export function upgradeLelePromptRules(value:string) {
  return value
    .replace("画外音（人在现场但镜头未拍到嘴动）标注为 (O.S.)。","旁白、叙述性解说标注为 (V.O.)。")
    .replace("内心独白（心理声音/后期配音）标注为 (V.O.)。","角色心里话、内心独白标注为 (O.S.)。")
    .replace("示例：赵洛(V.O.)：命比面子重要。","示例：旁白(V.O.)：暴雨下了一整夜。赵洛(O.S.)：命比面子重要。");
}
export function getLeleSettings(database:DramaDatabase):LeleSettings { const baseUrl=database.setting("leleBailianBaseUrl",""); const model=database.setting("leleBailianModel",LELE_DEFAULT_MODEL); const prompt=upgradeLelePromptRules(database.setting("leleVideoScriptPrompt",LELE_DEFAULT_PROMPT)); const retryCount=database.setting("leleRetryCount",3); return {baseUrl,model,prompt,retryCount,configured:Boolean(baseUrl&&readLeleApiKey())}; }
export function updateLeleSettings(database:DramaDatabase,values:{baseUrl:string;model?:string;prompt?:string;retryCount?:number;apiKey?:string}) { const baseUrl=validateLeleBaseUrl(values.baseUrl); database.setSetting("leleBailianBaseUrl",baseUrl); database.setSetting("leleBailianModel",values.model?.trim()||LELE_DEFAULT_MODEL); database.setSetting("leleVideoScriptPrompt",upgradeLelePromptRules(values.prompt?.trim()||LELE_DEFAULT_PROMPT)); database.setSetting("leleRetryCount",Math.max(1,Math.min(5,values.retryCount??3))); if(values.apiKey?.trim())saveLeleApiKey(values.apiKey.trim()); return getLeleSettings(database); }
export function leleInstallStatus():LeleInstallStatus { let manifest:Record<string,unknown>={}; try { manifest=JSON.parse(readFileSync(INSTALL_MANIFEST,"utf8")); } catch {} const original=join(INSTALL_ROOT,"original-windows-package/乐乐视频批量转剧本.exe"); return {installed:existsSync(original)&&existsSync(INSTALL_MANIFEST),installRoot:INSTALL_ROOT,sourceDir:String(manifest.sourceDir??DEFAULT_SOURCE_DIR),originalExeSha256:existsSync(original)?sha256(original):null,originalVersion:String(manifest.originalVersion??"1.0.0"),nativeBridgeVersion:LELE_BRIDGE_VERSION,continuityContractVersion:LELE_CONTINUITY_CONTRACT_VERSION,attribution:{product:"乐乐视频批量转剧本",organization:"rpalele",contact:"微信 rpalele"}}; }
export function installLelePackage(sourceDir=DEFAULT_SOURCE_DIR) {
  const source=resolve(sourceDir); const exe=join(source,"乐乐视频批量转剧本.exe"); const internal=join(source,"_internal");
  if(!existsSync(exe)||!existsSync(internal))throw new Error("未找到完整的乐乐文件夹（缺少 EXE 或 _internal）");
  mkdirSync(INSTALL_ROOT,{recursive:true}); const target=join(INSTALL_ROOT,"original-windows-package"); const temp=join(INSTALL_ROOT,`.install-${randomUUID()}`); const backup=join(INSTALL_ROOT,`.backup-${Date.now()}`);
  try { cpSync(source,temp,{recursive:true,errorOnExist:true}); if(existsSync(target))renameSync(target,backup); renameSync(temp,target); writeAtomic(INSTALL_MANIFEST,JSON.stringify({schema:"dramaflow-lele-install/v1",sourceDir:source,installedAt:new Date().toISOString(),originalVersion:"1.0.0",originalExeSha256:sha256(join(target,basename(exe))),nativeBridgeVersion:LELE_BRIDGE_VERSION,platform:"darwin",note:"原 Windows 发布包作为审计副本；实际执行使用片场引擎 macOS 原生桥接。"},null,2)); } catch(error) { if(existsSync(temp))rmSync(temp,{recursive:true,force:true}); throw error; }
  return leleInstallStatus();
}

function mime(path:string) { const ext=extname(path).toLowerCase(); return ext===".mov"?"video/quicktime":ext===".webm"?"video/webm":"video/mp4"; }
async function streamResponseText(response:Response,signal?:AbortSignal) {
  if(!response.ok) { const detail=(await response.text()).slice(0,1000); let code=""; let providerMessage=""; try{const parsed=JSON.parse(detail);code=String(parsed.error?.code??parsed.code??"");providerMessage=String(parsed.error?.message??parsed.message??"");}catch{} const fatal=response.status===401||response.status===403||["Arrearage","AccessDenied.Unpurchased","InvalidApiKey","invalid_api_key"].includes(code); const readable=code==="Arrearage"?"模型账户欠费或余额状态异常":code==="AccessDenied.Unpurchased"?"当前账号未开通该模型":response.status===401?"API Key 无效或已失效":providerMessage; const error=new Error(`全模态模型接口失败 HTTP ${response.status}${readable?`：${readable}`:detail?`：${detail}`:""}`) as MultimodalApiError; error.status=response.status; error.code=code; error.fatal=fatal; error.retryAfter=Math.min(3600,Math.max(1,Number(response.headers.get("retry-after"))||0)); throw error; }
  if(!response.body)throw new Error("乐乐接口返回空响应"); const reader=response.body.getReader(); const decoder=new TextDecoder(); let buffer=""; const parts:string[]=[];
  while(true) { if(signal?.aborted)throw new Error("用户停止"); const {done,value}=await reader.read(); buffer+=decoder.decode(value??new Uint8Array(),{stream:!done}); const lines=buffer.split(/\r?\n/); buffer=lines.pop()??""; for(const raw of lines){const line=raw.trim();if(!line.startsWith("data:"))continue;const payload=line.slice(5).trim();if(!payload||payload==="[DONE]")continue;try{const data=JSON.parse(payload);if(data.error)throw new Error(data.error.message??"接口流式响应错误");const content=data.choices?.[0]?.delta?.content??data.choices?.[0]?.message?.content;if(typeof content==="string")parts.push(content);else if(Array.isArray(content))for(const item of content)if(typeof item?.text==="string")parts.push(item.text);}catch(error){if(error instanceof SyntaxError)continue;throw error;}} if(done)break; }
  const text=parts.join("").trim(); if(!text)throw new Error("接口返回空剧本文本"); return text;
}
export function isFatalMultimodalError(error:unknown) { return Boolean((error as MultimodalApiError|undefined)?.fatal); }
export function multimodalProviderMaxTokens(error:unknown) { const range=/max_tokens[^\[]*\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(error instanceof Error?error.message:String(error)); return range?Number(range[1]):null; }
async function postBailian(settings:LeleSettings,content:unknown[],signal?:AbortSignal,maxTokens=32000) { const apiKey=readLeleApiKey(); if(!apiKey)throw new Error("尚未在 Mac 钥匙串配置全模态模型 API Key"); const baseUrl=validateLeleBaseUrl(settings.baseUrl); const requestSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(900_000)]):AbortSignal.timeout(900_000); const response=await fetch(`${baseUrl}/chat/completions`,{method:"POST",headers:{Authorization:`Bearer ${apiKey}`,"Content-Type":"application/json"},body:JSON.stringify({model:settings.model,messages:[{role:"user",content}],max_tokens:maxTokens,modalities:["text"],stream:true,stream_options:{include_usage:true},enable_thinking:false}),signal:requestSignal}); return streamResponseText(response,requestSignal); }
export async function testLeleConnection(settings:LeleSettings) { const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),30_000); try { const text=await postBailian(settings,[{type:"text",text:"你好"}],controller.signal,2048); return {ok:true,message:`连接成功：${text.replace(/\s+/g," ").slice(0,80)}`}; } finally { clearTimeout(timer); } }
export async function testLeleVideoConnection(settings:LeleSettings,videoPath:string) { const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),60_000); try { const encoded=readFileSync(videoPath).toString("base64"); const text=await postBailian(settings,[{type:"video_url",video_url:{url:`data:${mime(videoPath)};base64,${encoded}`,fps:1}},{type:"text",text:"这是全模态接口视频探活。只回答：视频连接正常"}],controller.signal,64); return {ok:true,message:`视频连接成功：${text.replace(/\s+/g," ").slice(0,80)}`}; } finally { clearTimeout(timer); } }
export async function requestLeleScript(settings:LeleSettings,videoPath:string,prompt:string,signal:AbortSignal|undefined,log:(message:string)=>void) {
  const encoded=readFileSync(videoPath).toString("base64"); let last:unknown; let maxTokens=32000;
  for(let attempt=1;attempt<=settings.retryCount;attempt++) { if(signal?.aborted)throw new Error("用户停止"); try { log(`全模态接口第 ${attempt}/${settings.retryCount} 次：上传 ${basename(videoPath)}（最大输出 ${maxTokens} tokens）`); return await postBailian(settings,[{type:"video_url",video_url:{url:`data:${mime(videoPath)};base64,${encoded}`,fps:1}},{type:"text",text:prompt}],signal,maxTokens); } catch(error) { last=error; const status=(error as {status?:number}).status; const providerMaximum=multimodalProviderMaxTokens(error)??0; if(status===400&&providerMaximum>0&&providerMaximum<maxTokens){maxTokens=providerMaximum;log(`模型最大输出为 ${providerMaximum} tokens，已自动降档后重发`);attempt--;continue;} if(![429,500,502,503,504].includes(status??0)||attempt===settings.retryCount)throw error; const wait=Math.max((error as {retryAfter?:number}).retryAfter??0,attempt*5); log(`接口暂时失败，${wait}秒后重试`); await new Promise<void>((resolvePromise,reject)=>{const timer=setTimeout(resolvePromise,wait*1000);signal?.addEventListener("abort",()=>{clearTimeout(timer);reject(new Error("用户停止"));},{once:true});}); } }
  throw last instanceof Error?last:new Error("乐乐接口请求失败");
}
export function buildLelePrompt(settings:LeleSettings,videoPath:string,episode:number,part?:{index:number;count:number;startSeconds:number;endSeconds:number},registry:LeleCharacterRegistry=createLeleCharacterRegistry()) {
  let prompt=settings.prompt.replaceAll("{video_name}",basename(videoPath)).replaceAll("{relative_path}",basename(videoPath));
  const selected=registry.characters.length<=80?registry.characters:[...registry.characters.slice(0,60),...registry.characters.slice(-20)];
  const roster=selected.length?selected.map(item=>`- ${item.name}（第 ${item.firstSeenEpisode} 集首次；台词样例：${item.sampleLine||"暂无"}；既有证据：${item.evidence.slice(0,2).map(e=>`EP${e.episode}@${e.timeSeconds.toFixed(1)}s ${e.kind}`).join(" + ")||"待补"}）`).join("\n"):"- 暂无；本集必须从视频证据建立角色记录";
  prompt+=`\n\n# 【跨集角色身份证据门控｜系统最高优先级】\n这是连续剧解析，不是单集孤立任务。已登记角色名只能作为核对候选，不能作为强行套名依据。\n- 同姓、同辈分、近形字、同音字、职业相同、服装或长相相似，全部不算身份同一证据。家族中可能存在多个相近姓名，严禁仅凭名字相似合并。\n- alias（当前称呼归并到旧角色）属于推断，必须同时具备至少两种独立证据：一条 spoken_name/onscreen_name 明确点名证据，加一条 same_scene_address/adjacent_action_continuity/visual_continuity 身份承接证据。两条证据必须回指当前视频的真实秒点。\n- 当前视频若明确点出一个与旧角色近似但不同的新姓名，使用 new_named，保留为不同角色，不得自动改成旧名。\n- 无法确认姓名时使用“待核角色01”或“未命名女角色01”这类稳定编号，并列入 unresolved；禁止猜姓名。\n\n已登记角色候选（只能在证据成立时复用）：\n${roster}\n\n# 【VO/OS 唯一定义｜系统硬约束】\n- 旁白、叙述性解说：角色或“旁白”(V.O.)。\n- 角色心里话、内心独白：角色(O.S.)。\n- V.O. 只能是旁白，O.S. 只能是角色心里话；不得沿用任何相反定义，也不得写成“角色：(内心独白)”或“角色：(旁白)”。\n\n# 【强制机器可校验输出】\n先输出完整剧本正文；正文后必须原样追加以下标记包围的纯 JSON。claims 必须一一覆盖正文中的每个说话人，不能多也不能少。decision 只能是 locked/new_named/new_unnamed/alias/uncertain；evidence.kind 只能是 spoken_name/onscreen_name/same_scene_address/adjacent_action_continuity/visual_continuity/visible_role/voice_source。timeSeconds 使用原始整集视频秒点。name_similarity 或 family_relation 不允许作为证据类型。\n${IDENTITY_START}\n{"schema":"dramaflow-character-identity/v1","episode":${episode},"claims":[{"scriptName":"角色名","decision":"new_named","canonicalName":"角色名","confidence":0.95,"evidence":[{"kind":"spoken_name","timeSeconds":12.3,"detail":"另一角色明确喊出该姓名"}]}],"unresolved":[]}\n${IDENTITY_END}`;
  prompt+=`\n\n当前是第 ${episode} 集。`; if(part&&part.count>1)prompt+=` 这是本集第 ${part.index}/${part.count} 个连续视频段（${part.startSeconds.toFixed(1)}—${part.endSeconds.toFixed(1)}秒）；只还原该段可观察内容，不重复上一段，场号保持可继续合并。`; return prompt;
}
export function validateLeleScript(text:string) { const clean=normalizeLeleScriptConventions(text); if(clean.length<80)throw new Error("乐乐剧本文本过短"); if(!clean.includes("△"))throw new Error("乐乐剧本缺少动作行"); if(!/(?:^|\n)[^\n：]{1,30}(?:\(O\.S\.\)|\(V\.O\.\))?：\s*\S+/m.test(clean))throw new Error("乐乐剧本缺少对白行"); if(/：\s*[（(][^）)]*(?:内心独白|心里话|心声|旁白|解说)[^）)]*[）)]/m.test(clean))throw new Error("VO/OS 标记未规范：旁白必须使用 V.O.，角色心里话必须使用 O.S."); return clean; }
export async function videoDuration(ffprobe:string,path:string) { const {stdout}=await execFileAsync(ffprobe,["-v","error","-show_entries","format=duration","-of","default=nw=1:nk=1",path]); const value=Number(stdout.trim()); if(!Number.isFinite(value)||value<=0)throw new Error("无法读取视频时长"); return value; }
function bitrateSettings(duration:number,limitMb:number,safety:number) { const total=Math.max(72,Math.floor(limitMb*8192*safety/Math.max(1,duration))); const audio=total>=520?72:total>=300?48:total>=170?40:24; const video=Math.max(32,total-audio); const scale=total>=700?"854:480":total>=220?"640:360":"426:240"; return {audio,video,scale}; }
export async function prepareLeleParts(values:{inputPath:string;duration:number;ffmpeg:string;limitMb?:number;maxDurationSeconds?:number;run:(command:string,args:string[],timeoutMs?:number)=>Promise<void>;log:(message:string)=>void}):Promise<LeleVideoPart[]> { const limit=values.limitMb??6; const maxDuration=values.maxDurationSeconds??300; const sizeMb=statSync(values.inputPath).size/1048576; if(sizeMb<=limit&&values.duration<=maxDuration)return [{path:values.inputPath,temporary:false,index:1,count:1,startSeconds:0,endSeconds:values.duration}]; const count=Math.max(1,Math.ceil(values.duration/maxDuration)); const root=join(tmpdir(),"dramaflow-lele"); mkdirSync(root,{recursive:true}); const parts:LeleVideoPart[]=[];
  for(let index=0;index<count;index++){const start=index*maxDuration;const length=Math.min(maxDuration,values.duration-start);let output="";let ok=false;for(const safety of [.88,.72]){output=join(root,`lele-${randomUUID()}.mp4`);const settings=bitrateSettings(length,limit,safety);const inputArgs=index>0||count>1?["-ss",start.toFixed(3),"-i",values.inputPath,"-t",length.toFixed(3)]:["-i",values.inputPath];values.log(`压缩第 ${index+1}/${count} 段到 ${limit}MB 以内`);await values.run(values.ffmpeg,["-y",...inputArgs,"-map","0:v:0","-map","0:a?","-vf",`scale=${settings.scale}:force_original_aspect_ratio=decrease,pad=${settings.scale}:(ow-iw)/2:(oh-ih)/2`,"-r","15","-c:v","libx264","-preset","ultrafast","-threads","1","-b:v",`${settings.video}k`,"-maxrate",`${Math.floor(settings.video*1.12)}k`,"-bufsize",`${settings.video*2}k`,"-pix_fmt","yuv420p","-c:a","aac","-b:a",`${settings.audio}k`,"-ac","1","-ar","24000","-movflags","+faststart",output],300_000);if(statSync(output).size<=limit*1048576){ok=true;break;}unlinkSync(output);}if(!ok)throw new Error(`视频第 ${index+1}/${count} 段压缩后仍超过 ${limit}MB`);parts.push({path:output,temporary:true,index:index+1,count,startSeconds:start,endSeconds:start+length});}return parts; }
export function cleanupLeleParts(parts:LeleVideoPart[]) { for(const part of parts)if(part.temporary)try{unlinkSync(part.path);}catch{} }
export function writeLeleScript(path:string,text:string) { writeAtomic(path,`${text.trim()}\n`); }
export function mergeLeleScripts(items:Array<{sourceVideo:string;scriptPath:string}>,outputPath:string) { const chunks=items.map(item=>`================================================================\n来源：${basename(item.sourceVideo)}\n================================================================\n\n${readFileSync(item.scriptPath,"utf8").trim()}\n`); writeAtomic(outputPath,chunks.join("\n")); return outputPath; }
