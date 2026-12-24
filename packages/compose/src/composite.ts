export type LayoutMode = "full-frame" | "speaker-inset" | "side-by-side";

/** A video or image-sequence input. */
export type CompositeSource = {
  input: string;
  /** Frame rate for an image sequence; omitted for a video file. */
  frameRate?: number;
  /** Loop a single still image for the whole duration. */
  loop?: boolean;
  /** Seconds to seek the input before reading it; omitted means no seek. */
  seekSeconds?: number;
  /** False when the input file has no audio stream. Only speaker audio is read. */
  hasAudio?: boolean;
};

export type CompositeKey = {
  /** Chroma key colour, as an FFmpeg colour literal. */
  color?: string;
  similarity?: number;
  blend?: number;
};

export type CompositeAudio = {
  musicInput?: string;
  musicVolume?: number;
  /** Integrated loudness target in LUFS. */
  loudnessLufs?: number;
};

export type CompositeCodecs = {
  videoCodec?: string;
  videoArgs?: string[];
  audioCodec?: string;
  audioArgs?: string[];
};

import { floorSeconds, plannedFrames, preciseSeconds, stepAudioTrim } from "./time";

export type CompositeRequest = {
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  layout: LayoutMode;
  /** Input index 1. Its audio is the programme audio. */
  speaker: CompositeSource;
  /** Input index 0. */
  slide: CompositeSource;
  key?: CompositeKey;
  audio: CompositeAudio;
  /** Silence the programme audio, for brand bookends. */
  mute?: boolean;
  codecs?: CompositeCodecs;
};

export type CompositeErrorCode = "invalid-request";

/** Error raised when a composite request cannot be built. */
export class CompositeError extends Error {
  readonly code: CompositeErrorCode;

  constructor(code: CompositeErrorCode, message: string) {
    super(message);
    this.name = "CompositeError";
    this.code = code;
  }
}

function sourceArgs(source: CompositeSource): string[] {
  const args: string[] = [];

  if (source.loop === true) {
    args.push("-loop", "1");
  }
  if (source.frameRate !== undefined) {
    args.push("-framerate", String(source.frameRate));
  }
  if (source.seekSeconds !== undefined && source.seekSeconds > 0) {
    // A seek never rounds up past the source frame it targets (spec S6-13).
    args.push("-ss", floorSeconds(source.seekSeconds));
  }

  args.push("-i", source.input);
  return args;
}

function checkSeek(source: CompositeSource, name: string): void {
  if (source.seekSeconds !== undefined && (!Number.isFinite(source.seekSeconds) || source.seekSeconds < 0)) {
    throw new CompositeError("invalid-request", `${name} seekSeconds must be zero or positive`);
  }
}

/** The lowest similarity that the chromakey filter of FFmpeg takes. */
const MIN_SIMILARITY = 0.00001;

/**
 * The key values go into the filtergraph text, so only exact forms pass. Each
 * field is read once: the builder formats the returned values and no others.
 */
function checkKey(key: CompositeKey): Required<CompositeKey> {
  const color = key.color ?? "0x00FF00";
  const similarity = key.similarity ?? 0.1;
  const blend = key.blend ?? 0.1;
  if (typeof color !== "string" || !/^0x[0-9A-Fa-f]{6}$/.test(color)) {
    throw new CompositeError("invalid-request", "key color must have the form 0xRRGGBB");
  }
  if (!(Number.isFinite(similarity) && similarity >= MIN_SIMILARITY && similarity <= 1)) {
    throw new CompositeError("invalid-request", `key similarity must be from ${MIN_SIMILARITY} to 1`);
  }
  if (!(Number.isFinite(blend) && blend >= 0 && blend <= 1)) {
    throw new CompositeError("invalid-request", "key blend must be from 0 to 1");
  }
  return { color, similarity, blend };
}

function validate(request: CompositeRequest): Required<CompositeKey> {
  if (typeof request.outputPath !== "string" || request.outputPath.trim() === "") {
    throw new CompositeError("invalid-request", "outputPath is required");
  }
  if (!Number.isFinite(request.durationSeconds) || request.durationSeconds <= 0) {
    throw new CompositeError("invalid-request", "durationSeconds must be positive");
  }
  if (!Number.isFinite(request.width) || request.width < 2) {
    throw new CompositeError("invalid-request", "width must be at least 2");
  }
  if (!Number.isFinite(request.height) || request.height < 2) {
    throw new CompositeError("invalid-request", "height must be at least 2");
  }
  if (!Number.isFinite(request.fps) || request.fps <= 0) {
    throw new CompositeError("invalid-request", "fps must be positive");
  }
  if (request.slide.input.trim() === "" || request.speaker.input.trim() === "") {
    throw new CompositeError("invalid-request", "slide and speaker inputs are required");
  }
  checkSeek(request.slide, "slide");
  checkSeek(request.speaker, "speaker");
  return checkKey(request.key ?? {});
}

/**
 * Normalises loudness, then replaces any NaN or infinite sample with silence.
 *
 * loudnorm turns digital silence (a silent mono stretch, such as a synthetic
 * voice from the fake provider) into NaN samples, and the AAC encoder then
 * refuses the whole step. The guard keeps such a step silent instead. The
 * format is fixed before aeval: aeval with `c=same` crashes ffmpeg 8 when the
 * channel layout is still open.
 */
