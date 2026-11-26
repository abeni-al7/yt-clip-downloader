import assert from "node:assert/strict";
import { test } from "node:test";

import { ResolveError, classifyPlayability, finalizeStreamingUrl, normalizeFormat, parseYtcfg } from "../../src/youtube.js";

test("ytcfg is lifted out of the embed page", () => {
  const html = `<script>ytcfg.set({"INNERTUBE_CONTEXT":{"client":{"clientName":"WEB_EMBEDDED_PLAYER","clientVersion":"1.2"}},"INNERTUBE_CONTEXT_CLIENT_NAME":56,"WEB_PLAYER_CONTEXT_CONFIGS":{"WEB_PLAYER_CONTEXT_CONFIG_ID_EMBEDDED_PLAYER":{"jsUrl":"/s/player/abc/player_ias.vflset/en_US/base.js","encryptedHostFlags":"xyz"}}});</script>`;
  const cfg = parseYtcfg(html);
  assert.equal(cfg.INNERTUBE_CONTEXT_CLIENT_NAME, 56);
  assert.equal(cfg.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_EMBEDDED_PLAYER.encryptedHostFlags, "xyz");
  assert.throws(() => parseYtcfg("<html>nothing</html>"), ResolveError);
});

test("playability statuses map to the app's error codes", () => {
  const code = (playabilityStatus, videoDetails = {}) => classifyPlayability({ playabilityStatus, videoDetails })?.code ?? null;
  assert.equal(code({ status: "OK" }), null);
  assert.equal(code({ status: "LOGIN_REQUIRED", reason: "Sign in to confirm you’re not a bot" }), "bot_check");
  assert.equal(code({ status: "LOGIN_REQUIRED", reason: "Sign in to confirm your age" }), "age_restricted");
  assert.equal(code({ status: "LOGIN_REQUIRED", reason: "This video is private" }), "private");
  assert.equal(code({ status: "UNPLAYABLE", reason: "Playback on other websites has been disabled by the video owner" }), "embedding_disabled");
  assert.equal(code({ status: "UNPLAYABLE", reason: "Join this channel to get access to members-only content" }), "members_only");
  assert.equal(code({ status: "UNPLAYABLE", reason: "The uploader has not made this video available in your country" }), "geo_blocked");
  assert.equal(code({ status: "ERROR", reason: "Video unavailable" }), "video_unavailable");
  assert.equal(code({ status: "LIVE_STREAM_OFFLINE", reason: "Premieres in 2 hours" }), "live_in_progress");
  assert.equal(code({ status: "OK" }, { isLive: true }), "live_in_progress");
  assert.match(classifyPlayability({ playabilityStatus: { status: "ERROR", reason: "Video unavailable" } }).message, /Video unavailable/);
});

// What the embedded client returns now that it is SABR-only: no url, no signatureCipher.
const RAW_VIDEO = {
  itag: 137,
  mimeType: 'video/mp4; codecs="avc1.640028"',
  bitrate: 4_500_000,
  averageBitrate: 4_000_000,
  width: 1920,
  height: 1080,
  fps: 30,
  qualityLabel: "1080p",
  contentLength: "123456789",
  approxDurationMs: "635000",
  initRange: { start: "0", end: "740" },
  indexRange: { start: "741", end: "2200" },
};

test("adaptive formats are normalised without URLs; DRM, unknown and non-default audio are dropped", () => {
  const f = normalizeFormat(RAW_VIDEO);
  assert.equal(f.container, "mp4");
  assert.equal(f.vcodec, "avc1");
  assert.equal(f.acodec, null);
  assert.equal(f.height, 1080);
  assert.equal(f.bitrate, 4_000_000, "average bitrate wins for size estimates");
  assert.equal(f.contentLength, 123456789);
  assert.equal(f.raw, RAW_VIDEO, "the raw format is kept for the SABR request");

  const rawAudio = { ...RAW_VIDEO, itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', height: undefined, width: undefined, qualityLabel: undefined, audioQuality: "AUDIO_QUALITY_MEDIUM" };
  const audio = normalizeFormat(rawAudio);
  assert.equal(audio.acodec, "mp4a");
  assert.equal(audio.vcodec, null);
  assert.equal(audio.height, 0);

  assert.equal(normalizeFormat({ ...RAW_VIDEO, drmFamilies: ["WIDEVINE"] }), null);
  assert.equal(normalizeFormat({ ...RAW_VIDEO, mimeType: 'application/x-mpegURL; codecs="avc1"' }), null);
  assert.equal(normalizeFormat({ ...RAW_VIDEO, mimeType: 'video/mp4; codecs="hev1"' }), null);
  assert.equal(normalizeFormat({ ...rawAudio, isDrc: true }), null);
  assert.equal(normalizeFormat({ ...rawAudio, audioTrack: { id: "de.3", audioIsDefault: false } }), null);
  assert.ok(normalizeFormat({ ...rawAudio, audioTrack: { id: "en.4", audioIsDefault: true } }));
});

test("the solved n challenge is written into the streaming URL", () => {
  const raw = "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&n=nChallenge&sabr=1";
  const url = new URL(finalizeStreamingUrl(raw, { n: new Map([["nChallenge", "nSolved"]]), sig: new Map() }));
  assert.equal(url.searchParams.get("n"), "nSolved");
  assert.equal(url.searchParams.get("sabr"), "1");
  assert.throws(() => finalizeStreamingUrl(raw, { n: new Map(), sig: new Map() }), /n challenge/);
  assert.equal(finalizeStreamingUrl("https://x.googlevideo.com/videoplayback?sabr=1", { n: new Map(), sig: new Map() }), "https://x.googlevideo.com/videoplayback?sabr=1");
});
