import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { VOICE_CONSENT_SENTENCE } from "@verbal/core/project-db";
import { createFakeSpeechProvider } from "@verbal/ai";
import type { SourceWord } from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { CommandRunner } from "@verbal/media";
import {
  HEAR_FADE_SECONDS,
  HEAR_MAX_CLIP_SECONDS,
  HEAR_ROOM_FLOOR_DBFS,
  HEAR_SAMPLE_RATE,
  buildExtractWavArgs,
  buildHearMixArgs,
  buildKeptLoudnessArgs,
  buildLoudnessArgs,
  clampSpeechGainDb,
  fadeForDuration,
  intersectAudioRanges,
  hearDurationSentence,
  resolveSurroundLoudness,
  roomToneWindows,
  runHearJob,
  selectRoomTone,
  settingsHashFor,
  textHashFor,
  type HearJobRequest,
} from "./hear-job";
import { createSpeechStore, type HearPreparation } from "./speech-store";
import { runSpeechJob } from "./speech-job";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";
import { openSpeechDatabase } from "./speech-db";
import { createJobApi } from "./jobs-api";

const MODEL = "speech-2.8-hd";
const NOW = () => new Date("2026-11-30T10:00:00.000Z");

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeWavHeader(bytes: Uint8Array, frames: number, channels: number): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const put = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + frames * channels * 2, true);
  put(8, "WAVE");
  put(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, HEAR_SAMPLE_RATE, true);
  view.setUint32(28, HEAR_SAMPLE_RATE * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, frames * channels * 2, true);
}

/** 48 kHz stereo WAV; `level` is the peak amplitude of a 440 Hz sine, 0 for silence. */
function stereoWav(seconds: number, level: number): Uint8Array {
  const frames = Math.round(seconds * HEAR_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2 * 2);
  writeWavHeader(bytes, frames, 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < frames; index += 1) {
    const sample = Math.round(level * 32767 * Math.sin((2 * Math.PI * 440 * index) / HEAR_SAMPLE_RATE));
    view.setInt16(44 + index * 4, sample, true);
    view.setInt16(44 + index * 4 + 2, sample, true);
  }
  return bytes;
}

/** 48 kHz mono WAV with the same sine helper. */
function monoWav(seconds: number, level: number): Uint8Array {
  const frames = Math.round(seconds * HEAR_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2);
  writeWavHeader(bytes, frames, 1);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(
      44 + index * 2,
      Math.round(level * 32767 * Math.sin((2 * Math.PI * 440 * index) / HEAR_SAMPLE_RATE)),
      true,
    );
  }
  return bytes;
}

