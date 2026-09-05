#!/usr/bin/env python3
"""Build one local Jianying draft from a DramaFlow rough-cut manifest."""

from __future__ import annotations

import json
import hashlib
import math
import os
import re
import sys
from pathlib import Path

SYSTEM_DEFAULT_CAPTION_TRANSFORM_Y = -0.6


def fail(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(1)


def stable_file_snapshot(source_path: Path, label: str) -> dict:
    before = source_path.stat()
    digest = hashlib.sha256()
    with source_path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    after = source_path.stat()
    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != \
            (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
        fail(f"{label}: source changed while hashing: {source_path}")
    return {
        "path": str(source_path),
        "realPath": str(source_path.resolve()),
        "size": after.st_size,
        "modifiedAtMs": after.st_mtime_ns / 1_000_000,
        "checksum": digest.hexdigest(),
    }


def require_source_checksum(source_path: Path, expected: object, label: str) -> dict:
    if not isinstance(expected, str) or len(expected) != 64:
        fail(f"{label}: v7 requires sourceChecksum")
    snapshot = stable_file_snapshot(source_path, label)
    if snapshot["checksum"] != expected.lower():
        fail(f"{label}: source checksum changed after material admission")
    return snapshot


def main() -> None:
    duration_probe_mode = len(sys.argv) == 3 and sys.argv[1] in {
        "--probe-video-durations", "--probe-media-durations"
    }
    if not duration_probe_mode and len(sys.argv) != 4:
        fail("usage: capcut-mate-worker.py MANIFEST OUTPUT_ROOT DRAFT_NAME | --probe-media-durations REQUEST")

    manifest_path = Path(sys.argv[2] if duration_probe_mode else sys.argv[1]).resolve()
    capcut_root = Path(os.environ.get("CAPCUT_MATE_ROOT", "")).resolve()
    if not capcut_root.is_dir():
        fail("CAPCUT_MATE_ROOT is missing")
    sys.path.insert(0, str(capcut_root))

    import src.pyJianYingDraft as draft  # type: ignore

    if duration_probe_mode:
        request = json.loads(manifest_path.read_text(encoding="utf-8"))
        video_paths = request.get("videoPaths")
        audio_paths = request.get("audioPaths", [])
        if not isinstance(video_paths, list):
            fail("duration probe request videoPaths must be a list")
        if not isinstance(audio_paths, list):
            fail("duration probe request audioPaths must be a list")
        if not video_paths and not audio_paths:
            fail("duration probe request contains no media paths")
        video_items = []
        for index, value in enumerate(video_paths):
            source_path = Path(str(value)).resolve()
            if not source_path.is_file():
                fail(f"duration probe source {index}: missing: {source_path}")
            before_snapshot = stable_file_snapshot(source_path, f"duration probe source {index}")
            material = draft.VideoMaterial(str(source_path))
            after_snapshot = stable_file_snapshot(source_path, f"duration probe source {index}")
            if before_snapshot["checksum"] != after_snapshot["checksum"] or \
                    before_snapshot["size"] != after_snapshot["size"]:
                fail(f"duration probe source {index}: source changed during writer probe")
            if isinstance(material.duration, bool) or not isinstance(material.duration, int) or material.duration <= 0:
                fail(f"duration probe source {index}: invalid writer duration")
            video_items.append({"sourcePath": str(source_path), "sourceDurationUs": material.duration,
                                "fileSnapshot": after_snapshot})
        audio_items = []
        for index, value in enumerate(audio_paths):
            source_path = Path(str(value)).resolve()
            if not source_path.is_file():
                fail(f"audio duration probe source {index}: missing: {source_path}")
            before_snapshot = stable_file_snapshot(source_path, f"audio duration probe source {index}")
            material = draft.AudioMaterial(str(source_path))
            after_snapshot = stable_file_snapshot(source_path, f"audio duration probe source {index}")
            if before_snapshot["checksum"] != after_snapshot["checksum"] or \
                    before_snapshot["size"] != after_snapshot["size"]:
                fail(f"audio duration probe source {index}: source changed during writer probe")
            if isinstance(material.duration, bool) or not isinstance(material.duration, int) or material.duration <= 0:
                fail(f"audio duration probe source {index}: invalid writer duration")
            audio_items.append({"sourcePath": str(source_path), "sourceDurationUs": material.duration,
                                "fileSnapshot": after_snapshot})
        print(json.dumps({
            "schemaVersion": "dramaflow-capcut-mate-media-duration-probe/v2",
            "durationAuthority": "pinned_capcut_mate_material",
            "videoItems": video_items,
            "audioItems": audio_items,
        }, ensure_ascii=False))
        return

    output_root = Path(sys.argv[2]).resolve()
    draft_name = sys.argv[3]

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schemaVersion") != "dramaflow-rough-cut/v7":
        fail("automatic draft writes require dramaflow-rough-cut/v7")
    episode_number = manifest.get("episodeNumber")
    if isinstance(episode_number, bool) or not isinstance(episode_number, int) or episode_number <= 0:
        fail("v7 automatic draft requires one positive integer episodeNumber")
    episode_prefix = f"EP{episode_number:03d}"
    manifest_draft_name = manifest.get("draftName")
    if not isinstance(manifest_draft_name, str) or not re.match(
            rf"^{re.escape(episode_prefix)}(?:$|[_\-\s])", manifest_draft_name, re.IGNORECASE):
        fail(f"v7 automatic draft name must start with {episode_prefix}")
    if re.match(r"^EP\d{3}-\d{3}(?:$|[_\-\s])", manifest_draft_name, re.IGNORECASE):
        fail("v7 automatic draft name must not encode an episode range")
    if draft_name != manifest_draft_name and not draft_name.startswith(
            f"{manifest_draft_name}.") and not draft_name.startswith(f"{manifest_draft_name}_"):
        fail("worker output name is not bound to manifest draftName")
    items = manifest.get("items")
    if not isinstance(items, list) or not items:
        fail("manifest contains no clips")
    if manifest.get("assemblyMode") != "concat_full_clips":
        fail("automatic drafts require assemblyMode=concat_full_clips")
    caption_transform_y = manifest.get("captionTransformY", SYSTEM_DEFAULT_CAPTION_TRANSFORM_Y)
    if isinstance(caption_transform_y, bool) or not isinstance(caption_transform_y, (int, float)) or \
            not math.isfinite(caption_transform_y) or \
            caption_transform_y != SYSTEM_DEFAULT_CAPTION_TRANSFORM_Y:
        fail("automatic drafts require numeric Jianying recognition-caption system default captionTransformY=-0.6")
    concat_full_clips = True
    exact_eof_manifest = True
    content_bound_manifest = True
    calculated_video_master_duration_us = 0
    if concat_full_clips:
        prior_shot_number = 0
        approved_source_paths = set()
        for index, item in enumerate(items):
            item_episode_number = item.get("episodeNumber")
            shot_number = item.get("shotNumber")
            if isinstance(item_episode_number, bool) or not isinstance(item_episode_number, int) or \
                    item_episode_number != episode_number:
                fail(f"clip {index}: episodeNumber must equal manifest episodeNumber")
            if isinstance(shot_number, bool) or not isinstance(shot_number, int) or shot_number <= prior_shot_number:
                fail(f"clip {index}: shotNumber must be positive, unique, and strictly increasing")
            prior_shot_number = shot_number
            source_path = Path(str(item["sourcePath"])).resolve()
            canonical_source_path = str(source_path)
            if canonical_source_path in approved_source_paths:
                fail(f"clip {index}: each approved source may appear exactly once")
            approved_source_paths.add(canonical_source_path)
            if not source_path.is_file():
                fail(f"clip {index}: source missing: {source_path}")
            if content_bound_manifest:
                require_source_checksum(source_path, item.get("sourceChecksum"), f"clip {index}")
            material = draft.VideoMaterial(str(source_path))
            if content_bound_manifest:
                require_source_checksum(source_path, item.get("sourceChecksum"), f"clip {index} post-probe")
            visual_scale = float(item.get("visualScale", 1.0))
            transform_x = float(item.get("transformX", 0.0))
            transform_y = float(item.get("transformY", 0.0))
            rotation = float(item.get("rotation", 0.0))
            if visual_scale < 0.1 or visual_scale > 5.0:
                fail(f"clip {index}: visualScale must be between 0.1 and 5")
            if abs(transform_x) > 0.000001 or abs(transform_y) > 0.000001 or abs(rotation) > 0.000001:
                fail(f"clip {index}: automatic full-clip assembly only supports centered unrotated framing")
            keep_start_us = round(float(item["keepStartSec"]) * 1_000_000)
            keep_end_us = round(float(item["keepEndSec"]) * 1_000_000)
            if exact_eof_manifest:
                source_duration_us = item.get("sourceDurationUs")
                if isinstance(source_duration_us, bool) or not isinstance(source_duration_us, int) or source_duration_us <= 0:
                    fail(f"clip {index}: v7 requires positive integer sourceDurationUs")
                if keep_end_us != source_duration_us:
                    fail(f"clip {index}: keepEndSec does not encode sourceDurationUs exactly")
                keep_end_us = source_duration_us
                calculated_video_master_duration_us += source_duration_us
            if keep_start_us != 0:
                fail(f"clip {index}: concat_full_clips forbids head trimming")
            if keep_end_us != material.duration:
                fail(f"clip {index}: concat_full_clips requires the complete source duration")
            edit_segments = item.get("editSegments")
            if not isinstance(edit_segments, list) or len(edit_segments) != 1:
                fail(f"clip {index}: concat_full_clips requires exactly one segment")
            declared = edit_segments[0]
            declared_start_us = round(float(declared["sourceStartSec"]) * 1_000_000)
            declared_end_us = round(float(declared["sourceEndSec"]) * 1_000_000)
            if exact_eof_manifest:
                source_start_us = declared.get("sourceStartUs")
                source_end_us = declared.get("sourceEndUs")
                if isinstance(source_start_us, bool) or not isinstance(source_start_us, int) or source_start_us != 0:
                    fail(f"clip {index}: v7 requires integer sourceStartUs=0")
                if isinstance(source_end_us, bool) or not isinstance(source_end_us, int) or source_end_us != keep_end_us:
                    fail(f"clip {index}: v7 sourceEndUs must equal sourceDurationUs")
                if declared_start_us != source_start_us or declared_end_us != source_end_us:
                    fail(f"clip {index}: second fields do not encode exact integer source bounds")
                declared_start_us = source_start_us
                declared_end_us = source_end_us
            if declared_start_us != 0 or declared_end_us != material.duration:
                fail(f"clip {index}: concat_full_clips rejects a trimmed edit segment")
            if abs(float(item.get("speed", 1)) - 1) > 0.000001 or abs(float(declared.get("speed", 1)) - 1) > 0.000001:
                fail(f"clip {index}: concat_full_clips requires speed 1")
            if bool(declared.get("mirrorHorizontal", False)):
                fail(f"clip {index}: concat_full_clips requires an unmodified segment")

    audio_tracks = manifest.get("audioTracks", [])
    if not isinstance(audio_tracks, list):
        fail("audioTracks must be a list")
    declared_video_master_duration_us = manifest.get("videoMasterDurationUs")
    if audio_tracks:
        if isinstance(declared_video_master_duration_us, bool) or \
                not isinstance(declared_video_master_duration_us, int) or \
                declared_video_master_duration_us <= 0:
            fail("audio-bearing v7 manifest requires positive integer videoMasterDurationUs")
        if declared_video_master_duration_us != calculated_video_master_duration_us:
            fail("videoMasterDurationUs must equal the complete video timeline")
    if content_bound_manifest:
        for audio_index, audio in enumerate(audio_tracks):
            audio_path = Path(str(audio.get("path", ""))).resolve()
            if not audio_path.is_file():
                fail(f"audio {audio_index}: source missing: {audio_path}")
            require_source_checksum(
                audio_path, audio.get("sourceChecksum"), f"audio {audio_index} preflight"
            )
            material = draft.AudioMaterial(str(audio_path))
            require_source_checksum(
                audio_path, audio.get("sourceChecksum"), f"audio {audio_index} post-preflight"
            )
            source_duration_us = audio.get("sourceDurationUs")
            video_master_duration_us = audio.get("videoMasterDurationUs")
            start_us = audio.get("startUs")
            end_us = audio.get("endUs")
            duration_us = audio.get("durationUs")
            for label, value in (
                    ("sourceDurationUs", source_duration_us),
                    ("videoMasterDurationUs", video_master_duration_us),
                    ("startUs", start_us), ("endUs", end_us), ("durationUs", duration_us)):
                if isinstance(value, bool) or not isinstance(value, int):
                    fail(f"audio {audio_index}: {label} must be a canonical integer")
            if source_duration_us <= 0 or source_duration_us != material.duration:
                fail(f"audio {audio_index}: sourceDurationUs must equal writer EOF")
            if video_master_duration_us != declared_video_master_duration_us:
                fail(f"audio {audio_index}: videoMasterDurationUs does not bind the video master")
            if start_us < 0 or end_us <= start_us or duration_us != end_us - start_us:
                fail(f"audio {audio_index}: invalid integer timeline range")
            if end_us > video_master_duration_us:
                fail(f"audio {audio_index}: exceeds video master with zero structural tolerance")
            if duration_us > source_duration_us:
                fail(f"audio {audio_index}: requested range exceeds writer EOF")
            for field, expected_us in (("startSec", start_us), ("endSec", end_us)):
                seconds = audio.get(field)
                if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or \
                        not math.isfinite(seconds) or round(seconds * 1_000_000) != expected_us:
                    fail(f"audio {audio_index}: {field} does not encode the integer boundary exactly")
            range_binding = audio.get("rangeBinding")
            if not isinstance(range_binding, dict) or \
                    range_binding.get("schemaVersion") != \
                    "dramaflow-auto-edit-audio-video-master-range/v1" or \
                    range_binding.get("authority") != \
                    "video_full_clip_timeline_is_the_only_master_duration" or \
                    range_binding.get("videoMasterDurationUs") != video_master_duration_us or \
                    range_binding.get("sourceDurationUs") != source_duration_us or \
                    range_binding.get("requestedStartUs") != start_us or \
                    range_binding.get("requestedEndUs") != end_us or \
                    range_binding.get("requestedDurationUs") != duration_us or \
                    range_binding.get("structuralToleranceUs") != 0 or \
                    range_binding.get("mayPadLoopFreezeOrStretchAudio") is not False or \
                    range_binding.get("mayChangeVideoTimeline") is not False:
                fail(f"audio {audio_index}: rangeBinding is not canonical")

    output_root.mkdir(parents=True, exist_ok=True)
    manager = draft.DraftFolder(str(output_root))
    script = manager.create_draft(
        draft_name,
        int(manifest.get("width", 1080)),
        int(manifest.get("height", 1920)),
        int(manifest.get("fps", 30)),
        allow_replace=False,
    )
    track_name = "main_track"
    script.add_track(
        track_type=draft.TrackType.video,
        track_name=track_name,
        relative_index=0,
    )

    timeline_us = 0
    segment_count = 0
    for index, item in enumerate(items):
        source_path = Path(str(item["sourcePath"])).resolve()
        if not source_path.is_file():
            fail(f"clip {index}: source missing: {source_path}")
        if content_bound_manifest:
            require_source_checksum(source_path, item.get("sourceChecksum"), f"clip {index} before write")
        keep_start = float(item["keepStartSec"])
        keep_end = float(item["keepEndSec"])
        if keep_start < 0 or keep_end <= keep_start:
            fail(f"clip {index}: invalid keep range")
        material = draft.VideoMaterial(str(source_path))
        if content_bound_manifest:
            require_source_checksum(source_path, item.get("sourceChecksum"), f"clip {index} after write probe")
        visual_scale = float(item.get("visualScale", 1.0))
        transform_x = float(item.get("transformX", 0.0))
        transform_y = float(item.get("transformY", 0.0))
        rotation = float(item.get("rotation", 0.0))
        if visual_scale < 0.1 or visual_scale > 5.0:
            fail(f"clip {index}: visualScale must be between 0.1 and 5")
        if abs(transform_x) > 0.000001 or abs(transform_y) > 0.000001 or abs(rotation) > 0.000001:
            fail(f"clip {index}: automatic full-clip assembly only supports centered unrotated framing")
        if concat_full_clips:
            if round(keep_start * 1_000_000) != 0:
                fail(f"clip {index}: concat_full_clips forbids head trimming")
            if round(keep_end * 1_000_000) != material.duration:
                fail(f"clip {index}: concat_full_clips requires the complete source duration")
        if round(keep_end * 1_000_000) > material.duration + 50_000:
            fail(f"clip {index}: keep range exceeds source duration")
        edit_segments = item.get("editSegments")
        if edit_segments is None:
            edit_segments = [{
                "sourceStartSec": keep_start,
                "sourceEndSec": keep_end,
                "mirrorHorizontal": False,
            }]
        if not isinstance(edit_segments, list) or not edit_segments:
            fail(f"clip {index}: editSegments must be a non-empty list")
        if concat_full_clips:
            if len(edit_segments) != 1 or bool(edit_segments[0].get("mirrorHorizontal", False)):
                fail(f"clip {index}: concat_full_clips requires one unmodified segment")
            edit_segments = [{
                "sourceStartSec": 0,
                "sourceEndSec": material.duration / 1_000_000,
                "speed": 1,
                "mirrorHorizontal": False,
            }]
            keep_start = 0
            keep_end = material.duration / 1_000_000
        expected_start_us = round(keep_start * 1_000_000)
        expected_end_us = round(keep_end * 1_000_000)
        prior_end_us = expected_start_us
        for part_index, part in enumerate(edit_segments):
            source_start_us = round(float(part["sourceStartSec"]) * 1_000_000)
            source_end_us = round(float(part["sourceEndSec"]) * 1_000_000)
            if source_end_us <= source_start_us:
                fail(f"clip {index} segment {part_index}: invalid source range")
            if source_start_us != prior_end_us:
                fail(f"clip {index} segment {part_index}: source ranges are not contiguous")
            duration_us = source_end_us - source_start_us
            segment = draft.VideoSegment(
                material=material,
                target_timerange=draft.trange(start=timeline_us, duration=duration_us),
                source_timerange=draft.trange(start=source_start_us, duration=duration_us),
                volume=float(manifest.get("audioPostPolicy", {}).get("sourceVolume", 1.0)),
                clip_settings=draft.ClipSettings(
                    flip_horizontal=bool(part.get("mirrorHorizontal", False)),
                    scale_x=visual_scale,
                    scale_y=visual_scale,
                    transform_x=transform_x,
                    transform_y=transform_y,
                    rotation=rotation,
                ),
            )
            script.add_segment(segment, track_name)
            timeline_us += duration_us
            segment_count += 1
            prior_end_us = source_end_us
        if round(float(edit_segments[0]["sourceStartSec"]) * 1_000_000) != expected_start_us:
            fail(f"clip {index}: editSegments do not start at keepStartSec")
        if prior_end_us != expected_end_us:
            fail(f"clip {index}: editSegments do not end at keepEndSec")

    if audio_tracks and timeline_us != declared_video_master_duration_us:
        fail("written video timeline does not equal audio-bound videoMasterDurationUs")

    audio_tracks = manifest.get("audioTracks", [])
    if audio_tracks:
        if not isinstance(audio_tracks, list):
            fail("audioTracks must be a list")
        track_names = {}
        track_for_audio = {}
        for kind in ("voice", "sfx", "music"):
            lane_ends = []
            for audio_index, audio in enumerate(audio_tracks):
                if audio.get("kind") != kind:
                    continue
                start_us = audio["startUs"]
                end_us = audio["endUs"]
                lane_index = next(
                    (index for index, lane_end in enumerate(lane_ends) if lane_end <= start_us),
                    len(lane_ends),
                )
                if lane_index == len(lane_ends):
                    lane_ends.append(end_us)
                    suffix = "" if lane_index == 0 else f"_{lane_index + 1}"
                    track_name_for_kind = f"audio_{kind}{suffix}"
                    track_names[(kind, lane_index)] = track_name_for_kind
                    script.add_track(
                        track_type=draft.TrackType.audio,
                        track_name=track_name_for_kind,
                        relative_index={"voice": 30, "sfx": 20, "music": 10}[kind] + lane_index,
                    )
                else:
                    lane_ends[lane_index] = end_us
                track_for_audio[audio_index] = track_names[(kind, lane_index)]
        for audio_index, audio in enumerate(audio_tracks):
            kind = str(audio.get("kind", ""))
            if audio_index not in track_for_audio:
                fail(f"audio {audio_index}: unsupported kind")
            audio_path = Path(str(audio.get("path", ""))).resolve()
            if not audio_path.is_file():
                fail(f"audio {audio_index}: source missing: {audio_path}")
            if content_bound_manifest:
                require_source_checksum(
                    audio_path, audio.get("sourceChecksum"), f"audio {audio_index} before write"
                )
            start_us = audio["startUs"]
            end_us = audio["endUs"]
            duration_us = audio["durationUs"]
            if start_us < 0 or end_us <= start_us or end_us > timeline_us:
                fail(f"audio {audio_index}: invalid timeline range")
            material = draft.AudioMaterial(str(audio_path))
            if content_bound_manifest:
                require_source_checksum(
                    audio_path, audio.get("sourceChecksum"), f"audio {audio_index} after write probe"
                )
            if duration_us != end_us - start_us or duration_us > material.duration:
                fail(f"audio {audio_index}: duration exceeds source or integer range")
            source_duration_us = duration_us
            segment = draft.AudioSegment(
                material=material,
                target_timerange=draft.trange(start=start_us, duration=source_duration_us),
                source_timerange=draft.trange(start=0, duration=source_duration_us),
                volume=float(audio.get("volume", 1.0)),
            )
            fade_in_us = min(round(float(audio.get("fadeInSec", 0)) * 1_000_000), source_duration_us // 2)
            fade_out_us = min(round(float(audio.get("fadeOutSec", 0)) * 1_000_000), source_duration_us // 2)
            if fade_in_us or fade_out_us:
                segment.add_fade(fade_in_us, fade_out_us)
            if kind == "music":
                volume_keyframes = audio.get("volumeKeyframes", [])
                if volume_keyframes:
                    for point in volume_keyframes:
                        point_us = round((float(point["timeSec"]) - float(audio["startSec"])) * 1_000_000)
                        point_us = max(0, min(source_duration_us, point_us))
                        segment.add_keyframe(point_us, float(point["volume"]))
                else:
                    attack_us = max(1, round(float(audio.get("duckAttackSec", 0.35)) * 1_000_000))
                    release_us = max(1, round(float(audio.get("duckReleaseSec", 1.25)) * 1_000_000))
                    for window in audio.get("duckWindows", []):
                        duck_start = max(start_us, round(float(window["startSec"]) * 1_000_000))
                        duck_end = min(start_us + source_duration_us, round(float(window["endSec"]) * 1_000_000))
                        if duck_end <= duck_start:
                            continue
                        base = float(audio.get("volume", 1.0))
                        duck = float(window.get("volume", 0.04))
                        segment.add_keyframe(max(0, duck_start - start_us - attack_us), base)
                        segment.add_keyframe(max(0, duck_start - start_us), duck)
                        segment.add_keyframe(min(source_duration_us, duck_end - start_us), duck)
                        segment.add_keyframe(min(source_duration_us, duck_end - start_us + release_us), base)
            script.add_segment(segment, track_for_audio[audio_index])

    captions = manifest.get("captions", [])
    if captions:
        if not isinstance(captions, list):
            fail("captions must be a list")
        caption_max_characters = int(manifest.get("captionMaxCharacters", 11))
        if caption_max_characters < 4 or caption_max_characters > 40:
            fail("captionMaxCharacters must be between 4 and 40")
        caption_track_name = "captions"
        script.add_track(
            track_type=draft.TrackType.text,
            track_name=caption_track_name,
            relative_index=0,
        )
        previous_end_us = 0
        for caption_index, caption in enumerate(captions):
            text = str(caption.get("text", ""))
            if not text or any(character.isspace() for character in text):
                fail(f"caption {caption_index}: text is empty or contains whitespace")
            if len(text) > caption_max_characters:
                fail(f"caption {caption_index}: exceeds the frozen single-line character limit")
            start_us = round(float(caption["startSec"]) * 1_000_000)
            end_us = round(float(caption["endSec"]) * 1_000_000)
            if start_us < 0 or end_us <= start_us:
                fail(f"caption {caption_index}: invalid time range")
            if start_us < previous_end_us - 10_000:
                fail(f"caption {caption_index}: overlaps the previous caption")
            if end_us > timeline_us + 34_000:
                fail(f"caption {caption_index}: exceeds the video timeline")
            segment = draft.TextSegment(
                text,
                draft.trange(start=start_us, duration=end_us - start_us),
                style=draft.TextStyle(
                    size=float(manifest.get("captionFontSize", 12)),
                    align=1,
                    auto_wrapping=False,
                    max_line_width=0.82,
                ),
                clip_settings=draft.ClipSettings(transform_y=caption_transform_y),
                shadow=draft.TextShadow(),
            )
            script.add_segment(segment, caption_track_name)
            previous_end_us = end_us

    script.save()
    draft_path = output_root / draft_name
    meta_path = draft_path / "draft_meta_info.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["draft_name"] = draft_name
    meta["draft_fold_path"] = str(draft_path)
    meta["draft_root_path"] = str(output_root)
    meta_path.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")

    for required in ("draft_content.json", "draft_info.json", "draft_meta_info.json"):
        if not (draft_path / required).is_file():
            fail(f"generated draft missing {required}")
    print(json.dumps({
        "draftPath": str(draft_path),
        "clips": len(items),
        "segments": segment_count,
        "audioTracks": len(audio_tracks),
        "captions": len(captions),
    }))


if __name__ == "__main__":
    main()
