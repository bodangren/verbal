import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { sequenceDuration } from "@verbal/sequence";
import type { FileSystem } from "./atomic";
import { parseProjectDocument } from "./project";
import { PROJECT_DB_FILE, ProjectDb } from "./project-db";

/** One project as the library lists it. */
export type ProjectSummary = {
  root: string;
  name: string;
  hasMedia: boolean;
  /** Words that survive the removals. */
  transcriptWords: number;
  removedWords: number;
  /** Length of the active sequence in seconds; 0 without a source. */
  durationSeconds: number;
  createdAt: string;
  /** True for a folder with `project.json` only; open it read-only. */
  oldVersion?: boolean;
  /** True when the folder holds a project.db that cannot be opened. */
  damaged?: boolean;
  /** Why the project cannot be opened; set with `damaged`. */
  error?: string;
};

export type LibraryDeps = {
  /** Kept so callers keep their shape; the store reads real disk directly. */
  fs: FileSystem;
  /** Immediate subdirectory names of a folder. */
  listDirectory: (directory: string) => Promise<string[]>;
};

/** Reads the name and date from an old `project.json`, or falls back to the folder. */
async function readOldSummary(root: string): Promise<{ name: string; createdAt: string }> {
  try {
    const raw = await readFile(path.join(root, "project.json"), "utf8");
    const document = parseProjectDocument(raw);
    return { name: document.name, createdAt: document.createdAt };
  } catch {
    return { name: path.basename(root), createdAt: "1970-01-01T00:00:00.000Z" };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Summarises the projects one level below a folder.
 *
 * A folder is a project when it holds a `project.db`. A folder with a
 * `project.json` only is an old project: it lists with `oldVersion` instead
 * of failing the scan. A project.db that cannot be opened lists with
 * `damaged` and its error, and the other rows stay. Any other folder is
 * skipped. A missing transcript costs the word counts, not the row, since
 * the project is still openable and transcribable.
 */
export async function scanLibrary(
  folder: string,
  deps: LibraryDeps,
): Promise<ProjectSummary[]> {
  const entries = await deps.listDirectory(folder);
  const summaries: ProjectSummary[] = [];

  for (const entry of entries) {
    const root = path.join(folder, entry);

    if (existsSync(path.join(root, PROJECT_DB_FILE))) {
      let db: ProjectDb | null = null;
      try {
        db = ProjectDb.open(root);
        const row = db.project();
        const source = db.activeSource();
        const view = db.view();
        const transcript = db.readTranscriptView();
        summaries.push({
          root,
          name: row.name,
          hasMedia: source !== null,
          transcriptWords: transcript ? transcript.words.length - transcript.removedWordIds.length : 0,
          removedWords: transcript ? transcript.removedWordIds.length : 0,
          durationSeconds: sequenceDuration({
            sequenceId: view.sequenceId ?? "",
            sourceId: view.sourceId ?? "",
            sourceDurationSeconds: 0,
            items: view.items,
            paragraphBreaks: view.paragraphBreaks,
          }),
          createdAt: row.createdAt,
        });
      } catch (error) {
        summaries.push({
          root,
          name: entry,
          hasMedia: false,
          transcriptWords: 0,
          removedWords: 0,
          durationSeconds: 0,
          createdAt: "1970-01-01T00:00:00.000Z",
          damaged: true,
          error: messageOf(error),
        });
      } finally {
        db?.close();
      }
      continue;
    }

    if (existsSync(path.join(root, "project.json"))) {
      const old = await readOldSummary(root);
      summaries.push({
        root,
        name: old.name,
        hasMedia: false,
        transcriptWords: 0,
        removedWords: 0,
        durationSeconds: 0,
        createdAt: old.createdAt,
        oldVersion: true,
      });
    }
  }

  return summaries.sort((left, right) => {
    if (left.createdAt !== right.createdAt) {
      return left.createdAt < right.createdAt ? 1 : -1;
    }
    return left.name.localeCompare(right.name);
  });
}
