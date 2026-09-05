import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { DramaDatabase } from "../build-local/server/database.js";
import { buildEvidenceSegments, discoverSeriesEpisodes, evaluateLeleIdentityQuality, frameSampleInterval, parseSeriesSrt } from "../build-local/server/series-analysis.js";
import { buildLelePrompt, buildLeleScriptFormattingPrompt, cleanupLeleParts, createLeleCharacterRegistry, createLeleUncertainIdentityResult, getLeleSettings, multimodalProviderMaxTokens, normalizeLeleScriptConventions, parseLeleIdentityAuditResponse, parseLeleMultimodalResponse, prepareLeleParts, reconcileLeleCharacterContinuity, recoverLeleSubtitleDialogue, registerLeleCharacters, stripLeleDuplicateSubtitleSummary, upgradeLelePromptRules, validateLeleBaseUrl, validateLeleScript } from "../build-local/server/lele-video-script.js";

const execFileAsync = promisify(execFile);

test("series analysis discovers and orders only episode-named video files", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-series-analysis-discover-"));
  for (const name of ["第10集.mp4", "EP002.mov", "episode-3.mkv", "封面.mp4", "第4集.txt"]) await writeFile(join(root, name), "fixture");
  assert.deepEqual(discoverSeriesEpisodes(root).map((item) => item.episode), [2, 3, 10]);
});

test("frame sampling covers long episodes without exceeding the image budget", () => {
  assert.equal(frameSampleInterval(90, 5), 5);
  assert.equal(frameSampleInterval(600, 5), 25);
  assert.ok(Math.ceil(600 / frameSampleInterval(600, 5)) <= 24);
});

test("deep evidence segments preserve cue order without boundary duplication", () => {
  const cues=parseSeriesSrt("1\n00:00:01,000 --> 00:00:02,000\n第一句\n\n2\n00:00:29,900 --> 00:00:30,200\n跨界句\n\n3\n00:00:30,000 --> 00:00:31,000\n第三句\n");
  const segments=buildEvidenceSegments(61,cues,30);
  assert.deepEqual(segments.map(item=>item.cueIds),[[1,2],[3],[]]);
  assert.deepEqual(segments.flatMap(item=>item.cueIds),[1,2,3]);
});

test("multimodal identity quality never reports all-placeholder output as complete", () => {
  const uncertain={schema:"dramaflow-character-identity/v1",episode:1,claims:[{scriptName:"待核角色01",decision:"uncertain",canonicalName:null,confidence:0,evidence:[]}],unresolved:[]};
  assert.deepEqual(evaluateLeleIdentityQuality([uncertain]),{totalSpeakers:1,formalSpeakers:0,uncertainSpeakers:1,uncertainRatio:1,requiresReview:true,reason:"角色身份证据不足：1 个说话人中 1 个仍待核，0 个达到正式身份闭环"});
  const formal={...uncertain,claims:[{scriptName:"黄鹂",decision:"new_named",canonicalName:"黄鹂",confidence:.99,evidence:[{kind:"onscreen_name",timeSeconds:1,detail:"名条"}]}]};
  assert.equal(evaluateLeleIdentityQuality([formal]).requiresReview,false);
});

test("series analysis migration persists its job table", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-series-analysis-db-"));
  const database = new DramaDatabase(join(root, "database.sqlite"));
  t.after(() => database.close());
  const table = database.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='series_analysis_jobs'").get();
  assert.equal(table.name, "series_analysis_jobs");
  const columns=database.db.prepare("PRAGMA table_info(series_analysis_jobs)").all().map(column=>column.name);
  assert.ok(columns.includes("engine"));
});

