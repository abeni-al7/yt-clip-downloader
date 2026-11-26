// voidCues against a real WebM in YouTube's layout (Cues in front of the clusters), cut the way a
// SABR download arrives: header + Cues + only some clusters from the middle. Skipped without ffmpeg.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { voidCues } from "../../src/webm.js";

const haveFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

function indexOf(bytes, pattern, from = 0) {
  outer: for (let i = from; i <= bytes.length - pattern.length; i += 1) {
    for (let j = 0; j < pattern.length; j += 1) if (bytes[i + j] !== pattern[j]) continue outer;
    return i;
  }
  return -1;
}

function cutSeconds(path, dir, seek) {
  const out = join(dir, `out-${Math.random().toString(36).slice(2)}.webm`);
  spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", String(seek), "-i", path, "-t", "2", "-c", "copy", "-f", "webm", out]);
  try {
    return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { encoding: "utf8" }).trim()) || 0;
  } catch {
    return 0;
  }
}

test("voidCues makes a partial WebM seekable without moving any other byte", { skip: !haveFfmpeg }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ytclip-webm-"));
  const path = join(dir, "a.webm");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
    "-c:a", "libopus", "-f", "webm", "-cluster_time_limit", "2000", "-cues_to_front", "1", "-reserve_index_space", "4000", path,
  ]);
  const file = new Uint8Array(readFileSync(path));
  const CLUSTER = [0x1f, 0x43, 0xb6, 0x75];
  const clusters = [];
  for (let at = indexOf(file, CLUSTER); at >= 0; at = indexOf(file, CLUSTER, at + 4)) clusters.push(at);
  assert.ok(clusters.length > 8, "fixture has many clusters");
  // The SeekHead also mentions the Cues ID; the element itself is the last match before the media.
  let cuesAt = -1;
  for (let at = indexOf(file, [0x1c, 0x53, 0xbb, 0x6b]); at >= 0 && at < clusters[0]; at = indexOf(file, [0x1c, 0x53, 0xbb, 0x6b], at + 4)) cuesAt = at;
  assert.ok(cuesAt > 0, "Cues sit in front of the clusters");

  // Header + Cues, then clusters 5..8 only (as SABR delivers a range from mid-file).
  const partial = new Uint8Array([...file.subarray(0, clusters[0]), ...file.subarray(clusters[5], clusters[8])]);
  const brokenPath = join(dir, "broken.webm");
  writeFileSync(brokenPath, partial);
  const fixed = voidCues(partial.slice());
  const fixedPath = join(dir, "fixed.webm");
  writeFileSync(fixedPath, fixed);

  assert.equal(fixed.length, partial.length);
  assert.equal(fixed[cuesAt], 0xec, "Cues became Void");
  assert.deepEqual(fixed.subarray(clusters[0]), partial.subarray(clusters[0]), "media untouched");
  assert.ok(cutSeconds(brokenPath, dir, 1) < 0.5, "with the stale Cues, ffmpeg cannot seek into the partial file");
  assert.ok(Math.abs(cutSeconds(fixedPath, dir, 1) - 2) < 0.2, "after voidCues the seek works");
});

test("voidCues leaves files without front Cues alone", () => {
  // EBML header (empty) + Segment (unknown size) + Cluster.
  const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f, 0x43, 0xb6, 0x75, 0x80]);
  assert.deepEqual(voidCues(bytes.slice()), bytes);
});
