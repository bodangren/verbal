import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, nodeFileSystem } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { probeMedia, runCommand, runExport } from "@verbal/media";
import {
  compiledDuration,
  compileSequence,
  project,
  resolveCut,
  type SourceWord,
} from "@verbal/sequence";
import { registerProjectMedia } from "./project-sources";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");

describe.skipIf(!ffmpegAvailable)("end to end: import → transcript → cut → export", () => {
  let directory = "";
  let source = "";

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "verbal-e2e-"));
    source = path.join(directory, "source.mp4");

    await runCommand("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x120:rate=10:duration=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      "-c:v",
      "mpeg4",
      "-q:v",
      "5",
      "-c:a",
      "aac",
      "-shortest",
      source,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (directory !== "") {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("creates a project, imports media, cuts a word through the store, and exports the sequence", async () => {
    const projectRoot = path.join(directory, "project");
    await createProject(nodeFileSystem, projectRoot, { name: "E2E" });

    const registered = await registerProjectMedia(projectRoot, source, { mode: "copy" });
    expect(registered.reused).toBe(false);

    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 0, end: 0.5 },
      { id: "w1", text: "drop", start: 0.6, end: 1 },
      { id: "w2", text: "two", start: 1.5, end: 3 },
    ];

    const db = ProjectDb.open(projectRoot);
    try {
      db.addTranscriptVersion(registered.source.id, { engine: "test", language: "en", words });
      const before = db.stateAt(registered.sequenceId, 0);
      if (before === null) throw new Error("expected the initial sequence state");

      const view = project(before, words);
      const dropKey = view.find((word) => word.wordId === "w1")?.key;
      if (dropKey === undefined) throw new Error("expected the word to cut");
      const targets = resolveCut(before, view, words, [dropKey]);
      if (!Array.isArray(targets)) throw new Error(targets.message);

      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: registered.sequenceId,
          expectedRevision: 0,
          op: { kind: "cut", targets },
        },
        'cut "drop"',
      );
      expect(outcome.status).toBe(200);

      const after = db.stateAt(registered.sequenceId, 1);
      if (after === null) throw new Error("expected revision 1");
      const items = compileSequence(after);
      expect(items.length).toBe(2);

      const output = path.join(projectRoot, "exports", "cut.mp4");
      await runExport({
        inputPath: path.join(projectRoot, registered.source.path),
        outputPath: output,
        items,
        hasAudio: true,
        codecs: { videoCodec: "mpeg4", videoArgs: ["-q:v", "5"] },
      });

      const info = await probeMedia(runCommand, output);
      expect(info.durationSeconds).not.toBeNull();
      expect(info.durationSeconds ?? 0).toBeCloseTo(compiledDuration(items), 0);
      expect(info.streams.some((stream) => stream.kind === "audio")).toBe(true);
    } finally {
      db.close();
    }
  }, 60_000);
});
