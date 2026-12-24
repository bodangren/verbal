import { describe, expect, it } from "vitest";
import {
  buildDelayProbeArgs,
  buildVoiceCleanArgs,
  buildVoiceMeasureArgs,
  checkVoiceClock,
  ComposeError,
  createF32leReader,
  measureVoiceNoise,
  parseOnsetSample,
  speechGain,
  VOICE_CHAIN_VERSION,
  VOICE_CLEANUP_CHAINS,
  voiceFileKey,
  type VoiceNoiseBlock,
  type VoiceNoiseMeasure,
} from "./voice-cleanup";

// The plan gives no signature for the pure functions. Green must follow the
// smallest forms in this comment. `measureVoiceNoise` and `speechGain` keep
// the shape of the reference in apps/web/server/voice-cleanup-fixture.ts.
//
// export const VOICE_CHAIN_VERSION = 1;
// export const VOICE_CLEANUP_CHAINS: { light: string; strong: string };
//   // The chain forms of spec D3 (form C) with the places `{T}` and `{M}`:
//   // `<pre>,acompressor=threshold={T}dB:ratio=<2|4>:attack=10:release=2000:knee=1:link=maximum:makeup={M},alimiter=limit=0.891:level=0`.
//   // The builder fills `{T}` with the threshold to one decimal and `{M}` with the makeup to four decimals.
//
// export type VoiceNoiseBlock = { low: number; high: number; measured: boolean };
// export type VoiceNoiseMeasure = {
//   blocks: VoiceNoiseBlock[];   // blocks of 200 windows (10 s) from window 0; the last can be shorter; empty with no window
//   noise: number[] | null;      // the block noise N of each block, after the nearest measured block rule; null is "no measure"
//   speech: number;              // S in dBFS; -120 when there is no window
//   speechWindows: number[];     // the indices of the windows that gave S; all windows for "no measure"
//   channels: number;            // the channel count of the read
// };
// export function measureVoiceNoise(samples: Float32Array, channels: number): VoiceNoiseMeasure;
//   // `samples` are interleaved. A window is 50 ms (2,400 sample frames) and its
//   // level is that of its loudest channel, floored at -120 dBFS. The 10th and
//   // 90th percentiles are nearest rank; a block has a measure when it has 10 or
//   // more full windows, high - low >= 15 dB and low > -120 dBFS.
//
// export function speechGain(
//   measured: VoiceNoiseMeasure,
//   cleaned: Float32Array,
// ): { decibels: number; makeup: number };
//   // `cleaned` is the interleaved f32 samples of the gain-read stream (the chain
//   // with makeup=1). S' is the median of the loudest-channel window levels of
//   // `cleaned` at the indices of `measured.speechWindows` (the same windows that
//   // gave S). G = S - S', clamped to 0 ... 12 dB; makeup = 10^(G/20) with 4 decimals.
//
// export type BuildVoiceCleanArgsInput = {
//   scratchPath: string;
//   output: string;        // a part path, or "measure" for the gain read of D3
//   level: string;         // "light" or "strong"; "off" or another value throws ComposeError("invalid-cleanup")
//   measure: VoiceNoiseMeasure; // "no measure" is a measure with noise null; its speech is the median of all windows
//   delaySamples: number;  // an integer 0 ... 4,800
//   makeup: number;        // M, the factor; written with 4 decimals
//   offsetSamples: number; // an integer 0 ... 960
//   channels: number;      // 1 or 2
// };
// export function buildVoiceCleanArgs(input: BuildVoiceCleanArgsInput): string[];
//   // A part output:
//   //   ["-v", "error", "-i", "file:<scratch>", "-map", "0:a:0", "-af", <af>, "-ac", "<c>",
//   //    "-c:a", "flac", "-sample_fmt", "s16", "-f", "flac", "-progress", "pipe:1", "-nostats", "file:<part>"]
//   //   <af> = <compensated chain>,adelay=delays=<offset>S:all=1; no adelay when offsetSamples is 0
//   //   <compensated chain> = apad=pad_len=<D>,<chain>,atrim=start_sample=<D>,asetpts=PTS-STARTPTS
//   //                         (<chain> alone when delaySamples is 0)
//   //   <chain> = the level template with {T} = clamp(S + 9 (light) or S + 6 (strong), -40, -10).toFixed(1)
//   //             and {M} = makeup.toFixed(4)
//   // An output "measure" (the gain read of D3):
//   //   the same compensated chain with {M} = "1.0000" (whatever makeup is) and no adelay,
//   //   then ["-ac", "<c>", "-f", "f32le", "pipe:1"].
//   // A value out of range throws ComposeError with the code of plan 1.2 (f):
//   //   "invalid-delay", "invalid-offset" or "invalid-channels".
//
// export function buildVoiceMeasureArgs(input: {
//   recordingPath: string;
//   scratchPath: string;
//   channels: number;
// }): string[];
//   // The argv of spec D3d with two outputs:
//   //   ["-v", "error", "-i", "file:<recording>", "-map", "0:a:0", "-af", <pre>, "-ac", "<c>", "-ar", "48000",
//   //    "-f", "f32le", "pipe:1", "-map", "0:a:0", "-ac", "<c>", "-ar", "48000", "-c:a", "flac",
//   //    "-sample_fmt", "s16", "-f", "flac", "file:<scratch>"]
//
// export function buildDelayProbeArgs(chain: string): string[];
//   // The argv of spec D3b:
//   //   ["-v", "error", "-f", "lavfi", "-i", <aevalsrc>, "-af", <chain>, "-f", "s16le", "-ac", "1",
//   //    "-ar", "48000", "pipe:1"]
//
// export class ComposeError extends Error { readonly code: string; }
//   // Exported from ./voice-cleanup.
//
// export type VoiceClockFrame = { time: number; samples: number };
// export type VoiceClockResult =
//   | { ok: true; t0: number; maxLateness: number }
//   | { ok: false; reason: "late" | "gaps"; t0: number | null; maxLateness: number | null };
//
// export function checkVoiceClock(
//   frames: readonly VoiceClockFrame[],
//   sampleRate: number,
//   containerStart: number | null,
// ): VoiceClockResult;
//   // Times in seconds. A null container start counts as 0, as FFmpeg does.
//   // t0 is the time of the first frame less the container start. A lateness
//   // is (frame time - first frame time) - (samples before it / sampleRate).
//   // It passes only when 0 <= t0 <= 0.020 and every |lateness| <= 0.020.
//   // The exact 20 ms bounds pass: compare the doubles with a tolerance of
//   // 1e-6, because 1.02 - 1.0 is 0.020000000000000018. A t0 above 0.020
//   // gives "late"; every other failure gives "gaps".
//
// export function voiceFileKey(input: {
//   fingerprint: string;        // the SHA-256 hex of the source fingerprint
//   level: "light" | "strong";
//   chainVersion: number;       // VOICE_CHAIN_VERSION
//   ffmpegVersionLine: string;  // the first line of `ffmpeg -version`
// }): string;
//   // Lower-case hex SHA-256, 64 characters.
//
// export function parseOnsetSample(bytes: Uint8Array): number | null;
//   // s16le samples: the index of the first |sample| > 328, or null.
//   // An odd byte count throws.
//
// export function createF32leReader(onSamples: (samples: Float32Array) => void): {
//   push(chunk: Uint8Array): void;
//   end(): void;   // throws when 1 to 3 bytes of a sample remain
// };