test("multimodal bridge validates compatible HTTPS endpoints, prompt substitutions and screenplay shape", () => {
  assert.equal(validateLeleBaseUrl("https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/compatible-mode/v1/"),"https://workspace.cn-beijing.maas.aliyuncs.com/api/v1/compatible-mode/v1");
  assert.equal(validateLeleBaseUrl("https://provider.example.com/v1"),"https://provider.example.com/v1");
  assert.throws(()=>validateLeleBaseUrl("http://provider.example.com/v1"),/HTTPS/);
  assert.throws(()=>validateLeleBaseUrl("https://provider.example.com/v1/chat/completions"),/API 基础地址/);
  assert.equal(multimodalProviderMaxTokens(new Error("Range of max_tokens should be [1, 16384]")),16384);
  const prompt=buildLelePrompt({baseUrl:"",model:"qwen3.5-omni-flash",prompt:"分析 {video_name} / {relative_path}",retryCount:3,configured:false},"/剧集/第2集.mp4",2,{index:2,count:3,startSeconds:300,endSeconds:600});
  assert.match(prompt,/第2集\.mp4/); assert.match(prompt,/第 2 集/); assert.match(prompt,/第 2\/3 个连续视频段/);
  const script="1-1 仓库 [内] [夜]\n\n△ 女人推开铁门，迅速环顾四周，脚步停在门口。\n\n陈墨：(压低声音) 你终于来了，我们没有多少时间。\n\n【音效】远处传来急促的脚步声。\n\n△ 女人立刻转身，用力把铁门关上。";
  assert.equal(validateLeleScript(script),script); assert.throws(()=>validateLeleScript("陈墨：你好"),/过短/); assert.throws(()=>validateLeleScript("1-1 仓库 [内] [夜]\n△ 女人说：\“你终于来了，我们没有多少时间。\”\n【字幕】陈墨：你终于来了，我们没有多少时间。\n△ 女人转身关门，脚步声逐渐远去，门外的灯光在地面拉出长长的影子。\n△ 她贴着门板屏住呼吸，直到走廊重新恢复安静。"),/缺少独立的“角色名：台词”行/);
  assert.equal(normalizeLeleScriptConventions("场景题头：1-1 卧室 [内] [日]\n待核角色01：起来。"),"1-1 卧室 [内] [日]\n待核角色01：起来。");
  const formattingPrompt=buildLeleScriptFormattingPrompt("△ 画面出现字幕‘躺下’。","缺少对白");
  assert.match(formattingPrompt,/待核角色01/); assert.match(formattingPrompt,/不得因为身份不明而丢台词/); assert.match(formattingPrompt,/旁白\(V\.O\.\)/); assert.match(formattingPrompt,/心里话/);
  const recovered=recoverLeleSubtitleDialogue("场景题头：1-1 乡村小路 [外] [日]\n△ 小女孩边跑边哭喊。\n△ 字幕：“妈妈”\n△ 母亲回头，声音颤抖。\n△ 字幕：“对不起”\n△ 字幕：“对不起”\n△ 画面左上角浮现字幕：“七年前”\n△ 母亲继续哭喊。\n△ 字幕：“对不起”");
  assert.match(recovered,/待核角色01：妈妈/); assert.match(recovered,/待核角色02：对不起/); assert.match(recovered,/【字幕】七年前/); assert.equal((recovered.match(/对不起/g)??[]).length,1); assert.equal(validateLeleScript(recovered),recovered);
  const grouped=recoverLeleSubtitleDialogue("1-1 大厅 [内] [日]\n△ 一名女性医生正在检查应聘者。\n△ 画面左下角出现白色字幕“重度宫颈炎”。\n△ 画面左下角出现白色字幕“有宫颈癌风险”。\n△ 画面左下角出现白色字幕“淘汰”。",101);
  assert.equal((grouped.match(/^待核角色101：/gm)??[]).length,3); assert.doesNotMatch(grouped,/待核角色10[2-9]/); assert.equal(validateLeleScript(grouped),grouped);
  assert.throws(()=>validateLeleScript("1-1 路边 [外] [日]\n△ 小女孩哭喊：“妈妈！”\n待核角色01：妈妈！\n△ 她继续向前奔跑，直到三轮车消失在泥泞路口，只剩下车轮溅起的水花和逐渐远去的引擎声。"),/仍把可识别对白留在动作/);
  const subtitleSummary="1-1 路边 [外] [日]\n△ 小女孩站在泥泞路边，双手紧紧抱着怀里的粉色玩偶，望着逐渐远去的三轮车哭得喘不过气。\n待核角色01：妈妈！\n【字幕】\n- “妈妈！”\n- “七年前”";
  assert.throws(()=>validateLeleScript(subtitleSummary),/重复字幕清单/);const stripped=stripLeleDuplicateSubtitleSummary(subtitleSummary);assert.doesNotMatch(stripped,/^- /m);assert.match(stripped,/【字幕】七年前/);assert.equal((stripped.match(/妈妈/g)??[]).length,1);
});

test("multimodal recovery accepts action colons but extracts action-prefixed dialogue", () => {
  const draft="1-1 宴会厅 [内] [夜]\n△ 镜头特写：一位身穿黑色礼服的女子低头站立，手中紧握酒杯。\n△ 女性：(轻蔑) 你是来让我哥睡觉的？\n△ 跪坐女性：(哭腔) 等一下，别让我走！\n△ 待核角色04（紫色上衣）：(疑惑) 她在干嘛？\n△ 字幕显示：老夫人失去意识了\n△ 管家：(焦急) 老夫人！";
  const recovered=recoverLeleSubtitleDialogue(draft);
  assert.match(recovered,/待核角色01：\(轻蔑\) 你是来让我哥睡觉的？/);
  assert.match(recovered,/待核角色02：\(哭腔\) 等一下，别让我走！/);
  assert.match(recovered,/待核角色04：\(疑惑\) 她在干嘛？/);
  assert.match(recovered,/待核角色03：\(焦急\) 老夫人！/);
  assert.match(recovered,/△ 字幕显示：老夫人失去意识了/);
  assert.equal(validateLeleScript(recovered),recovered);
  const qwen35=recoverLeleSubtitleDialogue("1-1 街口 [外] [夜]\n低角度：女孩背着纸箱走上湿滑的台阶。\n侧拍：(期待) 妈妈，你是我妈妈吗？\n(V.O.)：从妈妈离开那天起，安安的时间也停在了那一天。");
  assert.match(qwen35,/△ 低角度：女孩背着纸箱/); assert.match(qwen35,/待核角色01：\(期待\) 妈妈/); assert.match(qwen35,/旁白\(V\.O\.\)：从妈妈离开/); assert.equal(validateLeleScript(qwen35),qwen35);
});

