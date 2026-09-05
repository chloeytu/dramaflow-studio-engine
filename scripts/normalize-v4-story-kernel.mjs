#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";

const path = process.argv[2];
if (!path) throw new Error("usage: normalize-v4-story-kernel.mjs <artifact.json>");
const envelope = JSON.parse(readFileSync(path, "utf8"));
const data = envelope.data ?? {};

const declaredActs = Array.isArray(data.acts) && data.acts.length ? data.acts : data.fourActs;
const acts = Array.isArray(declaredActs) && declaredActs.length
  ? declaredActs
  : (data.actArchitecture ?? []).map((act) => ({
      ...act,
      act: Number(act.actNumber),
      beats: (data.fourActBeats ?? []).filter((beat) =>
        Number(beat.act) === Number(act.actNumber) || (act.beatNumbers ?? []).includes(beat.beatNumber)),
    }));

envelope.data = {
  ...data,
  oneSentenceKernel: data.oneSentenceKernel ?? data.storyKernel?.oneSentence ?? data.oneSentenceCore,
  acts: acts.map((act, index) => ({
    ...act,
    act: Number(act.act ?? act.actNumber ?? index + 1),
    beats: (act.beats ?? []).map((beat) => ({
      ...beat,
      beat: beat.beat ?? beat.narrative ?? beat.title,
      episodeStart: Number(beat.episodeStart ?? beat.episodeRange?.start ?? beat.episodeCoverage?.start),
      episodeEnd: Number(beat.episodeEnd ?? beat.episodeRange?.end ?? beat.episodeCoverage?.end),
      emotionalTurn: beat.emotionalTurn ?? beat.visibleNewState ?? beat.emotionalEffect ?? beat.cost,
    })),
  })),
};

writeFileSync(path, `${JSON.stringify(envelope, null, 2)}\n`);