const RATE = 48_000;

/** One sound frame: its time in seconds and its sample count. */
const frame = (time: number, samples = 48_000) => ({ time, samples });

describe("checkVoiceClock", () => {
  it("gives t0 7 ms and passes for frames from 0.007 s with a container start of 0", () => {
    const result = checkVoiceClock([frame(0.007)], RATE, 0);

    expect(result.ok).toBe(true);
    expect(result.t0).toBeCloseTo(0.007, 6);
  });

  it("counts no container start as 0", () => {
    const result = checkVoiceClock([frame(0.007)], RATE, null);

    expect(result.ok).toBe(true);
    expect(result.t0).toBeCloseTo(0.007, 6);
  });

  it("reads frames from 5 s with no container start as a late start of 5 s", () => {
    expect(checkVoiceClock([frame(5)], RATE, null)).toMatchObject({ ok: false, reason: "late" });
  });

  it("passes at a t0 of 20.0 ms and skips a t0 of 20.01 ms as late", () => {
    expect(checkVoiceClock([frame(0.02)], RATE, 0).ok).toBe(true);
    expect(checkVoiceClock([frame(0.02001)], RATE, 0)).toMatchObject({ ok: false, reason: "late" });
  });

  it("skips frames from 0.25 s as late", () => {
    expect(checkVoiceClock([frame(0.25)], RATE, 0)).toMatchObject({ ok: false, reason: "late" });
  });

  it("gives t0 0 when the container starts with the first frame", () => {
    const result = checkVoiceClock([frame(5)], RATE, 5);

    expect(result.ok).toBe(true);
    expect(result.t0).toBe(0);
  });

  it("skips a first frame before the container start as gaps", () => {
    expect(checkVoiceClock([frame(4.9)], RATE, 5)).toMatchObject({ ok: false, reason: "gaps" });
  });

  it("passes at a lateness of 20.0 ms and skips 20.01 ms as gaps", () => {
    expect(checkVoiceClock([frame(0), frame(1.02)], RATE, 0).ok).toBe(true);
    expect(checkVoiceClock([frame(0), frame(1.02001)], RATE, 0)).toMatchObject({
      ok: false,
      reason: "gaps",
    });
  });

  it("skips a gap of 0.5 s as gaps", () => {
    expect(checkVoiceClock([frame(0), frame(1.5)], RATE, 0)).toMatchObject({
      ok: false,
      reason: "gaps",
    });
  });

  it("skips a step back of 30 ms as gaps", () => {
    expect(checkVoiceClock([frame(0), frame(0.97)], RATE, 0)).toMatchObject({
      ok: false,
      reason: "gaps",
    });
  });

  it("passes a jitter of plus or minus 5 ms with no drift", () => {
    const result = checkVoiceClock([frame(0), frame(1.005), frame(1.995)], RATE, 0);

    expect(result.ok).toBe(true);
  });

  it("passes a drift of 100 ppm over 60 s (6 ms)", () => {
    const frames = Array.from({ length: 61 }, (_value, index) => frame(index * 1.0001));

    expect(checkVoiceClock(frames, RATE, 0).ok).toBe(true);
  });

  it("skips a drift of 1,000 ppm over 30 s (30 ms) as gaps", () => {
    const frames = Array.from({ length: 31 }, (_value, index) => frame(index * 1.001));

    expect(checkVoiceClock(frames, RATE, 0)).toMatchObject({ ok: false, reason: "gaps" });
  });

  it("gives t0 and passes for one frame", () => {
    const result = checkVoiceClock([frame(0.007)], RATE, 0);

    expect(result.ok).toBe(true);
    expect(result.t0).toBeCloseTo(0.007, 6);
  });

  it("gives gaps with no t0 for no frame, and does not throw", () => {
    expect(checkVoiceClock([], RATE, 0)).toMatchObject({ ok: false, reason: "gaps", t0: null });
  });

  it("gives gaps for a time that is not finite, and does not throw", () => {
    expect(checkVoiceClock([frame(Number.NaN)], RATE, 0)).toMatchObject({
      ok: false,
      reason: "gaps",
      t0: null,
    });
  });

  it("gives gaps for a sample count that is not finite, and does not throw", () => {
    expect(
      checkVoiceClock([frame(0, Number.POSITIVE_INFINITY), frame(0.02)], RATE, 0),
    ).toMatchObject({ ok: false, reason: "gaps" });
  });
});

const KEY_INPUT = {
  fingerprint: "a".repeat(64),
  level: "light" as const,
  chainVersion: 1,
  ffmpegVersionLine: "ffmpeg version 8.0.1 Copyright (c) 2000-2026 the FFmpeg developers",
};

describe("voiceFileKey", () => {
  it("gives the same 64-hex key for the same inputs", () => {
    const key = voiceFileKey(KEY_INPUT);

    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(voiceFileKey({ ...KEY_INPUT })).toBe(key);
  });

  it("gives another key when the fingerprint, the level, the chain version or the FFmpeg line changes", () => {
    const key = voiceFileKey(KEY_INPUT);

    expect(voiceFileKey({ ...KEY_INPUT, fingerprint: "b".repeat(64) })).not.toBe(key);
    expect(voiceFileKey({ ...KEY_INPUT, level: "strong" })).not.toBe(key);
    expect(voiceFileKey({ ...KEY_INPUT, chainVersion: 2 })).not.toBe(key);
    expect(voiceFileKey({ ...KEY_INPUT, ffmpegVersionLine: "ffmpeg version 7.1" })).not.toBe(key);
  });
});

/** Little-endian 16-bit samples. */
function s16(values: readonly number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => bytes.writeInt16LE(value, index * 2));
  return bytes;
}

