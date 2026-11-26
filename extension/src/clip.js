// The end-to-end clip job: pick formats → stream only the segments around the range (SABR) → mux.
import { OUTPUTS, estimateBytes, pickAudio, pickVideo } from "./formats.js";
import { fetchTracks } from "./sabr.js";

const END_PADDING_S = 1;

export class ClipError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Validate the request against the resolved video and choose the source formats. */
export function planClip(video, { outputKey, height, startS, endS, withAudio = true }) {
  const output = OUTPUTS[outputKey];
  if (!output) throw new ClipError("invalid_format", "Choose an output format.");
  if (!Number.isInteger(startS) || !Number.isInteger(endS) || startS < 0) throw new ClipError("invalid_range", "Start and end must be timestamps.");
  if (endS <= startS) throw new ClipError("invalid_range", "The end must be after the start.");
  if (startS >= video.durationS) throw new ClipError("invalid_range", `The video is only ${video.durationS} seconds long.`);
  const clampedEnd = Math.min(endS, video.durationS);

  let videoFormat = null;
  if (output.isVideo) {
    if (!height) throw new ClipError("unsupported_resolution", "Choose a resolution.");
    videoFormat = pickVideo(video.formats, output.container, height);
    if (!videoFormat) throw new ClipError("unsupported_resolution", `${height}p is not available as ${output.label}.`);
  }
  // Audio-only outputs always need audio; video outputs can leave it out.
  let audioFormat = null;
  if (!output.isVideo || withAudio) {
    audioFormat = pickAudio(video.formats, outputKey);
    if (!audioFormat) {
      throw new ClipError(
        "no_audio_track",
        output.isVideo ? "This video has no audio track — choose “Video only”." : "This video has no audio track.",
      );
    }
  }
  return {
    video,
    output,
    outputKey,
    videoFormat,
    audioFormat,
    startS,
    endS: clampedEnd,
    estimatedBytes: estimateBytes(videoFormat, audioFormat, clampedEnd - startS + (videoFormat ? 5 : 0)),
  };
}

/**
 * Run a planned clip. `report({ phase, loaded, total })` receives progress; `muxer` is a loaded Muxer.
 */
export async function runClip(plan, muxer, { signal, report = () => {} } = {}) {
  // Video clips run to one second past the end (the muxer cuts there); audio clips end exactly.
  const to = plan.endS + (plan.videoFormat ? END_PADDING_S : 0);
  // SABR does not announce sizes up front, so progress is measured against the estimate.
  const total = Math.max(1, plan.estimatedBytes);
  let loaded = 0;
  report({ phase: "fetch", loaded, total });
  const { video, audio } = await fetchTracks(plan.video, {
    videoFormat: plan.videoFormat,
    audioFormat: plan.audioFormat,
    fromS: plan.startS,
    toS: to,
    signal,
    onBytes: (n) => {
      loaded += n;
      report({ phase: "fetch", loaded, total: Math.max(total, loaded) });
    },
  });

  report({ phase: "mux", loaded: 0, total: 1 });
  const result = await muxer.cut({
    video,
    audio,
    outputKey: plan.outputKey,
    startS: plan.startS,
    endS: plan.endS,
    onProgress: (ratio) => report({ phase: "mux", loaded: ratio, total: 1 }),
  });
  return { ...result, clipStartS: video ? video.t0 : plan.startS };
}
