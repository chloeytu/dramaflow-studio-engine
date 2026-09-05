import assert from "node:assert/strict";
import test from "node:test";
import { validateWritingOutput } from "../build-local/server/writing/schemas.js";

function envelope(artifactType, data) {
  return {
    schemaVersion: "1.0",
    artifactId: "artifact-1",
    artifactType,
    version: 1,
    projectId: "bfd0845f-210b-46fa-b967-d23b907d1a1d",
    generatedAt: "2026-08-02T00:00:00Z",
    sourceManifestSha256: "a".repeat(64),
    markdownSha256: "b".repeat(64),
    status: "awaiting_human",
    data,
  };
}

function validSeasonData() {
  const text = (seed, length) => seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
  const fiveEpisodeUnits = Array.from({ length: 13 }, (_, index) => {
    const episodeStart = 36 + index * 5;
    return {
      unitId: `U${String(index + 1).padStart(2, "0")}`,
      episodeStart,
      episodeEnd: episodeStart + 4,
      storyCore: "守住新家",
      coreConflict: "主角要保住水源，对手要夺走设备",
      emotionalHook: "信任遭到背叛",
      flatVersionToKill: "主角顺利修好净水设备并获得更多水",
      unitDilemma: "隐藏技术就会失去救人的机会，公开技术又会暴露新家",
      sourceFunctions: ["水源成为权力筹码", "一次背叛迫使两人重新分工"],
      candidateRemixes: [],
      selectedRemixId: null,
      selectionProof: null,
      structuralAdaptations: [],
      entryState: "上一批后果到达",
      antagonistMove: "切断退路",
      opponentCounterWant: "对手要逼主角公开技术并让全岛依赖他",
      hiddenThreadProgress: "旧敌留下证据",
      gratificationBeats: Array.from({ length: 3 }, (_, beat) => ({
        oppression: `第${beat + 1}次压制`, audienceMisread: "观众以为主角只能交出设备",
        protagonistCountermove: "主角用隐藏水路换位", visibleReaction: "对手当众失去筹码", reactionCarrier: "阶段对手和围观选手",
        payoffType: "resource_reversal", pricePaid: "营地位置暴露",
      })),
      activeCast: [
        { character: "张煜", role: "protagonist", unitWant: "守住水源", concreteAction: "反接暗管", interactionWithProtagonists: "与沈酥月分工反围猎", mainlineFunction: ["forces_choice"], unitEndState: "暴露备用水路" },
        { character: "沈酥月", role: "protagonist", unitWant: "救人又不交家底", concreteAction: "制造撤退假象", interactionWithProtagonists: "逼张煜共享决策", mainlineFunction: ["relationship_pressure"], unitEndState: "获得平等决策权" },
        { character: "阶段对手", role: "opponent", unitWant: "垄断供水", concreteAction: "切断管路并逼交设备", interactionWithProtagonists: "正面争夺水权", mainlineFunction: ["opposes_goal"], unitEndState: "当众失去筹码" },
        { character: "竞争选手", role: "rival", unitWant: "换到一份水", concreteAction: "先站对手一边后倒戈", interactionWithProtagonists: "提供带价证词", mainlineFunction: ["payoff_witness", "costly_help"], unitEndState: "欠主角一次人情" },
      ],
      supportingCharacterTurn: "竞争选手从看笑话变成公开作证，让主角的翻盘被全场看见",
      comedyBeat: { setup: "张煜逞强说不用扶", characterCollision: "沈酥月一松手他腿软跪下", visiblePunchline: "阶段对手正要放狠话，反被这一跪吓退半步", storyConsequence: "对手误判张煜要出大招，露出控制阀" },
      causalEscalation: ["诱因", "对抗", "代价", "反转", "高潮"],
      dramaticSpine: { ignite: "断水", escalate: "围营", reverse: "识破内鬼", falseWinOrLoss: "假交设备", irreversibleClimax: "公开水路" },
      falseVictory: "对手以为拿到设备",
      lowestPoint: "沈酥月被迫在救人和守家之间选",
      irreversibleChoice: "主角公开拒绝交出水源，因此暴露营地",
      concreteCost: "损失半天储水并暴露营地坐标",
      climax: "第五集夺回控制权",
      emotionalResidue: "赢了水，却再也藏不住家",
      exitState: "危机解决但暴露位置",
      nextUnitHandoff: "更强对手循迹而来",
    };
  });
  const data = {
    creativeContractVersion: 3,
    adaptationReasoningVersion: 2,
    oneSentenceStoryCore: "失去城市之家的张煜必须在围猎中守住荒岛新家，否则再次失去一切。",
    storyEngine: "资源短缺迫使建设，建设引来掠夺，反击又暴露更大价值。",
    relationshipGraph: { nodes: [{}, {}], edges: [{}] },
    castSystem: {
      retentionRule: "只保留能与双主角发生因果互动并改变主线的角色",
      deletionRule: "删后双主角目标、选择和结果都不变的独立支线删除",
      coreOpponents: [{ character: "阶段对手", tier: "arc_opponent", sourceBasis: "原著争水事件", relationToProtagonists: "争夺供水控制权", externalWant: "垄断供水", pressureOrHelpAction: "切断水路", mainlineFunctions: ["opposes_goal"], contrastAndMemoryPoint: "怕死却爱放狠话", dialogueFingerprint: "短句威胁", gratificationOrComedyFunction: "被反向水流打脸", activeUnits: ["U01"], entryDesign: "堵在阀门前", exitOrDestiny: "失去水权", retentionReason: "制造人物冲突", removalCounterfactual: "删除后只剩修水流程" }],
      supportingCharacters: [{ character: "竞争选手", tier: "supporting_rival", sourceBasis: "原著同场选手", relationToProtagonists: "先竞争后带价作证", externalWant: "换水", pressureOrHelpAction: "倒戈作证", mainlineFunctions: ["payoff_witness"], contrastAndMemoryPoint: "嘴硬但怕断水", dialogueFingerprint: "先嘲后改口", gratificationOrComedyFunction: "放大打脸反应", activeUnits: ["U01"], entryDesign: "围观断水", exitOrDestiny: "欠下人情", retentionReason: "承载可见反应", removalCounterfactual: "翻盘无人见证，爽点落空" }],
      legacyCharacters: [],
    },
    characterDestinyMap: [{}, {}],
    antagonistContinuationPlan: [{}],
    hiddenThreadPayoffPlan: [{}],
    legacyThreadDispositionPlan: [{
      threadId: "A01",
      action: "continue",
      lastEvidence: "EP26",
      reason: "继续制造资源争夺",
      targetEpisode: 40,
    }],
    totalEpisodes: 100,
    seasonDurationSeconds: 7200,
    first35DurationSeconds: 2868,
    remainingDurationSeconds: 4332,
    arcs: Array.from({ length: 8 }, () => ({})),
    fiveEpisodeUnits,
    emotionalCurve: Array.from({ length: 13 }, () => ({})),
    endingDesign: {
      ultimateConflict: "守家决战",
      protagonistChoice: "不再逃跑",
      materialOutcome: "营地保住",
      relationshipOutcome: "共同选择家",
      antagonistAndThreadClosure: "旧敌线闭环",
      seasonClosure: "新家成立",
      nextSeasonWindow: "岛屿真相",
    },
    episodeBudgets: Array.from({ length: 65 }, (_, index) => ({
      episode: 36 + index,
      seconds: 36 + index < 78 ? 67 : 66,
    })),
    resourceCurve: [],
    abilityCurve: [],
    relationshipCurve: [],
  };
  data.architectureRevision = "source-driven-120m-v1";
  data.sourceContextSha256 = "c".repeat(64);
  data.scopeStatement = text("整季固定覆盖EP01–100与7200秒，EP36–40只作旧线桥接收口，后续必须由原著事件图谱驱动。", 160);
  data.fullSeasonStorySkeleton = text("双主角从城市失家走到荒岛共同建家，每次技术成果都会引来新的争夺，他们必须在资源、关系和安全之间作出带代价的选择。", 4300);
  data.oneSentenceStoryCore = text("失去城市之家的张煜与拒绝家族安排的沈酥月，被迫在荒岛共同建家，并在每次成果引来围猎时学会共同选择与付出代价。", 80);
  data.storyEngine = text("资源缺口迫使双主角完成可测成果，成果暴露价值后引来对手主动争夺，两人在保护、公开和进度之间产生分歧，最后以分工翻转局势，却必须承担物资、能力或关系代价，并把后果交给下一段故事。", 300);
  data.relationshipHumanGuide = text("人物关系只记录会改变双主角目标和选择的人。张煜以技术推进建家却习惯独扛，沈酥月以判断和行动争取共同决策；核心对手主动争夺资源，阶段对手完成单元冲突后退出，有效配角交付信息、带价帮助或公众反应。", 1100);
  const node = (id, name, tier) => ({
    id, name, tier,
    originalIdentity: text(`${name}的原著身份与前35集状态清楚可核，`, 45),
    wantAndLogic: text(`${name}有自己的外部欲望，并因现实压力采取主动行动，`, 65),
    mainlineFunction: text(`${name}的行动会改变双主角的目标、选择或结果，`, 65),
    dialogueStyle: text(`${name}遵循原著声音并用生活化完整口语表达，`, 45),
    seasonPath: text(`${name}从明确入口进入，在完成选择与代价后抵达可核验的本季结局，`, 80),
    sourceBasis: ["原著第1–220章"],
  });
  data.relationshipGraph = {
    nodes: [
      node("ZY", "张煜", "protagonist"),
      node("SSY", "沈酥月", "protagonist"),
      node("OPP", "核心对手", "core_opponent"),
      node("WIT", "见证配角", "witness_reaction"),
      node("PETS", "小肥阿花阿珍", "pet_companion"),
    ],
    edges: [
      ["ZY", "SSY"], ["OPP", "ZY"], ["WIT", "SSY"], ["PETS", "ZY"],
    ].map(([from, to]) => ({
      from, to, relationshipType: "因果互动关系",
      startState: text("开始阶段双方目标并不一致，彼此都有保留，", 40),
      mutualNeedAndConflict: text("双方需要对方提供关键能力，却会因资源、保护和决定权产生真实冲突，", 65),
      concreteProgression: ["第一次主动行动直接改变双方现场力量关系", "第二次艰难选择让双方付出无法撤回的具体代价", "第三次共同合作形成下一阶段能够验证的新关系状态"],
      endState: text("最终以可见行动形成新的稳定关系，但仍保留后续问题，", 45),
    })),
  };
  const dna = (character) => ({
    character,
    sourceSamples: Array.from({ length: 8 }, (_, index) => ({ chapter: index + 1, quote: `${character}原著口语样本${index + 1}`, chineseCharacters: 10 })),
    shortDramaAnchors: Array.from({ length: 5 }, (_, index) => `EP0${index + 1}短剧口语锚点`),
    speechFingerprint: text(`${character}会先回应眼前的人和物，再用反问、停顿和生活用词表达判断，`, 70),
    usageRule: text(`先按${character}原著台词声音写完整口语，再按自然呼吸拆分，35字只作朗读提醒而不自动退稿，`, 75),
  });
  data.dialogueDna = [dna("张煜"), dna("沈酥月")];
  data.characterDestinyMap = ["张煜", "沈酥月"].map((character) => ({
    character,
    sourceDestiny: text(`${character}在原著中的核心命运保持不变，`, 30),
    seasonEnd: text(`${character}在本季完成一次明确选择并留下可见结果，`, 45),
    protected: text(`${character}的人设、核心关系和最终命运不得未经批准改变，`, 40),
  }));
  data.antagonistContinuationPlan = ["核心对手", "阶段对手"].map((antagonist, index) => ({
    antagonist, category: index ? "arc" : "core", episodeRange: index ? "EP41–45" : "EP36–100",
    progression: text(`${antagonist}因自己的欲望主动施压，主角改变方案后完成反制并承担新的后果，`, 90),
    sourceBasis: ["原著完整事件"],
    exitOrCarry: text(`${antagonist}完成阶段作用后获得明确结算或进入下一季窗口，`, 45),
  }));
  data.hiddenThreadPayoffPlan = [{
    thread: "资源主人线", introduction: "原著箱体首次出现",
    physicalSeed: "带编号的金属箱、同款弹壳与被圈出的具体路线图",
    payoff: text("箱体编号在季终观察点再次出现，证明追索者已经找到新地基路线，", 50),
    status: "Linked",
  }];
  data.sourceMaterialAllocation = Array.from({ length: 20 }, (_, index) => ({
    macroEventId: `ME-C${String(index + 1).padStart(4, "0")}-C${String(index + 2).padStart(4, "0")}-${String(index + 1).padStart(2, "0")}`,
    title: `原著完整事件${index + 1}`,
    chapterRange: `C${index + 1}–C${index + 2}`,
    usage: index < 8 ? "frozen_ep01_35" : index === 8 ? "bridge_ep36_40" : "preserve_full",
    episodeRange: index < 8 ? "EP01–35" : `EP${36 + (index - 8) * 5}–${40 + (index - 8) * 5}`,
    storyFunction: text("保留原著人物选择、冲突、结果和后果，使其成为本季双主角行动的直接因果，", 70),
    structuralDecisionIds: [],
  }));
  const arcRanges = [[1, 10, 720], [11, 20, 720], [21, 35, 1080], [36, 50, 1080], [51, 60, 720], [61, 75, 1080], [76, 90, 1080], [91, 100, 720]];
  data.arcs = arcRanges.map(([episodeStart, episodeEnd, targetSeconds], index) => ({
    arcId: `A${String(index + 1).padStart(2, "0")}`, name: `第${index + 1}段完整故事`, episodeStart, episodeEnd, targetSeconds,
    sourceMacroEventIds: [data.sourceMaterialAllocation[index].macroEventId], sourceChapterRange: { start: index + 1, end: index + 10 },
    arcSynopsis: text("本弧从上段后果出发，对手因自身欲望采取行动，双主角先误判局势，再围绕同一目标发生选择冲突；具体成果改变力量关系，胜利同时产生物资或关系代价，最终把未解决的物理问题交给下一弧。", 460),
    coreConflict: text("双主角要守住共同成果，对手要夺取控制权，双方无法同时得到目标，", 75),
    causalProgression: Array.from({ length: 5 }, (_, step) => `第${step + 1}步状态改变直接迫使下一步行动发生`),
    protagonistChoice: text("双主角放弃眼前最快的方案，选择共同承担风险并保住长期目标，", 55),
    climaxAndPayoff: text("对手误判后被主角用前置物件翻转局势，旁观者当场改口，胜利结果可测，", 70),
    emotionalTurn: text("张煜从独扛转向共享判断，沈酥月从被保护者转为共同决策者，", 55),
    costAndResidue: text("成果保住但位置暴露、物资减少，新的对手因此获得行动理由，", 55),
    nextArcHandoff: text("上段留下的具体物件和未偿后果直接触发下一段冲突，", 45),
    activeCharacterIds: ["ZY", "SSY", "OPP"],
  }));
  for (const unit of data.fiveEpisodeUnits) {
    unit.title = `第${unit.unitId.slice(1)}单元守家抉择`;
    unit.unitSynopsis = text("上一集留下的资源缺口迫使双主角立刻行动，对手因自己的利益切断退路。张煜想用技术快速解决，沈酥月要求先保护人和共同成果，两人的争执改变执行方案。中段对手误以为主角只能交出设备，主角利用前置物件和有效配角提供的信息翻转筹码，却损失储备并暴露营地。第五集完成阶段结算，同时把具体后果交给下一单元。", 360);
    unit.storyCore = text("双主角必须在守住共同家与帮助眼前的人之间作出不可撤回的选择，并为赢付出真实代价，", 75);
    unit.coreConflict = text("张煜与沈酥月要守住水源和共同决定权，阶段对手要垄断设备并迫使他们公开路线，双方争夺的是谁能决定资源如何使用，", 105);
    unit.emotionalHook = text("张煜再次想独扛时双腿发软跪下，沈酥月没有只扶他，而是接过现场决定并逼他真正信任她，", 75);
    unit.flatVersionToKill = text("禁止把本单元写成主角顺利完成一项技术任务并受到夸奖，那样没有人的反向欲望、误判、选择和后果，", 80);
    unit.unitDilemma = text("公开技术可以救下眼前的人却会暴露共同家，隐藏技术可以守家却会让无辜者失去水源，两边都真实可行且都带代价，", 95);
    const index = Number(unit.unitId.slice(1)) - 1;
    unit.sourceMacroEventIds = [data.sourceMaterialAllocation[Math.min(index + 7, 19)].macroEventId];
    unit.sourceEventIds = ["SE-C0001-001", "SE-C0001-002"];
    unit.sourceChapterRange = { start: index + 1, end: index + 5 };
    unit.sourceUseReason = text("选择这组原著事件，是因为其中完整的人物欲望、对手施压、主角选择和结果能够服务五集核心；调序只为让冲突前置并形成连续钩子，", 100);
    unit.episodeSkeletons = Array.from({ length: 5 }, (_, offset) => ({
      episode: unit.episodeStart + offset,
      coreEvent: text(`承接上一集具体后果，第${offset + 1}集让对手采取主动行动，双主角围绕同一目标改变方案，并在结尾前让信息、资源、力量或关系发生不可逆变化。`, 115),
      emotionalExplosion: text(`张煜与沈酥月因保护和决定权正面碰撞，最终用动作而非作者总结交付人物变化，`, 60),
      endHook: text(`一个已经出现的具体物件突然改变状态，迫使下一集立刻处理同一个问题，`, 45),
      protagonistPresence: {
        protagonists: [offset % 2 === 0 ? "张煜" : "沈酥月"],
        currentTimelineVisibleAction: text("主角在当前时空检查物件并作出可见选择，", 35),
        plotEffect: text("这一选择改变资源状态并直接制造下一集义务，", 35),
      },
    }));
  }
  data.emotionalCurve = Array.from({ length: 13 }, (_, index) => ({
    unitId: `U${String(index + 1).padStart(2, "0")}`,
    externalPressure: Math.min(10, 4 + index), relationshipTemperature: Math.min(10, index),
    trigger: text("对手主动改变资源状态，迫使双主角当场调整目标和分工，", 45),
    internalShift: text("张煜减少独扛，沈酥月取得更多共同决策权，两人的价值观通过选择发生可见移动，", 70),
    audienceLanding: text("观众获得一次带代价的翻盘，并看见下一单元必须兑现的具体后果，", 50),
  }));
  data.endingDesign.fullEndingSequence = text("季终从上一集的设备故障开始，张煜想靠能力硬扛却双腿发软跪下，沈酥月按下停机并重新分配受力。两人先受控放下材料，接受进度损失，再由沈酥月接管口令，张煜负责计算。固定三宠通过示警和守位提供证据但不攻击人类。第二轮实载成功后，二人按共同图纸修正管沟和宠物位，把第一块基准石共同按下。观众看到城市房贷旧物与荒岛新基石形成回扣，证明家来自共同选择而非一个人自毁。远处出现具体观察标记和枪声，留下资源主人追索路线，房屋仍未完成，下一季问题清楚可兑现。", 700);
  return data;
}