describe("parseOnsetSample", () => {
  it("gives the index of the first sample above 328", () => {
    const values = new Array<number>(25_438).fill(0);
    values[25_436] = 329;
    values[25_437] = 1_000;

    expect(parseOnsetSample(s16(values))).toBe(25_436);
  });

  it("counts a negative sample above the threshold in magnitude", () => {
    expect(parseOnsetSample(s16([0, 100, -329, 1_000]))).toBe(2);
  });

  it("gives null for a silent buffer", () => {
    expect(parseOnsetSample(s16(new Array<number>(100).fill(0)))).toBeNull();
  });

  it("throws for an odd byte count", () => {
    expect(() => parseOnsetSample(Buffer.from([0x00, 0x00, 0x01]))).toThrow();
  });
});

/** 1,500 f32 values, so that a chunk of 4,099 bytes splits samples. */
const F32_SAMPLES = Float32Array.from({ length: 1_500 }, (_value, index) =>
  Math.fround((((index * 37) % 199) - 99) / 7),
);

function f32Bytes(samples: Float32Array): Buffer {
  const bytes = Buffer.alloc(samples.length * 4);
  samples.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
}

/** Reads `bytes` in chunks of `size` and joins every sample that comes out. */
function readInChunks(bytes: Buffer, size: number): number[] {
  const read: number[] = [];
  const reader = createF32leReader((samples: Float32Array) => {
    expect(samples).toBeInstanceOf(Float32Array);
    read.push(...samples);
  });
  for (let index = 0; index < bytes.length; index += size) {
    reader.push(bytes.subarray(index, index + size));
  }
  reader.end();
  return read;
}

