import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, relative } from "node:path";
import { promisify } from "node:util";
import type { DramaDatabase } from "./database.js";
import { prepareOriginalVideoParts } from "./series-original-media.js";
import { requestWithOriginalRetries } from "./series-original-request.js";
import { ORIGINAL_VIDEO_PROMPT } from "./series-original-prompt.js";
import { originalBailianPayload, readOriginalResponse, type OriginalRequestObserver } from "./series-original-protocol.js";

const execFileAsync=promisify(execFile);
const KEYCHAIN_SERVICE="com.dramaflow.lele-video-script.bailian";
const KEYCHAIN_ACCOUNT="bailian-default";
const INSTALL_ROOT=join(homedir(),"Library/Application Support/DramaFlow/tools/lele-video-script");
const DEFAULT_SOURCE_DIR=join(homedir(),"Downloads/乐乐视频批量转剧本");
const INSTALL_MANIFEST=join(INSTALL_ROOT,"install-manifest.json");
export const LELE_BRIDGE_VERSION="1.0.0-dramaflow.11-original-fidelity";
export const LELE_CONTINUITY_CONTRACT_VERSION="3.5.2-action-dialogue-recovery";
export const LELE_DEFAULT_MODEL="qwen3.5-omni-flash";
export const LELE_DEFAULT_BASE_URL="https://dashscope.aliyuncs.com/compatible-mode/v1";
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

export interface LeleSettings { baseUrl:string; model:string; prompt:string; retryCount:number; configured:boolean; promptProfile?:"original"|"custom"; customPrompt?:string; originalPrompt?:string }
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
const NON_SPEAKER_LABELS=new Set(["人物","来源","场景","场景题头","场次","地点","时间","字幕","音效","备注","镜头","动作","对白"]);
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

