import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

type JsonObject = Record<string, unknown>;

export interface ConcatFullClipExpectation {
  sourcePath: string;
  durationUs: number;
  timelineStartUs: number;
  sourceVolume: number;
  scale: number;
  transformX: number;
  transformY: number;
  rotation: number;
}

export interface StagingCaptionExpectation {
  text: string;
  startUs: number;
  durationUs: number;
  transformY: number;
  maxCharacters: number;
}

export interface StagingAudioKeyframeExpectation {
  timeOffsetUs: number;
  volume: number;
}

export interface StagingAudioExpectation {
  kind: "voice" | "sfx" | "music";
  sourcePath: string;
  startUs: number;
  durationUs: number;
  volume: number;
  fadeInUs: number;
  fadeOutUs: number;
  volumeKeyframes: StagingAudioKeyframeExpectation[];
}

export interface ConcatFullClipsStagingExpectation {
  fps: number;
  durationUs: number;
  clips: ConcatFullClipExpectation[];
  captions?: StagingCaptionExpectation[];
  audioTracks?: StagingAudioExpectation[];
}

export interface ConcatFullClipsStagingEvidence {
  videoTrackCount: number;
  videoSegmentCount: number;
  durationUs: number;
  allSourceStartsZero: true;
  allSourceDurationsExact: true;
  allTargetBoundariesExact: true;
  allSpeedsOne: true;
  allCanonicalJsonTypes: true;
  captionTrackCount: number;
  captionSegmentCount: number;
  allCaptionsAtSystemDefaultPosition: true;
  allCaptionsCanonical: true;
  audioTrackCount: number;
  audioSegmentCount: number;
  allAudioSegmentsSourceAligned: true;
  allAudioSegmentsCanonical: true;
  allAudioAutomationExact: true;
}

function objectValue(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return value as JsonObject;
}