describe("createF32leReader", () => {
  it("gives equal samples for chunks of 1, 3, 4,099 and all bytes at once", () => {
    const bytes = f32Bytes(F32_SAMPLES);
    const expected = Array.from(F32_SAMPLES);

    expect(readInChunks(bytes, 1)).toEqual(expected);
    expect(readInChunks(bytes, 3)).toEqual(expected);
    expect(readInChunks(bytes, 4_099)).toEqual(expected);
    expect(readInChunks(bytes, bytes.length)).toEqual(expected);
  });

  it("throws at end when 1 to 3 bytes of a sample remain", () => {
    for (const rest of [1, 2, 3]) {
      const reader = createF32leReader(() => undefined);
      reader.push(Buffer.alloc(4 + rest));
      expect(() => reader.end()).toThrow();
    }
  });

  it("does not throw at end with no rest", () => {
    const reader = createF32leReader(() => undefined);
    reader.push(Buffer.alloc(8));
    expect(() => reader.end()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The chains, the builders and the measure of spec D3, D3b and D3d
// ---------------------------------------------------------------------------

/** The fixed low cut and notches of `<pre>` (spec D3, form C). */
const PRE =
  "highpass=f=80,highpass=f=80," +
  "bandreject=f=50:width_type=h:width=4," +
  "bandreject=f=100:width_type=h:width=2," +
  "bandreject=f=150:width_type=h:width=2," +
  "bandreject=f=60:width_type=h:width=4," +
  "bandreject=f=120:width_type=h:width=2," +
  "bandreject=f=180:width_type=h:width=2";

const SCRATCH = "/project/cache/voice/k.scratch.flac";
const PART = "/project/cache/voice/k.part";

/** A measured result at one speech level, as the builder reads it. */
function measuredAt(speech: number): VoiceNoiseMeasure {
  return {
    blocks: [{ low: -50, high: -20, measured: true }],
    noise: [-50],
    speech,
    speechWindows: [0],
    channels: 2,
  };
}

/** A "no measure" result at one speech level. */
function noMeasureAt(speech: number): VoiceNoiseMeasure {
  return {
    blocks: [{ low: -50, high: -20, measured: false }],
    noise: null,
    speech,
    speechWindows: [0],
    channels: 2,
  };
}

const BASE_CLEAN = {
  scratchPath: SCRATCH,
  output: PART,
  level: "light",
  measure: measuredAt(-30.04),
  delaySamples: 1436,
  makeup: 1.0864,
  offsetSamples: 336,
  channels: 2,
};

/** The error code of a ComposeError, or the thrown error if it is another class. */
function composeErrorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ComposeError);
    return (error as ComposeError).code;
  }
  throw new Error("expected a ComposeError");
}

describe("VOICE_CLEANUP_CHAINS", () => {
  it("equals the form C chains of spec D3 with the places T and M", () => {
    // light: ratio 2; strong: ratio 4. The notches at 50 and 60 Hz are 4 Hz
    // wide, and those at 100, 120, 150 and 180 Hz are 2 Hz wide.
    expect(VOICE_CLEANUP_CHAINS.light).toBe(
      `${PRE},acompressor=threshold={T}dB:ratio=2:attack=10:release=2000:knee=1:link=maximum:makeup={M},alimiter=limit=0.891:level=0`,
    );
    expect(VOICE_CLEANUP_CHAINS.strong).toBe(
      `${PRE},acompressor=threshold={T}dB:ratio=4:attack=10:release=2000:knee=1:link=maximum:makeup={M},alimiter=limit=0.891:level=0`,
    );
    for (const chain of [VOICE_CLEANUP_CHAINS.light, VOICE_CLEANUP_CHAINS.strong]) {
      expect(chain).not.toContain("afftdn");
      expect(chain).not.toContain("asetnsamples");
      expect(chain).not.toContain("asendcmd");
    }
    expect(VOICE_CHAIN_VERSION).toBe(1);
  });
});

describe("buildVoiceCleanArgs", () => {
  it("builds the full argv for light, 2 channels, offset 336 and makeup 1.0864", () => {
    // S -30.04: light T = -30.04 + 9 = -21.04 -> -21.0 dB, ratio 2, link=maximum.
    // D 1436: apad=pad_len=1436 before the chain, atrim=start_sample=1436 after it.
    const af =
      `apad=pad_len=1436,${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0864,alimiter=limit=0.891:level=0,` +
      `atrim=start_sample=1436,asetpts=PTS-STARTPTS,adelay=delays=336S:all=1`;

    expect(buildVoiceCleanArgs(BASE_CLEAN)).toEqual([
      "-v",
      "error",
      "-i",
      `file:${SCRATCH}`,
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "2",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "-progress",
      "pipe:1",
      "-nostats",
      `file:${PART}`,
    ]);
  });

  it("builds the argv for strong with one channel, and no adelay at offset 0", () => {
    // S -30.04: strong T = -30.04 + 6 = -24.04 -> -24.0 dB, ratio 4, link=maximum.
    const af =
      `apad=pad_len=1436,${PRE},acompressor=threshold=-24.0dB:ratio=4:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0864,alimiter=limit=0.891:level=0,` +
      `atrim=start_sample=1436,asetpts=PTS-STARTPTS`;

    expect(
      buildVoiceCleanArgs({ ...BASE_CLEAN, level: "strong", channels: 1, offsetSamples: 0 }),
    ).toEqual([
      "-v",
      "error",
      "-i",
      `file:${SCRATCH}`,
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "1",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "-progress",
      "pipe:1",
      "-nostats",
      `file:${PART}`,
    ]);
  });

  it("builds the gain form for output measure with makeup 1 and no adelay", () => {
    // The gain read keeps the compensation and uses makeup=1 whatever the makeup input is.
    const af =
      `apad=pad_len=1436,${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0000,alimiter=limit=0.891:level=0,` +
      `atrim=start_sample=1436,asetpts=PTS-STARTPTS`;

    expect(buildVoiceCleanArgs({ ...BASE_CLEAN, output: "measure" })).toEqual([
      "-v",
      "error",
      "-i",
      `file:${SCRATCH}`,
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "2",
      "-f",
      "f32le",
      "pipe:1",
    ]);
  });

  it("keeps the channel count of the gain form, also at one channel and delay 0", () => {
    const af =
      `${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0000,alimiter=limit=0.891:level=0`;

    expect(
      buildVoiceCleanArgs({ ...BASE_CLEAN, output: "measure", channels: 1, delaySamples: 0 }),
    ).toEqual([
      "-v",
      "error",
      "-i",
      `file:${SCRATCH}`,
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "1",
      "-f",
      "f32le",
      "pipe:1",
    ]);
  });

  it("writes a makeup of 1 as 1.0000", () => {
    const af =
      `${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0000,alimiter=limit=0.891:level=0`;
    const argv = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      makeup: 1,
      delaySamples: 0,
      offsetSamples: 0,
      channels: 1,
    });

    expect(argv).toEqual([
      "-v",
      "error",
      "-i",
      `file:${SCRATCH}`,
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "1",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "-progress",
      "pipe:1",
      "-nostats",
      `file:${PART}`,
    ]);
  });

  it("leaves out pad_len and the start_sample trim when delaySamples is 0", () => {
    const af =
      `${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0864,alimiter=limit=0.891:level=0,` +
      `adelay=delays=336S:all=1`;
    const argv = buildVoiceCleanArgs({ ...BASE_CLEAN, delaySamples: 0 });

    expect(argv).toEqual([
      "-v",
      "error",
      "-i",
      `file:${SCRATCH}`,
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "2",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "-progress",
      "pipe:1",
      "-nostats",
      `file:${PART}`,
    ]);
    expect(argv.join(" ")).not.toContain("pad_len");
    expect(argv.join(" ")).not.toContain("start_sample");
  });

  it("leaves out the adelay too when delaySamples and offsetSamples are 0", () => {
    const af =
      `${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0864,alimiter=limit=0.891:level=0`;
    const argv = buildVoiceCleanArgs({ ...BASE_CLEAN, delaySamples: 0, offsetSamples: 0 });

    expect(argv[argv.indexOf("-af") + 1]).toBe(af);
    expect(argv.join(" ")).not.toContain("adelay");
  });

  it("throws ComposeError invalid-cleanup for off and for an unknown level", () => {
    for (const level of ["off", "medium"]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, level })).toThrow(ComposeError);
      expect(composeErrorCode(() => buildVoiceCleanArgs({ ...BASE_CLEAN, level }))).toBe(
        "invalid-cleanup",
      );
    }
  });

  it("throws ComposeError invalid-delay for delaySamples -1, 4801 and 1.5", () => {
    for (const delaySamples of [-1, 4801, 1.5]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, delaySamples })).toThrow(ComposeError);
      expect(composeErrorCode(() => buildVoiceCleanArgs({ ...BASE_CLEAN, delaySamples }))).toBe(
        "invalid-delay",
      );
    }
    for (const delaySamples of [0, 4800]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, delaySamples })).not.toThrow();
    }
  });

  it("throws ComposeError invalid-offset for offsetSamples -1, 961 and 1.5", () => {
    for (const offsetSamples of [-1, 961, 1.5]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, offsetSamples })).toThrow(ComposeError);
      expect(composeErrorCode(() => buildVoiceCleanArgs({ ...BASE_CLEAN, offsetSamples }))).toBe(
        "invalid-offset",
      );
    }
    for (const offsetSamples of [0, 960]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, offsetSamples })).not.toThrow();
    }
  });

  it("throws ComposeError invalid-channels for a channel count of 0, 3 and 1.5", () => {
    for (const channels of [0, 3, 1.5]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, channels })).toThrow(ComposeError);
      expect(composeErrorCode(() => buildVoiceCleanArgs({ ...BASE_CLEAN, channels }))).toBe(
        "invalid-channels",
      );
    }
    for (const channels of [1, 2]) {
      expect(() => buildVoiceCleanArgs({ ...BASE_CLEAN, channels })).not.toThrow();
    }
  });

  it("keeps the file: prefix and the place of a scratch or a part path that starts with -", () => {
    const af =
      `${PRE},acompressor=threshold=-21.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0864,alimiter=limit=0.891:level=0`;

    expect(
      buildVoiceCleanArgs({
        ...BASE_CLEAN,
        scratchPath: "-scratch.flac",
        output: "-part",
        delaySamples: 0,
        offsetSamples: 0,
      }),
    ).toEqual([
      "-v",
      "error",
      "-i",
      "file:-scratch.flac",
      "-map",
      "0:a:0",
      "-af",
      af,
      "-ac",
      "2",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "-progress",
      "pipe:1",
      "-nostats",
      "file:-part",
    ]);
  });

  it("keeps the -af value of each level below 2,000 bytes", () => {
    for (const level of ["light", "strong"]) {
      for (const speech of [-30.04, -50, 0]) {
        const argv = buildVoiceCleanArgs({
          ...BASE_CLEAN,
          level,
          measure: measuredAt(speech),
          makeup: 3.9811,
          delaySamples: 4800,
          offsetSamples: 960,
        });
        const af = argv[argv.indexOf("-af") + 1] ?? "";

        expect(Buffer.byteLength(af, "utf8")).toBeLessThan(2000);
      }
    }
  });
});

