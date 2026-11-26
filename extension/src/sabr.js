// Media download over SABR, YouTube's streaming protocol (the only one it now offers this client):
// one POST per round trip to the streaming URL, answered with UMP-framed init and media segments.
// googlevideo's SabrStream speaks the protocol; this module starts it at the clip's start time,
// keeps the segments it delivers and stops as soon as every track has passed the clip's end.
import { EnabledTrackTypes, SabrStream, buildSabrFormat } from "../vendor/googlevideo/googlevideo.js";
import { voidCues } from "./webm.js";

export class SabrError extends Error {}

function sabrFormatOf(format) {
  format.sabrFormat ??= buildSabrFormat(format.raw);
  return format.sabrFormat;
}

/** A small audio format to satisfy SABR, which no longer serves video without an audio track. */
function companionAudio(formats, container) {
  const audio = formats.filter((f) => f.acodec);
  const pool = audio.filter((f) => f.container === container);
  return (pool.length ? pool : audio).reduce((winner, f) => (!winner || f.bitrate < winner.bitrate ? f : winner), null);
}

/**
 * Fetch the init segment plus the media segments covering [fromS, toS) of the chosen formats.
 * Returns `{ video, audio }`, each `{ bytes, t0, format }` (t0 = start of its first media segment)
 * or null when that track was not asked for.
 */
export async function fetchTracks(video, { videoFormat, audioFormat, fromS, toS, signal, onBytes }) {
  if (!videoFormat && !audioFormat) throw new Error("Nothing to fetch.");
  const audioToStream = audioFormat || companionAudio(video.formats, videoFormat.container);
  if (!audioToStream) throw new SabrError("YouTube offers no audio track to stream this video with.");

  const stream = new SabrStream({
    videoId: video.videoId,
    formats: video.formats.map(sabrFormatOf),
    serverAbrStreamingUrl: video.sabr.streamingUrl,
    videoPlaybackUstreamerConfig: video.sabr.ustreamerConfig,
    clientInfo: video.sabr.clientInfo,
    // A bare `fetch` reference would be called with the stream as `this` ("Illegal invocation").
    fetchFunction: (input, init) => fetch(input, { ...init, credentials: "omit" }),
    callbacks: {
      onReloadPlayerResponse: async (context) => {
        const fresh = await video.sabr.reload(context);
        Object.assign(video.sabr, { streamingUrl: fresh.streamingUrl, ustreamerConfig: fresh.ustreamerConfig });
        return { serverAbrStreamingUrl: fresh.streamingUrl, videoPlaybackUstreamerConfig: fresh.ustreamerConfig };
      },
    },
  });

  const wanted = {
    video: videoFormat ? { format: videoFormat, keep: true } : null,
    audio: { format: audioToStream, keep: Boolean(audioFormat) },
  };
  const tracks = Object.entries(wanted).filter(([, w]) => w);
  for (const [, w] of tracks) Object.assign(w, { chunks: [], t0: null, endMs: 0 });

  const toMs = toS * 1000;
  let stopping = false;
  let settle;
  const covered = new Promise((resolve) => (settle = resolve));

  // Fired after each media segment is handed to its output stream; tracks the time range received.
  stream.on("trackStateUpdate", (collection) => {
    for (const [type, w] of tracks) {
      const track = collection[type];
      for (const segment of track.trackedSegments.values()) {
        if (segment.mediaHeader.isInitializationSegment) continue;
        if (w.t0 === null || segment.startTimeMs < w.t0) w.t0 = segment.startTimeMs;
      }
      const summary = track.bufferedRangeSummary;
      if (summary) w.endMs = Math.max(w.endMs, summary.startTimeMs + summary.durationMs);
    }
    if (tracks.every(([, w]) => w.endMs >= toMs)) settle();
  });
  stream.on("finish", () => settle());

  const onAbort = () => stream.abort().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });

  const { videoStream, audioStream } = stream.start({
    videoFormat: videoFormat ? sabrFormatOf(videoFormat) : undefined,
    audioFormat: sabrFormatOf(audioToStream),
    enabledTrackTypes: videoFormat ? EnabledTrackTypes.VIDEO_AND_AUDIO : EnabledTrackTypes.AUDIO_ONLY,
    startTimeMs: Math.floor(fromS * 1000),
    isPostLiveDvr: false,
    maxRetries: 4,
  });
  const outputs = { video: videoStream, audio: audioStream };

  const readers = tracks.map(async ([type, w]) => {
    const reader = outputs[type].getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        w.chunks.push(chunk);
        if (w.keep) onBytes?.(chunk.length);
      }
    } catch (error) {
      if (!stopping) throw error;
    }
  });
  try {
    // Every track covers the range, the stream ends (end of video), or a reader fails.
    await Promise.race([covered, Promise.all(readers)]);
    if (signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
    // Let the readers take everything already enqueued; aborting errors the streams and drops their queues.
    await new Promise((resolve) => setTimeout(resolve, 0));
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
    throw new SabrError(`YouTube's media server stopped the download: ${error?.message || error}`);
  } finally {
    stopping = true;
    signal?.removeEventListener("abort", onAbort);
    if (!stream.isAborted) await stream.abort().catch(() => {});
    await Promise.allSettled(readers);
  }

  const result = { video: null, audio: null };
  for (const [type, w] of tracks) {
    if (!w.keep) continue;
    if (w.t0 === null) throw new SabrError(`YouTube sent no ${type} for this part of the video.`);
    const bytes = concat(w.chunks);
    result[type] = { bytes: w.format.container === "webm" ? voidCues(bytes) : bytes, t0: w.t0 / 1000, format: w.format };
  }
  return result;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
