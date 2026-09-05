#!/usr/bin/env python3
"""Analyze complete Chinese short-drama reference scripts.

The report is intentionally descriptive. It measures what the supplied scripts
actually do instead of turning any one sample's formatting habit into a rule.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import statistics
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Iterable

from docx import Document
from pypdf import PdfReader


EPISODE_RE = re.compile(r"^第\s*([一-龥〇0-9两]+)\s*集$")
SCENE_RE = re.compile(r"^(\d+)\s*[-—－]\s*(\d+)\s+(.+)$")
CAST_RE = re.compile(r"^人物\s*[：:]")
ACTION_RE = re.compile(r"^[△▲▷◇◆□●○★☆]")
SPEAKER_RE = re.compile(r"^([^:：\n]{1,24}?)(?:\s*\([^)]*\))?\s*[：:](.*)$")
PAREN_CUE_RE = re.compile(r"^【?\s*[（(]")
OS_RE = re.compile(r"(?:\bOS\b|画外音|内心|旁白)", re.I)
FLASHBACK_RE = re.compile(r"闪回|回忆|梦境")
HAN_RE = re.compile(r"[一-鿿〇]")
STAGE_CUE_RE = re.compile(r"[（(][^）)]*[）)]")


CN_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
CN_UNITS = {"十": 10, "百": 100, "千": 1000}


def chinese_number(value: str) -> int:
    value = value.strip().replace(" ", "")
    if value.isdigit():
        return int(value)
    total = 0
    current = 0
    for char in value:
        if char in CN_DIGITS:
            current = CN_DIGITS[char]
        elif char in CN_UNITS:
            unit = CN_UNITS[char]
            total += (current or 1) * unit
            current = 0
    return total + current


def percentile(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    position = (len(ordered) - 1) * q
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return float(ordered[lower])
    return ordered[lower] * (upper - position) + ordered[upper] * (position - lower)


def compact(text: str) -> str:
    return re.sub(r"\s+", "", text).strip()


def dialogue_body(text: str) -> str:
    match = SPEAKER_RE.match(text)
    if not match:
        return ""
    body = STAGE_CUE_RE.sub("", match.group(2))
    return compact(body)


def spoken_char_count(text: str) -> int:
    return len(HAN_RE.findall(dialogue_body(text)))


def normalize_docx(path: Path) -> tuple[list[str], list[str]]:
    paragraphs = [paragraph.text.strip() for paragraph in Document(path).paragraphs]
    lines: list[str] = []
    for paragraph in paragraphs:
        lines.extend(item.strip() for item in paragraph.splitlines() if item.strip())
    return lines, paragraphs


def pdf_script_start(reader: PdfReader) -> int:
    for index, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        if re.search(r"第一集\s*\n\s*1\s*[-—－]\s*1", text):
            return index
    raise ValueError("Could not locate full-script start in PDF")


def is_block_start(line: str) -> bool:
    return bool(
        EPISODE_RE.match(line)
        or SCENE_RE.match(line)
        or CAST_RE.match(line)
        or ACTION_RE.match(line)
        or SPEAKER_RE.match(line)
        or line.startswith(("（", "(", "【", "字幕：", "字幕:"))
    )


def normalize_pdf(path: Path) -> tuple[list[str], list[str]]:
    reader = PdfReader(str(path))
    start = pdf_script_start(reader)
    physical: list[str] = []
    for page in reader.pages[start:]:
        for raw in (page.extract_text() or "").splitlines():
            line = raw.strip()
            if not line or "煮琴的短国编剧手记" in line:
                continue
            physical.append(line)

    # PDF extraction wraps long action and dialogue paragraphs. Rejoin a line
    # unless it clearly begins a new screenplay block.
    logical: list[str] = []
    for line in physical:
        if not logical or is_block_start(line):
            logical.append(line)
        else:
            logical[-1] += line
    return logical, physical


def extract_overview(path: Path) -> list[str]:
    if path.suffix.lower() == ".docx":
        paragraphs = [p.text.strip() for p in Document(path).paragraphs if p.text.strip()]
        for index, paragraph in enumerate(paragraphs):
            if paragraph == "第一集":
                return paragraphs[:index]
        return paragraphs
    reader = PdfReader(str(path))
    start = pdf_script_start(reader)
    result: list[str] = []
    for page in reader.pages[:start]:
        result.extend(
            line.strip()
            for line in (page.extract_text() or "").splitlines()
            if line.strip() and "煮琴的短国编剧手记" not in line
        )
    return result


@dataclass
class Episode:
    number: int
    blocks: list[str]


def split_episodes(lines: Iterable[str]) -> list[Episode]:
    episodes: list[Episode] = []
    current_number: int | None = None
    blocks: list[str] = []
    for line in lines:
        episode_match = EPISODE_RE.match(line)
        if episode_match:
            if current_number is not None:
                episodes.append(Episode(current_number, blocks))
            current_number = chinese_number(episode_match.group(1))
            blocks = []
        elif current_number is not None:
            blocks.append(line)
    if current_number is not None:
        episodes.append(Episode(current_number, blocks))
    return episodes


def trim_to_full_script(lines: list[str]) -> list[str]:
    """Skip the synopsis section whose episode summaries reuse episode labels."""
    candidates = [index for index, line in enumerate(lines) if line == "第一集"]
    for index in candidates:
        window: list[str] = []
        for line in lines[index + 1 :]:
            if EPISODE_RE.match(line):
                break
            window.append(line)
        if any(match and match.group(1) == "1" for match in (SCENE_RE.match(line) for line in window)):
            return lines[index:]
    return lines


def classify(block: str) -> str:
    if SCENE_RE.match(block):
        return "scene"
    if CAST_RE.match(block):
        return "cast"
    if SPEAKER_RE.match(block):
        return "dialogue"
    if ACTION_RE.match(block):
        return "action"
    if block.startswith(("（", "(", "【", "字幕：", "字幕:")):
        return "direction"
    return "other"


def speaker_name(block: str) -> str:
    match = SPEAKER_RE.match(block)
    if not match:
        return ""
    name = re.sub(r"\s*[（(].*$", "", match.group(1)).strip()
    return re.sub(r"\s*(?:OS|VO)$", "", name, flags=re.I).strip()


def episode_metrics(episode: Episode) -> dict:
    typed = [(block, classify(block)) for block in episode.blocks]
    scenes = [block for block, kind in typed if kind == "scene"]
    dialogues = [block for block, kind in typed if kind == "dialogue"]
    actions = [block for block, kind in typed if kind == "action"]
    spoken_lengths = [spoken_char_count(block) for block in dialogues]
    action_han_chars = [len(HAN_RE.findall(block)) for block in actions]
    speakers = [speaker_name(block) for block in dialogues if speaker_name(block)]
    substantive = [
        block for block, kind in typed if kind not in {"scene", "cast"}
    ]
    opening = substantive[:3]
    ending = substantive[-3:]
    return {
        "number": episode.number,
        "scenes": len(scenes),
        "scene_headings": scenes,
        "dialogue_lines": len(dialogues),
        "action_blocks": len(actions),
        "speaking_characters": len(set(speakers)),
        "speakers": sorted(set(speakers)),
        "spoken_chars": sum(spoken_lengths),
        "action_han_chars": sum(action_han_chars),
        "performed_han_chars": sum(len(HAN_RE.findall(block)) for block in substantive),
        "substantive_blocks": len(substantive),
        # Keep the actual screenplay body for semantic retrieval.  The previous
        # analyzer exposed only three opening and three ending blocks, which
        # meant the episode writer never saw how the supplied templates sustain
        # a complete middle, action/reaction chain, or conversational turn.
        "benchmark_blocks": episode.blocks,
        "os_lines": sum(1 for block in dialogues if OS_RE.search(block)),
        "flashback_blocks": sum(1 for block in episode.blocks if FLASHBACK_RE.search(block)),
        "opening_blocks": opening,
        "ending_blocks": ending,
        "ending_kind": classify(ending[-1]) if ending else "none",
    }


def series_metrics(path: Path) -> dict:
    if path.suffix.lower() == ".docx":
        lines, physical = normalize_docx(path)
    else:
        lines, physical = normalize_pdf(path)
    lines = trim_to_full_script(lines)
    episodes = split_episodes(lines)
    if not episodes:
        raise ValueError(f"No episodes parsed from {path}")
    episode_data = [episode_metrics(episode) for episode in episodes]

    dialogues: list[str] = []
    actions: list[str] = []
    speaker_lines: dict[str, list[str]] = defaultdict(list)
    for episode in episodes:
        for block in episode.blocks:
            kind = classify(block)
            if kind == "dialogue":
                dialogues.append(block)
                speaker_lines[speaker_name(block)].append(block)
            elif kind == "action":
                actions.append(block)

    lengths = [spoken_char_count(line) for line in dialogues]
    nonzero_lengths = [value for value in lengths if value > 0]
    cue_lines = sum(
        1
        for line in dialogues
        if "（" in line.split("：", 1)[0] or PAREN_CUE_RE.match(line.split("：", 1)[-1])
    )
    top_speakers = Counter(speaker_name(line) for line in dialogues if speaker_name(line)).most_common(12)

    def share(predicate) -> float:
        return round(sum(1 for value in nonzero_lengths if predicate(value)) / max(1, len(nonzero_lengths)), 4)

    scene_counts = [item["scenes"] for item in episode_data]
    dialogue_counts = [item["dialogue_lines"] for item in episode_data]
    action_counts = [item["action_blocks"] for item in episode_data]
    action_char_counts = [item["action_han_chars"] for item in episode_data]
    performed_char_counts = [item["performed_han_chars"] for item in episode_data]
    substantive_block_counts = [item["substantive_blocks"] for item in episode_data]
    speaking_counts = [item["speaking_characters"] for item in episode_data]
    os_counts = [item["os_lines"] for item in episode_data]
    consecutive_scene_carry = 0
    carry_pairs: list[dict] = []
    for left, right in zip(episode_data, episode_data[1:]):
        if not left["scene_headings"] or not right["scene_headings"]:
            continue
        last_location = SCENE_RE.match(left["scene_headings"][-1]).group(3)
        first_location = SCENE_RE.match(right["scene_headings"][0]).group(3)
        # Remove time-of-day tags before comparing the dramatic place.
        normalize_location = lambda x: re.sub(r"\s+[内外]\s+.*$", "", x).strip()
        if normalize_location(last_location) == normalize_location(first_location):
            consecutive_scene_carry += 1
            carry_pairs.append({"from": left["number"], "to": right["number"], "location": normalize_location(last_location)})

    samples: dict[str, list[str]] = {}
    for name, _ in top_speakers[:8]:
        candidates = [line for line in speaker_lines[name] if 4 <= spoken_char_count(line) <= 42]
        if candidates:
            step = max(1, len(candidates) // 8)
            samples[name] = candidates[::step][:8]

    return {
        "title": re.sub(r"^\d+_|《|》|\d+-\d+集", "", path.stem).strip(),
        "source_path": str(path),
        "episode_count": len(episodes),
        "episode_numbers": [episode.number for episode in episodes],
        "overview_blocks": extract_overview(path),
        "physical_line_count": len(physical),
        "logical_block_count": len(lines),
        "aggregate": {
            "scene_count": sum(scene_counts),
            "scenes_per_episode": distribution(scene_counts),
            "dialogue_line_count": len(dialogues),
            "dialogue_lines_per_episode": distribution(dialogue_counts),
            "action_block_count": len(actions),
            "action_blocks_per_episode": distribution(action_counts),
            "action_han_chars_per_episode": distribution(action_char_counts),
            "performed_han_chars_per_episode": distribution(performed_char_counts),
            "substantive_blocks_per_episode": distribution(substantive_block_counts),
            "speaking_characters_per_episode": distribution(speaking_counts),
            "os_lines_per_episode": distribution(os_counts),
            "dialogue_spoken_han_chars": {
                **distribution(nonzero_lengths),
                "share_le_10": share(lambda value: value <= 10),
                "share_le_20": share(lambda value: value <= 20),
                "share_le_35": share(lambda value: value <= 35),
                "share_36_45": share(lambda value: 36 <= value <= 45),
                "share_gt_45": share(lambda value: value > 45),
            },
            "parenthetical_cue_share": round(cue_lines / max(1, len(dialogues)), 4),
            "ending_kind_counts": Counter(item["ending_kind"] for item in episode_data),
            "same_location_next_episode_pairs": consecutive_scene_carry,
            "same_location_next_episode_share": round(consecutive_scene_carry / max(1, len(episodes) - 1), 4),
            "same_location_examples": carry_pairs[:20],
            "top_speakers": top_speakers,
        },
        "episodes": episode_data,
        "voice_samples": samples,
    }


def distribution(values: list[int]) -> dict:
    if not values:
        return {"min": 0, "median": 0, "mean": 0, "p75": 0, "p90": 0, "max": 0}
    return {
        "min": min(values),
        "median": round(statistics.median(values), 2),
        "mean": round(statistics.mean(values), 2),
        "p75": round(percentile(values, 0.75), 2),
        "p90": round(percentile(values, 0.9), 2),
        "max": max(values),
    }


def markdown_report(series: list[dict]) -> str:
    lines = [
        "# 三部优秀短剧参考稿量化拆解",
        "",
        "> 本表记录样本真实写法，用于校准规则；不代表每一项都应升级为硬性标准。",
        "",
        "## 总览",
        "",
        "| 剧本 | 集数 | 场/集（中位） | 台词句/集（中位） | 动作块/集（中位） | 表演正文汉字/集（中位） | 动作汉字/集（中位） | 台词汉字中位 | P90 | ≤35字 | >45字 | 括号提示覆盖 | 跨集同地点接续 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for item in series:
        agg = item["aggregate"]
        char = agg["dialogue_spoken_han_chars"]
        lines.append(
            f"| {item['title']} | {item['episode_count']} | {agg['scenes_per_episode']['median']} | "
            f"{agg['dialogue_lines_per_episode']['median']} | {agg['action_blocks_per_episode']['median']} | "
            f"{agg['performed_han_chars_per_episode']['median']} | {agg['action_han_chars_per_episode']['median']} | "
            f"{char['median']} | {char['p90']} | {char['share_le_35']:.1%} | {char['share_gt_45']:.1%} | "
            f"{agg['parenthetical_cue_share']:.1%} | {agg['same_location_next_episode_share']:.1%} |"
        )
    for item in series:
        agg = item["aggregate"]
        lines.extend([
            "",
            f"## {item['title']}",
            "",
            f"- 解析完整集数：{item['episode_count']}",
            f"- 场次总数：{agg['scene_count']}；单集场次分布：`{json.dumps(agg['scenes_per_episode'], ensure_ascii=False)}`",
            f"- 台词句总数：{agg['dialogue_line_count']}；单集台词句分布：`{json.dumps(agg['dialogue_lines_per_episode'], ensure_ascii=False)}`",
            f"- 单集表演正文汉字：`{json.dumps(agg['performed_han_chars_per_episode'], ensure_ascii=False)}`",
            f"- 单集动作汉字：`{json.dumps(agg['action_han_chars_per_episode'], ensure_ascii=False)}`",
            f"- 单集有效表演块：`{json.dumps(agg['substantive_blocks_per_episode'], ensure_ascii=False)}`",
            f"- 台词口语长度分布：`{json.dumps(agg['dialogue_spoken_han_chars'], ensure_ascii=False)}`",
            f"- OS/旁白每集分布：`{json.dumps(agg['os_lines_per_episode'], ensure_ascii=False)}`",
            f"- 单集有台词人物数：`{json.dumps(agg['speaking_characters_per_episode'], ensure_ascii=False)}`",
            f"- 结尾最后一块类型：`{json.dumps(agg['ending_kind_counts'], ensure_ascii=False)}`",
            "- 主要说话人：" + "、".join(f"{name}({count})" for name, count in agg["top_speakers"][:10]),
        ])
    lines.extend([
        "",
        "## 从数据可以直接否定的旧硬规则",
        "",
        "- “每句台词必须有22字以下”不是这三部成稿的共同规律。",
        "- “每句台词必须带括号表演提示”不是共同规律。",
        "- 场数、台词句数和 OS 数不应用一个固定值跨题材硬卡；应由本集目标秒数、戏剧任务和视觉动作反推。",
        "",
    ])
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--input-dir",
        type=Path,
        default=Path("/Volumes/Six/龙虾知识库/剧本知识库/剧本模版"),
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("/Volumes/Six/自动化工作流/docs/adaptation/reference-script-benchmark-data"),
    )
    args = parser.parse_args()
    sources = sorted(
        path for path in args.input_dir.iterdir() if path.suffix.lower() in {".docx", ".pdf"}
    )
    if len(sources) != 3:
        raise SystemExit(f"Expected exactly three reference scripts, found {len(sources)}")
    result = [series_metrics(path) for path in sources]
    args.output_dir.mkdir(parents=True, exist_ok=True)
    json_path = args.output_dir / "reference-script-analysis.json"
    md_path = args.output_dir / "reference-script-analysis.md"
    json_path.write_text(json.dumps({"series": result}, ensure_ascii=False, indent=2, default=list), encoding="utf-8")
    md_path.write_text(markdown_report(result), encoding="utf-8")
    print(json_path)
    print(md_path)


if __name__ == "__main__":
    main()