test("legacy qwen3 omni setting migrates to qwen3.5 omni flash", async (t) => {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-lele-model-migration-")); const database=new DramaDatabase(join(root,"database.sqlite")); t.after(()=>database.close());
  database.setSetting("leleActiveProvider","bailian");
  database.setSetting("leleBailianModel","qwen3-omni-flash");
  assert.equal(getLeleSettings(database).model,"qwen3.5-omni-flash");
  assert.equal(database.setting("leleBailianModel",""),"qwen3.5-omni-flash");
});

test("multimodal provider is fixed to qwen3.5 omni flash", async (t) => {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-lele-provider-default-")); const database=new DramaDatabase(join(root,"database.sqlite")); t.after(()=>database.close());
  database.setSetting("leleBailianModel","GLM-5.3-Flash");
  const settings=getLeleSettings(database);
  assert.equal(settings.model,"qwen3.5-omni-flash");
  assert.equal(database.setting("leleBailianModel",""),"qwen3.5-omni-flash");
});

test("multimodal scripts lock cross-episode names and enforce VO narration / OS inner voice", () => {
  const registry=createLeleCharacterRegistry();
  const first=reconcileLeleCharacterContinuity("1-1 房间 [内] [日]\n△ 黄莺抬头。\n黄莺：(内心独白/紧张) 我一定要拿到这份工作。\n△ 陈励走进房间。\n陈励：开始。\n旁白：(旁白) 考核正式开始。",registry,1);
  assert.match(first.text,/黄莺\(O\.S\.\)：\(紧张\) 我一定要拿到这份工作/);
  assert.match(first.text,/旁白\(V\.O\.\)：考核正式开始/);
  registerLeleCharacters(registry,first,1);
  const body="2-1 客厅 [内] [日]\n△ 黄鹂挡在门口，陈墨随后转身看向众人。\n黄鹂：等等，我还有话要说，请你们先听我说完。\n陈墨：很吵，这里不是争吵的地方。\n△ 两人分别站在门口和沙发旁，没有发生身份互换。";
  const distinctLedger={schema:"dramaflow-character-identity/v1",episode:2,claims:[
    {scriptName:"黄鹂",decision:"new_named",canonicalName:"黄鹂",confidence:.96,evidence:[{kind:"onscreen_name",timeSeconds:5,detail:"画面人物名条明确显示黄鹂"}]},
    {scriptName:"陈墨",decision:"new_named",canonicalName:"陈墨",confidence:.94,evidence:[{kind:"spoken_name",timeSeconds:9,detail:"同场角色明确称呼陈墨"}]}
  ],unresolved:[]};
  const distinct=parseLeleMultimodalResponse(`${body}\n<<<DRAMAFLOW_CHARACTER_IDENTITY>>>\n${JSON.stringify(distinctLedger)}\n<<<END_DRAMAFLOW_CHARACTER_IDENTITY>>>`,registry,2,{startSeconds:0,endSeconds:30});
  assert.deepEqual(distinct.continuity.replacements,{}); assert.match(distinct.script,/黄鹂：等等/); assert.match(distinct.script,/陈墨：很吵/);
  assert.deepEqual(distinct.continuity.similarNameConflicts,[{name:"黄鹂",existing:"黄莺"},{name:"陈墨",existing:"陈励"}]);
  const audited=parseLeleIdentityAuditResponse(`\n\`\`\`json\n${JSON.stringify(distinctLedger)}\n\`\`\`\n`,body,registry,2,{startSeconds:0,endSeconds:30});
  assert.deepEqual(audited.continuity.replacements,{}); assert.deepEqual(audited.identityLedger,distinctLedger);
  const aliasLedger={...distinctLedger,claims:[
    {scriptName:"黄鹂",decision:"alias",canonicalName:"黄莺",confidence:.97,evidence:[{kind:"onscreen_name",timeSeconds:5,detail:"人物名条显示黄莺"},{kind:"same_scene_address",timeSeconds:6,detail:"称呼后同一人物立即应答"}]},
    distinctLedger.claims[1]
  ]};
  const alias=parseLeleMultimodalResponse(`${body}\n<<<DRAMAFLOW_CHARACTER_IDENTITY>>>\n${JSON.stringify(aliasLedger)}\n<<<END_DRAMAFLOW_CHARACTER_IDENTITY>>>`,registry,2,{startSeconds:0,endSeconds:30});
  assert.deepEqual(alias.continuity.replacements,{"黄鹂":"黄莺"}); assert.match(alias.script,/黄莺：等等/);
  const weakAlias={...aliasLedger,claims:[{...aliasLedger.claims[0],evidence:[{kind:"onscreen_name",timeSeconds:5,detail:"人物名条显示黄莺"}]},aliasLedger.claims[1]]};
  const rejectedAlias=parseLeleMultimodalResponse(`${body}\n<<<DRAMAFLOW_CHARACTER_IDENTITY>>>\n${JSON.stringify(weakAlias)}\n<<<END_DRAMAFLOW_CHARACTER_IDENTITY>>>`,registry,2,{startSeconds:0,endSeconds:30});
  assert.deepEqual(rejectedAlias.continuity.replacements,{}); assert.equal(rejectedAlias.identityLedger.claims[0].decision,"new_named"); assert.match(rejectedAlias.identityLedger.unresolved.join("\n"),/未归并“黄鹂→黄莺”/);
  const uncertainBody="2-1 走廊 [内] [夜]\n△ 一名身份不明的女子站在走廊尽头，始终没有显示姓名。\n待核角色01：请先停下来，我还有一件非常重要的事情没有说明。\n△ 她说完后退到墙边。";
  const uncertainLedger={schema:"dramaflow-character-identity/v1",episode:2,claims:[{scriptName:"待核角色01",decision:"new_named",canonicalName:"待核角色01",confidence:.5,evidence:[{kind:"visible_role",timeSeconds:3,detail:"画面可见一名身份未明的说话女子"}]},{scriptName:"无台词路人",decision:"new_unnamed",canonicalName:"无台词路人",confidence:.6,evidence:[{kind:"visible_role",timeSeconds:4,detail:"画面背景出现路人"}]}],unresolved:[]};
  const uncertain=parseLeleIdentityAuditResponse(JSON.stringify(uncertainLedger),uncertainBody,registry,2,{startSeconds:0,endSeconds:30}); assert.equal(uncertain.identityLedger.claims[0].decision,"uncertain"); assert.equal(uncertain.identityLedger.claims[0].canonicalName,null); assert.match(uncertain.identityLedger.unresolved.join("\n"),/无台词角色/);
  const weakPlaceholderAlias={schema:"dramaflow-character-identity/v1",episode:2,claims:[{scriptName:"待核角色01",decision:"alias",canonicalName:"黄莺",confidence:.7,evidence:[{kind:"onscreen_name",timeSeconds:3,detail:"同场出现黄莺名条，但未形成说话人承接闭环"}]}],unresolved:[]};
  const heldPlaceholder=parseLeleIdentityAuditResponse(JSON.stringify(weakPlaceholderAlias),uncertainBody,registry,2,{startSeconds:0,endSeconds:30}); assert.equal(heldPlaceholder.identityLedger.claims[0].decision,"uncertain"); assert.equal(heldPlaceholder.identityLedger.claims[0].canonicalName,null); assert.deepEqual(heldPlaceholder.continuity.replacements,{}); assert.match(heldPlaceholder.identityLedger.unresolved.join("\n"),/未归并“待核角色01→黄莺”/);
  const falseLocked={schema:"dramaflow-character-identity/v1",episode:2,claims:[{scriptName:"待核角色01",decision:"locked",canonicalName:"待核角色01",confidence:.8,evidence:[]}],unresolved:[]};
  const heldLock=parseLeleIdentityAuditResponse(JSON.stringify(falseLocked),uncertainBody,registry,2,{startSeconds:0,endSeconds:30}); assert.equal(heldLock.identityLedger.claims[0].decision,"uncertain"); assert.match(heldLock.identityLedger.unresolved.join("\n"),/待核编号|未锁定/);
  const missingPlaceholder=parseLeleIdentityAuditResponse(JSON.stringify({schema:"dramaflow-character-identity/v1",episode:2,claims:[],unresolved:[]}),uncertainBody,registry,2,{startSeconds:0,endSeconds:30}); assert.equal(missingPlaceholder.identityLedger.claims[0].decision,"uncertain"); assert.equal(missingPlaceholder.identityLedger.claims[0].confidence,0); assert.match(missingPlaceholder.identityLedger.unresolved.join("\n"),/未获模型身份证据/);
  const namedBody="2-1 大厅 [内] [日]\n△ 一名制服女性站在台阶上宣布考核，台下应聘者依次排开，中央放着蓝色坐垫和透明鸟笼。\n王秀：只晋级一人，请各位现在开始准备，十分钟内让这只小鹦鹉安静入睡。"; const missingNamed=parseLeleIdentityAuditResponse(JSON.stringify({schema:"dramaflow-character-identity/v1",episode:2,claims:[],unresolved:[]}),namedBody,registry,2,{startSeconds:0,endSeconds:30}); assert.equal(missingNamed.identityLedger.claims[0].decision,"uncertain"); assert.equal(missingNamed.identityLedger.claims[0].canonicalName,null);
  const fallback=createLeleUncertainIdentityResult(namedBody,registry,2,"审计 JSON 无法解析"); assert.equal(fallback.identityLedger.claims[0].decision,"uncertain"); assert.match(fallback.identityLedger.unresolved[0],/禁止角色归并/);
  const registrySize=registry.characters.length; registerLeleCharacters(registry,missingPlaceholder.continuity,2); assert.equal(registry.characters.length,registrySize);
  const prompt=buildLelePrompt({baseUrl:"",model:"test",prompt:"解析",retryCount:1,configured:false},"/第2集.mp4",2,undefined,registry);
  assert.match(prompt,/黄莺（第 1 集首次/); assert.match(prompt,/近形字、同音字/); assert.match(prompt,/严禁仅凭名字相似合并/); assert.match(prompt,/后续独立审计步骤/); assert.match(prompt,/V\.O\. 只能是旁白/); assert.match(prompt,/O\.S\. 只能是角色心里话/);
  assert.equal(normalizeLeleScriptConventions("王妈（VO）：昨夜下雨。\n黄莺：(心里话) 我不能放弃。"),"王妈(V.O.)：昨夜下雨。\n黄莺(O.S.)：我不能放弃。");
  assert.match(upgradeLelePromptRules("画外音（人在现场但镜头未拍到嘴动）标注为 (O.S.)。\n内心独白（心理声音/后期配音）标注为 (V.O.)。"),/旁白、叙述性解说标注为 \(V\.O\.\)。[\s\S]*角色心里话、内心独白标注为 \(O\.S\.\)。/);
});