function arrayValue(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是 JSON 数组`);
  return value;
}

function exactNumber(value: unknown, expected: number, label: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value !== expected) {
    throw new Error(`${label} 必须是数值 ${expected}`);
  }
  return value;
}

function exactInteger(value: unknown, expected: number, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value !== expected) {
    throw new Error(`${label} 必须是精确整数微秒 ${expected}`);
  }
  return value;
}

function exactBoolean(value: unknown, expected: boolean, label: string) {
  if (typeof value !== "boolean" || value !== expected) {
    throw new Error(`${label} 必须是布尔值 ${String(expected)}`);
  }
}

function nonnegativeInteger(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负安全整数`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} 必须是正安全整数`);
  }
  return value;
}

function nonemptyString(value: unknown, label: string) {
  if (typeof value !== "string" || !value) throw new Error(`${label} 必须是非空字符串`);
  return value;
}

function validateConstantSpeedMaterial(material: JsonObject | undefined, label: string) {
  if (!material || material.type !== "speed" || material.speed !== 1 || material.mode !== 0 ||
    material.curve_speed !== null) throw new Error(`${label}速度材料不是 canonical 固定 1×`);
}

function canonicalPath(value: unknown, label: string) {
  if (typeof value !== "string" || !value) throw new Error(`${label} 必须是非空路径字符串`);
  return existsSync(value) ? realpathSync(value) : resolve(value);
}

/**
 * Fail-closed validation for the hidden worker output. This runs before the
 * staging directory can be atomically renamed into Jianying's visible draft
 * root. All timeline comparisons intentionally use raw JSON values and exact
 * integer microseconds; probe tolerances are not valid edit tolerances.
 */
export function validateConcatFullClipsStaging(
  rawContent: unknown,
  expected: ConcatFullClipsStagingExpectation,
): ConcatFullClipsStagingEvidence {
  const content = objectValue(rawContent, "draft_content.json");
  exactNumber(content.fps, expected.fps, "草稿 fps");
  exactInteger(content.duration, expected.durationUs, "草稿总时长");

  const materials = objectValue(content.materials, "草稿 materials");
  const allowedNonEmptyMaterialCategories = new Set(["videos", "texts", "audios", "speeds", "audio_fades"]);
  const forbiddenMaterialCategories = Object.entries(materials)
    .filter(([, value]) => Array.isArray(value) && value.length > 0)
    .map(([category]) => category)
    .filter((category) => !allowedNonEmptyMaterialCategories.has(category));
  if (forbiddenMaterialCategories.length) {
    throw new Error(`草稿含有非计划编辑材料：${forbiddenMaterialCategories.join("、")}`);
  }

  const tracks = arrayValue(content.tracks, "草稿 tracks").map((track, index) =>
    objectValue(track, `草稿轨道 ${index + 1}`));
  const nonCanonicalTrackTypes = [...new Set(tracks.map((track) => track.type)
    .filter((type) => type !== "video" && type !== "text" && type !== "audio"))];
  if (nonCanonicalTrackTypes.length) throw new Error("草稿含有非 video/text/audio 轨道");
  const videoTracks = tracks.filter((track) => track.type === "video");
  if (videoTracks.length !== 1) throw new Error("草稿必须且只能有一条视频主轨");
  const videoTrack = videoTracks[0];
  exactNumber(videoTrack.attribute, 0, "视频主轨 attribute");
  exactNumber(videoTrack.flag, 0, "视频主轨 flag");
  const segments = arrayValue(videoTrack.segments, "视频主轨 segments").map((segment, index) =>
    objectValue(segment, `视频片段 ${index + 1}`));
  if (segments.length !== expected.clips.length) throw new Error("草稿视频片段数量与完整素材清单不一致");

  const videoMaterials = arrayValue(materials.videos, "视频 materials.videos").map((material, index) =>
    objectValue(material, `视频素材 ${index + 1}`));
  if (videoMaterials.length !== expected.clips.length) throw new Error("草稿视频素材数量与完整素材清单不一致");
  const speedMaterials = arrayValue(materials.speeds, "速度 materials.speeds").map((material, index) =>
    objectValue(material, `速度素材 ${index + 1}`));
  const textMaterials = arrayValue(materials.texts, "字幕 materials.texts").map((material, index) =>
    objectValue(material, `字幕素材 ${index + 1}`));
  const audioMaterials = arrayValue(materials.audios, "声音 materials.audios").map((material, index) =>
    objectValue(material, `声音素材 ${index + 1}`));
  const fadeMaterials = arrayValue(materials.audio_fades, "淡化 materials.audio_fades").map((material, index) =>
    objectValue(material, `淡化素材 ${index + 1}`));
  const materialById = new Map(videoMaterials.map((material) => [String(material.id ?? ""), material]));
  const speedById = new Map(speedMaterials.map((material) => [String(material.id ?? ""), material]));
  const textById = new Map(textMaterials.map((material) => [String(material.id ?? ""), material]));
  const audioById = new Map(audioMaterials.map((material) => [String(material.id ?? ""), material]));
  const fadeById = new Map(fadeMaterials.map((material) => [String(material.id ?? ""), material]));

  for (let index = 0; index < expected.clips.length; index += 1) {
    const expectation = expected.clips[index];
    const segment = segments[index];
    const label = `草稿第 ${index + 1} 个视频片段`;
    if (typeof segment.material_id !== "string" || !segment.material_id) {
      throw new Error(`${label} material_id 必须是非空字符串`);
    }
    const material = materialById.get(segment.material_id);
    if (!material) throw new Error(`${label} 未引用对应视频素材`);
    const materialPath = canonicalPath(material.path || material.media_path, `${label}素材路径`);
    if (materialPath !== canonicalPath(expectation.sourcePath, `${label}批准源路径`)) {
      throw new Error(`${label}没有引用对应的完整源文件`);
    }
    exactInteger(material.duration, expectation.durationUs, `${label}素材登记时长`);

    const source = objectValue(segment.source_timerange, `${label} source_timerange`);
    const target = objectValue(segment.target_timerange, `${label} target_timerange`);
    exactInteger(source.start, 0, `${label}源起点`);
    exactInteger(source.duration, expectation.durationUs, `${label}源时长`);
    exactInteger(target.start, expectation.timelineStartUs, `${label}时间线起点`);
    exactInteger(target.duration, expectation.durationUs, `${label}目标时长`);
    exactBoolean(segment.visible, true, `${label} visible`);
    exactBoolean(segment.reverse, false, `${label} reverse`);
    exactNumber(segment.speed, 1, `${label} speed`);
    exactNumber(segment.volume, expectation.sourceVolume, `${label}原音音量`);

    const commonKeyframes = arrayValue(segment.common_keyframes, `${label} common_keyframes`);
    const keyframeRefs = arrayValue(segment.keyframe_refs, `${label} keyframe_refs`);
    if (commonKeyframes.length || keyframeRefs.length) throw new Error(`${label}含有视频关键帧`);
    const extraRefs = arrayValue(segment.extra_material_refs, `${label} extra_material_refs`);
    if (extraRefs.length !== 1 || typeof extraRefs[0] !== "string" || !extraRefs[0]) {
      throw new Error(`${label}必须只引用一个固定 1× 速度素材`);
    }
    validateConstantSpeedMaterial(speedById.get(extraRefs[0]), label);

    const clip = objectValue(segment.clip, `${label} clip`);
    exactNumber(clip.alpha, 1, `${label} alpha`);
    const flip = objectValue(clip.flip, `${label} flip`);
    exactBoolean(flip.horizontal, false, `${label}水平翻转`);
    exactBoolean(flip.vertical, false, `${label}垂直翻转`);
    const scale = objectValue(clip.scale, `${label} scale`);
    exactNumber(scale.x, expectation.scale, `${label} scale.x`);
    exactNumber(scale.y, expectation.scale, `${label} scale.y`);
    const transform = objectValue(clip.transform, `${label} transform`);
    exactNumber(transform.x, expectation.transformX, `${label} transform.x`);
    exactNumber(transform.y, expectation.transformY, `${label} transform.y`);
    exactNumber(clip.rotation, expectation.rotation, `${label} rotation`);

    const crop = objectValue(material.crop, `${label}素材 crop`);
    exactNumber(crop.upper_left_x, 0, `${label} crop.upper_left_x`);
    exactNumber(crop.upper_left_y, 0, `${label} crop.upper_left_y`);
    exactNumber(crop.upper_right_x, 1, `${label} crop.upper_right_x`);
    exactNumber(crop.upper_right_y, 0, `${label} crop.upper_right_y`);
    exactNumber(crop.lower_left_x, 0, `${label} crop.lower_left_x`);
    exactNumber(crop.lower_left_y, 1, `${label} crop.lower_left_y`);
    exactNumber(crop.lower_right_x, 1, `${label} crop.lower_right_x`);
    exactNumber(crop.lower_right_y, 1, `${label} crop.lower_right_y`);
    exactNumber(material.crop_scale, 1, `${label}素材 crop_scale`);
  }

  const expectedCaptions = expected.captions ?? [];
  const textTracks = tracks.filter((track) => track.type === "text");
  if (textTracks.length !== (expectedCaptions.length ? 1 : 0)) {
    throw new Error(`草稿字幕轨数量 ${textTracks.length} 与计划不一致`);
  }
  const textSegments = textTracks.flatMap((track, trackIndex) => {
    exactNumber(track.attribute, 0, `字幕轨 ${trackIndex + 1} attribute`);
    exactNumber(track.flag, 0, `字幕轨 ${trackIndex + 1} flag`);
    if (track.name !== "captions") throw new Error(`字幕轨 ${trackIndex + 1} 名称必须是 captions`);
    return arrayValue(track.segments, `字幕轨 ${trackIndex + 1} segments`).map((segment, segmentIndex) =>
      objectValue(segment, `字幕片段 ${segmentIndex + 1}`));
  });
  if (textSegments.length !== expectedCaptions.length || textMaterials.length !== expectedCaptions.length) {
    throw new Error("草稿字幕片段或素材数量与字幕计划不一致");
  }
  for (let index = 0; index < expectedCaptions.length; index += 1) {
    const expectation = expectedCaptions[index];
    const segment = textSegments[index];
    const label = `草稿第 ${index + 1} 条字幕`;
    const materialId = nonemptyString(segment.material_id, `${label} material_id`);
    const material = textById.get(materialId);
    if (!material) throw new Error(`${label}未引用对应字幕素材`);
    if (material.type !== "text") throw new Error(`${label}素材类型不是 text`);
    exactNumber(material.global_alpha, 1, `${label}素材 global_alpha`);
    const contentText = nonemptyString(material.content, `${label}素材 content`);
    let textContent: JsonObject;
    try { textContent = objectValue(JSON.parse(contentText), `${label}文本内容`); }
    catch { throw new Error(`${label}文本内容不是合法 JSON`); }
    if (textContent.text !== expectation.text) throw new Error(`${label}文本与字幕计划不一致`);
    if (Array.from(expectation.text).length > expectation.maxCharacters) {
      throw new Error(`${label}超过冻结单行字数`);
    }
    const styles = arrayValue(textContent.styles, `${label} styles`);
    if (!styles.length) throw new Error(`${label}缺少文本样式`);
    const style = objectValue(styles[0], `${label}首个文本样式`);
    const fill = objectValue(style.fill, `${label} fill`);
    exactNumber(fill.alpha, 1, `${label} fill.alpha`);
    const fillContent = objectValue(fill.content, `${label} fill.content`);
    const solid = objectValue(fillContent.solid, `${label} solid`);
    exactNumber(solid.alpha, 1, `${label} solid.alpha`);

    const target = objectValue(segment.target_timerange, `${label} target_timerange`);
    exactInteger(target.start, expectation.startUs, `${label}开始时间`);
    exactInteger(target.duration, expectation.durationUs, `${label}时长`);
    if (segment.source_timerange !== null) throw new Error(`${label} source_timerange 必须为 null`);
    exactBoolean(segment.visible, true, `${label} visible`);
    exactBoolean(segment.reverse, false, `${label} reverse`);
    exactNumber(segment.speed, 1, `${label} speed`);
    exactNumber(segment.volume, 1, `${label} volume`);
    nonnegativeInteger(segment.render_index, `${label} render_index`);
    nonnegativeInteger(segment.track_render_index, `${label} track_render_index`);
    const commonKeyframes = arrayValue(segment.common_keyframes, `${label} common_keyframes`);
    const keyframeRefs = arrayValue(segment.keyframe_refs, `${label} keyframe_refs`);
    if (commonKeyframes.length || keyframeRefs.length) throw new Error(`${label}含有关键帧`);
    const extraRefs = arrayValue(segment.extra_material_refs, `${label} extra_material_refs`);
    if (extraRefs.some((id) => typeof id !== "string" || !id)) {
      throw new Error(`${label} extra_material_refs 必须是非空字符串数组`);
    }
    const clip = objectValue(segment.clip, `${label} clip`);
    exactNumber(clip.alpha, 1, `${label} alpha`);
    exactNumber(clip.rotation, 0, `${label} rotation`);
    const flip = objectValue(clip.flip, `${label} flip`);
    exactBoolean(flip.horizontal, false, `${label}水平翻转`);
    exactBoolean(flip.vertical, false, `${label}垂直翻转`);
    const scale = objectValue(clip.scale, `${label} scale`);
    exactNumber(scale.x, 1, `${label} scale.x`);
    exactNumber(scale.y, 1, `${label} scale.y`);
    const transform = objectValue(clip.transform, `${label} transform`);
    exactNumber(transform.x, 0, `${label} transform.x`);
    exactNumber(transform.y, expectation.transformY, `${label}系统默认 transform_y`);
  }

  const expectedAudioTracks = expected.audioTracks ?? [];
  const audioTracks = tracks.filter((track) => track.type === "audio");
  const audioSegments = audioTracks.flatMap((track, trackIndex) => {
    exactNumber(track.attribute, 0, `声音轨 ${trackIndex + 1} attribute`);
    exactNumber(track.flag, 0, `声音轨 ${trackIndex + 1} flag`);
    if (!/^audio_(voice|sfx|music)(?:_[2-9][0-9]*)?$/u.test(String(track.name ?? ""))) {
      throw new Error(`声音轨 ${trackIndex + 1} 名称不是 canonical lane`);
    }
    const kind = /^audio_(voice|sfx|music)/u.exec(String(track.name))?.[1] as StagingAudioExpectation["kind"];
    return arrayValue(track.segments, `声音轨 ${trackIndex + 1} segments`).map((segment, segmentIndex) => ({
      kind,
      segment: objectValue(segment, `声音片段 ${segmentIndex + 1}`),
    }));
  });
  if (audioSegments.length !== expectedAudioTracks.length || audioMaterials.length !== expectedAudioTracks.length) {
    throw new Error("草稿声音片段或素材数量与声音计划不一致");
  }
  const unusedAudioSegments = new Set(audioSegments.map((_, index) => index));
  for (let index = 0; index < expectedAudioTracks.length; index += 1) {
    const expectation = expectedAudioTracks[index];
    const expectedPath = canonicalPath(expectation.sourcePath, `声音计划第 ${index + 1} 条路径`);
    const actualIndex = [...unusedAudioSegments].find((candidateIndex) => {
      const candidate = audioSegments[candidateIndex];
      const material = audioById.get(String(candidate.segment.material_id ?? ""));
      const materialPath = material?.path || material?.media_path;
      return candidate.kind === expectation.kind && typeof materialPath === "string" &&
        canonicalPath(materialPath, `声音片段 ${candidateIndex + 1} 路径`) === expectedPath &&
        (candidate.segment.target_timerange as JsonObject | undefined)?.start === expectation.startUs;
    });
    if (actualIndex === undefined) throw new Error(`草稿缺少声音计划第 ${index + 1} 条对应片段`);
    unusedAudioSegments.delete(actualIndex);
    const segment = audioSegments[actualIndex].segment;
    const label = `草稿声音计划第 ${index + 1} 条`;
    const materialId = nonemptyString(segment.material_id, `${label} material_id`);
    const material = audioById.get(materialId);
    if (!material) throw new Error(`${label}未引用对应声音素材`);
    if (material.type !== "extract_music") throw new Error(`${label}素材类型不是 extract_music`);
    positiveInteger(material.duration, `${label}素材 duration`);
    arrayValue(material.wave_points, `${label}素材 wave_points`);

    const target = objectValue(segment.target_timerange, `${label} target_timerange`);
    const source = objectValue(segment.source_timerange, `${label} source_timerange`);
    exactInteger(target.start, expectation.startUs, `${label}目标起点`);
    exactInteger(target.duration, expectation.durationUs, `${label}目标时长`);
    exactInteger(source.start, 0, `${label}源起点`);
    exactInteger(source.duration, expectation.durationUs, `${label}源时长`);
    exactBoolean(segment.visible, true, `${label} visible`);
    exactBoolean(segment.reverse, false, `${label} reverse`);
    exactBoolean(segment.is_tone_modify, false, `${label} is_tone_modify`);
    exactNumber(segment.speed, 1, `${label} speed`);
    exactNumber(segment.volume, expectation.volume, `${label} volume`);
    nonnegativeInteger(segment.render_index, `${label} render_index`);
    nonnegativeInteger(segment.track_render_index, `${label} track_render_index`);
    if (segment.clip !== null || segment.hdr_settings !== null) {
      throw new Error(`${label}不得包含画面或 HDR 设置`);
    }
    const keyframeRefs = arrayValue(segment.keyframe_refs, `${label} keyframe_refs`);
    if (keyframeRefs.length) throw new Error(`${label}不得包含 keyframe_refs`);
    const extraRefs = arrayValue(segment.extra_material_refs, `${label} extra_material_refs`);
    if (extraRefs.some((id) => typeof id !== "string" || !id)) {
      throw new Error(`${label} extra_material_refs 必须是非空字符串数组`);
    }
    const canonicalExtraRefs = extraRefs as string[];
    const speedRefs = canonicalExtraRefs.filter((id) => speedById.has(id));
    const fadeRefs = canonicalExtraRefs.filter((id) => fadeById.has(id));
    const expectsFade = expectation.fadeInUs > 0 || expectation.fadeOutUs > 0;
    if (speedRefs.length !== 1 || fadeRefs.length !== (expectsFade ? 1 : 0) ||
      extraRefs.length !== speedRefs.length + fadeRefs.length) {
      throw new Error(`${label}速度/淡化素材引用集合不正确`);
    }
    validateConstantSpeedMaterial(speedById.get(speedRefs[0]), label);
    if (expectsFade) {
      const fade = fadeById.get(fadeRefs[0]);
      if (!fade || fade.type !== "audio_fade" || fade.fade_type !== 0) {
        throw new Error(`${label}淡化素材不是 canonical audio_fade`);
      }
      exactInteger(fade.fade_in_duration, expectation.fadeInUs, `${label}淡入时长`);
      exactInteger(fade.fade_out_duration, expectation.fadeOutUs, `${label}淡出时长`);
    }

    const commonKeyframes = arrayValue(segment.common_keyframes, `${label} common_keyframes`);
    const actualKeyframes: StagingAudioKeyframeExpectation[] = [];
    for (let groupIndex = 0; groupIndex < commonKeyframes.length; groupIndex += 1) {
      const group = objectValue(commonKeyframes[groupIndex], `${label}关键帧组 ${groupIndex + 1}`);
      if (group.property_type !== "KFTypeVolume" || group.material_id !== "") {
        throw new Error(`${label}只能包含 canonical KFTypeVolume 关键帧组`);
      }
      nonemptyString(group.id, `${label}关键帧组 id`);
      const keyframes = arrayValue(group.keyframe_list, `${label}关键帧组 keyframe_list`);
      for (let keyframeIndex = 0; keyframeIndex < keyframes.length; keyframeIndex += 1) {
        const keyframe = objectValue(keyframes[keyframeIndex], `${label}关键帧 ${keyframeIndex + 1}`);
        nonemptyString(keyframe.id, `${label}关键帧 id`);
        if (keyframe.curveType !== "Line" || keyframe.graphID !== "") {
          throw new Error(`${label}关键帧曲线字段不是 canonical Line`);
        }
        const timeOffsetUs = nonnegativeInteger(keyframe.time_offset, `${label}关键帧 time_offset`);
        if (timeOffsetUs > expectation.durationUs) throw new Error(`${label}关键帧越过声音片段末尾`);
        const values = arrayValue(keyframe.values, `${label}关键帧 values`);
        if (values.length !== 1 || typeof values[0] !== "number" || !Number.isFinite(values[0])) {
          throw new Error(`${label}关键帧 values 必须只含一个数值`);
        }
        for (const controlName of ["left_control", "right_control"] as const) {
          const control = objectValue(keyframe[controlName], `${label}关键帧 ${controlName}`);
          if (typeof control.x !== "number" || !Number.isFinite(control.x) ||
            typeof control.y !== "number" || !Number.isFinite(control.y)) {
            throw new Error(`${label}关键帧控制点必须是数值`);
          }
        }
        actualKeyframes.push({ timeOffsetUs, volume: values[0] });
      }
    }
    const orderedActual = [...actualKeyframes].sort((left, right) =>
      left.timeOffsetUs - right.timeOffsetUs || left.volume - right.volume);
    const orderedExpected = [...expectation.volumeKeyframes].sort((left, right) =>
      left.timeOffsetUs - right.timeOffsetUs || left.volume - right.volume);
    if (orderedActual.length !== orderedExpected.length || orderedActual.some((point, pointIndex) =>
      point.timeOffsetUs !== orderedExpected[pointIndex]?.timeOffsetUs ||
      point.volume !== orderedExpected[pointIndex]?.volume)) {
      throw new Error(`${label}音量关键帧全集与声音计划不一致`);
    }
  }

  return {
    videoTrackCount: 1,
    videoSegmentCount: segments.length,
    durationUs: expected.durationUs,
    allSourceStartsZero: true,
    allSourceDurationsExact: true,
    allTargetBoundariesExact: true,
    allSpeedsOne: true,
    allCanonicalJsonTypes: true,
    captionTrackCount: textTracks.length,
    captionSegmentCount: textSegments.length,
    allCaptionsAtSystemDefaultPosition: true,
    allCaptionsCanonical: true,
    audioTrackCount: audioTracks.length,
    audioSegmentCount: audioSegments.length,
    allAudioSegmentsSourceAligned: true,
    allAudioSegmentsCanonical: true,
    allAudioAutomationExact: true,
  };
}
