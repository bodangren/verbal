import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { VOICE_CONSENT_SENTENCE, hashScriptSnapshot } from "@verbal/core/project-db";
import { createFakeSpeechProvider } from "@verbal/ai";
import { runCommand } from "@verbal/media";
import { canonicalJson } from "@verbal/storyboard/hash";
import { scriptSnapshot } from "@verbal/takes";
import {
  PREVIEW_SAMPLE_RATE,
  buildGainArgs,
  buildMeasureLoudnessArgs,
  parseIntegratedLoudness,
  parseLoudnessSummary,
  startPreviewBuild,
} from "./preview-job";
import { createSpeechStore, type SpeechQuotePart } from "./speech-store";
import { runSpeechJob } from "./speech-job";
import { makeTestProject, type TestProject } from "./test-project";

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
const SCRIPT = "Hello world.\nSecond beat.";
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function wavHeader(bytes: Uint8Array, frames: number): DataView {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const put = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  };
  put(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  put(8, "WAVE");
  put(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, PREVIEW_SAMPLE_RATE, true);
  view.setUint32(28, PREVIEW_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, frames * 2, true);
  return view;
}

function toneWav(seconds: number): Uint8Array {
  const frames = Math.round(seconds * PREVIEW_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = wavHeader(bytes, frames);
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(
      44 + index * 2,
      Math.round(8000 * Math.sin((2 * Math.PI * 440 * index) / 44100)),
      true,
    );
  }
  return bytes;
}

/** A quiet tone that needs a large gain to reach the target loudness. */
function quietToneWav(seconds: number, amplitude: number): Uint8Array {
  const frames = Math.round(seconds * PREVIEW_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = wavHeader(bytes, frames);
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(
      44 + index * 2,
      Math.round(amplitude * Math.sin((2 * Math.PI * 440 * index) / 44100)),
      true,
    );
  }
  return bytes;
}

/** A quiet signal with short loud bursts, so the gain to the target would clip. */
function peakyWav(seconds: number, peak: number): Uint8Array {
  const frames = Math.round(seconds * PREVIEW_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = wavHeader(bytes, frames);
  const burst = Math.round(0.002 * PREVIEW_SAMPLE_RATE);
  const period = Math.round(0.5 * PREVIEW_SAMPLE_RATE);
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(44 + index * 2, index % period < burst ? peak : 0, true);
  }
  return bytes;
}

function silentWav(seconds: number): Uint8Array {
  const frames = Math.round(seconds * PREVIEW_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2);
  wavHeader(bytes, frames);
  return bytes;
}

type PreviewFixture = {
  project: TestProject;
  store: ReturnType<typeof createSpeechStore>;
  registry: JobRegistry;
  scriptRevision: string;
  beats: { beatId: string; text: string }[];
  requestKeys: string[];
  parts: SpeechQuotePart[];
  beatRows: { ordinal: number; beatId: string; requestKey: string }[];
  quoteId: string | null;
};

async function readyPreviewFixture(
  data: Uint8Array,
  durationSeconds: number,
): Promise<PreviewFixture> {
  const project = makeTestProject();
  projects.push(project);
  const snapshot = scriptSnapshot(SCRIPT);
  const settingsJson = canonicalJson({});
  const scriptRevision = hashScriptSnapshot(snapshot.snapshotJson);
  const db = project.open();
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => new Date("2026-11-30T10:00:00.000Z"));
    db.saveEditorScript({
      scriptText: SCRIPT,
      snapshotJson: snapshot.snapshotJson,
      scriptRevision,
      speechSettingsJson: settingsJson,
      settingsHash: createHash("sha256").update(settingsJson).digest("hex"),
    });
  } finally {
    db.close();
  }
  const provider = createFakeSpeechProvider({
    data,
    durationSeconds,
    words: [{ text: "Hello", startSeconds: 0, endSeconds: 0.2 }],
  });
  const store = createSpeechStore({
    root: project.root,
    provider,
    model: MODEL,
    env: { SPEECH_LIVE: "0" },
  });
  const beats = snapshot.beats.map((beat) => ({ beatId: beat.id, text: beat.text }));
  const quote = store.quote({ purpose: "preview", language: "en", scriptRevision, beats });
  const registry = await JobRegistry.open(createMemoryJobStore());
  const speechJob = await registry.create("speech");
  const confirmed = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: "c1",
    jobId: speechJob.id,
  });
  if (confirmed.status !== "job") throw new Error("expected a speech job");
  await runSpeechJob({ registry, store, provider }, { jobId: speechJob.id });
  const context = store.previewBuildContext({ language: "en", scriptRevision, beats });
  return {
    project,
    store,
    registry,
    scriptRevision,
    beats,
    requestKeys: context.requestKeys,
    parts: context.parts,
    beatRows: context.beatRows,
    quoteId: context.quoteId,
  };
}

async function buildPreview(fixture: PreviewFixture): Promise<string> {
  const outcome = await startPreviewBuild({
    registry: fixture.registry,
    root: fixture.project.root,
    store: fixture.store,
    providerId: "fake",
    request: {
      root: fixture.project.root,
      quoteId: fixture.quoteId,
      language: "en",
      scriptRevision: fixture.scriptRevision,
      beats: fixture.beats,
      requestKeys: fixture.requestKeys,
      parts: fixture.parts,
      beatRows: fixture.beatRows,
    },
  });
  await outcome.run;
  return outcome.jobId;
}

function publishedAsset(project: TestProject): string {
  const db = project.open();
  try {
    const pointer = db.previewPointer();
    if (pointer === null) throw new Error("no preview pointer");
    const source = db.source(pointer.sourceId);
    if (source === null) throw new Error("no preview source");
    return path.join(project.root, source.path);
  } finally {
    db.close();
  }
}

