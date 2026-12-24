import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, createProject, nodeFileSystem } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { probeMedia, runCommand, runExport } from "@verbal/media";
import {
  compileSequence,
  compiledDuration,
  project,
  resolveCut,
  type CompiledItem,
  type Operation,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import type { SlideManifest, SlideRenderer } from "@verbal/compose";
import exportHandler from "../pages/api/export";
import { frameRoundItems } from "./export-job";
import { registerProjectMedia } from "./project-sources";
import { createStoryboardApi, startStoryboardExport } from "./storyboard-api";
import { setJobRegistry } from "./registry";

/** The frame rate of the fixture source and of every export here. */
const FPS = 30;

/** One distinct colour per source second, in this order. */
const COLOURS = ["red", "green", "blue", "yellow", "cyan", "magenta"];

/** One tone per source second, so the audio changes with the picture. */
const FREQUENCIES = [300, 400, 500, 600, 700, 800];

/**
 * The planned output of the cut, the move and the gap, in order.
 *
 * These source seconds are written by hand: the boundary rule cuts second 2
 * from 1.95 to 2.95, the move takes 5-6 s before second 1, and the gap adds
 * 0.5 s at 1.5 s. No export code computes this list.
 */
const PLANNED_ITEMS = [
  { kind: "video" as const, startSeconds: 0, endSeconds: 1 },
  { kind: "video" as const, startSeconds: 5, endSeconds: 6 },
  { kind: "video" as const, startSeconds: 1, endSeconds: 1.5 },
  { kind: "silence" as const, durationSeconds: 0.5 },
  { kind: "video" as const, startSeconds: 1.5, endSeconds: 1.95 },
  { kind: "video" as const, startSeconds: 2.95, endSeconds: 5 },
];

/** The planned duration of the same edit, in seconds. */
const PLANNED_SECONDS = 5.5;

/**
 * The expected picture and tone of each output second, by hand.
 *
 * `sourceSeconds` names the source frame that must play at that output time;
 * null means the inserted silence.
 */
const EXPECTED_SECONDS = [
  { at: 0.5, sourceSeconds: 0.5, frequency: 300 },
  { at: 1.5, sourceSeconds: 5.5, frequency: 800 },
  { at: 2.5, sourceSeconds: null, frequency: 0 },
  { at: 3.5, sourceSeconds: 3, frequency: 600 },
  { at: 4.5, sourceSeconds: 4, frequency: 700 },
];

const now = () => new Date("2026-11-28T00:00:00.000Z");

const EXPORT_CODECS = {
  videoCodec: "mpeg4",
  videoArgs: ["-q:v", "3"],
  audioCodec: "aac",
};

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");

type Rgb = [number, number, number];

/** Reads the average colour of one frame at `seconds`, as three bytes. */
async function sampleColour(file: string, seconds: number, directory: string): Promise<Rgb> {
  const name = `${path.basename(file, path.extname(file))}-${seconds.toFixed(3)}.rgb`;
  const target = path.join(directory, name);
  await runCommand("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    file,
    "-ss",
    seconds.toFixed(3),
    "-frames:v",
    "1",
    "-vf",
    "scale=1:1:flags=area,format=rgb24",
    "-f",
    "rawvideo",
    target,
  ]);
  const bytes = await readFile(target);
  if (bytes.length < 3) {
    throw new Error(`no frame at ${seconds.toFixed(3)} s in ${file}`);
  }
  return [bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0];
}

/** Estimates the dominant frequency of 0.2 s of audio from its zero crossings. */
async function sampleFrequency(file: string, seconds: number, directory: string): Promise<number> {
  const name = `${path.basename(file, path.extname(file))}-${seconds.toFixed(3)}.pcm`;
  const target = path.join(directory, name);
  await runCommand("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    file,
    "-ss",
    seconds.toFixed(3),
    "-t",
    "0.2",
    "-af",
    "aresample=8000",
    "-ac",
    "1",
    "-f",
    "s16le",
    target,
  ]);
  const bytes = await readFile(target);
  const samples = Math.floor(bytes.length / 2);
  if (samples < 800) {
    throw new Error(`no audio at ${seconds.toFixed(3)} s in ${file}`);
  }
  let crossings = 0;
  let previous = 0;
  for (let index = 0; index + 1 < samples * 2; index += 2) {
    const sign = bytes.readInt16LE(index) >= 0 ? 1 : -1;
    if (previous !== 0 && sign !== previous) {
      crossings += 1;
    }
    previous = sign;
  }
  return crossings / (2 * (samples / 8000));
}

