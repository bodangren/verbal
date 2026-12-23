import {
  ceilSeconds,
  floorSeconds,
  plannedFrames,
  preciseSeconds,
  stepAudioTrim,
} from "./time";
import { escapeFiltergraphValue } from "./filtergraph";
import { loudnessFilter } from "./composite";

/** One piece of a scene's compiled slice, as the slice media needs it. */
export type SliceMediaItem =
  | { kind: "video"; startSeconds: number; endSeconds: number }
  | { kind: "silence"; durationSeconds: number };

export type SliceMediaRequest = {
  /** Source media file. */
  input: string;
  /** The scene's slice, in sequence order. */
  items: readonly SliceMediaItem[];
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  /** False when the source has no audio stream; the slice then carries silence. */
  hasAudio?: boolean;
  /** False when the source has no picture; the slice then carries black frames. */
  hasVideo?: boolean;
  videoCodec?: string;
  videoArgs?: string[];
  audioCodec?: string;
  audioArgs?: string[];
};

export type SliceMediaErrorCode = "invalid-slice";

/** Error raised when a scene slice cannot be turned into media. */
export class SliceMediaError extends Error {
  readonly code: SliceMediaErrorCode;

  constructor(message: string) {
    super(message);
    this.name = "SliceMediaError";
    this.code = "invalid-slice";
  }
}

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Builds the argv that renders one scene slice as a media segment.
 *
 * A slide or generated scene shows its visual over this segment, so the slice
 * plays exactly once and the speaker-inset layout still gets a speaker video.
 * Each video piece is trimmed from the source picture and sound; a silence
 * piece, a source without audio, and a source without picture, become black
 * picture or silence as needed. Every piece is scaled and rate-converted to the
 * export geometry, then concatenated
 * in sequence order: the segment is as long as the slice. Each source start is
 * floored to microseconds, so a tail piece keeps its frame (spec S6-13), and
 * the segment carries the slice's planned frame count with audio bounded to
 * the same duration (spec S6-18).
 */
