import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { VOICE_CONSENT_SENTENCE } from "@verbal/core/project-db";
import { createFakeSpeechProvider } from "@verbal/ai";
import { runCommand } from "@verbal/media";
import { parseLoudnessSummary } from "./preview-job";
import {
  HEAR_SAMPLE_RATE,
  buildLoudnessArgs,
  runHearJob,
  type HearJobRequest,
} from "./hear-job";
import { createSpeechStore } from "./speech-store";
import { runSpeechJob } from "./speech-job";
import { makeTestProject, type TestProject } from "./test-project";
import { openSpeechDatabase } from "./speech-db";
import { createSequenceApi } from "./sequence-api";
import { setJobRegistry } from "./registry";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { SourceWord } from "@verbal/sequence";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");
const MODEL = "speech-2.8-hd";
const NOW = () => new Date("2026-11-30T10:00:00.000Z");
const projects: TestProject[] = [];

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
});

afterEach(() => {
  vi.unstubAllEnvs();
  setJobRegistry(undefined);
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeWavHeader(bytes: Uint8Array, frames: number, channels: number, rate: number): void {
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
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, frames * channels * 2, true);
}

/** 48 kHz stereo source take: a sine with digital silence inside each gap. */
function sourceWav(seconds: number, level: number, gaps: { start: number; end: number }[]): Uint8Array {
  const frames = Math.round(seconds * HEAR_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 4);
  writeWavHeader(bytes, frames, 2, HEAR_SAMPLE_RATE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < frames; index += 1) {
    const at = index / HEAR_SAMPLE_RATE;
    const silent = gaps.some((gap) => at >= gap.start && at < gap.end);
    const sample = silent
      ? 0
      : Math.round(level * 32767 * Math.sin((2 * Math.PI * 440 * index) / HEAR_SAMPLE_RATE));
    view.setInt16(44 + index * 4, sample, true);
    view.setInt16(44 + index * 4 + 2, sample, true);
  }
  return bytes;
}

/** 44.1 kHz mono provider clip. */
function providerWav(seconds: number, level: number): Uint8Array {
  const rate = 44100;
  const frames = Math.round(seconds * rate);
  const bytes = new Uint8Array(44 + frames * 2);
  writeWavHeader(bytes, frames, 1, rate);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(
      44 + index * 2,
      Math.round(level * 32767 * Math.sin((2 * Math.PI * 440 * index) / rate)),
      true,
    );
  }
  return bytes;
}

/** Decoded 48 kHz stereo samples, interleaved. Parses chunks: ffmpeg outputs carry a LIST INFO chunk before the audio. */
function decodeStereo48(data: Uint8Array): Int16Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const ascii = (offset: number): string =>
    String.fromCharCode(
      data[offset] ?? 0,
      data[offset + 1] ?? 0,
      data[offset + 2] ?? 0,
      data[offset + 3] ?? 0,
    );
  let offset = 12;
  let start = -1;
  let frames = 0;
  while (offset + 8 <= data.length) {
    const id = ascii(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "data") {
      start = offset + 8;
      frames = Math.floor(size / 4);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (start < 0) throw new Error("no data chunk");
  const samples = new Int16Array(frames * 2);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(start + index * 2, true);
  }
  return samples;
}

/** RMS of one stereo channel over whole frames. */
function channelRms(samples: Int16Array, channel: 0 | 1, fromFrame: number, toFrame: number): number {
  let sum = 0;
  for (let frame = fromFrame; frame < toFrame; frame += 1) {
    const sample = (samples[frame * 2 + channel] ?? 0) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / Math.max(1, toFrame - fromFrame));
}

type HearFixture = {
  project: TestProject;
  clipId: string;
};

function hearingProject(
  sourceSeconds: number,
  words: SourceWord[],
  sourceBytes: Uint8Array,
): HearFixture {
  const project = makeTestProject({
    media: {
      fileName: "take.wav",
      bytes: Buffer.from(sourceBytes),
      durationSeconds: sourceSeconds,
      hasVideo: false,
      hasAudio: true,
    },
    words,
  });
  projects.push(project);
  const db = project.open();
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW);
  } finally {
    db.close();
  }
  const view = project.open();
  const clipId = view.view().items[0]!.id;
  view.close();
  return { project, clipId };
}