describe("clampSpeechGainDb", () => {
  it("is the clamped difference between the surround and the clip", () => {
    expect(clampSpeechGainDb(-20, -26)).toBeCloseTo(6, 9);
    expect(clampSpeechGainDb(-30, -10)).toBeCloseTo(-12, 9);
    expect(clampSpeechGainDb(-10, -30)).toBeCloseTo(12, 9);
  });

  it("uses 0 dB for a non-finite clip or surround measurement", () => {
    expect(clampSpeechGainDb(-20, Number.NaN)).toBe(0);
    expect(clampSpeechGainDb(-20, Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampSpeechGainDb(Number.NaN, -26)).toBe(0);
  });
});

describe("resolveSurroundLoudness", () => {
  it("means the available sides", () => {
    expect(resolveSurroundLoudness(-20, -26, -30, -24)).toBeCloseTo(-23, 9);
    expect(resolveSurroundLoudness(-20, null, -30, -24)).toBeCloseTo(-20, 9);
    expect(resolveSurroundLoudness(null, -26, -30, -24)).toBeCloseTo(-26, 9);
  });

  it("falls back to the whole source and then to the clip", () => {
    expect(resolveSurroundLoudness(null, null, -30, -24)).toBeCloseTo(-30, 9);
    expect(resolveSurroundLoudness(null, null, null, -24)).toBeCloseTo(-24, 9);
    expect(resolveSurroundLoudness(Number.NaN, Number.NEGATIVE_INFINITY, null, -24)).toBeCloseTo(
      -24,
      9,
    );
  });
});

describe("fadeForDuration", () => {
  it("uses 20 ms fades inside an ordinary clip", () => {
    expect(fadeForDuration(1)).toEqual({
      fadeInSeconds: HEAR_FADE_SECONDS,
      fadeOutSeconds: HEAR_FADE_SECONDS,
    });
  });

  it("uses half-duration fades capped at 20 ms", () => {
    expect(fadeForDuration(0.06)).toEqual({ fadeInSeconds: 0.02, fadeOutSeconds: 0.02 });
    expect(fadeForDuration(0.03)).toEqual({ fadeInSeconds: 0, fadeOutSeconds: 0 });
    expect(fadeForDuration(0.01)).toEqual({ fadeInSeconds: 0, fadeOutSeconds: 0 });
  });
});

describe("intersectAudioRanges", () => {
  it("measures only kept source intervals and excludes target overlap", () => {
    expect(
      intersectAudioRanges(
        0,
        10,
        [
          { inSeconds: 0, outSeconds: 3 },
          { inSeconds: 5, outSeconds: 10 },
        ],
        [{ inSeconds: 2, outSeconds: 6 }],
      ),
    ).toEqual([
      { start: 0, duration: 2 },
      { start: 6, duration: 4 },
    ]);
  });
});

describe("hear argv builders", () => {
  it("measures loudness with ebur128 and true peak, on an optional segment", () => {
    expect(buildLoudnessArgs("/media/in.mp4")).toEqual([
      "-hide_banner",
      "-nostats",
      "-i",
      "/media/in.mp4",
      "-af",
      "ebur128=peak=true",
      "-f",
      "null",
      "-",
    ]);
    const segment = buildLoudnessArgs("/media/in.mp4", 2, 10);
    expect(segment).toContain("-ss");
    expect(segment).toContain("2.000000");
    expect(segment).toContain("-t");
    expect(segment).toContain("10.000000");
  });

  it("extracts a 48 kHz mono WAV segment without a shell", () => {
    expect(buildExtractWavArgs("/media/in.mp4", 1.5, 5, "/tmp/region.wav")).toEqual([
      "-v",
      "error",
      "-y",
      "-i",
      "/media/in.mp4",
      "-ss",
      "1.500000",
      "-t",
      "5.000000",
      "-ar",
      "48000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      "/tmp/region.wav",
    ]);
  });

  it("mixes the gained clip over the looped bed with fades inside the clip", () => {
    const args = buildHearMixArgs({
      clipPath: "/tmp/clip.wav",
      bedPath: "/tmp/bed.wav",
      gainSpeechDb: -3,
      gainRoomDb: -6,
      fadeInSeconds: 0.02,
      fadeOutSeconds: 0.02,
      durationSeconds: 1.2,
      outputPath: "/tmp/matched.wav",
    });
    expect(args.slice(0, 3)).toEqual(["-v", "error", "-y"]);
    expect(args).toContain("/tmp/clip.wav");
    expect(args).toContain("/tmp/bed.wav");
    const filter = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(filter).toContain("volume=-3dB");
    expect(filter).toContain("volume=-6dB");
    expect(filter).toContain("afade=t=in:st=0:d=0.020000");
    expect(filter).toContain("afade=t=out:st=1.179979:d=0.020000");
    expect(filter).toContain("amix=inputs=2");
    expect(filter).toContain("normalize=0");
    expect(args).toContain("pcm_s16le");
    expect(args.at(-1)).toBe("/tmp/matched.wav");
  });

  it("refuses a non-finite gain before FFmpeg runs", () => {
    expect(() =>
      buildHearMixArgs({
        clipPath: "/tmp/clip.wav",
        bedPath: null,
        gainSpeechDb: Number.NaN,
        gainRoomDb: 0,
        fadeInSeconds: 0.02,
        fadeOutSeconds: 0.02,
        durationSeconds: 1.2,
        outputPath: "/tmp/matched.wav",
      }),
    ).toThrow(/finite/);
  });

  it("uses a silent bed when no room tone window exists", () => {
    const args = buildHearMixArgs({
      clipPath: "/tmp/clip.wav",
      bedPath: null,
      gainSpeechDb: 0,
      gainRoomDb: 0,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      durationSeconds: 0.03,
      outputPath: "/tmp/matched.wav",
    });
    const filter = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(filter).toContain("anullsrc=r=48000:cl=stereo");
    expect(filter).not.toContain("afade");
  });
});

describe("room tone search", () => {
  const words: SourceWord[] = [
    { id: "w0", text: "one", start: 0.1, end: 0.4 },
    { id: "w1", text: "two", start: 3.1, end: 3.4 },
  ];
  const targets = [{ inSeconds: 4, outSeconds: 5 }];

  it("picks the quietest window below the floor without a word or a target", () => {
    const frames = Math.round(2 * HEAR_SAMPLE_RATE);
    const samples = new Int16Array(frames * 2);
    for (let index = 0; index < frames; index += 1) {
      const second = index / HEAR_SAMPLE_RATE;
      const level =
        second >= 1.5 ? 0.5 : second >= 0.5 && second < 1.0 ? 0.0005 : 0.01;
      const sample = Math.round(
        level * 32767 * Math.sin((2 * Math.PI * 440 * index) / HEAR_SAMPLE_RATE),
      );
      samples[index * 2] = sample;
      samples[index * 2 + 1] = sample;
    }
    const windows = roomToneWindows(samples, HEAR_SAMPLE_RATE, 0, 2);
    expect(windows.length).toBeGreaterThan(0);
    const picked = selectRoomTone(windows, words, targets);
    expect(picked).not.toBeNull();
    expect(picked!.startSeconds).toBeCloseTo(0.5, 1);
    expect(picked!.rmsDbfs).toBeLessThan(HEAR_ROOM_FLOOR_DBFS);
  });

  it("measures stereo room tone by frames and accounts for both channels", () => {
    const frames = HEAR_SAMPLE_RATE;
    const samples = new Int16Array(frames * 2);
    for (let frame = 0; frame < frames; frame += 1) {
      const left = frame < HEAR_SAMPLE_RATE / 2 ? 0 : 0.0005;
      const right = frame < HEAR_SAMPLE_RATE / 2 ? 0.2 : 0.0005;
      samples[frame * 2] = Math.round(left * 32767);
      samples[frame * 2 + 1] = Math.round(right * 32767);
    }

    const windows = roomToneWindows(samples, HEAR_SAMPLE_RATE, 10, 2);

    expect(windows).toHaveLength(6);
    expect(windows[0]?.startSeconds).toBe(10);
    expect(windows[5]?.startSeconds).toBeCloseTo(10.5);
    expect(windows[0]?.rmsDbfs).toBeGreaterThan(HEAR_ROOM_FLOOR_DBFS);
    expect(windows[5]?.rmsDbfs).toBeLessThan(HEAR_ROOM_FLOOR_DBFS);
    expect(selectRoomTone(windows, [], [])?.startSeconds).toBeCloseTo(10.5);
  });

  it("takes the quietest window and prefers the earlier pause on a tie", () => {
    const windows = [
      { startSeconds: 6, rmsDbfs: -50 },
      { startSeconds: 0, rmsDbfs: -60 },
    ];
    const picked = selectRoomTone(windows, [], targets);
    expect(picked?.startSeconds).toBe(0);
    const tied = selectRoomTone(
      [
        { startSeconds: 6, rmsDbfs: -55 },
        { startSeconds: 0, rmsDbfs: -55 },
      ],
      [],
      targets,
    );
    expect(tied?.startSeconds).toBe(6);
    const inTarget = selectRoomTone([{ startSeconds: 4.1, rmsDbfs: -70 }], [], targets);
    expect(inTarget).toBeNull();
  });

  it("falls back to silence when no window is quiet", () => {
    expect(selectRoomTone([{ startSeconds: 0, rmsDbfs: -20 }], [], [])).toBeNull();
  });

  it("rejects every room-tone window that overlaps any transcript word", () => {
    const picked = selectRoomTone(
      [{ startSeconds: 1, rmsDbfs: -70 }],
      [{ start: 1.49, end: 1.51 }],
      [],
    );
    expect(picked).toBeNull();
  });
});

describe("integrated kept-range loudness", () => {
  it("joins unequal kept fragments before measuring one integrated level", () => {
    const args = buildKeptLoudnessArgs("source.wav", [
      { start: 1, duration: 1 },
      { start: 5, duration: 4 },
    ]);

    const graph = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(graph).toContain("atrim=start=1.000000:end=2.000000");
    expect(graph).toContain("atrim=start=5.000000:end=9.000000");
    expect(graph).toContain("concat=n=2:v=0:a=1");
    expect(graph.match(/ebur128=peak=true/g)).toHaveLength(1);
  });
});

describe("hear hashes and duration sentence", () => {
  it("hashes the exact text and the resolved settings", () => {
    expect(textHashFor("fixed")).toBe(sha256("fixed"));
    expect(settingsHashFor('{"a":1}')).toBe(sha256('{"a":1}'));
  });

  it("names the measured seconds in the over-duration refusal", () => {
    expect(hearDurationSentence(12.345)).toBe(
      "This clip is 12.3 s. Shorten the text to 10 s or less.",
    );
    expect(HEAR_MAX_CLIP_SECONDS).toBe(10);
  });
});

describe("prepareHear", () => {
  function projectWithVoice(words: SourceWord[]): TestProject {
    const project = makeTestProject({
      media: { fileName: "take.wav", durationSeconds: 12 },
      words,
    });
    const db = project.open();
    try {
      db.setVoiceId("voice-1");
      db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW);
    } finally {
      db.close();
    }
    return project;
  }

  it("refuses a stale transcript before target resolution", () => {
    const project = projectWithVoice(sampleWords(["one", "two", "three"]));
    try {
      const store = createSpeechStore({
        root: project.root,
        provider: createFakeSpeechProvider(),
        model: MODEL,
        env: { SPEECH_LIVE: "0" },
        now: NOW,
      });
      let code: string | null = null;
      try {
        store.prepareHear({
          language: "en",
          text: "fixed",
          sequenceId: "seq-missing",
          expectedRevision: 0,
          transcriptVersion: 99,
          targets: [{ itemId: "nope" }],
        });
      } catch (error) {
        code = (error as { code?: string }).code ?? null;
      }
      expect(code).toBe("stale-transcript");
    } finally {
      project.cleanup();
    }
  });
});