describe("the measured values in the chain", () => {
  /** The full `-af` value of one level at one threshold with makeup 1.0864 and no compensation. */
  const chainAt = (ratio: 2 | 4, threshold: string): string =>
    `${PRE},acompressor=threshold=${threshold}dB:ratio=${ratio}:attack=10:release=2000:` +
    `knee=1:link=maximum:makeup=1.0864,alimiter=limit=0.891:level=0`;

  it("gives threshold -21.0 dB with ratio 2 for light and -24.0 dB with ratio 4 for strong at S -30.04", () => {
    // T = S + 9 = -21.04 -> -21.0; T = S + 6 = -24.04 -> -24.0.
    const light = buildVoiceCleanArgs({ ...BASE_CLEAN, delaySamples: 0, offsetSamples: 0 });
    const strong = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      level: "strong",
      delaySamples: 0,
      offsetSamples: 0,
    });

    expect(light[light.indexOf("-af") + 1]).toBe(chainAt(2, "-21.0"));
    expect(strong[strong.indexOf("-af") + 1]).toBe(chainAt(4, "-24.0"));
  });

  it("clamps the threshold to -40.0 dB at S -50 for both levels", () => {
    // light T = -50 + 9 = -41 -> -40; strong T = -50 + 6 = -44 -> -40.
    const measure = measuredAt(-50);
    const light = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      measure,
      delaySamples: 0,
      offsetSamples: 0,
    });
    const strong = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      level: "strong",
      measure,
      delaySamples: 0,
      offsetSamples: 0,
    });

    expect(light[light.indexOf("-af") + 1]).toBe(chainAt(2, "-40.0"));
    expect(strong[strong.indexOf("-af") + 1]).toBe(chainAt(4, "-40.0"));
  });

  it("clamps the threshold to -10.0 dB at S 0 for both levels", () => {
    // light T = 0 + 9 = 9 -> -10; strong T = 0 + 6 = 6 -> -10.
    const measure = measuredAt(0);
    const light = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      measure,
      delaySamples: 0,
      offsetSamples: 0,
    });
    const strong = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      level: "strong",
      measure,
      delaySamples: 0,
      offsetSamples: 0,
    });

    expect(light[light.indexOf("-af") + 1]).toBe(chainAt(2, "-10.0"));
    expect(strong[strong.indexOf("-af") + 1]).toBe(chainAt(4, "-10.0"));
  });

  it("gives the same chain for no measure with S as the median of all windows", () => {
    const measured = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      measure: measuredAt(-30.04),
      delaySamples: 0,
      offsetSamples: 0,
    });
    const noMeasure = buildVoiceCleanArgs({
      ...BASE_CLEAN,
      measure: noMeasureAt(-30.04),
      delaySamples: 0,
      offsetSamples: 0,
    });

    expect(noMeasure[noMeasure.indexOf("-af") + 1]).toBe(chainAt(2, "-21.0"));
    expect(noMeasure[noMeasure.indexOf("-af") + 1]).toBe(measured[measured.indexOf("-af") + 1]);
  });
});

// The window and block sizes of spec D3d.
const NOISE_WINDOW = 2_400;
const WINDOWS_PER_BLOCK = 200;

/** The f32 amplitude of a constant signal at `db` dBFS: 20*log10(amplitude) = db. */
const amplitude = (db: number): number => Math.fround(10 ** (db / 20));

/** One segment of interleaved samples: `frames` frames at one level per channel (`null` is zero). */
type Segment = { frames: number; levels: readonly (number | null)[] };

function segments(parts: readonly Segment[], channels: 1 | 2): Float32Array {
  const frames = parts.reduce((sum, part) => sum + part.frames, 0);
  const samples = new Float32Array(frames * channels);
  let at = 0;
  for (const part of parts) {
    for (let index = 0; index < part.frames; index += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        const db = part.levels[channel];
        samples[at] = db === null || db === undefined ? 0 : amplitude(db);
        at += 1;
      }
    }
  }
  return samples;
}

/** Interleaved samples of `windows`, each one 50 ms window with one level per channel. */
function samplesOf(
  windows: readonly (readonly (number | null)[])[],
  channels: 1 | 2,
): Float32Array {
  return segments(
    windows.map((levels) => ({ frames: NOISE_WINDOW, levels })),
    channels,
  );
}

/** `count` mono windows at one level. */
function monoWindows(count: number, db: number | null): (readonly (number | null)[])[] {
  return Array.from({ length: count }, () => [db]);
}

/** `count` stereo windows with one level for each channel. */
function stereoWindows(
  count: number,
  left: number | null,
  right: number | null,
): (readonly (number | null)[])[] {
  return Array.from({ length: count }, () => [left, right]);
}

function allFiniteNumbers(measure: VoiceNoiseMeasure): boolean {
  const values = [
    measure.speech,
    ...measure.blocks.flatMap((block: VoiceNoiseBlock) => [block.low, block.high]),
    ...(measure.noise ?? []),
  ];
  return values.every((value) => Number.isFinite(value));
}

