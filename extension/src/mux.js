// Cutting and muxing with ffmpeg.wasm (single-threaded core, in-memory files). Video is always
// stream-copied; audio is copied when the container can carry it and transcoded otherwise.
import { FFmpeg } from "../vendor/ffmpeg/index.js";
import { OUTPUTS } from "./formats.js";

const END_PADDING_S = 1; // read one extra second so the requested end is always inside the clip

export class Muxer {
  constructor() {
    this.ffmpeg = null;
    this.logs = [];
  }

  async load() {
    if (this.ffmpeg) return;
    const ffmpeg = new FFmpeg();
    ffmpeg.on("log", ({ message }) => {
      this.logs.push(message);
      if (this.logs.length > 200) this.logs.shift();
    });
    await ffmpeg.load({
      coreURL: chrome.runtime.getURL("vendor/ffmpeg-core/ffmpeg-core.js"),
      wasmURL: chrome.runtime.getURL("vendor/ffmpeg-core/ffmpeg-core.wasm"),
      classWorkerURL: chrome.runtime.getURL("vendor/ffmpeg/worker.js"),
    });
    this.ffmpeg = ffmpeg;
  }

  /**
   * `video`/`audio` are `{ bytes, t0, format }` (t0 = time of their first segment) or null;
   * at least one is given. Returns `{ bytes, mime, ext }`.
   */
  async cut({ video, audio, outputKey, startS, endS, onProgress }) {
    await this.load();
    const output = OUTPUTS[outputKey];
    const outName = `clip.${output.ext}`;
    const videoIn = video ? `v.${video.format.container}` : null;
    const audioIn = audio ? `a.${audio.format.container === "mp4" ? "m4a" : "webm"}` : null;
    const args = ["-hide_banner", "-loglevel", "error", "-nostdin"];

    if (video) {
      await this.ffmpeg.writeFile(videoIn, video.bytes);
      args.push("-i", videoIn);
    }
    if (audio) {
      await this.ffmpeg.writeFile(audioIn, audio.bytes);
      // With video, the audio is aligned to the video's keyframe t0 (seeked when it starts earlier,
      // delayed when its first segment starts later); alone, it is seeked to the requested start.
      const lead = (video ? video.t0 : startS) - audio.t0;
      args.push(...(lead >= 0 ? ["-ss", seconds(lead)] : ["-itsoffset", seconds(-lead)]), "-i", audioIn);
    }
    if (video) {
      args.push("-map", "0:v:0", ...(audio ? ["-map", "1:a:0"] : ["-an"]));
      args.push("-t", seconds(endS + END_PADDING_S - video.t0), "-c:v", "copy");
    } else {
      args.push("-vn", "-t", seconds(endS - startS));
    }
    if (audio) args.push(...audioArgs(outputKey, audio.format));
    args.push(...containerArgs(outputKey), "-avoid_negative_ts", "make_zero", "-y", outName);

    this.logs = [];
    const onFfmpegProgress = ({ progress }) => onProgress?.(Math.min(1, Math.max(0, progress)));
    this.ffmpeg.on("progress", onFfmpegProgress);
    let code;
    try {
      code = await this.ffmpeg.exec(args);
    } finally {
      this.ffmpeg.off("progress", onFfmpegProgress);
    }
    if (code !== 0) {
      await this.cleanup([videoIn, audioIn, outName]);
      throw new Error(`ffmpeg failed (exit ${code}): ${this.logs.slice(-3).join(" | ") || "no details"}`);
    }
    const bytes = await this.ffmpeg.readFile(outName);
    await this.cleanup([videoIn, audioIn, outName]);
    return { bytes, mime: output.mime, ext: output.ext };
  }

  async cleanup(names) {
    for (const name of names.filter(Boolean)) {
      await this.ffmpeg.deleteFile(name).catch(() => {});
    }
  }
}

function seconds(value) {
  return value.toFixed(3);
}

/** Copy when the output container carries the source codec, otherwise encode. */
function audioArgs(outputKey, sourceFormat) {
  const codec = sourceFormat.acodec;
  switch (outputKey) {
    case "mp4":
    case "m4a":
      return codec === "mp4a" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "160k"];
    case "webm":
    case "opus":
      return codec === "opus" ? ["-c:a", "copy"] : ["-c:a", "libopus", "-b:a", "128k"];
    case "mp3":
      return ["-c:a", "libmp3lame", "-b:a", "192k"];
    case "ogg":
      return codec === "vorbis" ? ["-c:a", "copy"] : ["-c:a", "libvorbis", "-q:a", "5"];
    default:
      throw new Error(`Unknown output ${outputKey}`);
  }
}

function containerArgs(outputKey) {
  switch (outputKey) {
    case "mp4":
    case "m4a":
      return ["-movflags", "+faststart", "-f", outputKey === "mp4" ? "mp4" : "ipod"];
    case "webm":
      return ["-f", "webm"];
    case "opus":
      return ["-f", "opus"];
    case "ogg":
      return ["-f", "ogg"];
    case "mp3":
      return ["-f", "mp3"];
    default:
      return [];
  }
}
