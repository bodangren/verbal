import type { ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { VOICE_CONSENT_SENTENCE, hashScriptSnapshot } from "@verbal/core/project-db";
import { createFakeSpeechProvider, type SpeechWord } from "@verbal/ai";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { SourceWord } from "@verbal/sequence";
import { scriptSnapshot } from "@verbal/takes";
import { approveSpeechLanguage, setSpeechPricing } from "./speech-pricing";
import { createSpeechStore } from "./speech-store";
import { runSpeechJob } from "./speech-job";
import { setSpeechProviderForTests } from "./speech-provider";
import { makeTestProject, type TestProject } from "./test-project";
import {
  PREVIEW_GAP_SECONDS,
  PREVIEW_SAMPLE_RATE,
  PreviewJobError,
  buildGainArgs,
  buildMeasureLoudnessArgs,
  cappedGainDb,
  checkNormalizedDuration,
  gainDbForTarget,
  joinPreviewAudio,
  parseIntegratedLoudness,
  parseLoudnessSummary,
  peakGainDb,
  previewIdentity,
  previewTimingHash,
  shiftedPreviewWords,
  startPreviewBuild,
  type PreviewBuildRequest,
  type PreviewCommandRunner,
} from "./preview-job";
import quoteHandler from "../pages/api/preview/quote";

// One fixed clock for the job registry, the speech store and the project rows.
// The publication order no longer depends on this clock.
const NOW = new Date("2026-12-01T10:00:00.000Z");
const MODEL = "speech-2.8-hd";
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  setSpeechProviderForTests(null);
  vi.unstubAllEnvs();
});

function wavBytes(samples: readonly number[]): Uint8Array {
  const dataSize = samples.length * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [
    [0, "RIFF"],
    [8, "WAVE"],
    [12, "fmt "],
    [36, "data"],
  ] as const) {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  }
  view.setUint32(4, 36 + dataSize, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, PREVIEW_SAMPLE_RATE, true);
  view.setUint32(28, PREVIEW_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, dataSize, true);
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, sample, true));
  return bytes;
}

function pcmOf(wav: Uint8Array): Int16Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const count = (wav.length - 44) / 2;
  const result = new Int16Array(count);
  for (let index = 0; index < count; index += 1) {
    result[index] = view.getInt16(44 + index * 2, true);
  }
  return result;
}

function part(durationSeconds: number, value: number, words: SpeechWord[] = []) {
  const samples = Math.round(durationSeconds * PREVIEW_SAMPLE_RATE);
  return {
    data: wavBytes(new Array(samples).fill(value)),
    durationSeconds,
    words,
  };
}

function projectWithVoice(): TestProject {
  const project = makeTestProject();
  projects.push(project);
  const db = project.open();
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => NOW);
  } finally {
    db.close();
  }
  return project;
}

function saveEditor(
  project: TestProject,
  texts: readonly string[],
  settings: Record<string, unknown> = {},
) {
  const script = texts.join("\n");
  const snapshot = scriptSnapshot(script);
  const settingsJson = canonicalJson(settings);
  const settingsHash = createHash("sha256").update(settingsJson).digest("hex");
  const scriptRevision = hashScriptSnapshot(snapshot.snapshotJson);
  const db = project.open();
  try {
    db.saveEditorScript({
      scriptText: script,
      snapshotJson: snapshot.snapshotJson,
      scriptRevision,
      speechSettingsJson: settingsJson,
      settingsHash,
    });
  } finally {
    db.close();
  }
  return {
    scriptRevision,
    settingsHash,
    snapshotJson: snapshot.snapshotJson,
    beats: snapshot.beats.map((beat) => ({ beatId: beat.id, text: beat.text })),
  };
}

function raw(project: TestProject): DatabaseSync {
  return new DatabaseSync(path.join(project.root, "project.db"));
}

function makeStore(
  project: TestProject,
  provider = createFakeSpeechProvider(),
  model = MODEL,
  now: () => Date = () => NOW,
) {
  return createSpeechStore({
    root: project.root,
    provider,
    model,
    env: { SPEECH_LIVE: "1" },
    now,
  });
}

async function readyProject(texts: readonly string[], options: { durationSeconds?: number } = {}) {
  const project = projectWithVoice();
  const saved = saveEditor(project, texts);
  const store = makeStore(project);
  const quote = store.quote({
    purpose: "preview",
    language: "en",
    scriptRevision: saved.scriptRevision,
    beats: saved.beats,
  });
  const job = await JobRegistry.open(createMemoryJobStore(), () => NOW);
  const registryJob = await job.create("speech");
  const provider = createFakeSpeechProvider({
    durationSeconds: options.durationSeconds ?? 0.25,
    words: [{ text: "Hello", startSeconds: 0, endSeconds: 0.2 }],
  });
  const confirmed = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: "c1",
    jobId: registryJob.id,
  });
  if (confirmed.status !== "job") throw new Error("expected a job");
  await runSpeechJob({ registry: job, store, provider }, { jobId: registryJob.id });
  return { project, saved, store, quote };
}