test("multimodal upload keeps a compliant episode whole, matching the original 300-second mode", async () => {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-lele-parts-")); const input=join(root,"第1集.mp4"); await writeFile(input,"video");
  const parts=await prepareLeleParts({inputPath:input,duration:176.36,ffmpeg:"ffmpeg",run:async(_command,args)=>{await writeFile(args.at(-1),"compressed");},log:()=>undefined});
  try { assert.equal(parts.length,1); assert.deepEqual(parts.map(part=>[part.startSeconds,part.endSeconds]),[[0,176.36]]); assert.equal(parts[0].temporary,false); }
  finally { cleanupLeleParts(parts); }
});

test("fixed reverse skills validate cue coverage and screenplay provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "dramaflow-reverse-skill-"));
  const srt = join(root, "transcript.srt"); const breakdown = join(root, "EP001-拆解.json"); const screenplay = join(root, "EP001-还原剧本.md"); const provenance = join(root, "EP001-还原依据.json");
  await writeFile(srt, "1\n00:00:00,000 --> 00:00:02,000\n让我进去。\n", "utf8");
  await writeFile(breakdown, JSON.stringify({schema:"dramaflow-reverse-breakdown/v1",episode:1,title:"测试",sourceVideo:{path:"/tmp/第1集.mp4",sha256:"a".repeat(64),durationSeconds:5},rightsStatus:"confirmed",characters:[{name:"角色甲",evidence:["cue:1"]}],scenes:[{sceneNumber:"1-1",heading:"日 外 山门",startSeconds:0,endSeconds:5,objective:"进入",conflict:"被拦",turn:"出示令牌",endState:"获准",beats:[{timecode:"00:00:00.000",type:"dialogue",speaker:"角色甲",delivery:"on_camera",text:"让我进去。",cueIds:[1],evidence:["cue:1"],confidence:.9,inference:false}]}],stateChange:{before:"门外",after:"门内"},endingHook:{text:"未识别到明确钩子",evidence:["frame:00:00:04.000"]},transcriptCoverage:{totalCueIds:[1],usedCueIds:[1],uncertainCueIds:[],nonDialogueCueIds:[]},uncertainties:[]},null,2), "utf8");
  await writeFile(screenplay, "# 《测试》第1集《进门》\n\n### 1-1 日 外 山门\n\n人物：角色甲\n\n角色甲：让我进去。\n", "utf8");
  await writeFile(provenance, JSON.stringify({schema:"dramaflow-screenplay-provenance/v1",episode:1,breakdownFile:breakdown,lines:[{line:"L0001",text:"角色甲：让我进去。",kind:"dialogue",evidence:["cue:1"],confidence:.9}],unresolved:[]}), "utf8");
  const breakdownValidator = join(homedir(), ".codex/skills/reverse-comic-drama-breakdown/scripts/validate_breakdown.py");
  const screenplayValidator = join(homedir(), ".codex/skills/reverse-comic-drama-screenplay/scripts/validate_screenplay.py");
  assert.match((await execFileAsync("python3", [breakdownValidator,"--breakdown",breakdown,"--srt",srt])).stdout, /valid/);
  assert.match((await execFileAsync("python3", [screenplayValidator,"--screenplay",screenplay,"--provenance",provenance,"--breakdown",breakdown])).stdout, /valid/);
  const invalid = JSON.parse(await readFile(breakdown, "utf8")); invalid.transcriptCoverage.usedCueIds = []; invalid.transcriptCoverage.uncertainCueIds = [];
  await writeFile(breakdown, JSON.stringify(invalid), "utf8");
  await assert.rejects(execFileAsync("python3", [breakdownValidator,"--breakdown",breakdown,"--srt",srt]), /cue 分类必须互斥且完整/);
});

