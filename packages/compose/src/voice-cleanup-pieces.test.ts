/**
 * The form in pieces of the level measure (spec D3d, "The form in pieces"),
 * and the guards that keep the `-af` value to fixed text and finite numbers.
 * The make reads a recording as a stream, so it never holds the samples.
 */
import { describe, expect, it } from "vitest";
import {
  buildDelayProbeArgs,
  buildVoiceCleanArgs,
  buildVoiceMeasureArgs,
  ComposeError,
  createWindowLevels,
  measureVoiceLevels,
  measureVoiceNoise,
  speechGain,
  speechGainFromLevels,
  VOICE_CLEANUP_CHAINS,
  voiceProbeChain,
  type VoiceNoiseMeasure,
} from "./voice-cleanup";

const WINDOW = 2_400;

/** `seconds` of sound with a level that changes each window, the channels unlike each other. */
function signal(seconds: number, channels: number): Float32Array {
  const frames = Math.round(seconds * 48_000);
  return Float32Array.from({ length: frames * channels }, (_value, index) => {
    const frame = Math.floor(index / channels);
    const window = Math.floor(frame / WINDOW);
    const amplitude = window % 7 < 3 ? 0.002 : 0.05 + 0.01 * (window % 5);
    const channel = index % channels;
    // The louder channel changes from window to window.
    const share = (window + channel) % 2 === 0 ? 1 : 0.25;
    return amplitude * share * Math.sin(frame * 0.05);
  });
}

function inPieces(samples: Float32Array, channels: number, sizes: readonly number[]): number[] {
  const collector = createWindowLevels(channels);
  let at = 0;
  for (let piece = 0; at < samples.length; piece += 1) {
    const size = sizes[piece % sizes.length]!;
    collector.push(samples.subarray(at, at + size));
    at += size;
  }
  return collector.end();
}

describe("createWindowLevels", () => {
  it("gives the same levels for pieces that split a window and a stereo frame", () => {
    const samples = signal(2.03, 2);
    const whole = inPieces(samples, 2, [samples.length]);

    // 2.03 s hold 40 full windows; the rest is not a window.
    expect(whole).toHaveLength(40);
    expect(inPieces(samples, 2, [1])).toEqual(whole);
    expect(inPieces(samples, 2, [3, 4_799, 4_801, 7])).toEqual(whole);
  });

  it("takes the loudest channel of each window", () => {
    const collector = createWindowLevels(2);
    collector.push(
      Float32Array.from({ length: 2 * WINDOW }, (_value, index) => (index % 2 === 0 ? 0 : 0.5)),
    );

    expect(collector.end()).toEqual([10 * Math.log10(0.25)]);
  });

  it("counts a sample that is not finite as silence, so each level stays a number", () => {
    const collector = createWindowLevels(1);
    const samples = new Float32Array(WINDOW);
    samples[0] = Number.NaN;
    samples[1] = Number.POSITIVE_INFINITY;
    collector.push(samples);

    expect(collector.end()).toEqual([-120]);
  });

  it("throws for a channel count that is not 1 or 2", () => {
    for (const channels of [0, 3, 1.5]) {
      expect(() => createWindowLevels(channels)).toThrow(ComposeError);
    }
  });

  it("holds one number for each window of an hour of stereo pushed in pieces", () => {
    const channels = 2;
    const total = 3_600 * 48_000 * channels;
    // An odd length, so that the pieces split frames and windows.
    const piece = new Float32Array(65_537);
    const used = () => {
      const { heapUsed, arrayBuffers } = process.memoryUsage();
      return heapUsed + arrayBuffers;
    };
    const collector = createWindowLevels(channels);
    const before = used();
    let most = before;
    let pushed = 0;
    for (let count = 0; pushed < total; count += 1) {
      const size = Math.min(piece.length, total - pushed);
      piece.fill(0.5);
      collector.push(piece.subarray(0, size));
      // A collector that kept the piece would now read zeros.
      piece.fill(0);
      pushed += size;
      if (count % 500 === 0) most = Math.max(most, used());
    }
    const levels = collector.end();
    most = Math.max(most, used());

    expect(levels).toHaveLength(72_000);
    expect(levels.every((level) => level === 10 * Math.log10(0.25))).toBe(true);
    // The samples of that hour are 1,382 MB.
    expect(most - before).toBeLessThan(100 * 1024 * 1024);
  }, 120_000);
});

/** The window levels of spec D3d, worked out here: a sample that is not finite is silence. */
function levelsOf(samples: Float32Array, channels: number): number[] {
  const levels: number[] = [];
  for (let start = 0; start + WINDOW * channels <= samples.length; start += WINDOW * channels) {
    const powers = Array.from({ length: channels }, (_value, channel) => {
      let sum = 0;
      for (let frame = 0; frame < WINDOW; frame += 1) {
        const value = samples[start + frame * channels + channel]!;
        if (Number.isFinite(value)) sum += value * value;
      }
      return sum / WINDOW;
    });
    levels.push(Math.max(-120, 10 * Math.log10(Math.max(...powers))));
  }
  return levels;
}