const SPEAKER_DESCRIPTOR=/(扎(?:着)?双(?:麻花辫|马尾)[^，。]{0,12}(?:女性|女子|少女|女孩)|蓝白?条纹[^，。]{0,12}(?:女性|女子)|女性医生|医生|黑色制服[^，。]{0,8}(?:女性|女子)|主管|管家|保镖|小助理|大小姐|四公子|小女孩|小男孩|女性应聘者|应聘者|跪坐女性|中年女性|中年男性|年轻女性|年轻男性|年轻女子|年轻男子|少女|女孩|男孩|母亲|父亲|妈妈|爸爸|姐姐|哥哥|妹妹|弟弟|奶奶|爷爷|老夫人|女性|男性|女子|男子|女人|男人)/;
const NON_DIALOGUE_CARD=/^(?:第\s*\d+\s*集|\d{2,4}\s*年(?:前|后)?|[一二三四五六七八九十百]+年前|翌日|次日|当天|现在|过去|未完待续)$/;
const PLACEHOLDER_SPEAKER=/^(?:待核角色|未命名.{0,8}角色)\d{2,}$/;
const CAMERA_LABEL=/^(?:画面|镜头|特写|俯拍|广角|远景|近景|全景|中景|低角度|高角度|侧拍|跟拍|航拍|字幕|音效|场景|环境|背景|左上角|右上角|下方)/;
function quotedSubtitle(line:string) { const match=/(?:字幕(?:浮现|继续|显示)?|字幕)\s*[：:]?\s*[“"「『]([^”"」』]+)[”"」』]/.exec(line); return match?.[1]?.trim()??""; }
function actionSpeech(line:string) { const match=/(?:口中呼喊|哭喊|喊道|喊着|说道|说着|(?:轻声|低声|小声)?说|回答|开口|轻声(?:呼唤|安慰)?|语气[^，。]{0,12}|声音[^，。]{0,12})[：:]?\s*[“"「『]([^”"」』]+)[”"」』]/.exec(line); return match?.[1]?.trim()??""; }
function genericSpeaker(value:string) { const plain=value.replace(/[（(][^）)]*[）)]/g,"").trim(); return PLACEHOLDER_SPEAKER.test(value)||UNSTABLE_GENERIC_NAME.test(plain)||SPEAKER_DESCRIPTOR.test(plain); }
function embeddedPlaceholder(value:string) { return /(?:待核角色|未命名.{0,8}角色)\d{2,}/.exec(value)?.[0]??""; }
function actionDialogueParts(line:string) {
  const match=/^△\s*([^：:]{1,30})[：:]\s*(\S.+)$/.exec(line.trim()); if(!match)return null;
  const label=match[1].trim();
  if(CAMERA_LABEL.test(label))return null;
  return {speaker:label,content:match[2]};
}
function cleanedActionPrefix(value:string) { return value.replace(/(?:画面|镜头)(?:切换|切至|拉近|推近|拉远|聚焦于|定格在)?[，,]?/g,"").replace(/[，,：:]?\s*$/g,"").trim(); }
export function stripLeleDuplicateSubtitleSummary(text:string) { const lines=text.split(/\r?\n/);const dialogueKeys=new Set(lines.map(line=>dialogueParts(line)?.content??"").map(content=>content.trim().replace(/^[“"「『]|[”"」』]$/g,"").replace(/[，。！？!?、\s]/g,"")).filter(Boolean));const output:string[]=[];let listMode=false;for(const line of lines){const trimmed=line.trim();if(trimmed==="【字幕】"){listMode=true;continue;}if(listMode){if(!trimmed)continue;const bullet=/^-\s*[“"「『]?(.+?)[”"」』]?\s*$/.exec(trimmed);if(bullet){const content=bullet[1].trim().replace(/[”"」』]$/,"");const key=content.replace(/[，。！？!?、\s]/g,"");if(NON_DIALOGUE_CARD.test(content)&&!dialogueKeys.has(key))output.push(`【字幕】${content}`);continue;}listMode=false;}output.push(line);}return output.join("\n").replace(/\n{3,}/g,"\n\n").trim(); }
export function recoverLeleSubtitleDialogue(text:string,placeholderStart=1) {
  const lines=normalizeLeleScriptConventions(text).split(/\r?\n/); const descriptors=new Map<string,string>(); const generatedPlaceholders=new Set<string>(); let nextPlaceholder=Math.max(1,Math.floor(placeholderStart)); let currentSpeaker=""; let lastSubtitle=""; let turnCounter=1; const output:string[]=[]; const recentDialogue=new Map<string,{index:number;priority:number;speaker:string}>();
  const placeholder=(descriptor:string)=>{const key=descriptor||`未知说话人${nextPlaceholder}`;let value=descriptors.get(key);if(!value){value=`待核角色${String(nextPlaceholder++).padStart(2,"0")}`;descriptors.set(key,value);generatedPlaceholders.add(value);}return value;};
  const newTurnSpeaker=()=>placeholder(`独立说话轮次${turnCounter++}`);
  const safeSpeaker=(speaker:string)=>{const embedded=embeddedPlaceholder(speaker);if(embedded){if(PLACEHOLDER_SPEAKER.test(embedded)){generatedPlaceholders.add(embedded);return embedded;}return placeholder(embedded);}return speaker==="旁白"||generatedPlaceholders.has(speaker)?speaker:genericSpeaker(speaker)?placeholder(speaker.replace(/[（(][^）)]*[）)]/g,"").trim()):speaker;};
  const pushDialogue=(speaker:string,content:string,delivery="",priority=2)=>{const clean=content.trim().replace(/^[“"「『](.*)[”"」』]$/,"$1");const key=clean.replace(/[，。！？!?、\s]/g,"");const previous=recentDialogue.get(key);if(key&&previous&&output.length-previous.index<=6){if(priority<=previous.priority)return;output[previous.index]="";}const normalized=safeSpeaker(speaker||currentSpeaker||placeholder(""));currentSpeaker=normalized;output.push(`${normalized}${delivery}：${clean}`);if(key)recentDialogue.set(key,{index:output.length-1,priority,speaker:normalized});};
  for(const original of lines){const trimmed=original.trim();const dialogue=dialogueParts(original);if(dialogue){if(CAMERA_LABEL.test(dialogue.speaker)){if(/^\s*[（(][^）)]{1,30}[）)]\s*\S/.test(dialogue.content))pushDialogue(newTurnSpeaker(),dialogue.content,"",2);else output.push(`△ ${dialogue.speaker}：${dialogue.content}`);currentSpeaker="";lastSubtitle="";continue;}const previous=[...output].reverse().find(line=>line.trim())??"";if(genericSpeaker(dialogue.speaker)&&/^[\p{Script=Han}]{2,4}$/u.test(dialogue.content.trim())&&/(?:左侧|右侧|名条|姓名|文字).*(?:出现|显示|浮现)?/.test(previous)){output.push(`【字幕】${dialogue.content.trim()}`);currentSpeaker="";lastSubtitle="";continue;}const generic=genericSpeaker(dialogue.speaker);pushDialogue(generic?(currentSpeaker||newTurnSpeaker()):dialogue.speaker,dialogue.content,dialogue.delivery,generic?1:2);lastSubtitle="";continue;}
    if(trimmed.startsWith("△")){
      const subtitle=quotedSubtitle(trimmed);if(subtitle){if(NON_DIALOGUE_CARD.test(subtitle)||/(?:左上角|右上角|标题|片名|时间字卡)/.test(trimmed)){output.push(`【字幕】${subtitle}`);lastSubtitle=subtitle;currentSpeaker="";continue;}const before=cleanedActionPrefix(trimmed.slice(1,trimmed.indexOf("字幕")));if(before&&!/^(?:出现|浮现|继续|显示|下方)$/.test(before))output.push(`△ ${before.replace(/[。！？!?]$/,"")}。`);if(subtitle!==lastSubtitle)pushDialogue(currentSpeaker,subtitle,"",1);lastSubtitle=subtitle;continue;}
      const spoken=actionSpeech(trimmed);if(spoken){currentSpeaker=newTurnSpeaker();const before=cleanedActionPrefix(trimmed.slice(1,trimmed.indexOf(spoken)).replace(/[“"「『][^”"」』]*$/,"").replace(/[：:]?\s*$/,"").trim());if(before)output.push(`△ ${before.replace(/[。！？!?]$/,"")}。`);pushDialogue(currentSpeaker,spoken,"",3);lastSubtitle="";continue;}
      const actionDialogue=actionDialogueParts(trimmed);if(actionDialogue){currentSpeaker=safeSpeaker(actionDialogue.speaker);pushDialogue(currentSpeaker,actionDialogue.content,"",3);lastSubtitle="";continue;}lastSubtitle="";}
    if(trimmed.startsWith("△"))currentSpeaker="";
    output.push(original);
  }
  return stripLeleDuplicateSubtitleSummary(normalizeLeleScriptConventions(output.join("\n").replace(/\n{3,}/g,"\n\n")));
}

export function createLeleCharacterRegistry():LeleCharacterRegistry { return {characters:[]}; }
export function normalizeLeleScriptConventions(text:string) {
  let clean=normalizeDeliveryMarks(text.trim()).replace(/^```(?:markdown|text)?\s*\n?/i,"").replace(/\n?```$/i,"").trim();
  clean=clean.split(/\r?\n/).map(line=>{
    const narratorOnly=/^\s*\(V\.O\.\)\s*[：:]\s*(.*)$/.exec(line); if(narratorOnly)return `旁白(V.O.)：${narratorOnly[1].trimStart()}`;
    const heading=/^\s*(?:场景题头|场次)\s*[：:]\s*(.+)$/.exec(line); if(heading)return heading[1].trim();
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
  const speakerSet=new Set(speakers); const ignored=ledger.claims.filter(claim=>claim&&typeof claim==="object"&&!speakerSet.has(cleanSpeaker(String(claim.scriptName??"")))).map(claim=>cleanSpeaker(String(claim.scriptName??""))).filter(Boolean); ledger.claims=ledger.claims.filter(claim=>claim&&typeof claim==="object"&&speakerSet.has(cleanSpeaker(String(claim.scriptName??"")))); if(ignored.length)ledger.unresolved.push(`证据审计额外观察到无台词角色，未纳入说话人账本：${ignored.join("、")}`);
  const existing=new Set(registry.characters.map(item=>item.name)); const claims=new Map<string,LeleIdentityClaim>();
  for(const raw of ledger.claims){
    if(!raw||typeof raw!=="object")throw new Error("角色身份证据条目无效"); const claim=raw as LeleIdentityClaim;
    claim.scriptName=cleanSpeaker(String(claim.scriptName??"")); claim.canonicalName=claim.canonicalName==null?null:cleanSpeaker(String(claim.canonicalName)); if((PLACEHOLDER_SPEAKER.test(claim.scriptName)||genericSpeaker(claim.scriptName))&&!["alias","uncertain"].includes(claim.decision)){ledger.unresolved.push(`“${claim.scriptName}”仍是待核编号或泛称，未作为正式角色写入跨集角色表`);claim.decision="uncertain";claim.canonicalName=null;}
    if(!claim.scriptName||claims.has(claim.scriptName)||!IDENTITY_DECISIONS.has(claim.decision)||!Number.isFinite(claim.confidence)||claim.confidence<0||claim.confidence>1||!Array.isArray(claim.evidence))throw new Error(`角色“${claim.scriptName||"未知"}”的证据条目无效`);
    for(const evidence of claim.evidence){if(!evidence||!IDENTITY_EVIDENCE_KINDS.has(evidence.kind)||!Number.isFinite(evidence.timeSeconds)||typeof evidence.detail!=="string"||!evidence.detail.trim())throw new Error(`角色“${claim.scriptName}”含无效证据行`);if(part&&(evidence.timeSeconds<part.startSeconds-.5||evidence.timeSeconds>part.endSeconds+.5))throw new Error(`角色“${claim.scriptName}”的证据秒点越出当前视频段`);}
    const direct=claim.evidence.some(item=>item.kind==="spoken_name"||item.kind==="onscreen_name"); const continuity=claim.evidence.some(item=>["same_scene_address","adjacent_action_continuity","visual_continuity"].includes(item.kind)); const kinds=new Set(claim.evidence.map(item=>item.kind));
    const strongAlias=Boolean(claim.canonicalName&&existing.has(claim.canonicalName)&&claim.canonicalName!==claim.scriptName&&claim.evidence.length>=2&&kinds.size>=2&&direct&&continuity);
    if(claim.decision==="alias"&&!strongAlias){const attempted=claim.canonicalName??"未知角色";ledger.unresolved.push(`未归并“${claim.scriptName}→${attempted}”：缺少点名证据与身份承接证据的双重闭环`);if(/^(?:待核角色|未命名.{0,8}角色)\d{2,}$/.test(claim.scriptName)){claim.decision="uncertain";claim.canonicalName=null;}else{claim.decision=direct?"new_named":"new_unnamed";claim.canonicalName=claim.scriptName;}}
    if(claim.decision==="locked"&&(!existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName)){ledger.unresolved.push(`未锁定“${claim.scriptName}”：它不是当前角色账本中的同名已登记角色`);if(PLACEHOLDER_SPEAKER.test(claim.scriptName)){claim.decision="uncertain";claim.canonicalName=null;}else{claim.decision=direct?"new_named":"new_unnamed";claim.canonicalName=claim.scriptName;}}
    if(claim.decision==="locked"&&(!existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName))throw new Error(`角色“${claim.scriptName}”不能无证据声明为已锁定角色`);
    if(claim.decision==="new_named"&&(existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName||!direct))throw new Error(`新姓名“${claim.scriptName}”缺少对白点名或画面姓名证据`);
    if(claim.decision==="new_unnamed"&&(existing.has(claim.scriptName)||claim.canonicalName!==claim.scriptName||!claim.evidence.length||UNSTABLE_GENERIC_NAME.test(claim.scriptName)))throw new Error(`未命名角色“${claim.scriptName}”必须使用稳定、非泛称的角色标签并提供证据`);
    if(claim.decision==="alias"&&!strongAlias)throw new Error(`“${claim.scriptName}→${claim.canonicalName??"未知"}”缺少两条独立身份归并证据`);
    if(claim.decision==="uncertain"&&claim.canonicalName!==null)throw new Error(`身份不确定时不能写入正式角色名映射`);
    claims.set(claim.scriptName,claim);
  }
  const missing=speakers.filter(name=>!claims.has(name)); for(const name of missing){const claim:LeleIdentityClaim={scriptName:name,decision:"uncertain",canonicalName:null,confidence:0,evidence:[]};ledger.claims.push(claim);claims.set(name,claim);ledger.unresolved.push(`“${name}”未获模型身份证据，保持待核且不与任何角色归并`);}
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
  const newCharacters=speakers.filter(name=>name!=="旁白"&&!existing.has(name));
  const hasEarlierCharacters=registry.characters.some(item=>item.firstSeenEpisode<episode);
  const suspiciousGenericNames=hasEarlierCharacters?newCharacters.filter(name=>UNSTABLE_GENERIC_NAME.test(name)):[];
  const similarNameConflicts:Array<{name:string;existing:string}>=[];
  for(const name of newCharacters){if(name.length<2||name.length>4||UNSTABLE_GENERIC_NAME.test(name))continue;for(const item of registry.characters)if(item.name.length===name.length&&item.name[0]===name[0]&&levenshtein(item.name,name)===1)similarNameConflicts.push({name,existing:item.name});}
  return {text:normalized,replacements,speakers,newCharacters,suspiciousGenericNames,similarNameConflicts,identityLedger:ledger};
}

export function registerLeleCharacters(registry:LeleCharacterRegistry,result:LeleContinuityResult,episode:number) {
  const existing=new Set(registry.characters.map(item=>item.name));
  for(const name of result.speakers)if(name!=="旁白"&&!existing.has(name)){const claim=result.identityLedger.claims.find(item=>(item.canonicalName??item.scriptName)===name);if(claim?.decision==="uncertain")continue;registry.characters.push({name,firstSeenEpisode:episode,sampleLine:sampleDialogue(result.text,name),evidence:(claim?.evidence??[]).map(item=>({...item,episode}))});existing.add(name);}
  return registry;
}

export function parseLeleMultimodalResponse(raw:string,registry:LeleCharacterRegistry,episode:number,part?:{startSeconds:number;endSeconds:number}):ParsedLeleResponse {
  const start=raw.lastIndexOf(IDENTITY_START); const end=raw.lastIndexOf(IDENTITY_END); if(start<0||end<=start)throw new Error("全模态结果缺少角色身份证据块");
  const script=validateLeleScript(raw.slice(0,start).trim()); let parsed:unknown; try{parsed=JSON.parse(raw.slice(start+IDENTITY_START.length,end).trim());}catch{throw new Error("角色身份证据块不是有效 JSON");}
  const speakers=[...new Set(script.split(/\r?\n/).map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)&&item!.speaker!=="旁白").map(item=>item.speaker))];
  const identityLedger=validateIdentityLedger(parsed,speakers,registry,episode,part); const continuity=reconcileLeleCharacterContinuity(script,registry,episode,identityLedger);
  return {script:continuity.text,identityLedger,continuity};
}

export function parseLeleIdentityAuditResponse(raw:string,scriptText:string,registry:LeleCharacterRegistry,episode:number,part?:{startSeconds:number;endSeconds:number}):ParsedLeleResponse {
  const script=validateLeleScript(scriptText); let clean=raw.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/i,""); const first=clean.indexOf("{"); const last=clean.lastIndexOf("}"); if(first<0||last<=first)throw new Error("角色身份审计没有返回 JSON"); clean=clean.slice(first,last+1);
  let parsed:unknown; try{parsed=JSON.parse(clean);}catch{throw new Error("角色身份审计返回的 JSON 无法解析");}
  if(part&&part.startSeconds>0&&parsed&&typeof parsed==="object"&&Array.isArray((parsed as LeleIdentityLedger).claims)){
    const ledger=parsed as LeleIdentityLedger; const evidence=ledger.claims.flatMap(claim=>Array.isArray(claim.evidence)?claim.evidence:[]); const localDuration=part.endSeconds-part.startSeconds;
    if(evidence.length&&evidence.every(item=>Number.isFinite(item.timeSeconds)&&item.timeSeconds>=-.5&&item.timeSeconds<=localDuration+.5)&&evidence.some(item=>item.timeSeconds<part.startSeconds-.5))for(const item of evidence)item.timeSeconds+=part.startSeconds;
  }
  const speakers=[...new Set(script.split(/\r?\n/).map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)&&item!.speaker!=="旁白").map(item=>item.speaker))]; const identityLedger=validateIdentityLedger(parsed,speakers,registry,episode,part); const continuity=reconcileLeleCharacterContinuity(script,registry,episode,identityLedger); return {script:continuity.text,identityLedger,continuity};
}

export function createLeleUncertainIdentityResult(scriptText:string,registry:LeleCharacterRegistry,episode:number,reason:string):ParsedLeleResponse {
  const script=validateLeleScript(scriptText); const speakers=[...new Set(script.split(/\r?\n/).map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)&&item!.speaker!=="旁白").map(item=>item.speaker))];
  const identityLedger:LeleIdentityLedger={schema:"dramaflow-character-identity/v1",episode,claims:speakers.map(scriptName=>({scriptName,decision:"uncertain",canonicalName:null,confidence:0,evidence:[]})),unresolved:[`身份审计未形成可校验 JSON，本段仅保留剧本正文且禁止角色归并：${reason}`]};
  const continuity=reconcileLeleCharacterContinuity(script,registry,episode,identityLedger); return {script:continuity.text,identityLedger,continuity};
}

