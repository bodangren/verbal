/** Share of a scene that stays on screen after the reveal finishes. */
export const HOLD_RATIO: number;

/** Clamp a ratio to the range from zero to one. */
export function clamp01(value: number): number;

/** Total frames of a scene, with a floor of one frame. */
export function sceneLengthFrames(durationSeconds: number, fps: number): number;

/** Last frame of the reveal, expressed as a share of the scene. */
export function revealEndFrame(durationSeconds: number, fps: number, endRatio?: number): number;

/** Start frames of N items, spread evenly from startRatio to endRatio. */
export function revealSchedule(
  count: number,
  durationSeconds: number,
  fps: number,
  startRatio?: number,
  endRatio?: number,
): number[];

/** A plain or redacted piece of a document line. */
export type RedactionSegment = { text: string; redacted: boolean };

/** Split a line into plain and [[redacted]] segments, in reading order. */
export function parseRedactions(line: string): RedactionSegment[];

/** Split a line into rows of at most `maxChars` characters, breaking on spaces. */
export function wrapLine(line: string, maxChars: number): string[];

/** Characters visible at `frame`, typed evenly between two frames. */
export function typedCharactersAt(
  frame: number,
  text: string,
  startFrame?: number,
  endFrame?: number,
): number;