export function buildSliceMediaArgs(request: SliceMediaRequest): string[] {
  if (request.input.trim() === "" || request.outputPath.trim() === "") {
    throw new SliceMediaError("input and outputPath are required");
  }
  if (request.items.length === 0) {
    throw new SliceMediaError("the slice needs at least one item");
  }
  if (!Number.isFinite(request.width) || request.width < 2) {
    throw new SliceMediaError("width must be at least 2");
  }
  if (!Number.isFinite(request.height) || request.height < 2) {
    throw new SliceMediaError("height must be at least 2");
  }
  if (!positive(request.fps)) {
    throw new SliceMediaError("fps must be positive");
  }

  const { width: W, height: H } = request;
  const hasAudio = request.hasAudio !== false;
  const hasVideo = request.hasVideo !== false;
  const normalize = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${preciseSeconds(request.fps)}`;
  const totalSeconds = request.items.reduce(
    (sum, item) =>
      sum +
      (item.kind === "video"
        ? item.endSeconds - item.startSeconds
        : item.durationSeconds),
    0,
  );
  const frames = plannedFrames(totalSeconds, request.fps);
  const duration = preciseSeconds(frames / request.fps);
  const pad = preciseSeconds(1 / request.fps);
  const filters: string[] = [];
  const labels: string[] = [];

  request.items.forEach((item, index) => {
    if (item.kind === "video") {
      if (
        !Number.isFinite(item.startSeconds) ||
        !Number.isFinite(item.endSeconds) ||
        item.endSeconds <= item.startSeconds
      ) {
        throw new SliceMediaError(`slice item ${index} must be a finite, non-empty range`);
      }
      filters.push(
        hasVideo
          ? `[0:v]trim=start=${floorSeconds(item.startSeconds)}:end=${ceilSeconds(item.endSeconds)},setpts=PTS-STARTPTS,${normalize}[v${index}]`
          : `color=c=black:s=${W}x${H}:r=${preciseSeconds(request.fps)}:d=${preciseSeconds(item.endSeconds - item.startSeconds)},setpts=PTS-STARTPTS,setsar=1[v${index}]`,
      );
      if (hasAudio) {
        filters.push(
          `[0:a]atrim=start=${floorSeconds(item.startSeconds)}:end=${ceilSeconds(item.endSeconds)},asetpts=PTS-STARTPTS[a${index}]`,
        );
      } else {
        filters.push(
          `anullsrc=r=48000:cl=stereo:d=${preciseSeconds(item.endSeconds - item.startSeconds)}[a${index}]`,
        );
      }
    } else {
      if (!positive(item.durationSeconds)) {
        throw new SliceMediaError(`slice item ${index} must have a positive duration`);
      }
      filters.push(
        `color=c=black:s=${W}x${H}:r=${preciseSeconds(request.fps)}:d=${preciseSeconds(item.durationSeconds)},setpts=PTS-STARTPTS,setsar=1[v${index}]`,
      );
      filters.push(
        `anullsrc=r=48000:cl=stereo:d=${preciseSeconds(item.durationSeconds)}[a${index}]`,
      );
    }
    labels.push(`[v${index}][a${index}]`);
  });

  filters.push(`${labels.join("")}concat=n=${request.items.length}:v=1:a=1[vout][aout]`);
  filters.push(`[vout]tpad=stop_mode=clone:stop_duration=${pad}[vpad]`);
  filters.push(`[aout]apad=pad_dur=${duration},${stepAudioTrim(frames, request.fps)}[aoutpad]`);

  return [
    "-y",
    "-i",
    request.input,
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
    request.videoCodec ?? "libx264",
    ...(request.videoArgs ?? ["-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p"]),
    "-c:a",
    request.audioCodec ?? "aac",
    ...(request.audioArgs ?? ["-b:a", "192k"]),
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
}

export type GeneratedStepErrorCode = "invalid-step";

/** Error raised when one generated step cannot be turned into media. */
export class GeneratedStepError extends Error {
  readonly code: GeneratedStepErrorCode;

  constructor(message: string) {
    super(message);
    this.name = "GeneratedStepError";
    this.code = "invalid-step";
  }
}

/** The picture source of one generated step, resolved by its renderer. */
export type GeneratedCoverVideoInput =
  /** The muted source video from a keep-picture cover. */
  | { kind: "source"; input: string; startSeconds: number }
  /** Pre-rendered slide or text-card frames. */
  | { kind: "frames"; pattern: string; frameRate: number }
  /** A scene asset; an image loops and a video loops. */
  | { kind: "loop"; input: string; media: "image" | "video" };

export type GeneratedStepRequest = {
  /** The resolved cover picture. */
  coverVideo: GeneratedCoverVideoInput;
  /** The matched-audio file the step plays. */
  audioInput: string;
  /** The asset-local play start of this piece. */
  inSeconds: number;
  /** The piece start in the whole item's cover. */
  visualOffsetSeconds?: number;
  durationSeconds: number;
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  /** The source video length, for clamping a past-end cover start. */
  sourceDurationSeconds?: number;
  /** The source video's own frame rate, for the last-frame rule. */
  sourceFps?: number;
  /** Normalises the programme audio when set; the plain export leaves it unset. */
  loudnessLufs?: number;
  videoCodec?: string;
  audioCodec?: string;
  videoArgs?: string[];
  audioArgs?: string[];
};

/**
 * Builds the argv that renders one generated step as a media segment.
 *
 * The picture is the D12 cover: the muted source video from its start with
 * the last frame frozen, pre-rendered slide or text-card frames, or a looped
 * scene asset. The sound is the matched asset trimmed to the piece. The
 * source audio is never mapped, so a generated run plays no source sound.
 * Every filtergraph value goes through the dedicated escaper.
 */
export function buildGeneratedStepArgs(request: GeneratedStepRequest): string[] {
  if (request.audioInput.trim() === "" || request.outputPath.trim() === "") {
    throw new GeneratedStepError("audioInput and outputPath are required");
  }
  if (
    !Number.isFinite(request.inSeconds) ||
    request.inSeconds < 0 ||
    !Number.isFinite(request.durationSeconds) ||
    request.durationSeconds <= 0
  ) {
    throw new GeneratedStepError("inSeconds and durationSeconds must be a finite, non-empty range");
  }
  const visualOffsetSeconds = request.visualOffsetSeconds ?? 0;
  if (!Number.isFinite(visualOffsetSeconds) || visualOffsetSeconds < 0) {
    throw new GeneratedStepError("visualOffsetSeconds must be finite and non-negative");
  }
  if (!Number.isFinite(request.width) || request.width < 2) {
    throw new GeneratedStepError("width must be at least 2");
  }
  if (!Number.isFinite(request.height) || request.height < 2) {
    throw new GeneratedStepError("height must be at least 2");
  }
  if (!Number.isFinite(request.fps) || request.fps <= 0) {
    throw new GeneratedStepError("fps must be positive");
  }
  if (
    request.loudnessLufs !== undefined &&
    (!Number.isFinite(request.loudnessLufs) || request.loudnessLufs > 0)
  ) {
    throw new GeneratedStepError("loudnessLufs must be a finite, non-positive LUFS value");
  }

  const cover = request.coverVideo;
  if (cover.kind === "source") {
    if (cover.input.trim() === "") {
      throw new GeneratedStepError("a source-video cover needs its input");
    }
    if (!Number.isFinite(cover.startSeconds) || cover.startSeconds < 0) {
      throw new GeneratedStepError("a source-video cover needs a zero or positive start");
    }
  } else if (cover.kind === "frames") {
    if (cover.pattern.trim() === "") {
      throw new GeneratedStepError("a frames cover needs its pattern");
    }
    if (!Number.isFinite(cover.frameRate) || cover.frameRate <= 0) {
      throw new GeneratedStepError("a frames cover needs a positive frame rate");
    }
  } else if (cover.input.trim() === "") {
    throw new GeneratedStepError("an asset cover needs its input");
  }

  const { width: W, height: H } = request;
  const esc = escapeFiltergraphValue;
  // One planned frame count bounds the picture and the sound of the step, so
  // the concat and its audio never drift apart (spec S6-18).
  const frames = plannedFrames(request.durationSeconds, request.fps);
  const duration = preciseSeconds(frames / request.fps);
  const pad = preciseSeconds(1 / request.fps);
  const normalize = `scale=${esc(String(W))}:${esc(String(H))}:force_original_aspect_ratio=decrease,pad=${esc(String(W))}:${esc(String(H))}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${esc(preciseSeconds(request.fps))}`;
  const hold = `tpad=stop_mode=clone:stop_duration=${esc(duration)}`;

  let video: string;
  if (cover.kind === "source") {
    // A start at or past the source end pulls back onto the last frame, so
    // the step still renders its frozen picture (spec S6-13).
    const sourceFps =
      request.sourceFps !== undefined && Number.isFinite(request.sourceFps) && request.sourceFps > 0
        ? request.sourceFps
        : request.fps;
    const start =
      request.sourceDurationSeconds !== undefined &&
      Number.isFinite(request.sourceDurationSeconds) &&
      request.sourceDurationSeconds > 0
        ? Math.min(
            cover.startSeconds,
            Math.max(0, request.sourceDurationSeconds - 1 / sourceFps),
          )
        : cover.startSeconds;
    video =
      `[0:v]trim=start=${esc(floorSeconds(start))}:end=${esc(ceilSeconds(start + request.durationSeconds))},` +
      `setpts=PTS-STARTPTS,${normalize},${hold}[vout]`;
  } else if (cover.kind === "frames") {
    video =
      `[0:v]trim=start=${esc(floorSeconds(visualOffsetSeconds))}:end=${esc(ceilSeconds(visualOffsetSeconds + request.durationSeconds))},` +
      `setpts=PTS-STARTPTS,${normalize},${hold}[vout]`;
  } else {
    video =
      `[0:v]trim=start=${esc(floorSeconds(visualOffsetSeconds))}:end=${esc(ceilSeconds(visualOffsetSeconds + request.durationSeconds))},` +
      `setpts=PTS-STARTPTS,${normalize},${hold}[vout]`;
  }

  // The shared filter guards the NaN samples loudnorm makes from silence.
  const loud = request.loudnessLufs === undefined ? "" : `,${loudnessFilter(request.loudnessLufs)}`;
  const audio =
    `[1:a]atrim=start=${esc(floorSeconds(request.inSeconds))}:end=${esc(ceilSeconds(request.inSeconds + request.durationSeconds))},` +
    `asetpts=PTS-STARTPTS${loud}[aout]`;

  const args = ["-y"];
  if (cover.kind === "frames") {
    args.push("-framerate", String(cover.frameRate), "-i", cover.pattern);
  } else if (cover.kind === "loop" && cover.media === "image") {
    args.push("-loop", "1", "-i", cover.input);
  } else if (cover.kind === "loop") {
    args.push("-stream_loop", "-1", "-i", cover.input);
  } else {
    args.push("-i", cover.input);
  }
  args.push("-i", request.audioInput);

  args.push(
    "-filter_complex",
    `${video};${audio};[vout]tpad=stop_mode=clone:stop_duration=${esc(pad)}[vpad];` +
      `[aout]apad=pad_dur=${esc(duration)},${stepAudioTrim(frames, request.fps)}[aoutpad]`,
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
    request.videoCodec ?? "libx264",
    ...(request.videoArgs ?? ["-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p"]),
    "-c:a",
    request.audioCodec ?? "aac",
    ...(request.audioArgs ?? ["-b:a", "192k"]),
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
  );
  return args;
}
