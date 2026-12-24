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

/**
 * The audio trim that ends the sound of a step inside its picture (spec D2).
 *
 * With `-frames:v`, FFmpeg drops the whole last codec frame of the sound when
 * that frame ends after the last picture frame. At a rate such as 29.97 fps,
 * the picture does not end on a whole sample, and a trim by time can round up
 * past it. The sound then ends on the last whole sample inside the picture.
 */
export function stepAudioTrim(frames: number, fps: number): string {
  const seconds = frames / fps;
  const samples = heldSamples(seconds);
  return Math.abs(seconds * SAMPLE_RATE - samples) < SAMPLE_ERROR
    ? `atrim=duration=${preciseSeconds(seconds)}`
    : `aresample=48000,atrim=end_pts=${samples}`;
}

/** The sample rate of every step's sound. */
const SAMPLE_RATE = 48_000;
/** Float math puts a whole sample count this close to its integer. */
const SAMPLE_ERROR = 1e-6;

/**
 * The whole 48 kHz samples inside a picture of `seconds`.
 *
 * The step builders and the join must count the same: at 24000/1001 fps, one
 * frame is 2002 samples, and float math gives a little less.
 */
export function heldSamples(seconds: number): number {
  return Math.floor(seconds * SAMPLE_RATE + SAMPLE_ERROR);
}