function isNear(actual: Rgb, expected: Rgb, tolerance = 48): boolean {
  return actual.every((channel, index) => Math.abs(channel - (expected[index] ?? 0)) <= tolerance);
}

type StreamDuration = { codec_type?: string; duration?: string };

/** Reads each stream's reported duration from ffprobe. */
async function streamDurations(file: string): Promise<{ video: number; audio: number }> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_entries",
    "stream=codec_type,duration",
    "-i",
    file,
  ]);
  const parsed = JSON.parse(stdout) as { streams?: StreamDuration[] };
  const byKind = new Map((parsed.streams ?? []).map((stream) => [stream.codec_type, stream]));
  return {
    video: Number(byKind.get("video")?.duration ?? Number.NaN),
    audio: Number(byKind.get("audio")?.duration ?? Number.NaN),
  };
}

/** Counts the decoded video frames of a file. */
async function videoFrameCount(file: string): Promise<number> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=nb_read_frames",
    "-print_format",
    "json",
    "-i",
    file,
  ]);
  const parsed = JSON.parse(stdout) as { streams?: { nb_read_frames?: string }[] };
  return Number(parsed.streams?.[0]?.nb_read_frames ?? Number.NaN);
}

function request(body: unknown): IncomingMessage {
  const message = new EventEmitter() as IncomingMessage;
  message.method = "POST";
  message.headers = { host: "127.0.0.1" };
  (message as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return message;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: {
    statusCode?: number;
    body?: unknown;
    writeHead(status: number): unknown;
    setHeader(): unknown;
    end(body: string): void;
  } = {
    writeHead(status: number) {
      result.statusCode = status;
      return result;
    },
    setHeader() {
      return result;
    },
    end(body: string) {
      result.body = JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

describe.skipIf(!ffmpegAvailable)("export the sequence revision", () => {
  let directory = "";
  let source = "";
  let projectRoot = "";
  let sequenceId = "";
  let words: SourceWord[] = [];
  let geometry = { width: 160, height: 120, fps: FPS };
  let longSourcePromise: Promise<string> | undefined;

  /** Builds the 60 s source once, for the long exports. */
  function ensureLongSource(): Promise<string> {
    longSourcePromise ??= (async () => {
      const longSource = path.join(directory, "long.mp4");
      await runCommand("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `color=c=gray:s=160x120:r=${FPS}:d=60`,
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=60",
        "-c:v",
        "mpeg4",
        "-q:v",
        "3",
        "-c:a",
        "aac",
        "-shortest",
        longSource,
      ]);
      return longSource;
    })();
    return longSourcePromise;
  }

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "verbal-s6-"));
    const segments: string[] = [];

    for (const [index, colour] of COLOURS.entries()) {
      const segment = path.join(directory, `second-${index}.mkv`);
      await runCommand("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `color=c=${colour}:s=160x120:r=${FPS}:d=1`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${FREQUENCIES[index] ?? 300}:duration=1`,
        "-c:v",
        "mpeg4",
        "-q:v",
        "3",
        "-c:a",
        "pcm_s16le",
        "-shortest",
        segment,
      ]);
      segments.push(segment);
    }

    const list = path.join(directory, "list.txt");
    await writeFile(list, segments.map((segment) => `file '${segment}'`).join("\n"));
    // PCM audio keeps the source duration exact, so the plan needs no tail.
    source = path.join(directory, "source.mkv");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      "-c:a",
      "pcm_s16le",
      source,
    ]);

    projectRoot = path.join(directory, "project");
    await createProject(nodeFileSystem, projectRoot, { name: "S6 export" });
    const registered = await registerProjectMedia(projectRoot, source, { mode: "copy" });
    sequenceId = registered.sequenceId;
    words = COLOURS.map((_colour, index) => ({
      id: `w${index}`,
      text: `second ${index}`,
      start: index + 0.1,
      end: index + 0.9,
    }));

    const db = ProjectDb.open(projectRoot);
    try {
      db.addTranscriptVersion(registered.source.id, { engine: "test", language: "en", words });
    } finally {
      db.close();
    }

    const info = await probeMedia(runCommand, source);
    const video = info.streams.find((stream) => stream.kind === "video");
    geometry = {
      width: video?.displayWidth ?? video?.width ?? 160,
      height: video?.displayHeight ?? video?.height ?? 120,
      fps: video?.frameRate ?? FPS,
    };
  }, 120_000);

  afterAll(async () => {
    setJobRegistry(undefined);
    if (directory !== "") {
      await rm(directory, { recursive: true, force: true });
    }
  });

  function currentState(): { state: SequenceState; revision: number } {
    const db = ProjectDb.open(projectRoot);
    try {
      const view = db.view();
      const state = db.stateAt(sequenceId, view.revision);
      if (state === null) throw new Error(`no state at revision ${view.revision}`);
      return { state, revision: view.revision };
    } finally {
      db.close();
    }
  }

  /** Applies one edit to the active sequence and returns the new revision. */
  function edit(op: Operation): number {
    const db = ProjectDb.open(projectRoot);
    try {
      const view = db.view();
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId ?? sequenceId,
          expectedRevision: view.revision,
          op,
        },
        "test edit",
      );
      if (outcome.status !== 200) {
        const detail =
          outcome.status === 422
            ? outcome.message
            : "revision" in outcome
              ? `stale revision ${outcome.revision}`
              : outcome.message;
        throw new Error(`edit refused: ${detail}`);
      }
      return outcome.view.revision;
    } finally {
      db.close();
    }
  }

  /** Compiles one revision into the items a plain export plays. */
  function exportItems(revision: number): CompiledItem[] {
    const db = ProjectDb.open(projectRoot);
    try {
      const state = db.stateAt(sequenceId, revision);
      if (state === null) throw new Error(`no state at revision ${revision}`);
      return frameRoundItems(compileSequence(state), FPS);
    } finally {
      db.close();
    }
  }

  function cutTargets(state: SequenceState, wordId: string) {
    const projection = project(state, words);
    const word = projection.find((entry) => entry.wordId === wordId);
    if (word === undefined) throw new Error(`no word ${wordId}`);
    const targets = resolveCut(state, projection, words, [word.key]);
    if (!Array.isArray(targets)) throw new Error(targets.message);
    return targets;
  }

  it("plays the planned cut, move and gap in the planned order", async () => {
    const base = currentState();
    const revisionAfterCut = edit({ kind: "cut", targets: cutTargets(base.state, "w2") });

    const afterCutState = currentState().state;
    const tail = afterCutState.items.find(
      (item) => item.kind === "clip" && item.outSeconds >= 6,
    );
    if (tail === undefined) throw new Error("no tail clip to move from");
    const first = afterCutState.items[0];
    if (first === undefined) throw new Error("no first item");
    edit({
      kind: "move",
      targets: [{ itemId: tail.id, inSeconds: 5, outSeconds: 6 }],
      to: { itemId: first.id, atSeconds: 1 },
    });

    const withMove = currentState().state;
    const gapClip = withMove.items.find(
      (item) => item.kind === "clip" && item.inSeconds < 1.5 && item.outSeconds > 1.5,
    );
    if (gapClip === undefined) throw new Error("no clip for the gap");
    edit({
      kind: "insertGap",
      at: { itemId: gapClip.id, atSeconds: 1.5 },
      seconds: 0.5,
    });
    expect(revisionAfterCut).toBeGreaterThan(base.revision);

    const state = currentState().state;
    expect(compileSequence(state)).toEqual(PLANNED_ITEMS);

    const output = path.join(projectRoot, "exports", "edited.mp4");
    await runExport({
      inputPath: source,
      outputPath: output,
      items: frameRoundItems(compileSequence(state), FPS),
      hasAudio: true,
      codecs: EXPORT_CODECS,
      video: geometry,
    });

    const info = await probeMedia(runCommand, output);
    expect(info.streams.some((stream) => stream.kind === "audio")).toBe(true);
    expect(Math.abs((info.durationSeconds ?? 0) - PLANNED_SECONDS)).toBeLessThan(1 / FPS);

    for (const expected of EXPECTED_SECONDS) {
      const sample = await sampleColour(output, expected.at, directory);
      if (expected.sourceSeconds === null) {
        expect(isNear(sample, [0, 0, 0])).toBe(true);
        expect(await sampleFrequency(output, expected.at, directory)).toBeLessThan(15);
        continue;
      }
      const expectedRgb = await sampleColour(source, expected.sourceSeconds, directory);
      expect(isNear(sample, expectedRgb)).toBe(true);
      const frequency = await sampleFrequency(output, expected.at, directory);
      expect(Math.abs(frequency - expected.frequency)).toBeLessThanOrEqual(
        Math.max(20, expected.frequency * 0.05),
      );
    }
  }, 180_000);

  it("keeps the start revision when an edit lands during the export", async () => {
    const start = currentState();
    const planned = compiledDuration(compileSequence(start.state));
    const output = path.join(projectRoot, "exports", "during-edit.mp4");
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    setJobRegistry(registry);

    const res = response();
    await exportHandler(
      request({
        projectRoot,
        sequenceId,
        revision: start.revision,
        outputPath: output,
      }),
      res,
    );
    expect(res.statusCode).toBe(202);
    const jobId = (res.body as { id: string }).id;

    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("running"), {
      timeout: 30_000,
      interval: 20,
    });

    const later = currentState();
    const laterRevision = edit({ kind: "cut", targets: cutTargets(later.state, "w0") });
    expect(laterRevision).toBeGreaterThan(start.revision);

    await vi.waitFor(
      () => {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 120_000, interval: 50 },
    );
    expect(registry.get(jobId)?.status).toBe("done");

    expect(registry.get(jobId)?.result).toMatchObject({ revision: start.revision });
    expect(exportItems(laterRevision)).not.toEqual(exportItems(start.revision));

    const info = await probeMedia(runCommand, output);
    expect(Math.abs((info.durationSeconds ?? 0) - planned)).toBeLessThan(1 / FPS);

    setJobRegistry(undefined);
  }, 180_000);

  it("exports a 20 ms clip at the very end of a long source", async () => {
    const longSource = await ensureLongSource();
    const items = frameRoundItems(
      [
        { kind: "video", startSeconds: 0, endSeconds: 59.98 },
        { kind: "video", startSeconds: 59.98, endSeconds: 60 },
      ],
      FPS,
      { durationSeconds: 60, fps: FPS },
    );

    const output = path.join(projectRoot, "exports", "tail.mp4");
    await runExport({
      inputPath: longSource,
      outputPath: output,
      items,
      hasAudio: true,
      codecs: EXPORT_CODECS,
      video: geometry,
    });

    const info = await probeMedia(runCommand, output);
    expect(Math.abs((info.durationSeconds ?? 0) - 60)).toBeLessThan(1 / FPS);
  }, 180_000);

  it("keeps both stream durations within one frame for 500 short items", async () => {
    const longSource = await ensureLongSource();

    const items: CompiledItem[] = [];
    let cursor = 0;
    for (let index = 0; index < 500; index += 1) {
      const length = 0.04 + (index % 9) * 0.02;
      items.push({
        kind: "video",
        startSeconds: cursor,
        endSeconds: cursor + length,
      });
      cursor += length;
    }
    const planned = compiledDuration(items);
    expect(Math.abs(planned - 60)).toBeLessThan(0.5);

    const output = path.join(projectRoot, "exports", "many.mp4");
    await runExport({
      inputPath: longSource,
      outputPath: output,
      items: frameRoundItems(items, FPS),
      hasAudio: true,
      codecs: EXPORT_CODECS,
      video: geometry,
    });

    const durations = await streamDurations(output);
    expect(Math.abs(durations.video - planned)).toBeLessThan(1 / FPS);
    expect(Math.abs(durations.audio - planned)).toBeLessThan(1 / FPS);
  }, 600_000);

  it("keeps a video stream for a 25 fps source exported at 30 fps", async () => {
    const source25 = path.join(directory, "source-25.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=160x120:r=25:d=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=6",
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      "-c:a",
      "aac",
      "-shortest",
      source25,
    ]);
    const info = await probeMedia(runCommand, source25);
    const video = info.streams.find((stream) => stream.kind === "video");
    expect(video?.frameRate).toBe(25);
    const sourceGeometry = {
      width: video?.width ?? 160,
      height: video?.height ?? 120,
      fps: 25,
    };

    // Plain path: the export runs at the source's own rate.
    const items: CompiledItem[] = [
      { kind: "video", startSeconds: 0, endSeconds: 5.9 },
      { kind: "video", startSeconds: 5.98, endSeconds: 6 },
    ];
    const plainOutput = path.join(projectRoot, "exports", "tail-25.mp4");
    await runExport({
      inputPath: source25,
      outputPath: plainOutput,
      items: frameRoundItems(items, 25, { durationSeconds: 6, fps: 25 }),
      hasAudio: true,
      codecs: EXPORT_CODECS,
      video: sourceGeometry,
    });
    const plainInfo = await probeMedia(runCommand, plainOutput);
    expect(plainInfo.streams.some((stream) => stream.kind === "video")).toBe(true);
    expect(Math.abs((plainInfo.durationSeconds ?? 0) - compiledDuration(items))).toBeLessThan(
      1 / 25,
    );

    // Storyboard path: 30 fps output over the 25 fps source, through the
    // production storyboard export, with a 20 ms tail clip.
    const mixedRoot = path.join(directory, "project-25");
    await createProject(nodeFileSystem, mixedRoot, { name: "S6 25 fps" });
    const registered = await registerProjectMedia(mixedRoot, source25, { mode: "copy" });
    const db = ProjectDb.open(mixedRoot);
    let sequenceId: string;
    let revision: number;
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words: [{ id: "w0", text: "all", start: 0.1, end: 0.9 }],
      });
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
      const clip = view.items[0];
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: clip.id, inSeconds: 5.9, outSeconds: 5.98 }],
          },
        },
        "cut tail",
      );
      if (outcome.status !== 200) throw new Error("cut refused");
      revision = outcome.view.revision;
    } finally {
      db.close();
    }
    await writeFile(
      path.join(mixedRoot, "storyboard.json"),
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      }),
    );

    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const storyOutput = path.join(mixedRoot, "exports", "tail-30.mp4");
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: {
          render: async () => {
            throw new Error("a talk-only storyboard needs no slide renderer");
          },
        },
        run: async (file, args) => runCommand(file, args),
        now,
        rendererReady: () => true,
      },
      {
        root: mixedRoot,
        outputPath: storyOutput,
        brand: {
          title: { text: "T" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        includeBrand: false,
        sequenceId,
        revision,
        geometry: { fps: 30, width: 160, height: 120 },
      },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(
      () => {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 120_000, interval: 50 },
    );
    expect(registry.get(jobId)?.status).toBe("done");

    const storyInfo = await probeMedia(runCommand, storyOutput);
    expect(storyInfo.streams.some((stream) => stream.kind === "video")).toBe(true);
    expect(storyInfo.streams.some((stream) => stream.kind === "audio")).toBe(true);
    // The storyboard plan is the timeline rounded once at the 30 fps output.
    const planned = compiledDuration(
      frameRoundItems(items, 30, { durationSeconds: 6, fps: 25 }),
    );
    expect(Math.abs((storyInfo.durationSeconds ?? 0) - planned)).toBeLessThan(1 / 30);
  }, 180_000);

  it("keeps a video stream for a 20 ms tail clip on a 60 s source at 30 fps", async () => {
    const longSource = await ensureLongSource();
    const projectRoot60 = path.join(directory, "project-60");
    await createProject(nodeFileSystem, projectRoot60, { name: "S6 60 fps tail" });
    const registered = await registerProjectMedia(projectRoot60, longSource, { mode: "copy" });
    const db = ProjectDb.open(projectRoot60);
    let sequenceId: string;
    let revision: number;
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words: [{ id: "w0", text: "all", start: 0.1, end: 0.9 }],
      });
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
      const clip = view.items[0];
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: clip.id, inSeconds: 59.9, outSeconds: 59.98 }],
          },
        },
        "cut tail",
      );
      if (outcome.status !== 200) throw new Error("cut refused");
      revision = outcome.view.revision;
    } finally {
      db.close();
    }
    await writeFile(
      path.join(projectRoot60, "storyboard.json"),
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      }),
    );

    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const output = path.join(projectRoot60, "exports", "tail-60.mp4");
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer: {
          render: async () => {
            throw new Error("a talk-only storyboard needs no slide renderer");
          },
        },
        run: async (file, args) => runCommand(file, args),
        now,
        rendererReady: () => true,
      },
      {
        root: projectRoot60,
        outputPath: output,
        brand: {
          title: { text: "T" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        includeBrand: false,
        sequenceId,
        revision,
        geometry: { fps: 30, width: 160, height: 120 },
      },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(
      () => {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 300_000, interval: 100 },
    );
    expect(registry.get(jobId)?.status).toBe("done");

    const info = await probeMedia(runCommand, output);
    expect(info.streams.some((stream) => stream.kind === "video")).toBe(true);
    expect(info.streams.some((stream) => stream.kind === "audio")).toBe(true);
    const planned = compiledDuration(
      frameRoundItems(
        [
          { kind: "video", startSeconds: 0, endSeconds: 59.9 },
          { kind: "video", startSeconds: 59.98, endSeconds: 60 },
        ],
        30,
        { durationSeconds: 60, fps: 30 },
      ),
    );
    expect(Math.abs((info.durationSeconds ?? 0) - planned)).toBeLessThan(1 / 30);
  }, 600_000);

  it("keeps a video stream when the source audio runs past its video", async () => {
    const shortSource = path.join(directory, "video-3-audio-303.mp4");
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=160x120:r=30:d=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3.03",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:v",
      "mpeg4",
      "-q:v",
      "3",
      "-c:a",
      "aac",
      shortSource,
    ]);
    const probed = await probeMedia(runCommand, shortSource);
    const probedVideo = probed.streams.find((stream) => stream.kind === "video");
    expect(probedVideo?.durationSeconds).toBeCloseTo(3, 2);
    expect(probed.durationSeconds ?? 0).toBeGreaterThan(3.01);

    const shortRoot = path.join(directory, "project-video-short");
    await createProject(nodeFileSystem, shortRoot, { name: "S6 video shorter" });
    const registered = await registerProjectMedia(shortRoot, shortSource, { mode: "copy" });
    const db = ProjectDb.open(shortRoot);
    let sequenceId: string;
    let revision: number;
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words: [{ id: "w0", text: "all", start: 3.01, end: 3.03 }],
      });
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
      const clip = view.items[0];
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      // Keep only the final 20 ms, which lies past the video stream's end.
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 3.01 }],
          },
        },
        "cut to tail",
      );
      if (outcome.status !== 200) throw new Error("cut refused");
      revision = outcome.view.revision;
    } finally {
      db.close();
    }

    // Plain path through the production route.
    const plainRegistry = await JobRegistry.open(createMemoryJobStore(), now);
    setJobRegistry(plainRegistry);
    const plainOutput = path.join(shortRoot, "exports", "plain-tail.mp4");
    const plainResponse = response();
    await exportHandler(
      request({
        projectRoot: shortRoot,
        sequenceId,
        revision,
        outputPath: plainOutput,
      }),
      plainResponse,
    );
    expect(plainResponse.statusCode).toBe(202);
    const plainJob = (plainResponse.body as { id: string }).id;
    await vi.waitFor(
      () => {
        const status = plainRegistry.get(plainJob)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 60_000, interval: 50 },
    );
    expect(plainRegistry.get(plainJob)?.status).toBe("done");
    setJobRegistry(undefined);
    const plainInfo = await probeMedia(runCommand, plainOutput);
    expect(plainInfo.streams.some((stream) => stream.kind === "video")).toBe(true);

    // Storyboard path at 30 fps.
    await writeFile(
      path.join(shortRoot, "storyboard.json"),
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
        ],
      }),
    );
    const storyRegistry = await JobRegistry.open(createMemoryJobStore(), now);
    const storyOutput = path.join(shortRoot, "exports", "story-tail.mp4");
    const storyResponse = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry: storyRegistry,
        renderer: {
          render: async () => {
            throw new Error("a talk-only storyboard needs no slide renderer");
          },
        },
        run: async (file, args) => runCommand(file, args),
        now,
        rendererReady: () => true,
      },
      {
        root: shortRoot,
        outputPath: storyOutput,
        brand: {
          title: { text: "T" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        includeBrand: false,
        sequenceId,
        revision,
        geometry: { fps: 30, width: 160, height: 120 },
      },
    );
    expect(storyResponse.status).toBe(202);
    const storyJob = (storyResponse.body as { id: string }).id;
    await vi.waitFor(
      () => {
        const status = storyRegistry.get(storyJob)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 60_000, interval: 50 },
    );
    expect(storyRegistry.get(storyJob)?.status).toBe("done");
    const storyInfo = await probeMedia(runCommand, storyOutput);
    expect(storyInfo.streams.some((stream) => stream.kind === "video")).toBe(true);
    expect(storyInfo.streams.some((stream) => stream.kind === "audio")).toBe(true);
  }, 180_000);

  it("renders a talk, slide and generated scene with video and audio", async () => {
    const mixedRoot = path.join(directory, "project-mixed");
    await createProject(nodeFileSystem, mixedRoot, { name: "S6 mixed" });
    const registered = await registerProjectMedia(mixedRoot, source, { mode: "copy" });
    const db = ProjectDb.open(mixedRoot);
    let sequenceId: string;
    let revision: number;
    try {
      db.addTranscriptVersion(registered.source.id, {
        engine: "test",
        language: "en",
        words,
      });
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
      revision = view.revision;
    } finally {
      db.close();
    }

    const assetId = "d".repeat(64);
    const assetPath = path.join(mixedRoot, "assets", "generated", assetId);
    await mkdir(path.dirname(assetPath), { recursive: true });
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=160x120",
      "-frames:v",
      "1",
      "-f",
      "image2",
      "-c:v",
      "png",
      assetPath,
    ]);
    await writeFile(
      path.join(mixedRoot, "storyboard.json"),
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          {
            id: "talk",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w0" },
            visual: "talk",
            layer: "full-frame",
          },
          {
            id: "title",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w1", endWordId: "w1" },
            visual: "slide",
            layer: "speaker-inset",
            template: "title",
            props: { title: "Hello" },
          },
          {
            id: "hero",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "generated-image",
            layer: "speaker-inset",
            assetId,
          },
        ],
      }),
    );

    const renderer: SlideRenderer = {
      async render(request, options): Promise<SlideManifest> {
        const frames = Math.max(1, Math.round(request.durationSeconds * request.fps));
        await mkdir(options.outputDirectory, { recursive: true });
        await runCommand("ffmpeg", [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `color=c=0x3366FF:s=${request.width}x${request.height}:r=${request.fps}:d=${request.durationSeconds}`,
          "-frames:v",
          String(frames),
          "-start_number",
          "0",
          path.join(options.outputDirectory, "frame-%04d.png"),
        ]);
        return {
          frames,
          fps: request.fps,
          width: request.width,
          height: request.height,
          hasAlpha: false,
          pattern: "frame-%04d.png",
        };
      },
    };

    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const output = path.join(mixedRoot, "exports", "mixed.mp4");
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer,
        run: async (file, args) => runCommand(file, args),
        now,
        rendererReady: () => true,
      },
      {
        root: mixedRoot,
        outputPath: output,
        brand: {
          title: { text: "T" },
          outro: { text: "" },
          contact: { name: "" },
          lowerThird: { name: "" },
          loudnessLufs: -16,
        },
        includeBrand: false,
        sequenceId,
        revision,
        geometry: { fps: 30, width: 160, height: 120 },
      },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(
      () => {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 180_000, interval: 50 },
    );
    expect(registry.get(jobId)?.status).toBe("done");

    const info = await probeMedia(runCommand, output);
    expect(info.streams.some((stream) => stream.kind === "video")).toBe(true);
    expect(info.streams.some((stream) => stream.kind === "audio")).toBe(true);
    expect(Math.abs((info.durationSeconds ?? 0) - 6)).toBeLessThan(1 / 30);

    // The plan is 180 frames at 30 fps; picture and sound must not drift.
    expect(await videoFrameCount(output)).toBe(180);
    const durations = await streamDurations(output);
    expect(Math.abs(durations.video - durations.audio)).toBeLessThan(1 / 30);
    expect(Math.abs(durations.video - 6)).toBeLessThan(1 / 30);
  }, 300_000);

  it("exports brand cards, talk, full-frame and inset slides at the preview plan frame count", async () => {
    const brandRoot = path.join(directory, "project-brand");
    await createProject(nodeFileSystem, brandRoot, { name: "Brand frames" });
    const registered = await registerProjectMedia(brandRoot, source, { mode: "copy" });
    const db = ProjectDb.open(brandRoot);
    let sequenceId: string;
    let revision: number;
    try {
      db.addTranscriptVersion(registered.source.id, { engine: "test", language: "en", words });
      const view = db.view();
      if (view.sequenceId === null) throw new Error("no sequence");
      sequenceId = view.sequenceId;
      revision = view.revision;
    } finally {
      db.close();
    }

    const assetId = "e".repeat(64);
    const assetPath = path.join(brandRoot, "assets", "generated", assetId);
    await mkdir(path.dirname(assetPath), { recursive: true });
    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=160x120",
      "-frames:v",
      "1",
      "-f",
      "image2",
      "-c:v",
      "png",
      assetPath,
    ]);
    await writeFile(
      path.join(brandRoot, "storyboard.json"),
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          { id: "talk", anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" }, visual: "talk", layer: "full-frame" },
          {
            id: "full",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w2", endWordId: "w2" },
            visual: "slide",
            layer: "full-frame",
            template: "title",
            props: { title: "Full" },
          },
          {
            id: "inset",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w3", endWordId: "w3" },
            visual: "slide",
            layer: "speaker-inset",
            template: "bullets",
            props: { title: "Inset", bullets: ["One", "Two"] },
          },
          {
            id: "hero",
            anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w4", endWordId: "w4" },
            visual: "generated-image",
            layer: "speaker-inset",
            assetId,
          },
          { id: "talk-tail", anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w5", endWordId: "w5" }, visual: "talk", layer: "full-frame" },
        ],
      }),
    );

    const renderer: SlideRenderer = {
      async render(request, options): Promise<SlideManifest> {
        const frames = Math.max(1, Math.round(request.durationSeconds * request.fps));
        await mkdir(options.outputDirectory, { recursive: true });
        await runCommand("ffmpeg", [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `color=c=0x3366FF:s=${request.width}x${request.height}:r=${request.fps}`,
          "-frames:v",
          String(frames),
          "-start_number",
          "0",
          path.join(options.outputDirectory, "frame-%04d.png"),
        ]);
        return {
          frames,
          fps: request.fps,
          width: request.width,
          height: request.height,
          hasAlpha: false,
          pattern: "frame-%04d.png",
        };
      },
    };

    const geometry = { fps: 30, width: 160, height: 120 };
    const brand = {
      title: { text: "Verbal" },
      outro: { text: "End" },
      contact: { name: "" },
      lowerThird: { name: "" },
      loudnessLufs: -16,
    };
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const output = path.join(brandRoot, "exports", "brand.mp4");
    const response = await startStoryboardExport(
      {
        fs: nodeFileSystem,
        registry,
        renderer,
        run: async (file, args) => runCommand(file, args),
        now,
        rendererReady: () => true,
      },
      { root: brandRoot, outputPath: output, brand, sequenceId, revision, geometry },
    );
    expect(response.status).toBe(202);
    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(
      () => {
        const status = registry.get(jobId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") return status;
        throw new Error("export not finished yet");
      },
      { timeout: 180_000, interval: 50 },
    );
    expect(registry.get(jobId)?.status).toBe("done");

    // The plan is what the Edit preview shows: each scene's play time, plus
    // the two brand cards of three seconds each. The export must match it.
    const preview = await createStoryboardApi().preview({ root: brandRoot, tier: "full", geometry });
    const plan = preview.body as { scenes: { sceneId: string; startSeconds: number; endSeconds: number; playSeconds?: number }[] };
    const brandFrames = 2 * Math.round(3 * geometry.fps);
    const plannedFrames = plan.scenes.reduce((sum, scene) => {
      if (scene.playSeconds === undefined) {
        throw new Error(`scene ${scene.sceneId} has no play time in the preview plan`);
      }
      return sum + Math.round(scene.playSeconds * geometry.fps);
    }, brandFrames);

    expect(await videoFrameCount(output)).toBe(plannedFrames);
  }, 300_000);
});

describe("frame rounding at scale", () => {
  it("keeps the total frame error below one frame for 500 items", () => {
    const items: CompiledItem[] = [];
    for (let index = 0; index < 500; index += 1) {
      const start = index * 0.113;
      items.push({ kind: "video", startSeconds: start, endSeconds: start + 0.101 });
    }
    const duration = compiledDuration(items);

    const rounded = frameRoundItems(items, FPS);

    expect(Math.abs(compiledDuration(rounded) - duration)).toBeLessThan(1 / FPS);
    expect(rounded.length).toBe(500);
  });
});