test("deep segment validator enforces source fingerprint, delivery, order and cue coverage", async () => {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-segment-contract-")); const evidence=join(root,"SEG001-evidence.json"); const observations=join(root,"SEG001-observations.json"); const hash="b".repeat(64);
  await writeFile(evidence,JSON.stringify({schema:"dramaflow-segment-evidence/v1",episode:1,segment:1,sourceSha256:hash,startSeconds:0,endSeconds:30,cueIds:[1],cues:[]}),"utf8");
  await writeFile(observations,JSON.stringify({schema:"dramaflow-reverse-segment/v1",episode:1,segment:1,sourceSha256:hash,startSeconds:0,endSeconds:30,observations:[{timeSeconds:2,type:"dialogue",speaker:"角色甲",delivery:"os",text:"站住。",cueIds:[1],evidence:["cue:1"],confidence:.8,inference:false}],cueCoverage:{total:[1],used:[1],uncertain:[],nonDialogue:[]},continuityIn:"角色甲进入画面",continuityOut:"声音从门外传来",uncertainties:[]}),"utf8");
  const validator=join(homedir(),".codex/skills/reverse-comic-drama-breakdown/scripts/validate_segment.py");
  assert.match((await execFileAsync("python3",[validator,"--segment",observations,"--evidence",evidence])).stdout,/valid/);
  const invalid=JSON.parse(await readFile(observations,"utf8")); invalid.sourceSha256="c".repeat(64); await writeFile(observations,JSON.stringify(invalid),"utf8");
  await assert.rejects(execFileAsync("python3",[validator,"--segment",observations,"--evidence",evidence]),/sourceSha256/);
});