export function loudnessFilter(lufs: number): string {
  return (
    `loudnorm=I=${lufs}:TP=-1.5:LRA=11,` +
    "aresample=48000,aformat=sample_fmts=flt:channel_layouts=stereo," +
    "aeval=if(isnan(val(ch))+isinf(val(ch))\\,0\\,val(ch)):c=same"
  );
}

/**
 * Builds the ffmpeg argv for a composite.
 *
 * Inputs are ordered slide (0), speaker (1), music (2). Paths appear only in
 * argv; the filtergraph carries timestamps, labels, and numbers. A speaker
 * seek lands before its `-i`, so composites play the anchored source time.
 * A speaker without an audio stream gets synthesized silence, so the audio
 * map never reads a missing stream.
 */
export function buildCompositeArgs(request: CompositeRequest): string[] {
  const { color, similarity, blend } = validate(request);

  const { width: W, height: H } = request;
  // One planned frame count bounds the picture and the sound of every step
  // (spec S6-18), so the concat and its audio never drift apart.
  const frames = plannedFrames(request.durationSeconds, request.fps);
  const duration = preciseSeconds(frames / request.fps);
  const pad = preciseSeconds(1 / request.fps);
  const chroma = `chromakey=color=${color}:similarity=${similarity}:blend=${blend},despill=type=green`;

  const filters: string[] = [];
  // A short visual holds its last frame for the whole slice, so the speech
  // still plays to the end and the frame count can reach the plan (spec S6-19).
  const hold = `tpad=stop_mode=clone:stop_duration=${duration}`;

  switch (request.layout) {
    case "full-frame":
      filters.push(
        `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,${hold}[vout]`,
      );
      break;

    case "speaker-inset": {
      const insetWidth = Math.round(W / 4);
      filters.push(`[1:v]${chroma},scale=${insetWidth}:-1,${hold}[spk]`);
      filters.push(
        `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,${hold}[base]`,
      );
      filters.push(
        `[base][spk]overlay=x=${W}-overlay_w-40:y=${H}-overlay_h-40:shortest=1[vout]`,
      );
      break;
    }

    case "side-by-side": {
      const half = Math.round(W / 2);
      filters.push(
        `[0:v]scale=${half}:${H}:force_original_aspect_ratio=decrease,pad=${half}:${H}:(ow-iw)/2:(oh-ih)/2,${hold}[slide]`,
      );
      filters.push(
        `[1:v]${chroma},scale=${half}:${H}:force_original_aspect_ratio=decrease,${hold}[spk]`,
      );
      filters.push(`color=c=black:s=${half}x${H}:d=${duration}[bg]`);
      filters.push(`[bg][spk]overlay=(W-w)/2:(H-h)/2[spkfull]`);
      filters.push(`[slide][spkfull]hstack=inputs=2[vout]`);
      break;
    }
  }

  const loudnorm = loudnessFilter(request.audio.loudnessLufs ?? -16);
  const speakerHasAudio = request.speaker.hasAudio !== false;

  if (request.mute === true) {
    filters.push("anullsrc=r=48000:cl=stereo[aout]");
  } else if (request.audio.musicInput === undefined) {
    filters.push(speakerHasAudio ? `[1:a]${loudnorm}[aout]` : "anullsrc=r=48000:cl=stereo[aout]");
  } else {
    const volume = request.audio.musicVolume ?? 0.25;

    if (speakerHasAudio) {
      filters.push(`[1:a]asplit=2[voice][sidechain]`);
    } else {
      filters.push("anullsrc=r=48000:cl=stereo[silent]");
      filters.push(`[silent]asplit=2[voice][sidechain]`);
    }

    filters.push(`[2:a]volume=${volume}[bgm]`);
    filters.push(
      `[bgm][sidechain]sidechaincompress=threshold=0.05:ratio=8:attack=5:release=250[ducked]`,
    );
    filters.push(
      `[voice][ducked]amix=inputs=2:duration=first:dropout_transition=0,${loudnorm}[aout]`,
    );
  }

  // Pad the last picture frame and bound both streams to the planned count.
  filters.push(`[vout]tpad=stop_mode=clone:stop_duration=${pad}[vpad]`);
  filters.push(`[aout]apad=pad_dur=${duration},${stepAudioTrim(frames, request.fps)}[aoutpad]`);

  const codecs = request.codecs ?? {};

  const args = [
    "-y",
    ...sourceArgs(request.slide),
    ...sourceArgs(request.speaker),
    ...(request.audio.musicInput === undefined ? [] : ["-i", request.audio.musicInput]),
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[vpad]",
    "-map",
    "[aoutpad]",
    "-frames:v",
    String(frames),
    "-r",
    String(request.fps),
    "-t",
    duration,
    "-c:v",
    codecs.videoCodec ?? "libx264",
    ...(codecs.videoArgs ?? ["-crf", "20", "-preset", "veryfast"]),
    "-c:a",
    codecs.audioCodec ?? "aac",
    ...(codecs.audioArgs ?? ["-b:a", "192k"]),
    // One audio format for every step: the stream-copy join breaks the sound
    // when channel counts change between steps.
    "-ac",
    "2",
    "-ar",
    "48000",
    "-progress",
    "pipe:1",
    "-nostats",
    request.outputPath,
  ];

  return args;
}
