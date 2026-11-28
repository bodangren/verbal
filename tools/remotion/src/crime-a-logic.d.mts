/** Frames at which a reveal starts and ends. */
export type FrameWindow = { start: number; end: number };

/** Every reveal ends by this share of the scene length. */
export const REVEAL_END_SHARE: number;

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

/** Width of one timeline slot. */
export function timelineSlot(count: number, viewWidth: number): number;

/** Camera position along the timeline, as a fractional event index. */
export function cameraIndexAt(frame: number, windows: FrameWindow[]): number;

/** Horizontal camera offset in pixels for an event index. */
export function timelineCameraOffset(index: number, count: number, slot: number, viewWidth: number): number;