test("accepts a season plan with story core, 13 five-episode units, emotional curve and ending", () => {
  const parsed = validateWritingOutput("season_architecture", envelope("season-plan", validSeasonData()));
  assert.equal(parsed.data.fiveEpisodeUnits.length, 13);
});

function addConcreteStructuralAdaptation(season) {
  const unit = season.fiveEpisodeUnits[0];
  unit.candidateRemixes = [
    { id: "RMX-A", premise: "保留原著先发现断水、再追到阀门并正面夺回供水的顺序", eventOrder: ["发现断水", "追查阀门", "正面夺水"], eventTransformations: ["只压缩沿路搜索和重复修管过程"], viewerKnowledgeTiming: "观众与主角同时知道阀门被占，不保留幕后信息差", protagonistChoice: "张煜决定直接抢回阀门，沈酥月只负责掩护撤退路线", pressureAction: "阶段对手守住阀门并当面要求主角交出净水设备", dramaticGain: "原著事实最稳定，技术因果容易理解，但对手出现较晚，主角前半集缺少必须立即选择的压力", continuityCost: "无需额外补缝，却会让前两集偏向追查与修理流程", rejectedTradeoff: "没有利用上一集已经暴露的地图红圈，五集开场压力不够集中" },
    { id: "RMX-B", premise: "先让对手拿地图红圈堵营，再倒查他如何切断阀门形成反围猎", eventOrder: ["对手持图堵营", "发现断水机关", "反向引流翻盘"], eventTransformations: ["把阀门真相后置成主角反击所需的信息"], viewerKnowledgeTiming: "观众开场先看见对手有营地红圈，却到张煜拆开断管时才知道图从阀门泄露", protagonistChoice: "张煜必须在藏住备用水路与立刻救回断水的人之间选择，沈酥月取得启用暗管的决定权", pressureAction: "阶段对手拿着地图堵住营门，同时关闭阀门逼主角公开备用水路", dramaticGain: "同一张地图同时兑现上集钩子、制造围营压力并把修水变成人的选择，翻盘后位置暴露成为下一集硬后果", continuityCost: "阀门事件被后置，必须补出地图如何从阀门控制点流到对手手中", rejectedTradeoff: "这是选中方案；代价可由阀门绳结和地图水渍两处物证补齐" },
    { id: "RMX-C", premise: "先让缺水伤及围观选手，再以是否救对手制造公开道德选择", eventOrder: ["围观者缺水倒下", "主角争论是否公开暗管", "救人后追查阀门"], eventTransformations: ["把阀门争夺延后为救人后的责任追查"], viewerKnowledgeTiming: "观众先知道有人受困，却暂时不知道断水是阶段对手故意制造", protagonistChoice: "沈酥月要求先救人，张煜担心公开暗管会永久暴露新家", pressureAction: "阶段对手躲在围观者背后煽动众人逼主角交出设备", dramaticGain: "情绪两难更强，能突出双主角价值观，但反派藏得过久会削弱男频正面对抗和前两集爽点", continuityCost: "必须新增受困者和公开围观场面，增加角色、场景与后续安置成本", rejectedTradeoff: "五集只有约三百多秒，新增群体救援会挤掉EP35旧线收束和三宠状态结算" },
  ];
  unit.selectedRemixId = "RMX-B";
  unit.selectionProof = {
    sourceBaseline: "原著按发现断水、沿路追查、找到阀门、正面夺回供水推进，冲突成立但对手要到追查后半才进入现场，地图红圈也不能在开场兑现。",
    ifKeepSourceOrder: "前两集会先花时间检查管路和寻找阀门，EP35留下的围营风险不能立即落地，五集共同问题要到中段才出现。",
    whySelectedWinsHere: "RMX-B让地图红圈在EP36第一场就变成对手堵营的动作，再用断水逼双主角决定是否公开暗管；它同时偿还EP35钩子、保留原著水权争夺并让胜利产生营地暴露，功能比另两案集中。",
    uniqueStoryEvidence: ["EP35已经留下营地可能被追踪的可见后果", "原著断水与阀门事件能提供地图水渍和绳结两件因果物证"],
    rejectedOptionReasons: [
      { remixId: "RMX-A", reason: "原顺序要到追查后半才让对手入场，无法在EP36立即兑现围营压力。" },
      { remixId: "RMX-C", reason: "新增群体救援会挤占旧线收束，并把阶段对手隐藏太久，五集男频反击不足。" },
    ],
  };
  unit.structuralAdaptations = [{
    decisionId: "SAD-U01-01", operation: "reorder", sourceEventIds: ["SE-C0001-001", "SE-C0001-002"],
    sourceOrder: ["发现断水", "追查阀门", "对手现身"], adaptedOrder: ["对手持图堵营", "发现断水机关", "反向引流"],
    exactChange: "把阶段对手持地图堵营前置到EP36开场，把发现阀门机关后置为张煜反击所需的新信息。",
    preservedSourceFunctions: ["断水迫使主角争夺水权", "阀门控制权决定供水结果"],
    whyNeededHere: "EP35已经留下营地暴露风险，若先修管再见敌会悬空这个钩子；前置堵营能立刻迫使双主角在藏家与救水之间选择。",
    ifUnchanged: "EP36前半只剩检查管路与追踪脚印，旧反派和地图威胁不能落地，五集核心冲突延迟到第三集。",
    characterIntegrity: [{ character: "张煜", sourceDrive: "用技术保住共同生存资源", preservedByAction: "他仍以拆管和反向引流解决问题，但必须接受沈酥月决定是否暴露暗管" }],
    continuityRepairs: [{ brokenOrMovedLink: "原著先发现阀门才知道有人控制供水", repairBeat: "地图边缘保留阀门水渍，断管内留下同款绳结，让张煜从物证倒推出控制点", payoffEpisode: 37 }],
    targetEpisodes: [36, 37], selectedRemixId: "RMX-B",
  }];
  season.sourceMaterialAllocation[0].structuralDecisionIds = ["SAD-U01-01"];
  season.sourceMaterialAllocation[0].usage = "approved_rewrite";
  return season;
}