test("deep coordinator checkpoints three evidence segments and synthesizes a validated episode", async (t) => {
  const root=await mkdtemp(join(tmpdir(),"dramaflow-deep-coordinator-")); const source=join(root,"source"); const output=join(root,"output");
  await import("node:fs/promises").then(({mkdir})=>mkdir(source,{recursive:true})); await writeFile(join(source,"第1集.mp4"),"video");
  await writeFile(join(source,"第1集.srt"),"1\n00:00:01,000 --> 00:00:02,000\n第一句\n\n2\n00:00:29,900 --> 00:00:30,200\n第二句\n\n3\n00:00:30,000 --> 00:00:31,000\n第三句\n", "utf8");
  const ffprobe=join(root,"ffprobe.py"); const ffmpeg=join(root,"ffmpeg.py"); const codex=join(root,"codex.py"); const toolCalls=join(root,"tool-calls.log"); const toolCallsLiteral=JSON.stringify(toolCalls);
  await writeFile(ffprobe,["#!/usr/bin/env python3","import pathlib",`pathlib.Path(${toolCallsLiteral}).open('a').write('ffprobe\\n')`,"print('61.0')"].join("\n")+"\n");
  await writeFile(ffmpeg,["#!/usr/bin/env python3","import pathlib,sys",`pathlib.Path(${toolCallsLiteral}).open('a').write('ffmpeg\\n')`,"out=sys.argv[-1].replace('%04d','0001')","pathlib.Path(out).parent.mkdir(parents=True,exist_ok=True)","pathlib.Path(out).write_bytes(b'fixture')","sys.stderr.write('[Parsed_showinfo_0] n: 0 pts_time:0 checksum:ABCDEF01\\n[Parsed_showinfo_2] n: 0 pts_time:0 checksum:ABCDEF01\\n')"].join("\n")+"\n");
  await writeFile(codex,[
    "#!/usr/bin/env python3","import json,pathlib,re",`pathlib.Path(${toolCallsLiteral}).open('a').write('codex\\n')`,"cwd=pathlib.Path.cwd()",
    "if cwd.name.startswith('SEG'):",
    "  epath=next(cwd.glob('*-evidence.json')); e=json.loads(epath.read_text(encoding='utf8')); cues=e['cues']",
    "  obs=[{'timeSeconds':c['startSeconds'],'type':'dialogue','speaker':'角色甲','delivery':'unknown','text':c['text'],'cueIds':[c['id']],'evidence':['cue:'+str(c['id'])],'confidence':0.8,'inference':False} for c in cues]",
    "  if not obs: obs=[{'timeSeconds':e['startSeconds'],'type':'action','text':'画面持续。','cueIds':[],'evidence':['segment-frame:'+cwd.name+':1'],'confidence':0.7,'inference':False}]",
    "  out={'schema':'dramaflow-reverse-segment/v1','episode':e['episode'],'segment':e['segment'],'sourceSha256':e['sourceSha256'],'startSeconds':e['startSeconds'],'endSeconds':e['endSeconds'],'observations':obs,'cueCoverage':{'total':e['cueIds'],'used':e['cueIds'],'uncertain':[],'nonDialogue':[]},'continuityIn':'本段开始状态','continuityOut':'本段结束状态','uncertainties':[]}",
    "  (cwd/(cwd.name+'-observations.json')).write_text(json.dumps(out,ensure_ascii=False),encoding='utf8')",
    "else:",
    "  m=json.loads((cwd/'evidence-manifest.json').read_text(encoding='utf8')); ep=m['episode']; sha=m['sourceVideo']['sha256']; prefix='EP'+str(ep).zfill(3)",
    "  beats=[{'timecode':'00:00:01.000','type':'dialogue','speaker':'角色甲','delivery':'unknown','text':'第一句','cueIds':[1],'evidence':['cue:1'],'confidence':0.8,'inference':False},{'timecode':'00:00:29.900','type':'dialogue','speaker':'角色甲','delivery':'unknown','text':'第二句','cueIds':[2],'evidence':['cue:2'],'confidence':0.8,'inference':False},{'timecode':'00:00:30.000','type':'dialogue','speaker':'角色甲','delivery':'unknown','text':'第三句','cueIds':[3],'evidence':['cue:3'],'confidence':0.8,'inference':False}]",
    "  b={'schema':'dramaflow-reverse-breakdown/v1','episode':ep,'title':'深度测试','sourceVideo':{'path':m['sourceVideo']['path'],'sha256':sha,'durationSeconds':61},'rightsStatus':'confirmed','characters':[{'name':'角色甲','evidence':['cue:1']}],'scenes':[{'sceneNumber':str(ep)+'-1','heading':'日 内 测试房间','startSeconds':0,'endSeconds':61,'objective':'完成对白','conflict':'信息不完整','turn':'第三句出现','endState':'对白结束','beats':beats}],'stateChange':{'before':'未说话','after':'完成三句对白'},'endingHook':{'text':'未识别到明确钩子','evidence':['cue:3']},'transcriptCoverage':{'totalCueIds':[1,2,3],'usedCueIds':[1,2,3],'uncertainCueIds':[],'nonDialogueCueIds':[]},'uncertainties':[]}",
    "  b.update({'semanticReviewVersion':'series-evidence-semantic/v1','identityResolutions':[],'transcriptCorrections':[]}); b['transcriptCoverage'].update({'usedCueIds':[],'uncertainCueIds':[1,2,3]})",
    "  for beat in beats: beat['reviewRequired']=True",
    "  (cwd/(prefix+'-拆解.json')).write_text(json.dumps(b,ensure_ascii=False),encoding='utf8'); (cwd/(prefix+'-拆解.md')).write_text('# 第1集拆解\\n',encoding='utf8')",
    "  lines=['角色甲：第一句','角色甲：第二句','角色甲：第三句']; text='# 《深度测试》第1集《测试》\\n\\n### 1-1 日 内 测试房间\\n\\n人物：角色甲\\n\\n'+'\\n\\n'.join(lines)+'\\n'",
    "  (cwd/(prefix+'-还原剧本.md')).write_text(text,encoding='utf8'); prov={'schema':'dramaflow-screenplay-provenance/v1','episode':ep,'breakdownFile':str(cwd/(prefix+'-拆解.json')),'lines':[{'line':'L'+str(i).zfill(4),'text':line,'kind':'dialogue','evidence':['cue:'+str(i)],'confidence':0.8,'reviewRequired':True} for i,line in enumerate(lines,1)],'unresolved':[{'cueIds':[1,2,3],'issue':'fixture声源未确定','handling':'保留待核'}]}; (cwd/(prefix+'-还原依据.json')).write_text(json.dumps(prov,ensure_ascii=False),encoding='utf8')"
  ].join("\n")+"\n");
  for(const path of [ffprobe,ffmpeg,codex])await chmod(path,0o755);
  const previous={...process.env}; process.env.DRAMAFLOW_FFPROBE=ffprobe; process.env.DRAMAFLOW_FFMPEG=ffmpeg; process.env.DRAMAFLOW_CODEX_PATH=codex;
  const database=new DramaDatabase(join(root,"database.sqlite")); const {SeriesAnalysisCoordinator}=await import("../build-local/server/series-analysis.js"); const coordinator=new SeriesAnalysisCoordinator(database); t.after(()=>{coordinator.stop();database.close();for(const key of ["DRAMAFLOW_FFPROBE","DRAMAFLOW_FFMPEG","DRAMAFLOW_CODEX_PATH"]){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}});
  const actualRun=coordinator.run.bind(coordinator);const segmentBudgets=[];
  coordinator.run=async(command,args,cwd,timeoutMs,...rest)=>{if(command===codex&&cwd?.includes('SEG'))segmentBudgets.push(timeoutMs);return actualRun(command,args,cwd,timeoutMs,...rest);};
  const job=coordinator.start({sourceDir:source,outputDir:output,title:"深度测试",analysisDepth:"deep",transcriptRoot:source,rightsConfirmed:true});
  const started=Date.now(); let completed;
  while(Date.now()-started<5000){const current=coordinator.get(job.id);if(current?.status==="completed"){completed=current;break;}if(current&&["failed","partial"].includes(current.status))throw new Error(current.error+"\n"+current.log);await new Promise(resolve=>setTimeout(resolve,25));}
  assert.equal(completed?.analysisDepth,"deep"); assert.match(completed?.log??"",/SEG001 深度观察/); assert.match(completed?.log??"",/SEG003 深度观察/); assert.ok(completed?.outputFiles.some(path=>path.endsWith("完整还原剧本.md")));
  assert.deepEqual(segmentBudgets,[600_000,600_000,600_000],"Codex evidence gets a bounded transport-recovery budget; Bailian settings are untouched");
  const callsBeforeRetry=await readFile(toolCalls,"utf8");
  const retried=coordinator.retry(completed.id); const retryStarted=Date.now(); let retryCompleted;
  while(Date.now()-retryStarted<5000){const current=coordinator.get(retried.id);if(current?.status==="completed"){retryCompleted=current;break;}if(current&&["failed","partial"].includes(current.status))throw new Error(current.error+"\n"+current.log);await new Promise(resolve=>setTimeout(resolve,25));}
  assert.match(retryCompleted?.log??"",/整集检查点通过，跳过 FFmpeg 与 Codex 重复处理/);
  assert.equal(await readFile(toolCalls,"utf8"),callsBeforeRetry,"a verified whole-episode checkpoint must not repeat ffprobe, FFmpeg or Codex");
  const restoredFrame=join(output,"EP001","frames","frame-0001.jpg"); await writeFile(restoredFrame,"tampered");
  const callsBeforeTamperedRetry=(await readFile(toolCalls,"utf8")).trim().split("\n").length;
  const retriedAfterTamper=coordinator.retry(retryCompleted.id); const tamperStarted=Date.now(); let tamperCompleted;
  while(Date.now()-tamperStarted<5000){const current=coordinator.get(retriedAfterTamper.id);if(current?.status==="completed"){tamperCompleted=current;break;}if(current&&["failed","partial"].includes(current.status))throw new Error(current.error+"\n"+current.log);await new Promise(resolve=>setTimeout(resolve,25));}
  assert.equal(tamperCompleted?.status,"completed");
  const callsAfterTamperedRetry=(await readFile(toolCalls,"utf8")).trim().split("\n");
  assert.ok(callsAfterTamperedRetry.length>callsBeforeTamperedRetry,"a damaged frame must fail closed into normal local extraction");
  assert.deepEqual(callsAfterTamperedRetry.slice(callsBeforeTamperedRetry,callsBeforeTamperedRetry+2),["ffprobe","ffmpeg"]);
});

test("download center splits extraction and Codex evidence analysis with model API in settings", async () => {
  const source = await readFile(new URL("../app/page.tsx", import.meta.url), "utf8");
  assert.match(source, /剧本解析 · MULTIMODAL VIDEO TO SCRIPT/);
  assert.match(source, /开始快速提取剧本/);
  assert.match(source, /开始资料库证据解析/);
  assert.match(source, /candidateJobId:job.id/);
  assert.match(source, /提取完成 · 未核证/);
  assert.doesNotMatch(source, /<option value="evidence">/);
  assert.match(source, /function LeleAnalysisSettings/);
  assert.match(source, /OpenAI 兼容 API 基础地址/);
  assert.match(source, /安装组件/);
  assert.match(source, /合并剧本\.txt/);
  assert.match(source, /我确认拥有分析这些视频的合法权利/);
  assert.match(source, /完整还原剧本\.md/);
  assert.doesNotMatch(source, /深度分段（推荐）/);
  assert.doesNotMatch(source, /恢复原始制作剧本的逐字副本/);
});
