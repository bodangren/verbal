import { describe, expect, it } from "vitest";
import {
  findSilences,
  planSpeechRegions,
  regionWords,
  type SampleSpan,
} from "./typhoon-silence";
import type { SpokenWord } from "./types";

const RATE = 16000;

function speech(seconds: number, amplitude = 0.2): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / RATE);
  }
  return samples;
}

function silence(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * RATE));
}

function noise(seconds: number, amplitude: number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE));
  let seed = 12345;
  for (let i = 0; i < samples.length; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    samples[i] = amplitude * ((seed / 0x7fffffff) * 2 - 1);
  }
  return samples;
}

function join(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("findSilences", () => {
  it("returns a digital silence of exactly the minimum length", () => {
    const audio = join(speech(2), silence(0.5), speech(2));

    expect(findSilences(audio, RATE)).toEqual([{ startSample: 32000, endSample: 40000 }]);
  });

  it("ignores a silence shorter than the minimum", () => {
    const audio = join(speech(2), silence(0.49), speech(2));

    expect(findSilences(audio, RATE)).toEqual([]);
  });

  it("returns nothing for continuous speech", () => {
    expect(findSilences(speech(5), RATE)).toEqual([]);
  });

  it("returns one span for an all-silent signal", () => {
    expect(findSilences(silence(3), RATE)).toEqual([{ startSample: 0, endSample: 48000 }]);
  });

  it("treats room tone far below the speech level as silence", () => {
    const audio = join(speech(2, 0.2), noise(1, 0.002), speech(2, 0.2));

    expect(findSilences(audio, RATE)).toEqual([{ startSample: 32000, endSample: 48000 }]);
  });

  it("keeps a loud gap, close to the speech level, as speech", () => {
    const audio = join(speech(2, 0.2), noise(1, 0.1), speech(2, 0.2));

    expect(findSilences(audio, RATE)).toEqual([]);
  });

  it("finds two silences in order", () => {
    const audio = join(speech(1), silence(0.5), speech(1), silence(1), speech(1));
    const spans = findSilences(audio, RATE);

    expect(spans).toEqual([
      { startSample: 16000, endSample: 24000 },
      { startSample: 40000, endSample: 56000 },
    ]);
  });
});

describe("planSpeechRegions", () => {
  const TOTAL = 160000;

  it("returns one whole region when there is no silence", () => {
    expect(planSpeechRegions(TOTAL, [], RATE)).toEqual([
      { decodeStart: 0, decodeEnd: TOTAL, keepStart: -Infinity, keepEnd: Infinity },
    ]);
  });

  it("returns no region for an empty signal", () => {
    expect(planSpeechRegions(0, [], RATE)).toEqual([]);
  });

  it("splits at the middle of a silence and pads each side by 0.3 s", () => {
    const silences: SampleSpan[] = [{ startSample: 64000, endSample: 88000 }];

    expect(planSpeechRegions(TOTAL, silences, RATE)).toEqual([
      { decodeStart: 0, decodeEnd: 68800, keepStart: -Infinity, keepEnd: 76000 },
      { decodeStart: 83200, decodeEnd: TOTAL, keepStart: 76000, keepEnd: Infinity },
    ]);
  });

  it("skips a leading silence and clamps padding at the start", () => {
    const silences: SampleSpan[] = [{ startSample: 0, endSample: 16000 }];

    expect(planSpeechRegions(80000, silences, RATE)).toEqual([
      { decodeStart: 11200, decodeEnd: 80000, keepStart: -Infinity, keepEnd: Infinity },
    ]);
  });

  it("pads a region before a trailing silence and stops at the signal end", () => {
    const silences: SampleSpan[] = [{ startSample: 64000, endSample: 80000 }];

    expect(planSpeechRegions(80000, silences, RATE)).toEqual([
      { decodeStart: 0, decodeEnd: 68800, keepStart: -Infinity, keepEnd: Infinity },
    ]);
  });

  it("opens the first emitted region at the window start when the window starts with silence", () => {
    const silences: SampleSpan[] = [{ startSample: 0, endSample: 16000 }];
    const regions = planSpeechRegions(80000, silences, RATE);

    expect(regions[0]!.keepStart).toBe(-Infinity);
  });

  it("opens the last emitted region at the window end when the window ends with silence", () => {
    const silences: SampleSpan[] = [{ startSample: 64000, endSample: 80000 }];
    const regions = planSpeechRegions(80000, silences, RATE);

    expect(regions[regions.length - 1]!.keepEnd).toBe(Infinity);
  });

  it("opens both edges when the window starts and ends with silence", () => {
    const silences: SampleSpan[] = [
      { startSample: 0, endSample: 16000 },
      { startSample: 64000, endSample: 80000 },
    ];

    expect(planSpeechRegions(80000, silences, RATE)).toEqual([
      { decodeStart: 11200, decodeEnd: 68800, keepStart: -Infinity, keepEnd: Infinity },
    ]);
  });

  it("opens the outer edges and splits the inner boundary at the silence middle", () => {
    const silences: SampleSpan[] = [
      { startSample: 0, endSample: 16000 },
      { startSample: 40000, endSample: 48000 },
      { startSample: 72000, endSample: 80000 },
    ];

    expect(planSpeechRegions(80000, silences, RATE)).toEqual([
      { decodeStart: 11200, decodeEnd: 44800, keepStart: -Infinity, keepEnd: 44000 },
      { decodeStart: 43200, decodeEnd: 76800, keepStart: 44000, keepEnd: Infinity },
    ]);
  });

  it("keeps the inner split when speech sits at both edges", () => {
    const silences: SampleSpan[] = [{ startSample: 40000, endSample: 48000 }];

    expect(planSpeechRegions(80000, silences, RATE)).toEqual([
      { decodeStart: 0, decodeEnd: 44800, keepStart: -Infinity, keepEnd: 44000 },
      { decodeStart: 43200, decodeEnd: 80000, keepStart: 44000, keepEnd: Infinity },
    ]);
  });

  it("keeps one whole region when the whole signal is silent", () => {
    const silences: SampleSpan[] = [{ startSample: 0, endSample: 80000 }];

    expect(planSpeechRegions(80000, silences, RATE)).toEqual([
      { decodeStart: 0, decodeEnd: 80000, keepStart: -Infinity, keepEnd: Infinity },
    ]);
  });

  it("keeps each side of a long silence split at the silence middle", () => {
    const silences: SampleSpan[] = [{ startSample: 480000, endSample: 488000 }];
    const regions = planSpeechRegions(960000, silences, RATE);

    expect(regions[0]).toEqual({ decodeStart: 0, decodeEnd: 484800, keepStart: -Infinity, keepEnd: 484000 });
    expect(regions[1]).toEqual({ decodeStart: 483200, decodeEnd: 960000, keepStart: 484000, keepEnd: Infinity });
  });
});

describe("regionWords", () => {
  const word = (text: string, start: number, end: number): SpokenWord => ({ text, start, end });

  it("shifts region times to window time", () => {
    const region = { decodeStart: 32000, decodeEnd: 80000, keepStart: 32000, keepEnd: 80000 };

    expect(regionWords([word("a", 0.5, 0.8)], region, RATE)).toEqual([word("a", 2.5, 2.8)]);
  });

  it("drops a word whose midpoint lies in the padding", () => {
    const region = { decodeStart: 0, decodeEnd: 80000, keepStart: 16000, keepEnd: 64000 };
    const words = [word("pad", 0.1, 0.4), word("core", 1.5, 2.0), word("tail", 4.2, 4.5)];

    expect(regionWords(words, region, RATE)).toEqual([word("core", 1.5, 2)]);
  });

  it("keeps a word that crosses the core edge once, by its midpoint", () => {
    const region = { decodeStart: 0, decodeEnd: 80000, keepStart: 16000, keepEnd: 40000 };

    expect(regionWords([word("edge", 0.9, 1.1)], region, RATE)).toEqual([word("edge", 0.9, 1.1)]);
    expect(regionWords([word("edge", 2.4, 2.6)], region, RATE)).toEqual([]);
  });

  it("keeps every word of an open-ended region", () => {
    const region = { decodeStart: 0, decodeEnd: 16000, keepStart: -Infinity, keepEnd: Infinity };

    expect(regionWords([word("late", 0.4, 0.9)], region, RATE)).toEqual([word("late", 0.4, 0.9)]);
  });

  it("returns nothing for no words", () => {
    const region = { decodeStart: 0, decodeEnd: 16000, keepStart: 0, keepEnd: 16000 };

    expect(regionWords([], region, RATE)).toEqual([]);
  });
});
