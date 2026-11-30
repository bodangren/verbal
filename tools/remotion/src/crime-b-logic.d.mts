/** Share of a scene that stays on screen after the reveal finishes. */
export const HOLD_RATIO: number;

/** Convert a prop to text. Null and undefined become the fallback. */
export function toText(value: unknown, fallback?: string): string;

/** Convert a numeric prop, keeping a positive finite value or the fallback. */
export function toPositive(value: unknown, fallback: number): number;

/** Drop null and non-object entries from a list prop. */
export function toRecords(value: unknown): Record<string, unknown>[];

/** Convert each item of a list prop to text. */
export function toTextLines(value: unknown): string[];

/** Read a cue value. Invalid values become null. */
export function toCue(value: unknown): number | null;

/** Clamp a cue into the range from zero to 0.92 of the scene duration. */
export function toCueSeconds(value: unknown, durationSeconds: number, ratio?: number): number | null;

/** Frame a map pin drops on, or null when its cue was suppressed. */
export function pinDropFrame(
  cueSeconds: unknown,
  suppressed: boolean | undefined,
  frames: number,
  fps: number,
): number | null;

/** One normalised prop item with an optional cue. */
export type CuedText = { text: string; cueSeconds: number | null };

/** A normalised evidence card. */
export type EvidenceCardView = {
  label: string;
  caption: string;
  icon: string;
  cueSeconds: number | null;
};

/** Normalise every prop of an evidence board before it reaches the component. */
export function normalizeEvidenceBoardProps(props: unknown): { title: string; cards: EvidenceCardView[] };

/** Convert a line that may be a string or a cued object into one view. */
export function cueLine(value: unknown): CuedText;

/** Normalise a list of string or cued-object lines. */
export function cueLines(value: unknown): CuedText[];

/** Normalise every prop of a redacted document before it reaches the component. */
export function normalizeRedactedDocumentProps(props: unknown): { title: string; lines: CuedText[] };

/** Normalise every prop of a map pin before it reaches the component. */
export function normalizeMapPinProps(props: unknown): {
  title: string;
  location: string;
  label: string;
  sublabel: string;
  coords: string;
  pinCueSeconds: number | null;
  pinCueSuppressed?: boolean;
};

/** Normalise every prop of a typewriter letter before it reaches the component. */
export function normalizeTypewriterLetterProps(props: unknown): {
  header: string;
  lines: CuedText[];
  signature: string;
};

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

/** Reveal frames for a list of cues, with an even fallback spread. */
export function cueSchedule(
  cues: readonly (number | null)[],
  durationSeconds: number,
  fps: number,
  startRatio?: number,
  endRatio?: number,
): number[];

/** Typing windows for cued lines. */
export function typingSchedule(
  lines: readonly CuedText[],
  durationSeconds: number,
  fps: number,
): { startFrame: number; endFrame: number }[];

/** A plain or redacted piece of a document line. */
export type RedactionSegment = { text: string; redacted: boolean };

/** Split a line into plain and [[redacted]] segments, in reading order. */
export function parseRedactions(line: string): RedactionSegment[];

/** Split a line into rows of at most `maxChars` characters, breaking on spaces. */
export function wrapLine(line: string, maxChars: number): string[];

/** Fit text into a fixed number of rows by shrinking its font size. */
export function fitWrappedText(
  text: string,
  widthPx: number,
  basePx: number,
  budgetChars: number,
  maxRows: number,
  glyphEm?: number,
): { size: number; rows: string[] };

/** Shrink a block of text until its wrapped rows fit a maximum height. */
export function fitRows(
  lines: readonly string[],
  widthPx: number,
  maxHeightPx: number,
  basePx: number,
  gapPx: number,
  glyphEm?: number,
  lineHeight?: number,
): { size: number; rows: string[][]; height: number };

/** Characters visible at `frame`, typed evenly between two frames. */
export function typedCharactersAt(
  frame: number,
  text: string,
  startFrame?: number,
  endFrame?: number,
): number;