describe.skipIf(!ffmpegAvailable)("preview job integration", () => {
  let directory = "";
  let input = "";
  let output = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-preview-"));
    input = path.join(directory, "joined.wav");
    output = path.join(directory, "normalized.wav");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=1.2",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      input,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  });

  it("measures integrated loudness with ebur128", async () => {
    const { stderr } = await runCommand("ffmpeg", buildMeasureLoudnessArgs(input));
    const measured = parseIntegratedLoudness(stderr);
    expect(measured).not.toBeNull();
    expect(Number.isFinite(measured)).toBe(true);
  }, 60_000);

  it("applies one gain and reaches -16 LUFS without changing duration", async () => {
    const measured = parseIntegratedLoudness(
      (await runCommand("ffmpeg", buildMeasureLoudnessArgs(input))).stderr,
    );
    if (measured === null) throw new Error("no loudness measurement");
    const gain = -16 - measured;
    await runCommand("ffmpeg", buildGainArgs(input, output, gain));
    const after = parseIntegratedLoudness(
      (await runCommand("ffmpeg", buildMeasureLoudnessArgs(output))).stderr,
    );
    expect(after).not.toBeNull();
    expect(Math.abs((after ?? 0) - -16)).toBeLessThan(1);

    const beforeBytes = (await readFile(input)).length;
    const afterBytes = (await readFile(output)).length;
    expect(Math.abs(beforeBytes - afterBytes)).toBeLessThanOrEqual(88);
  }, 60_000);

  it("runs the real job registry and ffmpeg with fake provider bytes", async () => {
    const fixture = await readyPreviewFixture(toneWav(0.25), 0.25);
    const jobId = await buildPreview(fixture);
    const job = fixture.registry.get(jobId);
    expect(job?.status).toBe("done");

    const assetPath = publishedAsset(fixture.project);
    expect(existsSync(assetPath)).toBe(true);
    const measured = parseIntegratedLoudness(
      (await runCommand("ffmpeg", buildMeasureLoudnessArgs(assetPath))).stderr,
    );
    expect(measured).not.toBeNull();
    expect(Math.abs((measured ?? 0) - -16)).toBeLessThan(1);
    const bytes = readFileSync(assetPath);
    expect(bytes.length).toBeGreaterThan(44);
  }, 120_000);

  it("reaches -16 LUFS within one LU for a quiet signal", async () => {
    const fixture = await readyPreviewFixture(quietToneWav(0.25, 500), 0.25);
    const jobId = await buildPreview(fixture);
    const job = fixture.registry.get(jobId);
    expect(job?.status).toBe("done");
    const result = job?.result as { loudnessLufs: number | null; loudnessCapped: boolean };
    expect(result.loudnessCapped).toBe(false);
    expect(result.loudnessLufs).not.toBeNull();
    expect(Math.abs((result.loudnessLufs ?? 0) - -16)).toBeLessThan(1);
    const measured = parseLoudnessSummary(
      (await runCommand("ffmpeg", buildMeasureLoudnessArgs(publishedAsset(fixture.project))))
        .stderr,
    );
    expect(measured.kind).toBe("measured");
    expect(Math.abs((measured.integratedLufs ?? 0) - -16)).toBeLessThan(1);
  }, 120_000);

  it("caps the gain so a peaky signal keeps its true peak under -1 dBTP", async () => {
    const fixture = await readyPreviewFixture(peakyWav(0.25, 20000), 0.25);
    const jobId = await buildPreview(fixture);
    const job = fixture.registry.get(jobId);
    expect(job?.status).toBe("done");
    const result = job?.result as { loudnessLufs: number | null; loudnessCapped: boolean };
    expect(result.loudnessCapped).toBe(true);
    expect(result.loudnessLufs).not.toBeNull();
    expect(result.loudnessLufs ?? 0).toBeLessThan(-16);
    const assetPath = publishedAsset(fixture.project);
    const measured = parseLoudnessSummary(
      (await runCommand("ffmpeg", buildMeasureLoudnessArgs(assetPath))).stderr,
    );
    expect(measured.kind).toBe("measured");
    expect(measured.truePeakDbtp ?? 0).toBeLessThanOrEqual(-1);
    const bytes = readFileSync(assetPath);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let peak = 0;
    for (let offset = 44; offset + 1 < bytes.length; offset += 2) {
      peak = Math.max(peak, Math.abs(view.getInt16(offset, true)));
    }
    expect(peak).toBeLessThan(32767);
  }, 120_000);

  it("publishes digital silence with no gain", async () => {
    const fixture = await readyPreviewFixture(silentWav(0.25), 0.25);
    const jobId = await buildPreview(fixture);
    const job = fixture.registry.get(jobId);
    expect(job?.status).toBe("done");
    const result = job?.result as { loudnessLufs: number | null };
    expect(result.loudnessLufs).toBeNull();
    expect(existsSync(publishedAsset(fixture.project))).toBe(true);
  }, 120_000);

  it("reads a real 100 ms tone as too short to gate, never as silence", async () => {
    const tone = path.join(directory, "short-440.wav");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=0.1",
      "-af",
      "volume=0.125",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      tone,
    ]);
    const { stderr } = await runCommand("ffmpeg", buildMeasureLoudnessArgs(tone));
    const reading = parseLoudnessSummary(stderr);
    expect(reading.truePeakDbtp).not.toBeNull();
    expect(Number.isFinite(reading.truePeakDbtp)).toBe(true);
    expect(reading.kind).toBe("short");
  }, 60_000);
});