describe("measureVoiceNoise", () => {
  it("reads a mono file, two equal channels and one channel with sound next to a silent one the same", () => {
    // One block of 200 windows: 100 at -50 and 100 at -20 dBFS.
    // The 10th percentile is rank ceil(0.1 * 200) = 20 -> -50; the 90th is rank
    // 180 -> -20; contrast 30 dB >= 15 dB, so the block has a measure. N = -50.
    // S counts the windows 10 dB or more above N (-40): the 100 at -20 -> S = -20.
    const levels = [...monoWindows(100, -50), ...monoWindows(100, -20)];
    const mono = measureVoiceNoise(samplesOf(levels, 1), 1);
    const equal = measureVoiceNoise(
      samplesOf([...stereoWindows(100, -50, -50), ...stereoWindows(100, -20, -20)], 2),
      2,
    );
    const oneChannel = measureVoiceNoise(
      samplesOf([...stereoWindows(100, -50, null), ...stereoWindows(100, -20, null)], 2),
      2,
    );

    for (const measure of [mono, equal, oneChannel]) {
      expect(measure.blocks).toHaveLength(1);
      expect(measure.blocks[0]?.measured).toBe(true);
      expect(measure.noise).not.toBeNull();
      expect(measure.noise?.[0]).toBeCloseTo(-50, 3);
      expect(measure.speech).toBeCloseTo(-20, 3);
      expect(measure.speechWindows).toHaveLength(100);
    }
    expect(mono.channels).toBe(1);
    expect(equal.channels).toBe(2);
    expect(oneChannel.noise?.[0]).toBeCloseTo(mono.noise?.[0] ?? 0, 6);
    expect(oneChannel.speech).toBeCloseTo(mono.speech, 6);
  });

  it("takes the louder channel window by window", () => {
    // Windows 1 to 100: left -50, right -40 -> the louder channel is -40.
    // Windows 101 to 200: left -20, right -60 -> the louder channel is -20.
    // The window levels are 100 at -40 and 100 at -20: N = rank 20 = -40, the
    // 90th percentile is rank 180 = -20 (contrast 20 dB), S = -20.
    // A mean of the channel powers would give about -42.6 and -23.0.
    const windows = [
      ...Array.from({ length: 100 }, () => [-50, -40] as const),
      ...Array.from({ length: 100 }, () => [-20, -60] as const),
    ];
    const measure = measureVoiceNoise(samplesOf(windows, 2), 2);

    expect(measure.blocks[0]?.measured).toBe(true);
    expect(measure.noise?.[0]).toBeCloseTo(-40, 2);
    expect(measure.speech).toBeCloseTo(-20, 2);
  });

  it("gives a block a measure at a contrast of 15.0 dB and none at 14.9 dB", () => {
    // 20 windows (1 s, the last block). The 10th percentile is rank
    // ceil(0.1 * 20) = 2 and the 90th is rank ceil(0.9 * 20) = 18.
    // 10 at -50 and 10 at -35: rank 2 = -50, rank 18 = -35, contrast 15.0 dB -> a measure.
    // 10 at -50 and 10 at -35.1: contrast 14.9 dB -> no measure.
    const at15 = measureVoiceNoise(
      samplesOf([...monoWindows(10, -50), ...monoWindows(10, -35)], 1),
      1,
    );
    const at149 = measureVoiceNoise(
      samplesOf([...monoWindows(10, -50), ...monoWindows(10, -35.1)], 1),
      1,
    );

    expect(at15.blocks[0]?.low).toBeCloseTo(-50, 3);
    expect(at15.blocks[0]?.high).toBeCloseTo(-35, 3);
    expect(at15.blocks[0]?.measured).toBe(true);
    expect(at15.noise?.[0]).toBeCloseTo(-50, 3);
    expect(at15.speech).toBeCloseTo(-35, 3);

    expect(at149.blocks[0]?.measured).toBe(false);
    expect(at149.blocks[0]?.high).toBeCloseTo(-35.1, 2);
    expect(at149.noise).toBeNull();
    // No measure: S is the median of all 20 windows = mean of -50 and -35.1.
    expect(at149.speech).toBeCloseTo(-42.55, 1);
  });

  it("gives a block with no measure the N of the nearest measured block, the earlier one at an equal distance", () => {
    // Block 0: 100 at -60, 100 at -30 -> N -60, a measure (contrast 30 dB).
    // Block 1: 100 at -55, 100 at -45 -> contrast 10 dB, no measure.
    // Block 2: 100 at -40, 100 at -10 -> N -40, a measure.
    // Block 1 is one block from each: it takes the earlier, block 0 (-60).
    // S: block 0 gives 100 at -30; block 1 (N -60) gives 100 at -45; block 2
    // gives 100 at -10. The median of 300 windows is -30.
    const windows = [
      ...monoWindows(100, -60),
      ...monoWindows(100, -30),
      ...monoWindows(100, -55),
      ...monoWindows(100, -45),
      ...monoWindows(100, -40),
      ...monoWindows(100, -10),
    ];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks.map((block: VoiceNoiseBlock) => block.measured)).toEqual([
      true,
      false,
      true,
    ]);
    expect(measure.noise?.[0]).toBeCloseTo(-60, 3);
    expect(measure.noise?.[1]).toBeCloseTo(-60, 3);
    expect(measure.noise?.[2]).toBeCloseTo(-40, 3);
    expect(measure.speech).toBeCloseTo(-30, 3);
  });

  it("takes the nearest measured block when the distances differ", () => {
    // Blocks 1 and 2 have no measure (contrast 10 dB). Block 1 is one block
    // from block 0 (N -70) and two from block 3 (N -40): it takes -70.
    // Block 2 is one block from block 3 and two from block 0: it takes -40.
    const windows = [
      ...monoWindows(100, -70),
      ...monoWindows(100, -40),
      ...monoWindows(100, -55),
      ...monoWindows(100, -45),
      ...monoWindows(100, -55),
      ...monoWindows(100, -45),
      ...monoWindows(100, -40),
      ...monoWindows(100, -10),
    ];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks.map((block: VoiceNoiseBlock) => block.measured)).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(measure.noise?.[0]).toBeCloseTo(-70, 3);
    expect(measure.noise?.[1]).toBeCloseTo(-70, 3);
    expect(measure.noise?.[2]).toBeCloseTo(-40, 3);
    expect(measure.noise?.[3]).toBeCloseTo(-40, 3);
  });

  it("gives no measure and S as the median of all windows when no block has a measure", () => {
    // 40 windows (2 s): 20 at -50 and 20 at -35.1. The 10th percentile is rank
    // ceil(0.1 * 40) = 4 -> -50; the 90th is rank 36 -> -35.1; contrast 14.9 dB,
    // so no block has a measure. S is the median of all 40 windows: the mean of
    // the 20th and 21st values (-50 and -35.1) = -42.55.
    const measure = measureVoiceNoise(
      samplesOf([...monoWindows(20, -50), ...monoWindows(20, -35.1)], 1),
      1,
    );

    expect(measure.blocks[0]?.measured).toBe(false);
    expect(measure.noise).toBeNull();
    expect(measure.speech).toBeCloseTo(-42.55, 1);
    expect(measure.speechWindows).toEqual(Array.from({ length: 40 }, (_value, index) => index));
  });

  it("counts only the windows 10 dB or more above the N of their block for S", () => {
    // 100 at -50, 50 at -45 and 50 at -20: rank 20 = -50 (N) and rank 180 = -20,
    // contrast 30 dB -> a measure. S counts the windows at or above -40: the 50
    // at -20 (indices 150 to 199). The -45 windows are below -40.
    // All 200 windows would give -47.5.
    const windows = [...monoWindows(100, -50), ...monoWindows(50, -45), ...monoWindows(50, -20)];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks[0]?.measured).toBe(true);
    expect(measure.noise?.[0]).toBeCloseTo(-50, 3);
    expect(measure.speech).toBeCloseTo(-20, 3);
    expect(measure.speechWindows).toEqual(
      Array.from({ length: 50 }, (_value, index) => 150 + index),
    );
  });

  it("makes a last block of 3 s a block", () => {
    // Block 0: 200 windows (100 at -60, 100 at -30) -> N -60, a measure.
    // Block 1: 60 windows (3 s): 30 at -50, 30 at -20. Rank ceil(0.1 * 60) = 6
    // -> -50; rank ceil(0.9 * 60) = 54 -> -20; contrast 30 dB -> a measure.
    const windows = [
      ...monoWindows(100, -60),
      ...monoWindows(100, -30),
      ...monoWindows(30, -50),
      ...monoWindows(30, -20),
    ];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks).toHaveLength(2);
    expect(measure.blocks[1]?.measured).toBe(true);
    expect(measure.blocks[1]?.low).toBeCloseTo(-50, 3);
    expect(measure.blocks[1]?.high).toBeCloseTo(-20, 3);
    expect(measure.noise?.[1]).toBeCloseTo(-50, 3);
  });

  it("gives a last block of fewer than 10 windows no measure and the nearest N", () => {
    // Block 0 has a measure at N -60; the last block has 5 windows (all -10),
    // fewer than 10 full windows, so it has no measure and takes -60.
    const windows = [...monoWindows(100, -60), ...monoWindows(100, -30), ...monoWindows(5, -10)];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks).toHaveLength(2);
    expect(measure.blocks[1]?.measured).toBe(false);
    expect(measure.noise?.[1]).toBeCloseTo(-60, 3);
  });

  it("gives 30 ms of samples no window, no measure and S -120", () => {
    // 30 ms = 1,440 frames, less than one 2,400-frame window.
    const measure = measureVoiceNoise(segments([{ frames: 1_440, levels: [-20] }], 1), 1);

    expect(measure.blocks).toEqual([]);
    expect(measure.noise).toBeNull();
    expect(measure.speech).toBe(-120);
    expect(measure.speechWindows).toEqual([]);
    expect(Number.isFinite(measure.speech)).toBe(true);
  });

  it("gives 0.49 s 9 full windows and no measure", () => {
    // 0.49 s = 23,520 frames = 9 full windows (21,600 frames) + 1,920 frames.
    // The 9 windows: 4 at -50 and 5 at -20; the rest is at 0.9. If the rest
    // counted as a tenth window, the block would have a measure (rank 1 = -50,
    // rank 9 = -20, contrast 30 dB). With 9 windows it has none, and S is the
    // median of the 9 windows (the 5th) = -20.
    const samples = segments(
      [
        { frames: 4 * NOISE_WINDOW, levels: [-50] },
        { frames: 5 * NOISE_WINDOW, levels: [-20] },
        { frames: 1_920, levels: [0.9] },
      ],
      1,
    );
    const measure = measureVoiceNoise(samples, 1);

    expect(measure.blocks).toHaveLength(1);
    expect(measure.blocks[0]?.measured).toBe(false);
    expect(measure.noise).toBeNull();
    expect(measure.speech).toBeCloseTo(-20, 3);
    expect(measure.speechWindows).toHaveLength(9);
  });

  it("gives all-zero samples windows of -120 dBFS, no measure and finite numbers only", () => {
    // One block of 200 zero windows: every window is floored at -120 dBFS.
    const samples = segments([{ frames: WINDOWS_PER_BLOCK * NOISE_WINDOW, levels: [null] }], 1);
    const measure = measureVoiceNoise(samples, 1);

    expect(measure.blocks).toHaveLength(1);
    expect(measure.blocks[0]?.low).toBeCloseTo(-120, 6);
    expect(measure.blocks[0]?.high).toBeCloseTo(-120, 6);
    expect(measure.blocks[0]?.measured).toBe(false);
    expect(measure.noise).toBeNull();
    expect(measure.speech).toBeCloseTo(-120, 6);
    expect(allFiniteNumbers(measure)).toBe(true);
  });

  it("gives a block whose quiet windows are digital zero no measure", () => {
    // 100 zero windows and 100 at -20: rank 20 = -120 (N) and rank 180 = -20,
    // contrast 100 dB, but N is not above -120 dBFS, so no measure.
    // S is the median of all 200 windows: mean of -120 and -20 = -70.
    const samples = segments(
      [
        { frames: 100 * NOISE_WINDOW, levels: [null] },
        { frames: 100 * NOISE_WINDOW, levels: [-20] },
      ],
      1,
    );
    const measure = measureVoiceNoise(samples, 1);

    expect(measure.blocks[0]?.low).toBeCloseTo(-120, 6);
    expect(measure.blocks[0]?.high).toBeCloseTo(-20, 3);
    expect(measure.blocks[0]?.measured).toBe(false);
    expect(measure.noise).toBeNull();
    expect(measure.speech).toBeCloseTo(-70, 1);
  });

  it("takes rank 2 for the 10th percentile and rank 18 for the 90th of 20 values", () => {
    // The 20 sorted windows: -70, -50, then fifteen at -45, then -35, -20, -10.
    // Rank 2 is -50 (the N), not -70 (rank 1); rank 18 is -35, not -45 (rank
    // 17, contrast 5 dB) and not -20 (rank 19). Contrast 15.0 dB -> a measure.
    // S counts the windows at or above -40: -35, -20 and -10 (indices 17 to 19);
    // the median of three is -20.
    const windows = [[-70], [-50], ...monoWindows(15, -45), [-35], [-20], [-10]];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks[0]?.low).toBeCloseTo(-50, 3);
    expect(measure.blocks[0]?.high).toBeCloseTo(-35, 3);
    expect(measure.blocks[0]?.measured).toBe(true);
    expect(measure.noise?.[0]).toBeCloseTo(-50, 3);
    expect(measure.speechWindows).toEqual([17, 18, 19]);
    expect(measure.speech).toBeCloseTo(-20, 3);
  });

  it("gives an even count of S windows the mean of the two middle values", () => {
    // 100 at -50, 50 at -30 and 50 at -10: N = rank 20 = -50, the 90th is rank
    // 180 = -10 (contrast 40 dB). S counts the 100 windows at or above -40: 50
    // at -30 and 50 at -10. The median is the mean of the 50th (-30) and the
    // 51st (-10) = -20. One middle value would give -30 or -10.
    const windows = [...monoWindows(100, -50), ...monoWindows(50, -30), ...monoWindows(50, -10)];
    const measure = measureVoiceNoise(samplesOf(windows, 1), 1);

    expect(measure.blocks[0]?.measured).toBe(true);
    expect(measure.speechWindows).toHaveLength(100);
    expect(measure.speech).toBeCloseTo(-20, 3);
  });

  it("does not count a rest of 2,399 samples as a window", () => {
    // One full window at -30 and a rest of 2,399 frames at 0.9. If the rest
    // were a window, S would be the mean of -30 and about -0.9.
    const samples = segments(
      [
        { frames: NOISE_WINDOW, levels: [-30] },
        { frames: 2_399, levels: [0.9] },
      ],
      1,
    );
    const measure = measureVoiceNoise(samples, 1);

    expect(measure.blocks[0]?.low).toBeCloseTo(-30, 3);
    expect(measure.blocks[0]?.high).toBeCloseTo(-30, 3);
    expect(measure.blocks[0]?.measured).toBe(false);
    expect(measure.noise).toBeNull();
    expect(measure.speech).toBeCloseTo(-30, 3);
    expect(measure.speechWindows).toEqual([0]);
  });
});