test("rejects a future episode skeleton without an effective protagonist appearance", () => {
  const season = validSeasonData();
  delete season.fiveEpisodeUnits[5].episodeSkeletons[0].protagonistPresence;
  assert.throws(() => validateWritingOutput("season_architecture", envelope("season-plan", season)));
});

test("accepts a concrete structural adaptation that is traceable and conditional", () => {
  const parsed = validateWritingOutput("season_architecture", envelope("season-plan", addConcreteStructuralAdaptation(validSeasonData())));
  assert.equal(parsed.data.fiveEpisodeUnits[0].structuralAdaptations[0].decisionId, "SAD-U01-01");
});

test("rejects template-only structural reasoning", () => {
  const season = addConcreteStructuralAdaptation(validSeasonData());
  season.fiveEpisodeUnits[0].structuralAdaptations[0].whyNeededHere = "提升节奏";
  assert.throws(() => validateWritingOutput("season_architecture", envelope("season-plan", season)));
});

test("rejects adaptation essays when a unit keeps source causality", () => {
  const season = validSeasonData();
  season.fiveEpisodeUnits[0].candidateRemixes = [{}, {}, {}];
  assert.throws(() => validateWritingOutput("season_architecture", envelope("season-plan", season)));
});

test("rejects the old flat season-plan shape", () => {
  const flat = validSeasonData();
  delete flat.fiveEpisodeUnits;
  assert.throws(() => validateWritingOutput("season_architecture", envelope("season-plan", flat)));
});

test("rejects a close-and-fade shortcut without a causal mini-ending", () => {
  const season = validSeasonData();
  season.legacyThreadDispositionPlan[0].action = "close_and_fade";
  assert.throws(() => validateWritingOutput("season_architecture", envelope("season-plan", season)));
});