describe("runHearJob", () => {
  type StubCalls = { file: string; args: string[] }[];
  type RunnerOptions = {
    measurements: string[];
    regionWav: Uint8Array;
    bedWav: Uint8Array;
    mixOut: Uint8Array;
  };

  function ebur128Summary(integrated: string, peak: string): string {
    return `Integrated loudness:\n I: ${integrated} LUFS\n\nTrue peak:\n Peak: ${peak} dBFS\n`;
  }

  function stubRunner(options: RunnerOptions): CommandRunner & { calls: StubCalls } {
    const calls: StubCalls = [];
    const queue = [...options.measurements];
    const runner = (async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (args.some((arg) => arg.includes("ebur128"))) {
        const next = queue.shift() ?? ebur128Summary("-30.0", "-12.0");
        return { stdout: "", stderr: next };
      }
      const output = args.at(-1) ?? "";
      const { writeFileSync } = await import("node:fs");
      if (args.some((arg) => arg.includes("aloop")) || args.includes("-filter_complex")) {
        writeFileSync(output, options.mixOut);
        return { stdout: "", stderr: "" };
      }
      if (args.includes("-ac") && args[args.indexOf("-ac") + 1] === "2") {
        writeFileSync(output, options.bedWav);
        return { stdout: "", stderr: "" };
      }
      writeFileSync(output, options.regionWav);
      return { stdout: "", stderr: "" };
    }) as CommandRunner & { calls: StubCalls };
    runner.calls = calls;
    return runner;
  }

  function projectWithVoice(words: SourceWord[]): TestProject {
    const project = makeTestProject({
      media: { fileName: "take.wav", durationSeconds: 12 },
      words,
    });
    const db = project.open();
    try {
      db.setVoiceId("voice-1");
      db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW);
    } finally {
      db.close();
    }
    return project;
  }

  function storeFor(project: TestProject) {
    return createSpeechStore({
      root: project.root,
      provider: createFakeSpeechProvider({ durationSeconds: 1.2 }),
      model: MODEL,
      env: { SPEECH_LIVE: "0" },
      now: NOW,
    });
  }

  async function readyPart(
    project: TestProject,
    text: string,
    target: { itemId: string; inSeconds: number; outSeconds: number },
  ): Promise<{ requestKey: string; assetId: string; durationSeconds: number }> {
    const store = storeFor(project);
    const db = project.open();
    const view = db.view();
    db.close();
    const quote = store.quote({
      purpose: "punch-in",
      language: "en",
      text,
      sequenceId: view.sequenceId!,
      expectedRevision: view.revision,
      transcriptVersion: view.transcriptVersion!,
      targets: [target],
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const speechJob = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: `confirm-${text}`,
      jobId: speechJob.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a speech job");
    await runSpeechJob(
      { registry, store, provider: createFakeSpeechProvider({ durationSeconds: 1.2 }) },
      { jobId: speechJob.id },
    );
    const part = store.readyPartsForBuild([quote.parts[0]!.requestKey])[0]!;
    return { requestKey: part.requestKey, assetId: part.assetId, durationSeconds: part.durationSeconds };
  }

  async function prepared(
    project: TestProject,
    target: { itemId: string; inSeconds: number; outSeconds: number },
  ): Promise<{ preparation: HearPreparation; providerAssetId: string }> {
    const store = storeFor(project);
    const db = project.open();
    const view = db.view();
    db.close();
    const { requestKey, assetId } = await readyPart(project, "fixed words", target);
    const preparation = store.prepareHear({
      language: "en",
      text: "fixed words",
      sequenceId: view.sequenceId!,
      expectedRevision: view.revision,
      transcriptVersion: view.transcriptVersion!,
      targets: [target],
    });
    expect(preparation.requestKey).toBe(requestKey);
    return { preparation, providerAssetId: assetId };
  }

  function heardRows(project: TestProject): Record<string, unknown>[] {
    const db = openSpeechDatabase(project.root);
    try {
      return db.prepare("SELECT * FROM hear_records").all() as Record<string, unknown>[];
    } finally {
      db.close();
    }
  }

  async function runJob(
    project: TestProject,
    preparation: HearPreparation,
    providerAssetId: string,
    runner: CommandRunner & { calls: StubCalls },
    heardId = `heard-${Math.random().toString(36).slice(2)}`,
    storeOverride?: ReturnType<typeof storeFor>,
  ): Promise<{
    jobId: string;
    heardId: string;
    request: HearJobRequest;
    result: unknown;
    response: unknown;
    error: string | null;
  }> {
    const store = storeOverride ?? storeFor(project);
    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const request: HearJobRequest = {
      ...preparation,
      root: project.root,
      heardId,
      providerAssetId,
    };
    const job = await registry.create("speech");
    await runHearJob({ registry, root: project.root, store, providerId: "fake", runner }, { jobId: job.id, request });
    return {
      jobId: job.id,
      heardId,
      request,
      result: registry.get(job.id)?.result,
      response: createJobApi(registry).get(job.id).body,
      error: registry.get(job.id)?.error ?? null,
    };
  }

  it("renders one matched asset and one Hear row, and changes no provider state", async () => {
    const project = projectWithVoice(sampleWords(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"], 3.5));
    try {
      const db = project.open();
      const clipId = db.view().items[0]!.id;
      db.close();
      const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
      const { preparation, providerAssetId } = await prepared(project, target);
      const out = stereoWav(1.2, 0.05);
      const runner = stubRunner({
        measurements: [
          ebur128Summary("-40.0", "-30.0"),
          ebur128Summary("-40.0", "-30.0"),
          ebur128Summary("-40.0", "-30.0"),
          ebur128Summary("-40.0", "-30.0"),
          ebur128Summary("-50.0", "-20.0"),
          ebur128Summary("-1.5", "-1.5"),
        ],
        regionWav: stereoWav(4, 0.0005),
        bedWav: stereoWav(0.5, 0.0005),
        mixOut: out,
      });
      const before = heardRows(project).length;
      const { jobId, result, response } = await runJob(project, preparation, providerAssetId, runner, "heard-1");
      expect(result).toMatchObject({ roomTone: "bed" });
      expect(response).toMatchObject({ result: { roomTone: "bed" } });
      const rows = heardRows(project);
      expect(rows).toHaveLength(before + 1);
      const row = rows[0]!;
      expect(row["heard_id"]).toBe("heard-1");
      expect(row["asset_id"]).toBe(sha256(out));
      expect(row["provider_asset_id"]).toBe(providerAssetId);
      expect(Number(row["duration_seconds"])).toBeCloseTo(1.2, 3);
      expect(row["targets_json"]).toBe(canonicalJson([target]));
      expect(row["cover_source_seconds"]).toBe(4);
      expect(row["transcript_version"]).toBe(1);
      expect(row["revision"]).toBe(0);
      const words = JSON.parse(String(row["words_json"])) as { id: string }[];
      expect(words.map((word) => word.id)).toEqual(["heard:w1"]);
      const dbAfter = project.open();
      try {
        expect(dbAfter.view().revision).toBe(0);
        expect(dbAfter.view().items).toHaveLength(1);
      } finally {
        dbAfter.close();
      }
      void jobId;
    } finally {
      project.cleanup();
    }
  });

  it("persists the no-room-tone fallback in the Hear row and job result", async () => {
    const project = projectWithVoice(sampleWords(Array.from({ length: 20 }, (_, index) => `word${index}`)));
    try {
      const db = project.open();
      const clipId = db.view().items[0]!.id;
      db.close();
      const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
      const { preparation, providerAssetId } = await prepared(project, target);
      const runner = stubRunner({
        measurements: Array.from({ length: 6 }, () => ebur128Summary("-40.0", "-30.0")),
        regionWav: stereoWav(4, 0.0005),
        bedWav: stereoWav(0.5, 0.0005),
        mixOut: stereoWav(1.2, 0.05),
      });
      const { result, response, error } = await runJob(project, preparation, providerAssetId, runner, "heard-no-bed");
      expect(result, error ?? undefined).toMatchObject({ roomTone: "none" });
      expect(response).toMatchObject({ result: { roomTone: "none" } });
    } finally {
      project.cleanup();
    }
  });

  it("refuses publication through a symlinked assets directory without writing outside", async () => {
    const project = projectWithVoice(sampleWords(["one", "two"], 3.5));
    const outside = mkdtempSync(path.join(os.tmpdir(), "verbal-hear-publication-"));
    try {
      const db = project.open();
      const clipId = db.view().items[0]!.id;
      db.close();
      const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
      const { preparation, providerAssetId } = await prepared(project, target);
      const store = storeFor(project);
      const ready = store.readyHearPart(preparation.requestKey);
      store.readyHearPart = () => ready;
      const assets = path.join(project.root, "assets");
      rmSync(assets, { recursive: true, force: true });
      symlinkSync(outside, assets);
      const runner = stubRunner({
        measurements: Array.from({ length: 8 }, () => ebur128Summary("-40.0", "-30.0")),
        regionWav: stereoWav(4, 0.0005),
        bedWav: stereoWav(0.5, 0.0005),
        mixOut: stereoWav(1.2, 0.05),
      });

      const { error } = await runJob(
        project,
        preparation,
        providerAssetId,
        runner,
        "heard-symlink",
        store,
      );

      expect(error).toContain("hear-failed");
      expect(readdirSync(outside)).toEqual([]);
      expect(heardRows(project)).toEqual([]);
    } finally {
      project.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses publication after the active source changes during rendering", async () => {
    const project = projectWithVoice(sampleWords(["one", "two"], 3.5));
    try {
      const db = project.open();
      const clipId = db.view().items[0]!.id;
      db.close();
      const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
      const { preparation, providerAssetId } = await prepared(project, target);
      let switched = false;
      const runner = stubRunner({
        measurements: Array.from({ length: 8 }, () => ebur128Summary("-40.0", "-30.0")),
        regionWav: stereoWav(4, 0.0005),
        bedWav: stereoWav(0.5, 0.0005),
        mixOut: stereoWav(1.2, 0.05),
      });
      const switchSource = runner;
      const wrapped = (async (file: string, args: string[]) => {
        if (!switched && (args.includes("-filter_complex") || args.some((arg) => arg.includes("aloop")))) {
          switched = true;
          const concurrent = project.open();
          try {
            concurrent.addSource({
              contentHash: "f".repeat(64),
              path: "assets/sources/other.mp4",
              mode: "copy",
              sizeBytes: 1,
              mtimeMs: 0,
              durationSeconds: 12,
              hasVideo: true,
              hasAudio: true,
            });
          } finally {
            concurrent.close();
          }
        }
        return switchSource(file, args);
      }) as CommandRunner & { calls: typeof runner.calls };
      wrapped.calls = runner.calls;

      const { error } = await runJob(project, preparation, providerAssetId, wrapped, "heard-stale-source");

      expect(error).toContain("stale-hear");
      expect(heardRows(project)).toEqual([]);
    } finally {
      project.cleanup();
    }
  });

  it("lowers the room bed first when the mix would clip", async () => {
    const project = projectWithVoice(sampleWords(["one", "two"], 3.5));
    try {
      const db = project.open();
      const clipId = db.view().items[0]!.id;
      db.close();
      const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
      const { preparation, providerAssetId } = await prepared(project, target);
      const runner = stubRunner({
        measurements: [
          ebur128Summary("-20.0", "-30.0"),
          ebur128Summary("-20.0", "-30.0"),
          ebur128Summary("-50.0", "-3.0"),
          ebur128Summary("-0.5", "-0.5"),
          ebur128Summary("-1.5", "-1.5"),
        ],
        regionWav: stereoWav(4, 0.0005),
        bedWav: stereoWav(0.5, 0.0005),
        mixOut: stereoWav(1.2, 0.02),
      });
      await runJob(project, preparation, providerAssetId, runner, "heard-2");
      const mixes = runner.calls.filter((call) => call.args.some((arg) => arg.includes("aloop")));
      expect(mixes.length).toBe(2);
      const second = mixes[1]!.args[mixes[1]!.args.indexOf("-filter_complex") + 1] ?? "";
      expect(second).toContain("volume=-1dB[b]");
    } finally {
      project.cleanup();
    }
  });

  it("reuses one matched asset for repeat and concurrent Hears", async () => {
    const project = projectWithVoice(sampleWords(["one", "two"], 3.5));
    try {
      const db = project.open();
      const clipId = db.view().items[0]!.id;
      db.close();
      const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
      const { preparation, providerAssetId } = await prepared(project, target);
      const output = stereoWav(1.2, 0.04);
      const runner = () =>
        stubRunner({
          measurements: Array.from({ length: 7 }, () => ebur128Summary("-20.0", "-1.5")),
          regionWav: stereoWav(4, 0),
          bedWav: stereoWav(0.5, 0),
          mixOut: output,
        });
      await runJob(project, preparation, providerAssetId, runner(), "heard-repeat-1");
      await runJob(project, preparation, providerAssetId, runner(), "heard-repeat-2");
      await Promise.all([
        runJob(project, preparation, providerAssetId, runner(), "heard-concurrent-1"),
        runJob(project, preparation, providerAssetId, runner(), "heard-concurrent-2"),
      ]);
      const dbAssets = openSpeechDatabase(project.root);
      try {
        expect(
          dbAssets.prepare("SELECT COUNT(*) AS count FROM speech_assets WHERE kind = 'matched'").get(),
        ).toMatchObject({ count: 1 });
        expect(dbAssets.prepare("SELECT COUNT(*) AS count FROM hear_records").get()).toMatchObject({
          count: 4,
        });
      } finally {
        dbAssets.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("refuses a missing part and never synthesizes", async () => {
    const project = projectWithVoice(sampleWords(["one", "two"], 3.5));
    try {
      const store = storeFor(project);
      const db = project.open();
      const view = db.view();
      const clipId = view.items[0]!.id;
      db.close();
      const preparation = store.prepareHear({
        language: "en",
        text: "never cached",
        sequenceId: view.sequenceId!,
        expectedRevision: 0,
        transcriptVersion: 1,
        targets: [{ itemId: clipId, inSeconds: 4, outSeconds: 5 }],
      });
      const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
      const job = await registry.create("speech");
      const runner = stubRunner({
        measurements: [],
        regionWav: monoWav(1, 0),
        bedWav: monoWav(0.5, 0),
        mixOut: stereoWav(1.2, 0.02),
      });
      await runHearJob(
        { registry, root: project.root, store, providerId: "fake", runner },
        {
          jobId: job.id,
          request: { ...preparation, root: project.root, heardId: "heard-3", providerAssetId: "missing" },
        },
      );
      expect(registry.get(job.id)?.status).toBe("failed");
      expect(registry.get(job.id)?.error).toMatch(/speech-not-ready/);
      expect(heardRows(project)).toHaveLength(0);
      expect(runner.calls).toHaveLength(0);
    } finally {
      project.cleanup();
    }
  });
});
