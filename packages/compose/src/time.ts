/** One second holds this many integer microseconds. */
const MICROSECONDS = 1_000_000;

/**
 * Formats a source start time, floored to microseconds.
 *
 * A start that rounds up can land past the frame it targets, so FFmpeg
 * discards that frame and a tail clip encodes no picture (spec S6-13).
 */
export function floorSeconds(value: number): string {
  return (Math.floor(value * MICROSECONDS) / MICROSECONDS).toFixed(6);
}

/** Formats an end time, rounded up to microseconds, so its frame is never dropped. */
export function ceilSeconds(value: number): string {
  return (Math.ceil(value * MICROSECONDS) / MICROSECONDS).toFixed(6);
}

/** Formats a duration at microsecond precision. */
export function preciseSeconds(value: number): string {
  return value.toFixed(6);
}

/**
 * The planned frame count of one step (spec S6-18).
 *
 * Every rendered step must carry exactly this many frames, so the concat and
 * the audio stream of the step never drift apart.
 */
export function plannedFrames(durationSeconds: number, fps: number): number {
  return Math.max(1, Math.round(durationSeconds * fps));
}