function buildRequest(
  project: TestProject,
  saved: ReturnType<typeof saveEditor>,
  quoteId: string | null = null,
): PreviewBuildRequest {
  const store = makeStore(project);
  const context = store.previewBuildContext({
    language: "en",
    scriptRevision: saved.scriptRevision,
    beats: saved.beats,
    quoteId,
  });
  return {
    root: project.root,
    quoteId: context.quoteId,
    language: "en",
    scriptRevision: saved.scriptRevision,
    beats: saved.beats,
    requestKeys: context.requestKeys,
    parts: context.parts,
    beatRows: context.beatRows,
  };
}

type FakeRunnerOptions = {
  /** The integrated LUFS of the first measurement. */
  measured?: string;
  /** The true peak in dBFS of every measurement. */
  truePeak?: string;
  /** The integrated LUFS of the second measurement. Defaults to the first plus the gain. */
  measuredAfterGain?: string;
  onMeasure?: (count: number) => void | Promise<void>;
  onGain?: () => void | Promise<void>;
  corruptDuration?: number;
  /** The measurement returns no summary at all. */
  noSummary?: boolean;
  /** The measurement omits the true peak line, so silence cannot be proven. */
  noPeak?: boolean;
  /**
   * The true peak of the verification measurement (after the gain).
   * "missing" omits the peak line there; the first measurement keeps its peak.
   */
  verifyPeak?: string | "missing";
  /** The gain step throws. */
  failOnGain?: boolean;
};