export function buildLeleContinuityRepairPrompt(basePrompt:string,draft:string,issues:string[]) {
  return `${basePrompt}\n\n# 【剧本正文格式返修】\n上一版正文未通过格式校验：${issues.join("、")}。请重新观看当前视频并输出完整剧本正文，必须包含“△ 动作行”和“角色名：台词”行。影视对白硬字幕是对白转录证据，必须改写为独立的“角色名：台词”，绝对不能写进“△ 字幕显示……”动作行，也不能写成【字幕】。VO 只用于旁白，OS 只用于角色心里话。不得输出 JSON、Markdown 代码围栏、解释或道歉。\n\n上一版草稿仅用于发现格式问题，不可照抄其中无证据的人名：\n---\n${draft.trim()}\n---`;
}
export function buildLeleScriptFormattingPrompt(draft:string,issue:string) {
  return `你是“全模态证据稿→线性剧本”的严格格式整理器。下面的证据稿已经由全模态模型观看视频生成；你只能整理证据稿中明确存在的内容，不能补写原文之外的事件、台词、姓名、关系或心理。

上一轮校验问题：${issue}

必须执行：
1. 按证据稿顺序保留可观察事件。每一条影视对白硬字幕（例如“出现字幕‘躺下’”“字幕显示‘两腿分开’”）必须转换成独立的“角色名：台词”行，不能继续放在 △ 动作行或【字幕】行。
2. 只有证据稿明确出现人物名条、点名或称呼，且能明确对应当前说话人时，才能写真实姓名；证据不足时依次使用“待核角色01”“待核角色02”，同一说话人保持同一编号，绝不猜名或按相似姓名套名。
3. 说话人无法判断时，也必须保留台词，用“待核角色NN：台词”；不得因为身份不明而丢台词。
4. 旁白/叙述性解说写“旁白(V.O.)：”；角色心里话写“待核角色NN(O.S.)：”或有证据的真实姓名加 (O.S.)。VO 只表示旁白，OS 只表示角色心里话。
5. 删除“镜头、画面切换、特写、俯拍、拉远、推近”等摄影描述，但保留其中可观察的人物动作、表情、场景和道具。
6. 连续采样造成的同一句字幕、同一动作重复，只保留第一次；不要总结，不要改写台词措辞。
7. 输出必须包含场景题头、△ 动作行和独立对白行。只输出剧本正文，不要 Markdown、JSON、说明、道歉或代码围栏。

待整理的全模态证据稿：
---
${draft.trim()}
---`;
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
export function getLeleSettings(database:DramaDatabase):LeleSettings {
  const baseUrl=String(database.setting("leleBailianBaseUrl",LELE_DEFAULT_BASE_URL)); const model=LELE_DEFAULT_MODEL; if(String(database.setting("leleBailianModel",""))!==model)database.setSetting("leleBailianModel",model); database.setSetting("leleActiveProvider","bailian");
  // Preserve the legacy/custom prompt in its own setting; never silently upgrade its wording.
  const promptProfile=String(database.setting("lelePromptProfile","original"))==="custom"?"custom":"original";
  const customPrompt=database.setting("leleVideoScriptPrompt",LELE_DEFAULT_PROMPT);
  const prompt=promptProfile==="original"?ORIGINAL_VIDEO_PROMPT:customPrompt;
  const retryCount=database.setting("leleRetryCount",3); return {baseUrl,model,prompt,promptProfile,customPrompt,originalPrompt:ORIGINAL_VIDEO_PROMPT,retryCount,configured:Boolean(baseUrl&&readLeleApiKey())};
}
export function updateLeleSettings(database:DramaDatabase,values:{baseUrl?:string;prompt?:string;promptProfile?:"original"|"custom";retryCount?:number;apiKey?:string}) {
  // Saving a credential must not reset the user's endpoint, precision prompt or retry policy.
  const baseUrl=validateLeleBaseUrl(values.baseUrl?.trim()||database.setting("leleBailianBaseUrl",LELE_DEFAULT_BASE_URL));
  database.setSetting("leleActiveProvider","bailian");database.setSetting("leleBailianBaseUrl",baseUrl);database.setSetting("leleBailianModel",LELE_DEFAULT_MODEL);
  if(values.promptProfile)database.setSetting("lelePromptProfile",values.promptProfile);
  if(values.prompt?.trim()&&values.promptProfile!=="original")database.setSetting("leleVideoScriptPrompt",values.prompt.trim());
  database.setSetting("leleRetryCount",Math.max(0,Math.min(20,values.retryCount??database.setting("leleRetryCount",3))));
  if(values.apiKey?.trim())saveLeleApiKey(values.apiKey.trim());return getLeleSettings(database);
}
export function leleInstallStatus():LeleInstallStatus { let manifest:Record<string,unknown>={}; try { manifest=JSON.parse(readFileSync(INSTALL_MANIFEST,"utf8")); } catch {} const original=join(INSTALL_ROOT,"original-windows-package/乐乐视频批量转剧本.exe"); return {installed:existsSync(original)&&existsSync(INSTALL_MANIFEST),installRoot:INSTALL_ROOT,sourceDir:String(manifest.sourceDir??DEFAULT_SOURCE_DIR),originalExeSha256:existsSync(original)?sha256(original):null,originalVersion:String(manifest.originalVersion??"1.0.0"),nativeBridgeVersion:LELE_BRIDGE_VERSION,continuityContractVersion:LELE_CONTINUITY_CONTRACT_VERSION,attribution:{product:"乐乐视频批量转剧本",organization:"rpalele",contact:"微信 rpalele"}}; }
export function installLelePackage(sourceDir=DEFAULT_SOURCE_DIR) {
  const source=resolve(sourceDir); const exe=join(source,"乐乐视频批量转剧本.exe"); const internal=join(source,"_internal");
  if(!existsSync(exe)||!existsSync(internal))throw new Error("未找到完整的视频解析组件文件夹（缺少 EXE 或 _internal）");
  mkdirSync(INSTALL_ROOT,{recursive:true}); const target=join(INSTALL_ROOT,"original-windows-package"); const temp=join(INSTALL_ROOT,`.install-${randomUUID()}`); const backup=join(INSTALL_ROOT,`.backup-${Date.now()}`);
  try { cpSync(source,temp,{recursive:true,errorOnExist:true}); if(existsSync(target))renameSync(target,backup); renameSync(temp,target); writeAtomic(INSTALL_MANIFEST,JSON.stringify({schema:"dramaflow-lele-install/v1",sourceDir:source,installedAt:new Date().toISOString(),originalVersion:"1.0.0",originalExeSha256:sha256(join(target,basename(exe))),nativeBridgeVersion:LELE_BRIDGE_VERSION,platform:"darwin",note:"原 Windows 发布包作为审计副本；实际执行使用片场引擎 macOS 原生桥接。"},null,2)); } catch(error) { if(existsSync(temp))rmSync(temp,{recursive:true,force:true}); throw error; }
  return leleInstallStatus();
}

function mime(path:string) { const ext=extname(path).toLowerCase(); return ({".mov":"video/quicktime",".webm":"video/webm",".mkv":"video/x-matroska",".avi":"video/x-msvideo"} as Record<string,string>)[ext]??"video/mp4"; }
export function isFatalMultimodalError(error:unknown) { return Boolean((error as MultimodalApiError|undefined)?.fatal); }
export function multimodalProviderMaxTokens(error:unknown) { const range=/max_tokens[^\[]*\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(error instanceof Error?error.message:String(error)); return range?Number(range[1]):null; }
async function postBailian(settings:LeleSettings,content:unknown[],signal?:AbortSignal,maxTokens=32000,observe?:(receipt:Awaited<ReturnType<typeof readOriginalResponse>>)=>void) { const apiKey=readLeleApiKey(); if(!apiKey)throw new Error("尚未在 Mac 钥匙串配置通义千问全模态 API Key"); const baseUrl=validateLeleBaseUrl(settings.baseUrl); const requestSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(900_000)]):AbortSignal.timeout(900_000); const response=await fetch(`${baseUrl}/chat/completions`,{method:"POST",headers:{Authorization:`Bearer ${apiKey}`,"Content-Type":"application/json"},body:JSON.stringify(originalBailianPayload(LELE_DEFAULT_MODEL,content,maxTokens)),signal:requestSignal}); const receipt=await readOriginalResponse(response,requestSignal); observe?.(receipt); return receipt.rawText.trim(); }
export async function testLeleConnection(settings:LeleSettings) { const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),30_000); try { const text=await postBailian(settings,[{type:"text",text:"你好"}],controller.signal,2048); return {ok:true,message:`连接成功：${text.replace(/\s+/g," ").slice(0,80)}`}; } finally { clearTimeout(timer); } }
export async function testLeleVideoConnection(settings:LeleSettings,videoPath:string) { const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),60_000); try { const encoded=readFileSync(videoPath).toString("base64"); const text=await postBailian(settings,[{type:"video_url",video_url:{url:`data:${mime(videoPath)};base64,${encoded}`,fps:1}},{type:"text",text:"这是全模态接口视频探活。只回答：视频连接正常"}],controller.signal,2048); return {ok:true,message:`视频连接成功：${text.replace(/\s+/g," ").slice(0,80)}`}; } finally { clearTimeout(timer); } }
export async function requestLeleScript(settings:LeleSettings,videoPath:string,prompt:string,signal:AbortSignal|undefined,log:(message:string)=>void,observe?:OriginalRequestObserver) {
  const media=readFileSync(videoPath); const encoded=media.toString("base64");
  const mediaSha256=createHash("sha256").update(media).digest("hex");
  return requestWithOriginalRetries({key:settings.baseUrl,retryCount:settings.retryCount,signal,log,request:async attempt=>{
    log(`全模态接口第 ${attempt} 次：上传 ${basename(videoPath)}（原版参数：fps=1，max_tokens=32000，关闭思考，文本输出）`);
    return postBailian(settings,[{type:"video_url",video_url:{url:`data:${mime(videoPath)};base64,${encoded}`,fps:1}},{type:"text",text:prompt}],signal,32000,receipt=>observe?.({...receipt,attempt,mediaSha256,mediaBytes:media.length,mediaMime:mime(videoPath)}));
  }});
}
export async function requestLeleScriptFormatting(settings:LeleSettings,draft:string,issue:string,signal:AbortSignal|undefined,log:(message:string)=>void) {
  const prompt=buildLeleScriptFormattingPrompt(draft,issue); let last:unknown; let maxTokens=16000;
  for(let attempt=1;attempt<=settings.retryCount;attempt++) { if(signal?.aborted)throw new Error("用户停止"); try { log(`全模态证据稿格式化第 ${attempt}/${settings.retryCount} 次（最大输出 ${maxTokens} tokens）`); return await postBailian(settings,[{type:"text",text:prompt}],signal,maxTokens); } catch(error) { last=error; const status=(error as {status?:number}).status; const providerMaximum=multimodalProviderMaxTokens(error)??0; if(status===400&&providerMaximum>0&&providerMaximum<maxTokens){maxTokens=providerMaximum;log(`格式化模型最大输出为 ${providerMaximum} tokens，已自动降档后重发`);attempt--;continue;} if(![429,500,502,503,504].includes(status??0)||attempt===settings.retryCount)throw error; const wait=Math.max((error as {retryAfter?:number}).retryAfter??0,attempt*5); log(`格式化接口暂时失败，${wait}秒后重试`); await new Promise<void>((resolvePromise,reject)=>{const timer=setTimeout(resolvePromise,wait*1000);signal?.addEventListener("abort",()=>{clearTimeout(timer);reject(new Error("用户停止"));},{once:true});}); } }
  throw last instanceof Error?last:new Error("全模态证据稿格式化失败");
}
export async function requestLeleIdentityAudit(settings:LeleSettings,videoPath:string,script:string,registry:LeleCharacterRegistry,episode:number,part:LeleVideoPart,signal:AbortSignal|undefined,log:(message:string)=>void,previousError="") {
  const encoded=readFileSync(videoPath).toString("base64"); const roster=registry.characters.map(item=>item.name).join("、")||"暂无"; const prompt=`你是角色身份取证审计员。只根据当前视频段和下方剧本输出一个纯 JSON 对象，不要 Markdown、解释或剧本正文。\n当前为第 ${episode} 集，视频段对应原始整集 ${part.startSeconds.toFixed(3)}—${part.endSeconds.toFixed(3)} 秒。evidence.timeSeconds 必须填写原始整集秒点。\n已登记角色候选：${roster}\n\n规则：\n1. claims 必须一一覆盖剧本中的每个说话人，不能多也不能少。\n2. decision 只能是 locked/new_named/new_unnamed/alias/uncertain。\n3. evidence.kind 只能是 spoken_name/onscreen_name/same_scene_address/adjacent_action_continuity/visual_continuity/visible_role/voice_source。\n4. 同姓、家族关系、近形字、同音字、职业、服装或长相相似都不是同一人证据。\n5. alias 必须同时提供至少一条 spoken_name/onscreen_name 和至少一条 same_scene_address/adjacent_action_continuity/visual_continuity，且为两种独立证据。\n6. 当前视频明确给出的不同姓名用 new_named，保持为不同角色；没有姓名的新角色用稳定描述名或带编号待核名，绝不猜姓名。\n7. locked 仅适用于剧本名与已登记角色名完全一致。\n8. VO 是旁白，OS 是角色心里话。\n${previousError?`上次证据审计错误：${previousError}\n`:""}\n严格输出：{"schema":"dramaflow-character-identity/v1","episode":${episode},"claims":[{"scriptName":"角色名","decision":"new_named","canonicalName":"角色名","confidence":0.95,"evidence":[{"kind":"spoken_name","timeSeconds":${part.startSeconds.toFixed(1)},"detail":"可复核说明"}]}],"unresolved":[]}\n\n待审计剧本：\n${script.trim()}`;
  let last:unknown; for(let attempt=1;attempt<=settings.retryCount;attempt++){if(signal?.aborted)throw new Error("用户停止");try{log(`角色身份审计第 ${attempt}/${settings.retryCount} 次：${basename(videoPath)}`);return await postBailian(settings,[{type:"video_url",video_url:{url:`data:${mime(videoPath)};base64,${encoded}`,fps:1}},{type:"text",text:prompt}],signal,4096);}catch(error){last=error;const status=(error as {status?:number}).status;if(![429,500,502,503,504].includes(status??0)||attempt===settings.retryCount)throw error;const wait=Math.max((error as {retryAfter?:number}).retryAfter??0,attempt*5);log(`身份审计接口暂时失败，${wait}秒后重试`);await new Promise<void>((resolvePromise,reject)=>{const timer=setTimeout(resolvePromise,wait*1000);signal?.addEventListener("abort",()=>{clearTimeout(timer);reject(new Error("用户停止"));},{once:true});});}}
  throw last instanceof Error?last:new Error("角色身份审计请求失败");
}
export function buildLelePrompt(settings:LeleSettings,videoPath:string,episode:number,part?:{index:number;count:number;startSeconds:number;endSeconds:number},registry:LeleCharacterRegistry=createLeleCharacterRegistry()) {
  let prompt=settings.prompt.replaceAll("{video_name}",basename(videoPath)).replaceAll("{relative_path}",basename(videoPath));
  const selected=registry.characters.length<=80?registry.characters:[...registry.characters.slice(0,60),...registry.characters.slice(-20)];
  const roster=selected.length?selected.map(item=>`- ${item.name}（第 ${item.firstSeenEpisode} 集首次；台词样例：${item.sampleLine||"暂无"}；既有证据：${item.evidence.slice(0,2).map(e=>`EP${e.episode}@${e.timeSeconds.toFixed(1)}s ${e.kind}`).join(" + ")||"待补"}）`).join("\n"):"- 暂无；本集必须从视频证据建立角色记录";
  prompt+=`\n\n# 【跨集角色身份证据门控｜系统最高优先级】\n这是连续剧解析，不是单集孤立任务。已登记角色名只能作为核对候选，不能作为强行套名依据。\n- 同姓、同辈分、近形字、同音字、职业相同、服装或长相相似，全部不算身份同一证据。家族中可能存在多个相近姓名，严禁仅凭名字相似合并。\n- 已有充分证据确认同一角色时复用已登记姓名；当前视频明确出现不同新姓名时保留为不同角色。\n- 无法确认姓名时使用“待核角色01”或“未命名女角色01”这类稳定编号，禁止猜名。\n- 影视对白硬字幕是对白转录证据：必须写成独立的“角色名：台词”行；不得写进“△ 字幕显示……”动作行，也不得标成【字幕】。【字幕】只用于招牌、界面、人物名条、时间地点等非对白文字。\n- 连续采样帧中画面和动作没有实质变化时只写一次；禁止重复相同动作描述，禁止“镜头、特写、画面切换、俯拍、拉远”等镜头语言。\n- 只输出完整剧本正文；角色身份证据将由后续独立审计步骤生成。\n\n已登记角色候选（只能在证据成立时复用）：\n${roster}\n\n# 【VO/OS 唯一定义｜系统硬约束】\n- 旁白、叙述性解说：角色或“旁白”(V.O.)。\n- 角色心里话、内心独白：角色(O.S.)。\n- V.O. 只能是旁白，O.S. 只能是角色心里话；不得沿用任何相反定义，也不得写成“角色：(内心独白)”或“角色：(旁白)”。`;
  prompt+=`\n\n当前是第 ${episode} 集。`; if(part&&part.count>1)prompt+=` 这是本集第 ${part.index}/${part.count} 个连续视频段（${part.startSeconds.toFixed(1)}—${part.endSeconds.toFixed(1)}秒）；只还原该段可观察内容，不重复上一段，场号保持可继续合并。`; return prompt;
}
export function validateLeleScript(text:string) { const clean=normalizeLeleScriptConventions(text); if(clean.length<80)throw new Error("全模态剧本文本过短"); if(!clean.includes("△"))throw new Error("全模态剧本缺少动作行"); if(/^【字幕】\s*$\n\s*-/m.test(clean))throw new Error("全模态剧本末尾仍含重复字幕清单"); const lines=clean.split(/\r?\n/); const dialogueLines=lines.map(dialogueParts).filter((item):item is NonNullable<ReturnType<typeof dialogueParts>>=>Boolean(item)); if(!dialogueLines.length)throw new Error("全模态剧本缺少独立的“角色名：台词”行；动作引号和字幕不能代替对白"); if(lines.some(line=>line.trim().startsWith("△")&&(Boolean(quotedSubtitle(line))||Boolean(actionSpeech(line))||Boolean(actionDialogueParts(line)))))throw new Error("全模态剧本仍把可识别对白留在动作或字幕行中"); if(/：\s*[（(][^）)]*(?:内心独白|心里话|心声|旁白|解说)[^）)]*[）)]/m.test(clean))throw new Error("VO/OS 标记未规范：旁白必须使用 V.O.，角色心里话必须使用 O.S."); return clean; }
export async function videoDuration(ffprobe:string,path:string) { const {stdout}=await execFileAsync(ffprobe,["-v","error","-show_entries","format=duration","-of","default=nw=1:nk=1",path]); const value=Number(stdout.trim()); if(!Number.isFinite(value)||value<=0)throw new Error("无法读取视频时长"); return value; }
export const prepareLeleParts = prepareOriginalVideoParts;
export function cleanupLeleParts(parts:LeleVideoPart[]) { for(const part of parts)if(part.temporary)try{unlinkSync(part.path);}catch{} }
export function writeLeleScript(path:string,text:string) { writeAtomic(path,`${stripLeleDuplicateSubtitleSummary(text)}\n`); }
export function mergeLeleScripts(items:Array<{sourceVideo:string;scriptPath:string}>,outputPath:string,sourceDir?:string) {
  if(!items.length)throw new Error("没有可合并的视频");
  const name=(item:{sourceVideo:string})=>sourceDir?relative(sourceDir,item.sourceVideo):basename(item.sourceVideo);
  const ordered=[...items].sort((a,b)=>name(a).localeCompare(name(b),"zh-CN",{numeric:true}));
  const chunks=ordered.map(item=>{const text=readFileSync(item.scriptPath,"utf8");if(!text.trim())throw new Error(`缺少有效剧本：${name(item)}`);return `================================================================\n来源：${name(item)}\n================================================================\n${text}\n\n`;});
  writeAtomic(outputPath,chunks.join("")); return outputPath;
}
