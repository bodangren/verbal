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
  startPreviewBuild,
} from "./preview-job";
import { createSpeechStore } from "./speech-store";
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
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function toneWav(seconds: number): Uint8Array {
  const frames = Math.round(seconds * PREVIEW_SAMPLE_RATE);
  const bytes = new Uint8Array(44 + frames * 2);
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
  const dataSize = frames * 2;
  view.setUint32(4, 36 + dataSize, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, PREVIEW_SAMPLE_RATE, true);
  view.setUint32(28, PREVIEW_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, dataSize, true);
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(44 + index * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * index) / 44100)), true);
  }
  return bytes;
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
    const project = makeTestProject();
    projects.push(project);
    const db = project.open();
    try {
      db.setVoiceId("voice-1");
      db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => new Date("2026-11-30T10:00:00.000Z"));
      const snapshot = scriptSnapshot("Hello world.\nSecond beat.");
      const settingsJson = canonicalJson({});
      db.saveEditorScript({
        scriptText: "Hello world.\nSecond beat.",
        snapshotJson: snapshot.snapshotJson,
        scriptRevision: hashScriptSnapshot(snapshot.snapshotJson),
        speechSettingsJson: settingsJson,
        settingsHash: createHash("sha256").update(settingsJson).digest("hex"),
      });
    } finally {
      db.close();
    }

    const provider = createFakeSpeechProvider({
      data: toneWav(0.25),
      durationSeconds: 0.25,
      words: [{ text: "Hello", startSeconds: 0, endSeconds: 0.2 }],
    });
    const store = createSpeechStore({
      root: project.root,
      provider,
      model: MODEL,
      env: { SPEECH_LIVE: "0" },
    });
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: hashScriptSnapshot(scriptSnapshot("Hello world.\nSecond beat.").snapshotJson),
      beats: scriptSnapshot("Hello world.\nSecond beat.").beats.map((beat) => ({
        beatId: beat.id,
        text: beat.text,
      })),
    });
    const registry = await JobRegistry.open(createMemoryJobStore());
    const speechJob = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: speechJob.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a speech job");
    await runSpeechJob({ registry, store, provider }, { jobId: speechJob.id });

    const context = store.previewBuildContext({
      language: "en",
      scriptRevision: hashScriptSnapshot(scriptSnapshot("Hello world.\nSecond beat.").snapshotJson),
      beats: scriptSnapshot("Hello world.\nSecond beat.").beats.map((beat) => ({
        beatId: beat.id,
        text: beat.text,
      })),
    });
    const outcome = await startPreviewBuild({
      registry,
      root: project.root,
      store,
      providerId: "fake",
      request: {
        root: project.root,
        quoteId: context.quoteId,
        language: "en",
        scriptRevision: hashScriptSnapshot(scriptSnapshot("Hello world.\nSecond beat.").snapshotJson),
        beats: scriptSnapshot("Hello world.\nSecond beat.").beats.map((beat) => ({
          beatId: beat.id,
          text: beat.text,
        })),
        requestKeys: context.requestKeys,
        parts: context.parts,
        beatRows: context.beatRows,
      },
    });
    await outcome.run;
    expect(registry.get(outcome.jobId)?.status).toBe("done");

    const stateDb = project.open();
    let assetPath = "";
    let transcriptVersion = 0;
    try {
      const pointer = stateDb.previewPointer();
      expect(pointer).not.toBeNull();
      transcriptVersion = pointer?.transcriptVersion ?? 0;
      const source = stateDb.source(pointer?.sourceId ?? "");
      expect(source?.origin).toBe("preview");
      assetPath = path.join(project.root, source?.path ?? "");
      expect(existsSync(assetPath)).toBe(true);
      expect(provider.synthesize).toBeDefined();
    } finally {
      stateDb.close();
    }

    const measured = parseIntegratedLoudness(
      (await runCommand("ffmpeg", buildMeasureLoudnessArgs(assetPath))).stderr,
    );
    expect(measured).not.toBeNull();
    expect(Math.abs((measured ?? 0) - -16)).toBeLessThan(1);
    expect(transcriptVersion).toBe(1);
    const bytes = readFileSync(assetPath);
    expect(bytes.length).toBeGreaterThan(44);
  }, 120_000);
});
