/**
 * Test helper: a real project folder with a `project.db`, an optional media
 * source and an optional transcript version. Server tests use it instead of
 * writing `project.json` or `transcript.json` fixtures, which no longer exist.
 *
 * Not a test file itself; tests import it.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectDb } from "@verbal/core/project-db";
import type { SourceWord } from "@verbal/sequence";

export type TestProjectOptions = {
  name?: string;
  /** A media file to register as the active source. Its bytes need not be real media. */
  media?: {
    fileName?: string;
    bytes?: string | Buffer;
    durationSeconds?: number;
    hasVideo?: boolean;
    hasAudio?: boolean;
  };
  /** Words for a first transcript version of the source (requires `media`). */
  words?: SourceWord[];
  engine?: string;
  language?: string;
  /** Folder to create the project in; defaults to a new temp folder. */
  parent?: string;
};

export type TestProject = {
  root: string;
  /** Absolute path of the media file, when `media` was given. */
  mediaPath: string | null;
  sourceId: string | null;
  sequenceId: string | null;
  /** Opens the project database; the caller closes it. */
  open(): ProjectDb;
  /** Removes the temp folder. */
  cleanup(): void;
};

/** Words "w0".."w{n-1}", 0.4 s long with 0.1 s gaps, for quick fixtures. */
export function sampleWords(texts: readonly string[], startSeconds = 0): SourceWord[] {
  return texts.map((text, index) => ({
    id: `w${index}`,
    text,
    start: Number((startSeconds + index * 0.5).toFixed(6)),
    end: Number((startSeconds + index * 0.5 + 0.4).toFixed(6)),
  }));
}

/** Creates a project on real disk under `TMPDIR` (or `options.parent`). */
export function makeTestProject(options: TestProjectOptions = {}): TestProject {
  const parent =
    options.parent ?? mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-test-"));
  const root = path.join(parent, "project");
  const db = ProjectDb.create(root, { name: options.name ?? "Test project" });
  let mediaPath: string | null = null;
  let sourceId: string | null = null;
  let sequenceId: string | null = null;

  try {
    if (options.media !== undefined) {
      const bytes = options.media.bytes ?? `media:${options.media.fileName ?? "clip.mp4"}`;
      const contentHash = createHash("sha256").update(bytes).digest("hex");
      const extension = path.extname(options.media.fileName ?? "clip.mp4") || ".mp4";
      const relative = path.posix.join("assets", "sources", `${contentHash}${extension}`);
      mediaPath = path.join(root, relative);
      mkdirSync(path.dirname(mediaPath), { recursive: true });
      writeFileSync(mediaPath, bytes);
      const added = db.addSource({
        contentHash,
        path: relative,
        mode: "copy",
        sizeBytes: Buffer.byteLength(bytes),
        mtimeMs: 0,
        durationSeconds: options.media.durationSeconds ?? 10,
        hasVideo: options.media.hasVideo ?? true,
        hasAudio: options.media.hasAudio ?? true,
      });
      sourceId = added.source.id;
      sequenceId = added.sequenceId;
      if (options.words !== undefined) {
        db.addTranscriptVersion(sourceId, {
          engine: options.engine ?? "test",
          language: options.language ?? "en",
          words: options.words,
        });
      }
    } else if (options.words !== undefined) {
      throw new Error("makeTestProject: words need media");
    }
  } finally {
    db.close();
  }

  return {
    root,
    mediaPath,
    sourceId,
    sequenceId,
    open: () => ProjectDb.open(root),
    cleanup: () => rmSync(parent, { recursive: true, force: true }),
  };
}
