import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
import { frameRoundItems, runExportJob } from "./export-job";
import { registerProjectMedia } from "./project-sources";

/** The frame rate of the fixture source and of every export here. */
const FPS = 30;

/** One distinct colour per source second, in this order. */
const COLOURS = ["red", "green", "blue", "yellow", "cyan", "magenta"];

/** One tone per source second, so the audio changes with the picture. */
const FREQUENCIES = [300, 400, 500, 600, 700, 800];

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

function isNear(actual: Rgb, expected: Rgb, tolerance = 48): boolean {
  return actual.every((channel, index) => Math.abs(channel - (expected[index] ?? 0)) <= tolerance);
}

/** The source time that plays at `outputSeconds`, or null for a silence item. */
function sourceTimeAt(items: readonly CompiledItem[], outputSeconds: number): number | null {
  let elapsed = 0;
  for (const item of items) {
    const length =
      item.kind === "video" ? item.endSeconds - item.startSeconds : item.durationSeconds;
    if (outputSeconds < elapsed + length) {
      return item.kind === "video" ? item.startSeconds + (outputSeconds - elapsed) : null;
    }
    elapsed += length;
  }
  return null;
}

describe.skipIf(!ffmpegAvailable)("export the sequence revision", () => {
  let directory = "";
  let source = "";
  let projectRoot = "";
  let sequenceId = "";
  let words: SourceWord[] = [];
  let geometry = { width: 160, height: 120, fps: FPS };

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "verbal-s6-"));
    const segments: string[] = [];

    for (const [index, colour] of COLOURS.entries()) {
      const segment = path.join(directory, `second-${index}.mp4`);
      await runCommand("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `color=c=${colour}:s=160x120:r=${FPS}:d=1`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${FREQUENCIES[index]}:duration=1`,
        "-c:v",
        "mpeg4",
        "-q:v",
        "3",
        "-c:a",
        "aac",
        "-shortest",
        segment,
      ]);
      segments.push(segment);
    }

    const list = path.join(directory, "list.txt");
    await writeFile(list, segments.map((segment) => `file '${segment}'`).join("\n"));
    source = path.join(directory, "source.mp4");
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
      "aac",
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
          outcome.status === 422 ? outcome.message : `stale revision ${outcome.revision}`;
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

  /** Exports one item list and reports the probed duration. */
  async function exportTo(outputName: string, items: CompiledItem[]): Promise<number> {
    const output = path.join(projectRoot, "exports", outputName);
    await runExport({
      inputPath: source,
      outputPath: output,
      items,
      hasAudio: true,
      codecs: EXPORT_CODECS,
      video: geometry,
    });
    const info = await probeMedia(runCommand, output);
    expect(info.streams.some((stream) => stream.kind === "audio")).toBe(true);
    return info.durationSeconds ?? Number.NaN;
  }

  it("plays a cut, a move and a gap in the edited order within one frame", async () => {
    const base = currentState();
    const revisionAfterCut = edit({ kind: "cut", targets: cutTargets(base.state, "w2") });

    const afterCut = exportItems(revisionAfterCut);
    const movedSource = afterCut.some(
      (item) => item.kind === "video" && item.startSeconds <= 5 && item.endSeconds >= 6,
    );
    expect(movedSource).toBe(true);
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
    const revision = edit({
      kind: "insertGap",
      at: { itemId: gapClip.id, atSeconds: 1.5 },
      seconds: 0.5,
    });

    const items = exportItems(revision);
    expect(items.some((item) => item.kind === "silence")).toBe(true);
    const expected = compiledDuration(items);
    const duration = await exportTo("edited.mp4", items);

    expect(Math.abs(duration - expected)).toBeLessThan(1 / FPS);

    const sampled: number[] = [];
    for (let second = 0; second < Math.floor(expected); second += 1) {
      const at = second + 0.5;
      const sourceSeconds = sourceTimeAt(items, at);
      const sample = await sampleColour(
        path.join(projectRoot, "exports", "edited.mp4"),
        at,
        directory,
      );
      if (sourceSeconds === null) {
        expect(isNear(sample, [0, 0, 0])).toBe(true);
        sampled.push(-1);
        continue;
      }
      const expectedRgb = await sampleColour(source, sourceSeconds, directory);
      expect(isNear(sample, expectedRgb)).toBe(true);
      sampled.push(second);
    }
    expect(sampled.length).toBe(Math.floor(expected));
  }, 120_000);

  it("keeps the start revision when an edit lands during the export", async () => {
    const start = currentState();
    const items = frameRoundItems(compileSequence(start.state), FPS);
    const expected = compiledDuration(items);
    const output = path.join(projectRoot, "exports", "during-edit.mp4");
    const registry = await JobRegistry.open(createMemoryJobStore(), now);
    const job = await registry.create("export");

    void runExportJob(registry, job.id, async (_report, signal) => {
      await runExport({
        inputPath: source,
        outputPath: output,
        jobId: job.id,
        items,
        hasAudio: true,
        codecs: EXPORT_CODECS,
        video: geometry,
        signal,
      });

      return { outputPath: output, revision: start.revision };
    });

    await vi.waitFor(() => expect(registry.get(job.id)?.status).toBe("running"), {
      timeout: 30_000,
      interval: 20,
    });

    const later = currentState();
    const laterRevision = edit({ kind: "cut", targets: cutTargets(later.state, "w0") });
    expect(laterRevision).toBeGreaterThan(start.revision);

    await vi.waitFor(() => expect(registry.get(job.id)?.status).toBe("done"), {
      timeout: 120_000,
      interval: 50,
    });

    expect(registry.get(job.id)?.result).toMatchObject({ revision: start.revision });
    expect(exportItems(laterRevision)).not.toEqual(items);

    const info = await probeMedia(runCommand, output);
    expect(Math.abs((info.durationSeconds ?? 0) - expected)).toBeLessThan(1 / FPS);
  }, 180_000);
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