async function readyHear(
  project: TestProject,
  text: string,
  target: { itemId: string; inSeconds: number; outSeconds: number },
  clipSeconds: number,
  clipLevel: number,
): Promise<{ request: HearJobRequest; providerAssetId: string; registry: JobRegistry }> {
  const provider = createFakeSpeechProvider({
    durationSeconds: clipSeconds,
    data: providerWav(clipSeconds, clipLevel),
  });
  const store = createSpeechStore({
    root: project.root,
    provider,
    model: MODEL,
    env: { SPEECH_LIVE: "0" },
    now: NOW,
  });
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
    confirmationId: `confirm-${clipSeconds}`,
    jobId: speechJob.id,
  });
  if (confirmed.status !== "job") throw new Error("expected a speech job");
  await runSpeechJob({ registry, store, provider }, { jobId: speechJob.id });
  const part = store.readyPartsForBuild([quote.parts[0]!.requestKey])[0]!;
  const preparation = store.prepareHear({
    language: "en",
    text,
    sequenceId: view.sequenceId!,
    expectedRevision: view.revision,
    transcriptVersion: view.transcriptVersion!,
    targets: [target],
  });
  return {
    request: {
      ...preparation,
      root: project.root,
      heardId: `heard-${clipSeconds}-${target.inSeconds}`,
      providerAssetId: part.assetId,
    },
    providerAssetId: part.assetId,
    registry,
  };
}

async function hearOnce(
  project: TestProject,
  request: HearJobRequest,
  registry: JobRegistry,
): Promise<void> {
  const store = createSpeechStore({
    root: project.root,
    provider: createFakeSpeechProvider(),
    model: MODEL,
    env: { SPEECH_LIVE: "0" },
    now: NOW,
  });
  const job = await registry.create("speech");
  await runHearJob(
    { registry, root: project.root, store, providerId: "fake", runner: runCommand },
    { jobId: job.id, request: { ...request, heardId: job.id } },
  );
  const record = registry.get(job.id);
  if (record?.status !== "done") {
    throw new Error(`hear failed: status=${record?.status} error=${record?.error}`);
  }
}

