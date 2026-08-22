#!/usr/bin/env node

import { copyFileSync, existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const source = process.env.DRAMAFLOW_DREAMINA_CLI_SOURCE?.trim() ||
  join(homedir(), ".local", "bin", "dreamina");
const destination = process.env.DRAMAFLOW_DREAMINA_CLI_SERIAL?.trim() ||
  join(homedir(), ".local", "bin", "dreamina-serial-upload");

const patches = [
  {
    // uploadImage writes the effective ImageX request timeout directly into
    // the client at +0x20. Patch that instruction sequence as well as the
    // duration constants below; otherwise every direct-upload retry still
    // receives the original 30-second deadline.
    offset: 0x8281c8,
    before: "018095d26184bff2c100c0f2",
    after: "010097d2812cbbf2a108c0f2",
  },
  {
    // The ImageX client defaults to a 30-second per-attempt timeout. A normal
    // 2-3 MB reference takes longer on this route, so keep the SDK retry logic
    // but give every official upload attempt five minutes.
    offset: 0xbe1700,
    before: "00ac23fc06000000",
    after: "00b864d945000000",
  },
  {
    offset: 0xbe1728,
    before: "00ac23fc06000000",
    after: "00b864d945000000",
  },
  {
    offset: 0xbe1730,
    before: "00ac23fc06000000",
    after: "00b864d945000000",
  },
  {
    // ImageX returns several fallback upload addresses. Its uploadPhase loops
    // over all of them concurrently for one image; on a bandwidth-constrained
    // link that makes every copy hit the same 90-second deadline. Retain the
    // first official address only.
    offset: 0x818de4,
    before: "9f0006eb",
    after: "9f0400f1",
  },
  {
    // After runtime.newproc launches one resource upload and its closure has
    // been fully initialized, jump to a small executable-code cave.
    offset: 0x829ac0,
    before: "b1ffff17",
    after: "2cc0f017",
  },
  {
    // Wait for exactly that upload, reload the loop cursor, then continue.
    offset: 0x459b70,
    before: "00000000000000000000000000000000",
    after: "e06741f9871af197e12341f9823f0f14",
  },
];

if (!existsSync(source)) throw new Error(`Dreamina CLI not found: ${source}`);
const bytes = readFileSync(source);
for (const patch of patches) {
  const before = Buffer.from(patch.before, "hex");
  const after = Buffer.from(patch.after, "hex");
  if (before.length !== after.length) throw new Error("invalid patch size");
  const actual = bytes.subarray(patch.offset, patch.offset + before.length);
  if (!actual.equals(before)) {
    throw new Error(
      `Dreamina CLI build mismatch at 0x${patch.offset.toString(16)}; ` +
      "refusing to patch an unknown binary",
    );
  }
  after.copy(bytes, patch.offset);
}

copyFileSync(source, `${destination}.original`);
writeFileSync(destination, bytes);
chmodSync(destination, 0o755);
execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", destination], {
  stdio: "inherit",
});
console.log(JSON.stringify({ source, destination, serialUpload: true }, null, 2));
