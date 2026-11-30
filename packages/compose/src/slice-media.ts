import { ceilSeconds, floorSeconds, plannedFrames, preciseSeconds } from "./time";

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
  filters.push(`[aout]apad=pad_dur=${duration},atrim=duration=${duration}[aoutpad]`);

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