function hearRows(project: TestProject): Record<string, unknown>[] {
  const db = openSpeechDatabase(project.root);
  try {
    return db.prepare("SELECT * FROM hear_records").all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function hearRow(project: TestProject): Record<string, unknown> {
  const rows = hearRows(project);
  if (rows.length !== 1) throw new Error(`expected one hear row, saw ${rows.length}`);
  return rows[0]!;
}

describe.skipIf(!ffmpegAvailable)("hear job integration", () => {
  it("renders a peak-guarded matched clip with fades inside the clip", async () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 3.5, end: 3.9 },
      { id: "w1", text: "two", start: 4.1, end: 4.4 },
    ];
    const { project, clipId } = hearingProject(12, words, sourceWav(12, 0.9, [{ start: 0.5, end: 1 }]));
    const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
    const { request, registry, providerAssetId } = await readyHear(project, "fixed words", target, 1.2, 0.9);
    await hearOnce(project, request, registry);

    const row = hearRow(project);
    expect(row["provider_asset_id"]).toBe(providerAssetId);
    expect(Number(row["duration_seconds"])).toBeCloseTo(1.2, 3);
    expect(Number(row["cover_source_seconds"])).toBe(4);
    expect(row["targets_json"]).toBe(canonicalJson([target]));
    expect(JSON.parse(String(row["words_json"]))).toEqual([
      { id: "heard:w1", text: "fixed words", start: 0, end: 1.2 },
    ]);
    const relative = `assets/speech/${row["asset_id"]}.wav`;
    const file = project.root + "/" + relative;
    const { readFileSync } = await import("node:fs");
    const bytes = readFileSync(file);
    expect(sha256(bytes)).toBe(row["asset_id"]);
    const samples = decodeStereo48(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const frames = samples.length / 2;
    expect(frames / HEAR_SAMPLE_RATE).toBeCloseTo(1.2, 3);
    expect(samples[samples.length - 2]).toBe(0);
    expect(samples[samples.length - 1]).toBe(0);
    const fadeHead = channelRms(samples, 0, 0, 50);
    const fadeSettled = channelRms(samples, 0, 1000, 1100);
    expect(fadeHead).toBeLessThan(fadeSettled * 0.3);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeLessThanOrEqual(32767);
    expect(peak / 32768).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 0.01);
    expect(peak).toBeGreaterThan(10000);
    const summary = parseLoudnessSummary(
      (await runCommand("ffmpeg", buildLoudnessArgs(file))).stderr,
    );
    expect(summary.truePeakDbtp).not.toBeNull();
    expect(summary.truePeakDbtp!).toBeLessThanOrEqual(-1 + 0.15);
    const db = project.open();
    try {
      expect(db.view().revision).toBe(0);
    } finally {
      db.close();
    }
  }, 120000);

  it("renders digital silence for a silent source", async () => {
    const words: SourceWord[] = [{ id: "w0", text: "one", start: 4.1, end: 4.4 }];
    const { project, clipId } = hearingProject(12, words, sourceWav(12, 0, []));
    const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
    const { request, registry } = await readyHear(project, "fixed", target, 0.5, 0);
    await hearOnce(project, request, registry);
    const row = hearRow(project);
    expect(Number(row["duration_seconds"])).toBeCloseTo(0.5, 3);
    const { readFileSync } = await import("node:fs");
    const bytes = readFileSync(`${project.root}/assets/speech/${row["asset_id"]}.wav`);
    const samples = decodeStereo48(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    expect(samples.every((sample) => sample === 0)).toBe(true);
  }, 120000);

  it("hears a target at the source start with only a forward search", async () => {
    const words: SourceWord[] = [{ id: "w0", text: "one", start: 0.1, end: 0.4 }];
    const { project, clipId } = hearingProject(6, words, sourceWav(6, 0.3, [{ start: 1, end: 1.5 }]));
    const target = { itemId: clipId, inSeconds: 0, outSeconds: 1 };
    const { request, registry } = await readyHear(project, "fixed", target, 0.5, 0.3);
    await hearOnce(project, request, registry);
    expect(Number(hearRow(project)["cover_source_seconds"])).toBe(0);
  }, 120000);

  it("renders a 60 ms clip with half fades and a 30 ms clip without fades", async () => {
    const words: SourceWord[] = [{ id: "w0", text: "one", start: 1, end: 1.05 }];
    const { project, clipId } = hearingProject(4, words, sourceWav(4, 0.3, [{ start: 2, end: 2.5 }]));
    for (const [clipSeconds, faded, text] of [[0.06, true, "go sixty"], [0.03, false, "go thirty"]] as const) {
      const target = { itemId: clipId, inSeconds: 1, outSeconds: 1 + clipSeconds };
      const { request, registry } = await readyHear(project, text, target, clipSeconds, 0.3);
      await hearOnce(project, request, registry);
      const rows = hearRows(project);
      const row = rows.find((candidate) => candidate["targets_json"] === canonicalJson([target]));
      if (row === undefined) throw new Error("no hear row for the clip");
      expect(Number(row["duration_seconds"])).toBeCloseTo(clipSeconds, 3);
      const { readFileSync } = await import("node:fs");
      const bytes = readFileSync(`${project.root}/assets/speech/${row["asset_id"]}.wav`);
      const samples = decodeStereo48(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      expect(samples.length / 2 / HEAR_SAMPLE_RATE).toBeCloseTo(clipSeconds, 3);
      const head = channelRms(samples, 0, 0, 50);
      const settledFrames = Math.round(clipSeconds * HEAR_SAMPLE_RATE);
      const settled = channelRms(samples, 0, settledFrames - 150, settledFrames - 50);
      expect(head < settled * 0.3).toBe(faded);
      expect(samples[samples.length - 2] === 0 && samples[samples.length - 1] === 0).toBe(faded);
    }
  }, 180000);

  it("renders without a bed when the source has no room tone", async () => {
    const words: SourceWord[] = [{ id: "w0", text: "one", start: 4.1, end: 4.4 }];
    const { project, clipId } = hearingProject(12, words, sourceWav(12, 0.5, []));
    const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
    const { request, registry } = await readyHear(project, "fixed", target, 0.5, 0.3);
    await hearOnce(project, request, registry);
    expect(Number(hearRow(project)["duration_seconds"])).toBeCloseTo(0.5, 3);
  }, 120000);

  it("hears one passage across two adjacent clips", async () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 3.6, end: 3.9 },
      { id: "w1", text: "two", start: 4.1, end: 4.4 },
    ];
    const { project, clipId } = hearingProject(12, words, sourceWav(12, 0.5, [{ start: 0.5, end: 1 }]));
    const db = project.open();
    const cut = db.applyOperation(
      {
        opId: "11111111-2222-4333-8444-555555555555",
        sequenceId: db.view().sequenceId!,
        expectedRevision: 0,
        op: { kind: "cut", targets: [{ itemId: clipId, inSeconds: 4, outSeconds: 5 }] },
      },
      "cut",
    );
    if (cut.status !== 200) throw new Error("cut refused");
    const first = cut.view.items[0]!;
    const second = cut.view.items[2]!;
    if (first.kind !== "clip" || second.kind !== "clip") throw new Error("no adjacent clips");
    const targets = [
      { itemId: first.id, inSeconds: 3.5, outSeconds: 4 },
      { itemId: second.id, inSeconds: 5, outSeconds: 5.5 },
    ];
    db.close();
    const ready = await readyHearTargets(project, "fixed words", targets, 1.2, 0.5);
    await hearOnce(project, ready.request, ready.registry);
    expect(Number(hearRow(project)["cover_source_seconds"])).toBe(3.5);
  }, 120000);

  it("inserts the heard clip: facts equal the row and forged values are ignored", async () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 3.5, end: 3.9 },
      { id: "w1", text: "two", start: 4.1, end: 4.4 },
    ];
    const { project, clipId } = hearingProject(12, words, sourceWav(12, 0.5, [{ start: 0.5, end: 1 }]));
    const target = { itemId: clipId, inSeconds: 4, outSeconds: 5 };
    const { request, registry } = await readyHear(project, "fixed words", target, 1.2, 0.5);
    await hearOnce(project, request, registry);
    const api = createSequenceApi();
    try {
      setJobRegistry(registry);
      const row = hearRow(project);
      // The client sends the matched asset the Hear job returned (spec D9).
      const heardResult = registry.get(String(row["heard_id"]))?.result as { assetId: string };
      expect(heardResult.assetId).toBe(row["asset_id"]);
      const opId = "22222222-3333-4444-8555-666666666666";
      const response = await api.post({
        root: project.root,
        opId,
        sequenceId: request.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "punchIn",
          targets: [target],
          assetId: heardResult.assetId,
          heardId: row["heard_id"],
          transcriptVersion: 1,
          heardSettingsHash: row["settings_hash"],
          text: "fixed words",
          cover: "auto",
          assetDurationSeconds: 999,
          words: [{ id: "forged", text: "forged", start: 0, end: 999 }],
          coverSourceSeconds: 999,
          providerAssetId: "forged-provider",
        },
      });
      expect(response.status).toBe(200);
      const view = response.body as { items: { kind: string; assetDurationSeconds?: number; words?: { id: string }[]; coverSourceSeconds?: number; punchInId?: string; assetId?: string; providerAssetId?: string }[] };
      const generated = view.items.find((item) => item.kind === "generated");
      expect(generated?.assetDurationSeconds).toBe(Number(row["duration_seconds"]));
      expect(generated?.assetId).toBe(row["asset_id"]);
      expect(generated?.coverSourceSeconds).toBe(4);
      expect(generated?.punchInId).toBe(opId);
      expect(generated?.words?.map((word) => word.id)).toEqual([`${opId}:w1`]);
    } finally {
      setJobRegistry(undefined);
    }
  }, 120000);
});