describe("odd pieces of hard input", () => {
  const PIECES = [[1], [4_799], [3, 4_801, 7]] as const;

  it("give the whole form for samples that are not finite, mixed with sound", () => {
    for (const channels of [1, 2]) {
      const samples = signal(2.03, channels).map((value, index) => {
        if (index % 997 === 0) return Number.NaN;
        if (index % 1_009 === 0) return Number.POSITIVE_INFINITY;
        if (index % 1_013 === 0) return Number.NEGATIVE_INFINITY;
        return value;
      });
      const expected = levelsOf(samples, channels);

      expect(expected).toHaveLength(40);
      expect(expected.every((level) => Number.isFinite(level) && level > -120)).toBe(true);
      expect(inPieces(samples, channels, [samples.length])).toEqual(expected);
      for (const sizes of PIECES) expect(inPieces(samples, channels, sizes)).toEqual(expected);
      expect(measureVoiceNoise(samples, channels)).toEqual(measureVoiceLevels(expected, channels));
    }
  });

  it("give windows of -120 dBFS for pure silence", () => {
    for (const channels of [1, 2]) {
      const samples = new Float32Array(3 * WINDOW * channels + 5);
      for (const sizes of PIECES) {
        expect(inPieces(samples, channels, sizes)).toEqual([-120, -120, -120]);
      }
      expect(measureVoiceNoise(samples, channels).speech).toBe(-120);
    }
  });
});

describe("measureVoiceLevels and speechGainFromLevels", () => {
  it("give the measure and the gain of the whole-sample forms", () => {
    const samples = signal(25, 2);
    const cleaned = samples.map((value) => value * 0.6);
    const measured = measureVoiceNoise(samples, 2);
    const fromPieces = measureVoiceLevels(inPieces(samples, 2, [4_097]), 2);

    expect(measured.blocks).toHaveLength(3);
    expect(fromPieces).toEqual(measured);
    expect(speechGainFromLevels(fromPieces, inPieces(cleaned, 2, [999]))).toEqual(
      speechGain(measured, cleaned),
    );
  });

  it("gives no gain, not NaN, when there is no window", () => {
    const measured = measureVoiceLevels([], 1);

    expect(speechGainFromLevels(measured, [])).toEqual({ decibels: 0, makeup: 1 });
  });
});

const MEASURE: VoiceNoiseMeasure = {
  blocks: [],
  noise: null,
  speech: -30,
  speechWindows: [],
  channels: 1,
};
const CLEAN = {
  scratchPath: "/s.flac",
  output: "/p.part",
  level: "light",
  measure: MEASURE,
  delaySamples: 240,
  makeup: 1,
  offsetSamples: 0,
  channels: 1,
};

describe("the guards of the builders", () => {
  it("refuses a speech level or a makeup that would put a non-number in the filter", () => {
    for (const speech of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildVoiceCleanArgs({ ...CLEAN, measure: { ...MEASURE, speech } })).toThrow(
        ComposeError,
      );
    }
    for (const makeup of [Number.NaN, 0.99, 3.9812]) {
      expect(() => buildVoiceCleanArgs({ ...CLEAN, makeup })).toThrow(ComposeError);
    }
  });

  it("refuses a channel count of the measure read that is not 1 or 2", () => {
    expect(() =>
      buildVoiceMeasureArgs({ recordingPath: "/r.mp4", scratchPath: "/s.flac", channels: 6 }),
    ).toThrow(ComposeError);
  });
});

/** The probe chains of spec D3, written out in full: `T` -24 and `M` 1. */
const PROBE_LIGHT =
  "highpass=f=80,highpass=f=80,bandreject=f=50:width_type=h:width=4,bandreject=f=100:width_type=h:width=2," +
  "bandreject=f=150:width_type=h:width=2,bandreject=f=60:width_type=h:width=4," +
  "bandreject=f=120:width_type=h:width=2,bandreject=f=180:width_type=h:width=2," +
  "acompressor=threshold=-24.0dB:ratio=2:attack=10:release=2000:knee=1:link=maximum:makeup=1.0000," +
  "alimiter=limit=0.891:level=0";
const PROBE_STRONG =
  "highpass=f=80,highpass=f=80,bandreject=f=50:width_type=h:width=4,bandreject=f=100:width_type=h:width=2," +
  "bandreject=f=150:width_type=h:width=2,bandreject=f=60:width_type=h:width=4," +
  "bandreject=f=120:width_type=h:width=2,bandreject=f=180:width_type=h:width=2," +
  "acompressor=threshold=-24.0dB:ratio=4:attack=10:release=2000:knee=1:link=maximum:makeup=1.0000," +
  "alimiter=limit=0.891:level=0";

describe("voiceProbeChain", () => {
  it("gives the probe chain of each level", () => {
    expect(voiceProbeChain("light")).toBe(PROBE_LIGHT);
    expect(voiceProbeChain("strong")).toBe(PROBE_STRONG);
  });
});

describe("buildDelayProbeArgs", () => {
  it("takes the probe chain of each level only", () => {
    for (const chain of [PROBE_LIGHT, PROBE_STRONG]) {
      expect(buildDelayProbeArgs(chain)).toContain(chain);
    }
    const others = [
      "",
      "anull",
      `${PROBE_LIGHT},volume=2`,
      PROBE_LIGHT.replace("-24.0dB", "-21.0dB"),
      VOICE_CLEANUP_CHAINS.light,
    ];
    for (const chain of others) {
      expect(() => buildDelayProbeArgs(chain), chain).toThrow(ComposeError);
    }
  });
});
