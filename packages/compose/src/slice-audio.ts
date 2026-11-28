/** One piece of a scene's compiled slice, as the audio needs it. */
export type SliceAudioItem =
  | { kind: "video"; startSeconds: number; endSeconds: number }
  | { kind: "silence"; durationSeconds: number };

export type SliceAudioRequest = {
  /** Source media file. */
  input: string;
  /** The scene's slice, in sequence order. */
  items: readonly SliceAudioItem[];
  outputPath: string;
  /** False when the source has no audio stream; the slice then carries silence. */
  hasAudio?: boolean;
  audioCodec?: string;
  audioArgs?: string[];
};

export type SliceAudioErrorCode = "invalid-slice";

/** Error raised when a scene slice cannot be turned into its audio. */
export class SliceAudioError extends Error {
  readonly code: SliceAudioErrorCode;

  constructor(message: string) {
    super(message);
    this.name = "SliceAudioError";
    this.code = "invalid-slice";
  }
}

function seconds(value: number): string {
  return value.toFixed(6);
}

/**
 * Builds the argv that renders one scene slice as its programme audio.
 *
 * A slide or generated scene shows its visual over this audio, so the source
 * speech of a slice plays exactly once, even when the slice holds a cut or a
 * gap. Each video piece is trimmed from the source audio; a silence piece and
 * a source without audio become `anullsrc`. The pieces are concatenated in
 * sequence order, so the result is as long as the slice.
 */
export function buildSliceAudioArgs(request: SliceAudioRequest): string[] {
  if (request.input.trim() === "" || request.outputPath.trim() === "") {
    throw new SliceAudioError("input and outputPath are required");
  }
  if (request.items.length === 0) {
    throw new SliceAudioError("the slice needs at least one item");
  }

  const hasAudio = request.hasAudio !== false;
  const filters: string[] = [];
  const labels: string[] = [];

  request.items.forEach((item, index) => {
    if (item.kind === "video") {
      if (
        !Number.isFinite(item.startSeconds) ||
        !Number.isFinite(item.endSeconds) ||
        item.endSeconds <= item.startSeconds
      ) {
        throw new SliceAudioError(`slice item ${index} must be a finite, non-empty range`);
      }
      if (hasAudio) {
        filters.push(
          `[0:a]atrim=start=${seconds(item.startSeconds)}:end=${seconds(item.endSeconds)},asetpts=PTS-STARTPTS[a${index}]`,
        );
      } else {
        filters.push(
          `anullsrc=r=48000:cl=stereo:d=${seconds(item.endSeconds - item.startSeconds)}[a${index}]`,
        );
      }
    } else {
      if (!Number.isFinite(item.durationSeconds) || item.durationSeconds <= 0) {
        throw new SliceAudioError(`slice item ${index} must have a positive duration`);
      }
      filters.push(`anullsrc=r=48000:cl=stereo:d=${seconds(item.durationSeconds)}[a${index}]`);
    }
    labels.push(`[a${index}]`);
  });

  filters.push(`${labels.join("")}concat=n=${request.items.length}:v=0:a=1[aout]`);

  return [
    "-y",
    "-i",
    request.input,
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[aout]",
    "-c:a",
    request.audioCodec ?? "aac",
    ...(request.audioArgs ?? ["-b:a", "192k"]),
    "-ar",
    "48000",
    "-progress",
    "pipe:1",
    "-nostats",
    request.outputPath,
  ];
}
