/** Frames at which a reveal starts and ends. */
export type FrameWindow = { start: number; end: number };

/** One case-file field, as the template draws it. */
export type CaseField = { label: string; value: string; cueSeconds?: number };

/** One timeline event, as the template draws it. */
export type TimelineEvent = { time: string; label: string; cueSeconds?: number };

/** A camera or line key point: a frame and a value. */
export type KeyPoint = { frame: number; value: number };

/** Font sizes of the case-file fields, in pixels. */
export type CaseFieldSizes = { valueSize: number; labelSize: number; gap: number };

/** Every reveal ends by this share of the scene length. */
export const REVEAL_END_SHARE: number;

/** A cued reveal never starts after this share of the scene length. */
export const CUE_END_SHARE: number;

/** Horizontal inset of the safe area, in pixels. */
export function safeInset(width: number): number;

/** Frame window from two shares of the scene length. The end never passes REVEAL_END_SHARE. */
export function shareWindow(durationFrames: number, fromShare: number, toShare: number): FrameWindow;

/** Spreads `count` reveal windows evenly over a share of the scene. */
export function revealWindows(count: number, durationFrames: number, fromShare?: number, toShare?: number): FrameWindow[];

/** Linear 0 → 1 across a window, clamped. */
export function windowProgress(frame: number, window: FrameWindow): number;

/** Cubic ease-out for a 0 → 1 value. */
export function easeOutCubic(value: number): number;

/** How many characters of a text show at a frame. */
export function typedCharCount(frame: number, window: FrameWindow, length: number): number;

/** The counted value at a frame, ease-out across its window. */
export function countUpValue(frame: number, window: FrameWindow, target: number): number;

/** Whole number with a comma every three digits. */
export function formatThousands(value: number): string;

/** On for half of each period, starting on. */
export function blinkOn(frame: number, fps: number, periodSeconds?: number): boolean;

/** Red glow strength from 0 to 1. */
export function glowPulse(frame: number, landedFrame: number, fps: number): number;

/** Opacity for a one-frame flicker at `atSeconds`. */
export function flickerAlpha(frame: number, fps: number, atSeconds: number): number;

/** RGB channel split in pixels, settling to 0. */
export function channelOffset(frame: number, settleFrames: number, maxOffset: number): number;

/** Horizontal jitter in pixels for one slice during a glitch. */
export function sliceJitter(frame: number, glitchFrames: number, index: number, amplitude: number): number;

/** Font size that keeps a condensed run on `lines` lines inside `usableWidth`. */
export function condensedFontSize(text: string, usableWidth: number, base: number, lines?: number): number;

/** Size and line count of a condensed title: one line when it fits, else up to `maxLines`. */
export function fitTitle(text: string, usableWidth: number, base: number, maxLines?: number): { size: number; lines: number };

/** Lines a monospace text takes when it wraps at whole words. */
export function wrapLineCount(text: string, charsPerLine: number): number;

/** Number of events a timeline shows side by side. */
export function timelineColumns(count: number): number;

/** Width of one timeline slot. */
export function timelineSlot(count: number, viewWidth: number): number;

/** Lines the tallest timeline label needs in a column. */
export function timelineLabelLines(labels: string[], columnWidth: number, fontSize: number): number;

/** Camera position along the timeline, as a fractional event index. */
export function cameraIndexAt(frame: number, windows: FrameWindow[]): number;

/** Horizontal camera offset in pixels for an event index. */
export function timelineCameraOffset(index: number, count: number, slot: number, viewWidth: number): number;

/** Label size, value size and gap that fit the fields in the available height. */
export function caseFieldLayout(fields: CaseField[], columnWidth: number, availableHeight: number, baseValueSize: number): CaseFieldSizes;

/** Text from a prop, or the fallback. */
export function textOr(value: unknown, fallback: string): string;

/** Text from a prop, or undefined when blank. */
export function optionalText(value: unknown): string | undefined;

/** Finite number from a prop, or the fallback. */
export function numberOr(value: unknown, fallback: number): number;

/** The items of a list that are plain objects. */
export function objectItems(value: unknown): Record<string, unknown>[];

/** Frame that a cue lands on, clamped into the scene. Undefined for a cue that is not a number. */
export function cueFrame(seconds: unknown, fps: number, durationFrames: number): number | undefined;

/** The frame an ancillary visual reveals on, or null when its cue was suppressed. */
export function cueRevealFrame(
  seconds: unknown,
  suppressed: boolean | undefined,
  fps: number,
  durationFrames: number,
  fallback: number,
): number | null;

/** Reveal window of each item, placed by its cue. */
export function cuedWindows(cues: unknown[], durationFrames: number, fps: number, fallback: FrameWindow[]): FrameWindow[];

/** Camera windows that pan to each event before it lands. */
export function cameraWindows(windows: FrameWindow[], fps: number): FrameWindow[];

/** Key points of the timeline line. */
export function timelineLineKeys(windows: FrameWindow[], fps: number): KeyPoint[];

/** Linear value between key points. */
export function interpolateKeys(frame: number, keys: KeyPoint[]): number;

/** Count, label and sub-label windows of a stat counter. */
export function statWindows(durationFrames: number, fps: number, countCue: number | undefined): {
  count: FrameWindow;
  label: FrameWindow;
  sub: FrameWindow;
};

export function normalizeCrimeTitleProps(props: unknown): {
  title: string;
  kicker?: string;
  stamp?: string;
  stampCueSeconds?: number;
  stampCueSuppressed?: boolean;
};

export function normalizeStatCounterProps(props: unknown): {
  value: number;
  prefix: string;
  suffix: string;
  label: string;
  sublabel?: string;
  countCueSeconds?: number;
  countCueSuppressed?: boolean;
};

export function normalizeCaseFileProps(props: unknown): {
  title: string;
  fields: CaseField[];
  stamp?: string;
  photoLabel?: string;
  stampCueSeconds?: number;
  stampCueSuppressed?: boolean;
};

export function normalizeTimelineProps(props: unknown): { title?: string; events: TimelineEvent[] };