describe("createF32leReader with measureVoiceNoise", () => {
  it("gives an equal measure for chunks of 1, 3, 4,099 and all bytes at once", () => {
    // 10 windows (0.5 s): 5 at -50 and 5 at -35. Rank ceil(0.1 * 10) = 1 -> -50
    // (N); rank ceil(0.9 * 10) = 9 -> -35; contrast 15.0 dB -> a measure; S = -35.
    const samples = samplesOf([...monoWindows(5, -50), ...monoWindows(5, -35)], 1);
    const bytes = f32Bytes(samples);
    const expected = measureVoiceNoise(samples, 1);

    expect(expected.blocks[0]?.measured).toBe(true);
    expect(expected.noise?.[0]).toBeCloseTo(-50, 3);

    for (const size of [1, 3, 4_099, bytes.length]) {
      const joined: number[] = [];
      const reader = createF32leReader((chunk: Float32Array) => {
        for (const value of chunk) joined.push(value);
      });
      for (let index = 0; index < bytes.length; index += size) {
        reader.push(bytes.subarray(index, index + size));
      }
      reader.end();

      expect(measureVoiceNoise(Float32Array.from(joined), 1)).toEqual(expected);
    }
  });
});

describe("buildVoiceMeasureArgs", () => {
  it("gives the argv of spec D3d with both outputs at the channel count", () => {
    // Both outputs keep the channel count: -ac <c> on the stream and on the scratch.
    expect(
      buildVoiceMeasureArgs({
        recordingPath: "/media/take.mp4",
        scratchPath: "/project/cache/voice/k.scratch.flac",
        channels: 2,
      }),
    ).toEqual([
      "-v",
      "error",
      "-i",
      "file:/media/take.mp4",
      "-map",
      "0:a:0",
      "-af",
      PRE,
      "-ac",
      "2",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "pipe:1",
      "-map",
      "0:a:0",
      "-ac",
      "2",
      "-ar",
      "48000",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "file:/project/cache/voice/k.scratch.flac",
    ]);
    expect(
      buildVoiceMeasureArgs({
        recordingPath: "/media/take.mp4",
        scratchPath: "/project/cache/voice/k.scratch.flac",
        channels: 1,
      }),
    ).toEqual([
      "-v",
      "error",
      "-i",
      "file:/media/take.mp4",
      "-map",
      "0:a:0",
      "-af",
      PRE,
      "-ac",
      "1",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "pipe:1",
      "-map",
      "0:a:0",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "file:/project/cache/voice/k.scratch.flac",
    ]);
  });

  it("keeps the file: prefix for a recording or a scratch path that starts with -", () => {
    expect(
      buildVoiceMeasureArgs({
        recordingPath: "-take.mp4",
        scratchPath: "-scratch.flac",
        channels: 2,
      }),
    ).toEqual([
      "-v",
      "error",
      "-i",
      "file:-take.mp4",
      "-map",
      "0:a:0",
      "-af",
      PRE,
      "-ac",
      "2",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "pipe:1",
      "-map",
      "0:a:0",
      "-ac",
      "2",
      "-ar",
      "48000",
      "-c:a",
      "flac",
      "-sample_fmt",
      "s16",
      "-f",
      "flac",
      "file:-scratch.flac",
    ]);
  });
});