async function readyHearTargets(
  project: TestProject,
  text: string,
  targets: { itemId: string; inSeconds: number; outSeconds: number }[],
  clipSeconds: number,
  clipLevel: number,
): Promise<{ request: HearJobRequest; providerAssetId: string; registry: JobRegistry }> {
  const provider = createFakeSpeechProvider({
    durationSeconds: clipSeconds,
    data: providerWav(clipSeconds, clipLevel),
  });
  const store = createSpeechStore({
    root: project.root,
    provider,
    model: MODEL,
    env: { SPEECH_LIVE: "0" },
    now: NOW,
  });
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
    targets,
  });
  const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
  const speechJob = await registry.create("speech");
  const confirmed = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: `confirm-${clipSeconds}-${targets.length}`,
    jobId: speechJob.id,
  });
  if (confirmed.status !== "job") throw new Error("expected a speech job");
  await runSpeechJob({ registry, store, provider }, { jobId: speechJob.id });
  const part = store.readyPartsForBuild([quote.parts[0]!.requestKey])[0]!;
  const preparation = store.prepareHear({
    language: "en",
    text,
    sequenceId: view.sequenceId!,
    expectedRevision: view.revision,
    transcriptVersion: view.transcriptVersion!,
    targets,
  });
  return {
    request: {
      ...preparation,
      root: project.root,
      heardId: `heard-${clipSeconds}-${targets.length}`,
      providerAssetId: part.assetId,
    },
    providerAssetId: part.assetId,
    registry,
  };
}
