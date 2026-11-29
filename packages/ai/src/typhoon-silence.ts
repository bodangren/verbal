/**
 * Silence-aware regions for Typhoon window inference.
 *
 * A long non-speech gap inside a window suppresses the words after it, so the
 * provider decodes each speech region on its own. This module finds the gaps
 * from frame energy and plans the regions. Every function is pure.
 */
import type { SpokenWord } from "./types";

export type SampleSpan = {
  startSample: number;
  endSample: number;
};

export type SpeechRegion = {
  /**
   * The decode span: the speech region plus `REGION_PADDING_SECONDS` on each
   * side. The padding keeps a word edge at the region boundary inside the
   * decoded audio; these samples are not a word-assignment boundary.
   */
  decodeStart: number;
  decodeEnd: number;
  /**
   * The word-assignment bounds: a word whose midpoint falls in
   * [keepStart, keepEnd) belongs to this region. These are the open outer
   * window edges and the middles of the silence runs, not the padded decode
   * edges, so two neighbours split a silence between them and no word at a
   * window seam is lost.
   */
  keepStart: number;
  keepEnd: number;
};

export type SilenceOptions = {
  minSilenceSeconds?: number;
  belowSpeechDb?: number;
};

/** Energy is measured over 10 ms frames. */
const FRAME_SECONDS = 0.01;
/** A non-speech run must last at least this long to split a window. */
export const MIN_SILENCE_SECONDS = 0.5;
/** A frame is non-speech when it sits this far below the window's speech level. */
export const SILENCE_BELOW_SPEECH_DB = 30;
/** Padding on each side of a region, so no word edge is cut. */
export const REGION_PADDING_SECONDS = 0.3;
/** Frames at or below this level are digital silence, silent in any window. */
const DIGITAL_SILENCE_DB = -100;
/** Frame level used for the speech level: the 95th percentile of frame levels. */
const SPEECH_PERCENTILE = 0.95;

function frameDecibels(samples: Float32Array, frameSamples: number): number[] {
  const frames = Math.floor(samples.length / frameSamples);
  const levels: number[] = [];
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const offset = frame * frameSamples;
    for (let i = 0; i < frameSamples; i += 1) {
      const value = samples[offset + i]!;
      sum += value * value;
    }
    levels.push(10 * Math.log10(sum / frameSamples + 1e-12));
  }
  return levels;
}

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(fraction * (sorted.length - 1))]!;
}

/**
 * Finds the non-speech runs of a signal, as sample spans.
 *
 * A frame is non-speech when its level sits `belowSpeechDb` under the window's
 * speech level, or when it is digital silence. A run counts only when it lasts
 * at least `minSilenceSeconds`.
 */
export function findSilences(
  samples: Float32Array,
  sampleRate: number,
  options: SilenceOptions = {},
): SampleSpan[] {
  const minSilenceSeconds = options.minSilenceSeconds ?? MIN_SILENCE_SECONDS;
  const belowSpeechDb = options.belowSpeechDb ?? SILENCE_BELOW_SPEECH_DB;
  const frameSamples = Math.round(FRAME_SECONDS * sampleRate);
  const levels = frameDecibels(samples, frameSamples);
  if (levels.length === 0) {
    return [];
  }

  const threshold = percentile(levels, SPEECH_PERCENTILE) - belowSpeechDb;
  const minFrames = Math.ceil(minSilenceSeconds / FRAME_SECONDS);
  const spans: SampleSpan[] = [];
  let runStart = -1;

  for (let frame = 0; frame <= levels.length; frame += 1) {
    const silent =
      frame < levels.length &&
      (levels[frame]! < threshold || levels[frame]! <= DIGITAL_SILENCE_DB);
    if (silent && runStart < 0) {
      runStart = frame;
    } else if (!silent && runStart >= 0) {
      if (frame - runStart >= minFrames) {
        spans.push({
          startSample: runStart * frameSamples,
          endSample: Math.min(frame * frameSamples, samples.length),
        });
      }
      runStart = -1;
    }
  }
  return spans;
}

/**
 * Plans the speech regions between silences, in window sample offsets.
 *
 * Window edge policy: the first emitted region starts at the window start and
 * the last emitted region ends at the window end, whatever silence lies there.
 * So no word at a window seam is ever cut. Inner splits stay at silence
 * middles: each region keeps the words whose midpoint lies between the middles
 * of the silences on its two sides. The decode span adds padding on each side,
 * clamped to the signal, so a word at a region edge is never cut. With silence
 * only, the whole signal is one region, so a silent window is decoded as before.
 */
export function planSpeechRegions(
  totalSamples: number,
  silences: readonly SampleSpan[],
  sampleRate: number,
  paddingSeconds = REGION_PADDING_SECONDS,
): SpeechRegion[] {
  if (totalSamples <= 0) {
    return [];
  }
  const wholeSignal: SpeechRegion = {
    decodeStart: 0,
    decodeEnd: totalSamples,
    keepStart: -Infinity,
    keepEnd: Infinity,
  };
  if (silences.length === 0) {
    return [wholeSignal];
  }

  const padding = Math.round(paddingSeconds * sampleRate);
  const middles = silences.map((span) => Math.round((span.startSample + span.endSample) / 2));
  const regions: SpeechRegion[] = [];

  for (let index = 0; index <= silences.length; index += 1) {
    const speechStart = index === 0 ? 0 : silences[index - 1]!.endSample;
    const speechEnd = index === silences.length ? totalSamples : silences[index]!.startSample;
    if (speechEnd <= speechStart) {
      continue;
    }
    regions.push({
      decodeStart: Math.max(0, speechStart - padding),
      decodeEnd: Math.min(totalSamples, speechEnd + padding),
      keepStart: index === 0 ? -Infinity : middles[index - 1]!,
      keepEnd: index === silences.length ? Infinity : middles[index]!,
    });
  }
  if (regions.length === 0) {
    return [wholeSignal];
  }
  const last = regions.length - 1;
  regions[0] = { ...regions[0]!, keepStart: -Infinity };
  regions[last] = { ...regions[last]!, keepEnd: Infinity };
  return regions;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Moves one region's words to window time and keeps the words that belong to it.
 *
 * The decoder times are relative to the decode span, so the span start is
 * added. A word belongs to the region that holds its midpoint.
 */
export function regionWords(
  words: readonly SpokenWord[],
  region: SpeechRegion,
  sampleRate: number,
): SpokenWord[] {
  const shift = region.decodeStart / sampleRate;
  const keepStart = region.keepStart / sampleRate;
  const keepEnd = region.keepEnd / sampleRate;
  const kept: SpokenWord[] = [];

  for (const word of words) {
    const start = word.start + shift;
    const end = word.end + shift;
    const midpoint = (start + end) / 2;
    if (midpoint >= keepStart && midpoint < keepEnd) {
      kept.push({ text: word.text, start: round(start), end: round(end) });
    }
  }
  return kept;
}