describe("buildDelayProbeArgs", () => {
  it("gives the probe argv of spec D3b for the probe form of the light chain", () => {
    // The probe form of D3: T -24 and M 1 (makeup=1.0000), light ratio 2.
    const probe =
      `${PRE},acompressor=threshold=-24.0dB:ratio=2:attack=10:release=2000:` +
      `knee=1:link=maximum:makeup=1.0000,alimiter=limit=0.891:level=0`;

    expect(buildDelayProbeArgs(probe)).toEqual([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=exprs=if(gte(n\\,24000)\\,0.5*sin(2*PI*1000*t)\\,0):s=48000:d=1.5",
      "-af",
      probe,
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      "48000",
      "pipe:1",
    ]);
  });
});

describe("speechGain", () => {
  const measureWith = (
    speech: number,
    speechWindows: number[],
    channels: 1 | 2,
  ): VoiceNoiseMeasure => ({
    blocks: [{ low: -50, high: -20, measured: true }],
    noise: [-50],
    speech,
    speechWindows,
    channels,
  });

  it("gives 0.72 dB and the makeup 1.0864 for S -30.04 and S' -30.76 on the same windows", () => {
    // 4 stereo windows of cleaned sound: windows 0 and 1 at -30.76 on the left
    // channel with a silent right channel, windows 2 and 3 at -10.
    // S' is the median over the windows 0 and 1 that gave S: -30.76.
    // G = -30.04 - (-30.76) = 0.72 dB; M = 10^(0.72/20) = 1.08642 -> 1.0864.
    // All four windows would give S' -20.38 and a clamped gain of 0.
    const cleaned = samplesOf(
      [
        [-30.76, null],
        [-30.76, null],
        [-10, null],
        [-10, null],
      ],
      2,
    );
    const gain = speechGain(measureWith(-30.04, [0, 1], 2), cleaned);

    expect(gain.decibels).toBeCloseTo(0.72, 3);
    expect(gain.makeup).toBe(1.0864);
  });

  it("clamps a gain of -0.5 dB to 0 and a gain of 12.5 dB to 12 dB", () => {
    // S -30.04 with S' -29.54: G = -0.5 -> 0 dB, makeup 1.0000.
    // S -30.04 with S' -42.54: G = 12.5 -> 12 dB, 10^(12/20) = 3.98107 -> 3.9811.
    const low = speechGain(measureWith(-30.04, [0], 1), samplesOf([[-29.54]], 1));
    const high = speechGain(measureWith(-30.04, [0], 1), samplesOf([[-42.54]], 1));

    expect(low.decibels).toBe(0);
    expect(low.makeup).toBe(1);
    expect(high.decibels).toBe(12);
    expect(high.makeup).toBe(3.9811);
  });
});