function fakeRunner(options: FakeRunnerOptions = {}): PreviewCommandRunner {
  let measurements = 0;
  let gainDb = 0;
  return async (file, args) => {
    if (args.some((arg) => arg.includes("ebur128"))) {
      measurements += 1;
      await options.onMeasure?.(measurements);
      if (options.noSummary === true) return { stdout: "", stderr: "" };
      const first = options.measured ?? "-20.0";
      const integrated =
        measurements === 1
          ? first
          : (options.measuredAfterGain ??
            (first === "-inf" ? "-inf" : String(Number(first) + gainDb)));
      const peak = first === "-inf" ? "-inf" : (options.truePeak ?? "-12.0");
      const verifyPeak =
        measurements === 1 || options.verifyPeak === undefined
          ? peak
          : options.verifyPeak === "missing"
            ? null
            : options.verifyPeak;
      const summary =
        options.noPeak === true || verifyPeak === null
          ? `Integrated loudness:\n I: ${integrated} LUFS\n`
          : `Integrated loudness:\n I: ${integrated} LUFS\n\nTrue peak:\n Peak: ${verifyPeak} dBFS\n`;
      return { stdout: "", stderr: summary };
    }
    if (args.some((arg) => arg.startsWith("volume="))) {
      if (measurements === 0) throw new Error("expected a loudness measurement before the gain");
      await options.onGain?.();
      if (options.failOnGain === true) throw new Error("the ffmpeg gain step failed");
      const volume = args.find((arg) => arg.startsWith("volume=")) ?? "volume=0dB";
      gainDb = Number(volume.slice("volume=".length).replace("dB", ""));
      const inputIndex = args.indexOf("-i");
      const input = inputIndex < 0 ? "" : (args[inputIndex + 1] ?? "");
      const output = args.at(-1) ?? "";
      const bytes = readFileSync(input);
      const extra =
        options.corruptDuration === undefined ? 0 : Math.round(options.corruptDuration * 44100) * 2;
      const grown = new Uint8Array(bytes.length + extra);
      grown.set(bytes);
      writeFileSync(output, grown);
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
}

function previewState(project: TestProject) {
  const db = raw(project);
  try {
    return {
      pointer: db.prepare("SELECT * FROM preview_sources").get() as
        | Record<string, unknown>
        | undefined,
      sources: db.prepare("SELECT * FROM sources WHERE origin = 'preview'").all() as Record<
        string,
        unknown
      >[],
      transcripts: db.prepare("SELECT * FROM transcripts").all() as Record<string, unknown>[],
      active: (db.prepare("SELECT active_source_id FROM project").get() as {
        active_source_id: string | null;
      }).active_source_id,
    };
  } finally {
    db.close();
  }
}

describe("preview join", () => {
  it("joins beats at exact 0.7 s sample offsets", () => {
    const parts = [part(0.5, 1000), part(0.25, 2000), part(0.5, 3000)];
    const joined = joinPreviewAudio(parts);
    const gapSamples = Math.round(0.7 * PREVIEW_SAMPLE_RATE);
    expect(joined.offsetsSamples).toEqual([
      0,
      22050 + gapSamples,
      22050 + gapSamples + 11025 + gapSamples,
    ]);
    const pcm = pcmOf(joined.data);
    expect(pcm.length).toBe((joined.offsetsSamples.at(-1) ?? 0) + 22050);
    for (const [index, offset] of joined.offsetsSamples.entries()) {
      expect(pcm[offset]).toBe([1000, 2000, 3000][index!]);
    }
    expect(pcm.slice(22050, 22050 + gapSamples).every((sample) => sample === 0)).toBe(true);
  });

  it("accepts one beat without a leading gap", () => {
    const joined = joinPreviewAudio([part(0.5, 1234)]);
    expect(joined.offsetsSamples).toEqual([0]);
    expect(pcmOf(joined.data).length).toBe(22050);
  });

  it("places a repeated asset twice at its own beat offsets", () => {
    const repeated = part(0.25, 4321);
    const joined = joinPreviewAudio([repeated, repeated]);
    const gapSamples = Math.round(PREVIEW_GAP_SECONDS * PREVIEW_SAMPLE_RATE);
    expect(joined.offsetsSamples).toEqual([0, 11025 + gapSamples]);
    expect(pcmOf(joined.data)[0]).toBe(4321);
    expect(pcmOf(joined.data)[joined.offsetsSamples[1]!]).toBe(4321);
  });

  it("shifts each part's word times onto its beat offset", () => {
    const words: SpeechWord[] = [{ text: "Hello", startSeconds: 0.1, endSeconds: 0.2 }];
    const parts = [part(0.5, 1, words), part(0.25, 2, words)];
    const joined = joinPreviewAudio(parts);
    const all = shiftedPreviewWords(
      parts.map((item, index) => ({
        words: item.words,
        startSeconds: joined.offsetsSamples[index]! / PREVIEW_SAMPLE_RATE,
      })),
    );
    expect(all).toHaveLength(2);
    expect(all[1]?.start).toBeCloseTo((joined.offsetsSamples[1] ?? 0) / 44100 + 0.1, 6);
    expect(all[1]?.end).toBeCloseTo((joined.offsetsSamples[1] ?? 0) / 44100 + 0.2, 6);
    expect(new Set(all.map((word) => word.id)).size).toBe(2);
  });

  it("refuses a part whose bytes are not 44.1 kHz mono PCM", () => {
    expect(() => joinPreviewAudio([{ ...part(0.5, 1), data: new Uint8Array(10) }])).toThrow(
      /44,100|44\.1|mono|WAV/i,
    );
  });
});

describe("preview loudness and identity", () => {
  it("builds an argv array for ebur128 and parses integrated loudness", () => {
    const args = buildMeasureLoudnessArgs("/project/audio.wav");
    expect(Array.isArray(args)).toBe(true);
    expect(args.join(" ")).toContain("ebur128=peak=true");
    expect(args).not.toContain("shell");
    expect(parseIntegratedLoudness("Integrated loudness:\n\tI: -18.7 LUFS\n")).toBeCloseTo(-18.7, 1);
    expect(parseIntegratedLoudness("Integrated loudness:\n\tI: -inf LUFS\n")).toBeNull();
  });

  it("uses one gain and no limiter or compressor", () => {
    const args = buildGainArgs("/project/in.wav", "/project/out.wav", 2.5);
    expect(args).toContain("volume=2.5dB");
    expect(args.join(" ")).not.toMatch(/loudnorm|alimiter|acompressor/);
    expect(args.at(-1)).toBe("/project/out.wav");
  });

  it("computes the gain from the measured integrated loudness", () => {
    expect(gainDbForTarget(-20)).toBeCloseTo(4, 6);
    expect(gainDbForTarget(-16)).toBeCloseTo(0, 6);
    expect(() => gainDbForTarget(Number.NaN)).toThrow(/finite/i);
  });

  it("caps the gain so the true peak stays under the ceiling", () => {
    expect(cappedGainDb(4, -12)).toBeCloseTo(4, 6);
    expect(cappedGainDb(4, -2)).toBeLessThan(4);
    expect(cappedGainDb(4, -2)).toBeCloseTo(-1.5 - -2, 6);
    expect(cappedGainDb(-3, 0)).toBeCloseTo(-3, 6);
  });

  it("reads one loudness summary with its integrated value and true peak", () => {
    const reading = parseLoudnessSummary(
      "Integrated loudness:\n I: -18.7 LUFS\n\nTrue peak:\n Peak: -3.2 dBFS\n",
    );
    expect(reading.kind).toBe("measured");
    expect(reading.integratedLufs).toBeCloseTo(-18.7, 1);
    expect(reading.truePeakDbtp).toBeCloseTo(-3.2, 1);
  });

  it("proves digital silence with a silent peak, not with the loudness floor", () => {
    const silent = parseLoudnessSummary(
      "Integrated loudness:\n I: -inf LUFS\n\nTrue peak:\n Peak: -inf dBFS\n",
    );
    expect(silent.kind).toBe("silent");
    expect(silent.integratedLufs).toBeNull();
  });

  it("reads a short audible tone as too short to gate, never as silence", () => {
    const short = parseLoudnessSummary(
      "Integrated loudness:\n I: -70.0 LUFS\n\nTrue peak:\n Peak: -18.1 dBFS\n",
    );
    expect(short.kind).toBe("short");
    expect(short.integratedLufs).toBeNull();
    expect(short.truePeakDbtp).toBeCloseTo(-18.1, 1);
  });

  it("refuses silence without a peak proof", () => {
    expect(parseLoudnessSummary("Integrated loudness:\n I: -inf LUFS\n").kind).toBe("unmeasured");
    expect(parseLoudnessSummary("Integrated loudness:\n I: -80.0 LUFS\n").kind).toBe(
      "unmeasured",
    );
    const floorSilent = parseLoudnessSummary(
      "Integrated loudness:\n I: -80.0 LUFS\n\nTrue peak:\n Peak: -inf dBFS\n",
    );
    expect(floorSilent.kind).toBe("silent");
  });

  it("keeps a finite measurement when the peak line is missing", () => {
    const reading = parseLoudnessSummary("Integrated loudness:\n I: -20.0 LUFS\n");
    expect(reading.kind).toBe("measured");
    expect(reading.truePeakDbtp).toBeNull();
  });

  it("computes a peak-based gain for a signal that is too short to gate", () => {
    expect(peakGainDb(-18.1)).toBeCloseTo(16.6, 6);
    expect(() => peakGainDb(null)).toThrow(/too short/i);
    expect(() => peakGainDb(Number.NaN)).toThrow(/too short/i);
  });

  it("reads a missing summary as a measurement failure", () => {
    expect(parseLoudnessSummary("no summary here").kind).toBe("unmeasured");
  });

  it("rejects a normalization that changes duration above 1 ms", () => {
    expect(() => checkNormalizedDuration(1, 1.0005)).not.toThrow();
    try {
      checkNormalizedDuration(1, 1.01);
      throw new Error("expected a duration refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewJobError);
      expect((error as PreviewJobError).message.split(". ").filter(Boolean)).toHaveLength(1);
    }
  });

  it("hashes every identity input", () => {
    const base = {
      scriptRevision: "rev",
      settingsHash: "settings",
      orderedKeysHash: "ordered",
      beatKeysHash: "beats",
      bytesHash: "bytes",
      timingHash: "timing",
    };
    const identity = previewIdentity(base);
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
    for (const key of Object.keys(base) as (keyof typeof base)[]) {
      expect(previewIdentity({ ...base, [key]: `${base[key]}-changed` })).not.toBe(identity);
    }
  });

  it("changes the timing hash when a word moves", () => {
    const words: SourceWord[] = [{ id: "w0", text: "Hi", start: 0, end: 0.2 }];
    expect(previewTimingHash(words)).not.toBe(
      previewTimingHash([{ ...words[0]!, start: 0.1 }]),
    );
  });
});

describe("preview job", () => {
  it("publishes a preview source, transcript and pointer from ready parts", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const store = makeStore(project);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
      clock: () => NOW,
    });
    await outcome.run;
    const job = registry.get(outcome.jobId);
    expect(job?.status).toBe("done");
    expect(job?.result).toMatchObject({
      sourceId: expect.any(String),
      sequenceId: expect.any(String),
      transcriptVersion: 1,
    });
    const state = previewState(project);
    expect(state.pointer?.source_id).toBe((job?.result as { sourceId: string }).sourceId);
    expect(state.sources).toHaveLength(1);
    expect(state.sources[0]?.origin).toBe("preview");
    expect(state.sources[0]?.has_video).toBe(0);
    expect(state.sources[0]?.has_audio).toBe(1);
    expect(state.active).toBeNull();
    const transcript = state.transcripts[0];
    expect(transcript?.engine).toBe("fake-t2a");
    expect(transcript?.language).toBe("en");
    const words = JSON.parse(String(transcript?.words_json)) as SourceWord[];
    expect(words[0]?.text).toBe("Hello");
    expect(state.pointer?.snapshot_json).toBe(saved.snapshotJson);
    expect(state.pointer?.script_revision).toBe(saved.scriptRevision);
    expect(state.pointer?.settings_hash).toBe(saved.settingsHash);
    expect(state.pointer?.bytes_hash).toBe(state.sources[0]?.media_hash);
  });

  it("refuses to activate a published preview source", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await outcome.run;
    const sourceId = (registry.get(outcome.jobId)?.result as { sourceId: string }).sourceId;
    const db = project.open();
    try {
      const source = db.source(sourceId);
      if (source === null) throw new Error("no preview source");
      expect(() =>
        db.addSource(
          {
            contentHash: source.contentHash,
            path: source.path,
            mode: source.mode,
            sizeBytes: source.sizeBytes,
            mtimeMs: source.mtimeMs,
            durationSeconds: source.durationSeconds,
            hasVideo: source.hasVideo,
            hasAudio: source.hasAudio,
          },
          () => NOW,
          { activate: true },
        ),
      ).toThrow(/preview/i);
    } finally {
      db.close();
    }
  });

  it("reads and normalizes ready bytes, then stores -16 LUFS gain", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const requests: string[][] = [];
    const runner = fakeRunner({ measured: "-20.0" });
    const recording: PreviewCommandRunner = async (file, args) => {
      requests.push([...args]);
      return runner(file, args);
    };
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    await (
      await startPreviewBuild({
        registry,
        root: project.root,
        store: makeStore(project),
        providerId: "fake",
        request: buildRequest(project, saved),
        runner: recording,
      })
    ).run;
    expect(requests.some((args) => args.includes("volume=4dB"))).toBe(true);
  });

  it("fails the job when normalization changes duration above 1 ms", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ corruptDuration: 0.1 }),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/duration/i);
    expect(previewState(project).pointer).toBeUndefined();
    expect(previewState(project).sources).toHaveLength(0);
  });

  it("discards publication and deletes no file when the script changes mid-job", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    let changed = false;
    const runner = fakeRunner({
      onMeasure: () => {
        if (changed) return;
        changed = true;
        saveEditor(project, ["Goodbye world."]);
      },
    });
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner,
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/stale-preview-script/);
    expect(previewState(project).pointer).toBeUndefined();
    const state = previewState(project);
    expect(state.sources).toHaveLength(0);
    const assetDir = path.join(project.root, "assets", "preview");
    expect(existsSync(assetDir) && readdirSync(assetDir).length > 0).toBe(true);
  });

  it("keeps the old pointer when the project voice changes mid-job", async () => {
    const { project, saved, store } = await readyProject(["Hello world."]);
    const first = await startPreviewBuild({
      registry: await JobRegistry.open(createMemoryJobStore(), () => NOW),
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await first.run;
    const before = previewState(project);
    const assetFile = path.join(project.root, String(before.sources[0]?.path));

    const runner = fakeRunner({
      onMeasure: () => {
        const db = project.open();
        try {
          db.setVoiceId("voice-2");
        } finally {
          db.close();
        }
      },
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const second = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner,
    });
    await second.run;
    expect(registry.get(second.jobId)?.status).toBe("failed");
    expect(registry.get(second.jobId)?.error).toMatch(/stale-preview-script/);
    const after = previewState(project);
    expect(after.pointer).toEqual(before.pointer);
    expect(after.sources).toHaveLength(1);
    expect(existsSync(assetFile)).toBe(true);
  });

  it("keeps the old pointer when a newer pointer appears mid-job", async () => {
    const { project, saved, store } = await readyProject(["Hello world."]);
    const first = await startPreviewBuild({
      registry: await JobRegistry.open(createMemoryJobStore(), () => NOW),
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await first.run;
    const before = previewState(project);

    const runner = fakeRunner({
      onMeasure: () => {
        const db = project.open();
        try {
          const pointer = db.previewPointer();
          if (pointer === null) throw new Error("no pointer");
          db.setPreviewPointer(
            {
              sourceId: pointer.sourceId,
              sequenceId: pointer.sequenceId,
              transcriptVersion: pointer.transcriptVersion,
              scriptRevision: pointer.scriptRevision,
              settingsHash: pointer.settingsHash,
              orderedKeysHash: pointer.orderedKeysHash,
              beatKeysHash: pointer.beatKeysHash,
              bytesHash: pointer.bytesHash,
              timingHash: pointer.timingHash,
              previewIdentity: pointer.previewIdentity,
              snapshotJson: pointer.snapshotJson,
            },
            () => new Date("2031-01-01T00:00:00.000Z"),
          );
        } finally {
          db.close();
        }
      },
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const second = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner,
    });
    await second.run;
    expect(registry.get(second.jobId)?.status).toBe("failed");
    expect(registry.get(second.jobId)?.error).toMatch(/stale-preview-script/);
    expect(previewState(project).pointer?.source_id).toBe(before.pointer?.source_id);
    expect(previewState(project).sources).toHaveLength(1);
  });

  it("creates a new source when the script changes but the bytes stay equal", async () => {
    const first = await readyProject(["Hello world."]);
    const second = await readyProject(["Goodbye world."]);
    expect(first.saved.scriptRevision).not.toBe(second.saved.scriptRevision);
    const ids: string[] = [];
    const hashes: string[] = [];
    for (const fixture of [first, second]) {
      const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
      const outcome = await startPreviewBuild({
        registry,
        root: fixture.project.root,
        store: makeStore(fixture.project),
        providerId: "fake",
        request: buildRequest(fixture.project, fixture.saved),
        runner: fakeRunner(),
      });
      await outcome.run;
      ids.push((registry.get(outcome.jobId)?.result as { sourceId: string }).sourceId);
      hashes.push(String(previewState(fixture.project).sources[0]?.media_hash));
    }
    expect(ids[0]).not.toBe(ids[1]);
    expect(hashes[0]).toBe(hashes[1]);
  });

  it("creates a new source when rebuilt with different bytes", async () => {
    const first = await readyProject(["Hello world."], { durationSeconds: 0.25 });
    const second = await readyProject(["Hello world."], { durationSeconds: 0.5 });
    const identities: string[] = [];
    for (const fixture of [first, second]) {
      const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
      const outcome = await startPreviewBuild({
        registry,
        root: fixture.project.root,
        store: makeStore(fixture.project),
        providerId: "fake",
        request: buildRequest(fixture.project, fixture.saved),
        runner: fakeRunner(),
      });
      await outcome.run;
      identities.push(String(previewState(fixture.project).pointer?.preview_identity));
    }
    expect(identities[0]).not.toBe(identities[1]);
  });

  it("refuses a missing beat without publishing a partial source", async () => {
    const { project, saved, store } = await readyProject(["Hello world.", "Second beat."]);
    const request = buildRequest(project, saved);
    const key = request.requestKeys[0]!;
    const assetId = (store.jobResult([key]).assets[0] as { assetId: string }).assetId;
    const file = path.join(project.root, "assets", "speech", `${assetId}.wav`);
    const bytes = readFileSync(file);
    bytes[100] = bytes[100] === 0 ? 1 : 0;
    writeFileSync(file, bytes);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request,
      runner: fakeRunner(),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/speech-not-ready/);
    expect(previewState(project).pointer).toBeUndefined();
    expect(previewState(project).sources).toHaveLength(0);
  });

  it("reuses the ready assets and source after an interrupted build", async () => {
    const { project, saved, store } = await readyProject(["Hello world."]);
    const request = buildRequest(project, saved);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const first = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request,
      runner: fakeRunner({ onMeasure: () => void registry.cancel(first.jobId) }),
    });
    await first.run;
    expect(previewState(project).pointer).toBeUndefined();

    const second = await startPreviewBuild({
      registry: await JobRegistry.open(createMemoryJobStore(), () => NOW),
      root: project.root,
      store,
      providerId: "fake",
      request,
      runner: fakeRunner(),
    });
    await second.run;
    const firstSource = previewState(project).sources[0]?.id ?? "";
    expect(firstSource).toBeTruthy();

    const third = await startPreviewBuild({
      registry: await JobRegistry.open(createMemoryJobStore(), () => NOW),
      root: project.root,
      store,
      providerId: "fake",
      request,
      runner: fakeRunner(),
    });
    await third.run;
    const state = previewState(project);
    expect(state.sources).toHaveLength(1);
    expect(state.transcripts).toHaveLength(1);
    expect(String(state.pointer?.source_id)).toBe(firstSource);
  });

  it("replaces the pointer atomically when a newer preview is published", async () => {
    const { project, saved, store } = await readyProject(["Hello world."]);
    const ids: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
      const outcome = await startPreviewBuild({
        registry,
        root: project.root,
        store,
        providerId: "fake",
        request: buildRequest(project, saved),
        runner: fakeRunner(),
      });
      await outcome.run;
      ids.push((registry.get(outcome.jobId)?.result as { sourceId: string }).sourceId);
    }
    expect(ids[0]).toBe(ids[1]);
    expect(raw(project).prepare("SELECT COUNT(*) AS n FROM preview_sources").get()).toEqual({
      n: 1,
    });
  });

  it("builds a 30-beat script with repeated beats", async () => {
    const texts = Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? "Hello world." : "Bye world."));
    const { project, saved } = await readyProject(texts);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");
    expect(previewState(project).sources).toHaveLength(1);
  });

  it("names the engine id for the real provider", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    const { project, saved } = await readyProject(["Hello world."]);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "minimax",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");
    expect(String(previewState(project).transcripts[0]?.engine)).toBe("minimax-t2a-v2");
  });

  it("never synthesizes during preview build", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const spy = vi.fn(async () => {
      throw new Error("no provider call");
    });
    const store = makeStore(project, {
      id: "fake",
      estimateCost: () => 0,
      synthesize: spy,
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const context = store.previewBuildContext({
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request: {
        root: project.root,
        quoteId: null,
        language: "en",
        scriptRevision: saved.scriptRevision,
        beats: saved.beats,
        requestKeys: context.requestKeys,
        parts: context.parts,
        beatRows: context.beatRows,
      },
      runner: fakeRunner(),
    });
    await outcome.run;
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects a preview build with a changed quote revision before starting the job", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello world."]);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const provider = {
      id: "minimax" as const,
      estimateCost: () => 0,
      synthesize: async () => {
        throw new Error("no provider call");
      },
    };
    const store = createSpeechStore({
      root: project.root,
      provider,
      model: MODEL,
      env: { SPEECH_LIVE: "1" },
      now: () => NOW,
    });
    setSpeechProviderForTests(provider);
    const response = fakeResponse();
    await quoteHandler(
      fakeRequest({ root: project.root, language: "en" }),
      response,
    );
    expect(response.status).toBe(200);
    const quoteId = (response.body as { quoteId: string }).quoteId;
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0002,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    expect(() =>
      store.previewBuildContext({
        language: "en",
        scriptRevision: saved.scriptRevision,
        beats: saved.beats,
        quoteId,
      }),
    ).toThrow(/pricing/i);
  });

  it("publishes a cached preview without an owner pricing row", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "minimax",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");
    expect(previewState(project).pointer).toBeDefined();
  });

  it("uses the model of its own quote and not the model of the latest quote", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello world."]);
    const storeA = makeStore(project, createFakeSpeechProvider(), "model-a");
    const quoteA = storeA.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const speechJob = await registry.create("speech");
    const confirmed = storeA.confirm({
      quoteId: quoteA.quoteId!,
      confirmationId: "c1",
      jobId: speechJob.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    await runSpeechJob(
      { registry, store: storeA, provider: createFakeSpeechProvider() },
      { jobId: speechJob.id },
    );
    const storeB = makeStore(
      project,
      createFakeSpeechProvider(),
      "model-b",
      () => new Date("2026-12-01T10:05:00.000Z"),
    );
    storeB.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    setSpeechPricing(project.root, {
      model: "model-a",
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    const context = storeA.previewBuildContext({
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
      quoteId: quoteA.quoteId!,
    });
    const build = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry: build,
      root: project.root,
      store: storeA,
      providerId: "minimax",
      request: {
        root: project.root,
        quoteId: context.quoteId,
        language: "en",
        scriptRevision: saved.scriptRevision,
        beats: saved.beats,
        requestKeys: context.requestKeys,
        parts: context.parts,
        beatRows: context.beatRows,
      },
      runner: fakeRunner(),
    });
    await outcome.run;
    expect(build.get(outcome.jobId)?.status).toBe("done");
    expect((build.get(outcome.jobId)?.result as { model: string }).model).toBe("model-a");
  });

  it("fails the job when the loudness cannot be measured", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ noSummary: true }),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/loudness-unmeasured/);
    expect(previewState(project).pointer).toBeUndefined();
  });

  it("fails the job when the normalized loudness misses the target", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ measured: "-20.0", measuredAfterGain: "-20.0" }),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/loudness-off-target/);
    expect(previewState(project).pointer).toBeUndefined();
  });

  it("publishes digital silence with no gain", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const requests: string[][] = [];
    const runner = fakeRunner({ measured: "-inf" });
    const recording: PreviewCommandRunner = async (file, args) => {
      requests.push([...args]);
      return runner(file, args);
    };
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: recording,
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");
    expect(requests.some((args) => args.includes("volume=0dB"))).toBe(true);
    const result = registry.get(outcome.jobId)?.result as {
      loudnessLufs: number | null;
      loudnessCapped: boolean;
    };
    expect(result.loudnessLufs).toBeNull();
    expect(result.loudnessCapped).toBe(false);
  });

  it("applies a peak-based gain when the signal is too short to gate", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const requests: string[][] = [];
    const runner = fakeRunner({ measured: "-70.0", truePeak: "-18.1", measuredAfterGain: "-70.0" });
    const recording: PreviewCommandRunner = async (file, args) => {
      requests.push([...args]);
      return runner(file, args);
    };
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: recording,
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");
    const volumes = requests
      .flat()
      .filter((arg) => arg.startsWith("volume="))
      .map((arg) => Number(arg.slice("volume=".length, -"dB".length)));
    expect(volumes).toHaveLength(1);
    expect(volumes[0]!).toBeCloseTo(16.6, 1);
    const result = registry.get(outcome.jobId)?.result as {
      loudnessLufs: number | null;
      loudnessCapped: boolean;
      loudnessKind: string;
    };
    expect(result.loudnessKind).toBe("short");
    expect(result.loudnessCapped).toBe(true);
    expect(result.loudnessLufs).toBeNull();
  });

  it("fails a final measurement that carries no peak proof", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ measured: "-20.0", truePeak: "-12.0", verifyPeak: "missing" }),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/loudness-unmeasured/);
    expect(previewState(project).pointer).toBeUndefined();
  });

  it("fails a final peak above the ceiling", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ measured: "-20.0", truePeak: "-12.0", verifyPeak: "0.5" }),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/peak-clip/);
    expect(previewState(project).pointer).toBeUndefined();
  });

  it("fails a floor reading that carries no peak proof", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ measured: "-70.0", noPeak: true }),
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("failed");
    expect(registry.get(outcome.jobId)?.error).toMatch(/loudness-unmeasured/);
    expect(previewState(project).pointer).toBeUndefined();
  });

  it("caps the gain at the peak ceiling and publishes the reached loudness", async () => {
    const { project, saved } = await readyProject(["Hello world."]);
    const requests: string[][] = [];
    const runner = fakeRunner({ measured: "-20.0", truePeak: "-2.0" });
    const recording: PreviewCommandRunner = async (file, args) => {
      requests.push([...args]);
      return runner(file, args);
    };
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store: makeStore(project),
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: recording,
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");
    expect(requests.some((args) => args.includes("volume=0.5dB"))).toBe(true);
    const result = registry.get(outcome.jobId)?.result as {
      loudnessLufs: number | null;
      loudnessCapped: boolean;
    };
    expect(result.loudnessCapped).toBe(true);
    expect(result.loudnessLufs).toBeCloseTo(-19.5, 1);
  });

  it("removes its own temp files after a runner failure", async () => {
    const { project, saved, store } = await readyProject(["Hello world."]);
    const first = await startPreviewBuild({
      registry: await JobRegistry.open(createMemoryJobStore(), () => NOW),
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await first.run;
    const published = path.join(
      project.root,
      String(previewState(project).sources[0]?.path),
    );
    expect(existsSync(published)).toBe(true);

    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const second = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner({ failOnGain: true }),
    });
    await second.run;
    expect(registry.get(second.jobId)?.status).toBe("failed");
    const names = readdirSync(path.join(project.root, "assets", "preview"));
    const temps = names.filter(
      (name) =>
        name.includes(".joined.wav") ||
        name.includes(".normalized.wav") ||
        name.endsWith(".part"),
    );
    expect(temps).toEqual([]);
    expect(existsSync(published)).toBe(true);
  });

  it("refuses to publish over a preview published while the job ran", async () => {
    const { project, saved, store } = await readyProject(["Hello world."]);
    const registryA = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const registryB = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const runnerA = fakeRunner({
      onMeasure: async () => {
        const second = await startPreviewBuild({
          registry: registryB,
          root: project.root,
          store,
          providerId: "fake",
          request: buildRequest(project, saved),
          runner: fakeRunner(),
        });
        await second.run;
        expect(registryB.get(second.jobId)?.status).toBe("done");
      },
    });
    const first = await startPreviewBuild({
      registry: registryA,
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: runnerA,
    });
    await first.run;
    expect(registryA.get(first.jobId)?.status).toBe("failed");
    expect(registryA.get(first.jobId)?.error).toMatch(/stale-preview-script/);

    const registryC = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const third = await startPreviewBuild({
      registry: registryC,
      root: project.root,
      store,
      providerId: "fake",
      request: buildRequest(project, saved),
      runner: fakeRunner(),
    });
    await third.run;
    expect(registryC.get(third.jobId)?.status).toBe("done");
    const state = previewState(project);
    expect(state.sources).toHaveLength(1);
    expect(state.pointer?.source_id).toBe(state.sources[0]?.id);
  });
});

function fakeRequest(body: unknown) {
  return { method: "POST", url: "/api/preview/quote", headers: { host: "127.0.0.1" }, body } as never;
}

function fakeResponse(): ServerResponse & { status: number; body: unknown } {
  let status = 200;
  let text = "";
  return {
    get statusCode() {
      return status;
    },
    set statusCode(value: number) {
      status = value;
    },
    setHeader() {
      return undefined;
    },
    end(value?: string) {
      text = value ?? "";
    },
    get status() {
      return status;
    },
    get body(): unknown {
      return text === "" ? null : JSON.parse(text);
    },
  } as unknown as ServerResponse & { status: number; body: unknown };
}
