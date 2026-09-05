#!/usr/bin/env python3
"""Match a finished reference video's shots back to candidate source videos."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

import numpy as np


def run(*args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def duration(path: Path) -> float:
    result = run(
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=nw=1:nk=1", str(path),
    )
    return float(result.stdout)


def scene_boundaries(path: Path, threshold: float) -> list[float]:
    total = duration(path)
    result = subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-an",
            "-vf", f"select='gt(scene,{threshold})',showinfo", "-f", "null", "-",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        check=True,
    )
    cuts = [float(value) for value in re.findall(rb"pts_time:([0-9.]+)", result.stderr)]
    return [0.0, *[cut for cut in cuts if 0.2 < cut < total - 0.2], total]


def frame_vector(path: Path, at: float) -> np.ndarray:
    result = run(
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", f"{at:.6f}",
        "-i", str(path), "-frames:v", "1",
        "-vf", "crop=iw:ih*0.68:0:0,scale=96:96,format=gray",
        "-f", "rawvideo", "-",
    )
    vector = np.frombuffer(result.stdout, dtype=np.uint8).astype(np.float64)
    if vector.size != 96 * 96:
        raise RuntimeError(f"Could not decode analysis frame: {path} at {at:.3f}s")
    vector -= vector.mean()
    norm = np.linalg.norm(vector)
    return vector / norm if norm else vector


def shots(path: Path, threshold: float) -> list[dict[str, float]]:
    bounds = scene_boundaries(path, threshold)
    return [
        {"startSec": start, "endSec": end, "midSec": (start + end) / 2}
        for start, end in zip(bounds, bounds[1:])
        if end - start >= 0.35
    ]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--source", required=True, action="append", type=Path)
    parser.add_argument("--threshold", type=float, default=0.22)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    reference_shots = shots(args.reference, args.threshold)
    source_shots: list[dict[str, object]] = []
    for source in args.source:
        for index, shot in enumerate(shots(source, args.threshold), start=1):
            source_shots.append({"path": str(source), "shot": index, **shot})

    source_vectors = np.stack([
        frame_vector(Path(str(shot["path"])), float(shot["midSec"]))
        for shot in source_shots
    ])
    matches = []
    for index, shot in enumerate(reference_shots, start=1):
        vector = frame_vector(args.reference, shot["midSec"])
        scores = np.sum(source_vectors * vector[None, :], axis=1, dtype=np.float64)
        order = np.argsort(scores)[::-1][:3]
        candidates = [
            {**source_shots[int(i)], "similarity": round(float(scores[int(i)]), 6)}
            for i in order
        ]
        matches.append({"referenceShot": index, **shot, "candidates": candidates})

    output = {
        "schema": "dramaflow-edit-reference-analysis/v1",
        "reference": {
            "path": str(args.reference),
            "sha256": sha256(args.reference),
            "durationSec": duration(args.reference),
            "sceneThreshold": args.threshold,
            "shotCount": len(reference_shots),
        },
        "sources": [
            {"path": str(source), "sha256": sha256(source), "durationSec": duration(source)}
            for source in args.source
        ],
        "matches": matches,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(args.output)


if __name__ == "__main__":
    main()
