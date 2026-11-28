import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sequenceDuration } from "@verbal/sequence";
import {
  parseProjectDocument,
  ProjectError,
} from "@verbal/core";
import { PROJECT_DB_FILE, ProjectDb } from "@verbal/core/project-db";

/** What a project row shows without opening it. */
export type FsEntrySummary = {
  /** Name from the project database, which can differ from the folder name. */
  name: string;
  transcriptWords: number;
  hasMedia: boolean;
  createdAt: string;
  /** End of the active sequence in seconds; 0 without a source. */
  durationSeconds: number;
  /** True for a folder with `project.json` only; open it read-only. */
  oldVersion?: boolean;
  /** True when the folder holds a project.db that cannot be opened. */
  damaged?: boolean;
  /** Why the project cannot be opened; set with `damaged`. */
  error?: string;
};

export type FsEntryKind = "directory" | "file";

export type FsEntry = {
  name: string;
  path: string;
  isProject: boolean;
  kind: FsEntryKind;
  /** True for a file the media importer can take. */
  isMedia?: boolean;
  summary?: FsEntrySummary;
};

export type FsListOptions = {
  /** List media files beside folders, for the import picker. */
  includeFiles?: boolean;
};

/** Extensions the importer accepts; the picker lists only these files. */
export const MEDIA_EXTENSIONS = new Set([
  ".mp4", ".webm", ".mov", ".mkv", ".m4v", ".avi",
  ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus",
]);

export function isMediaFile(name: string): boolean {
  return MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase());
}

export type FsListing = {
  path: string;
  /** Null at the filesystem root. */
  parent: string | null;
  entries: FsEntry[];
};

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The row a folder with an unopenable project.db gets. */
function damagedSummary(directory: string, error: unknown): FsEntrySummary {
  return {
    name: path.basename(directory),
    transcriptWords: 0,
    hasMedia: false,
    createdAt: "1970-01-01T00:00:00.000Z",
    durationSeconds: 0,
    damaged: true,
    error: messageOf(error),
  };
}

/**
 * Reads a folder's project metadata from its `project.db`, or null when it is
 * not a project. A folder with a `project.json` only is an old project: it
 * lists with `oldVersion` instead of failing the browse. A project.db that
 * cannot be opened lists with `damaged` and its error, and the other rows
 * stay.
 *
 * The summary is best-effort: a missing transcript costs the word count, not
 * the row, because the project is still openable and transcribable.
 */
async function summariseProject(directory: string): Promise<FsEntrySummary | null> {
  if (!existsSync(path.join(directory, PROJECT_DB_FILE))) {
    return summariseOldProject(directory);
  }

  let db: ProjectDb;
  try {
    db = ProjectDb.open(directory);
  } catch (error) {
    return damagedSummary(directory, error);
  }

  try {
    const row = db.project();
    const source = db.activeSource();
    const view = db.view();
    const transcript = db.readTranscriptView();
    return {
      name: row.name,
      transcriptWords: transcript
        ? transcript.words.length - transcript.removedWordIds.length
        : 0,
      hasMedia: source !== null,
      createdAt: row.createdAt,
      durationSeconds: sequenceDuration({
        sequenceId: view.sequenceId ?? "",
        sourceId: view.sourceId ?? "",
        sourceDurationSeconds: 0,
        items: view.items,
        paragraphBreaks: view.paragraphBreaks,
      }),
    };
  } catch (error) {
    return damagedSummary(directory, error);
  } finally {
    db.close();
  }
}

/** Summarises an old folder, or null when it holds no `project.json` either. */
async function summariseOldProject(directory: string): Promise<FsEntrySummary | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(directory, "project.json"), "utf8");
  } catch {
    return null;
  }

  let name = path.basename(directory);
  let createdAt = "1970-01-01T00:00:00.000Z";
  try {
    const document = parseProjectDocument(raw);
    name = document.name;
    createdAt = document.createdAt;
  } catch {
    // Best effort: the folder is still an old project.
  }

  return {
    name,
    transcriptWords: 0,
    hasMedia: false,
    createdAt,
    durationSeconds: 0,
    oldVersion: true,
  };
}

/**
 * Lists the subdirectories of one folder so a user can browse to a project.
 *
 * Directories that hold a project database are flagged, which is what lets the UI
 * offer "open" on a project and "enter" on everything else — no path typing.
 * Local-only by design: the server binds to localhost, and this endpoint exists
 * so the page never needs a native file dialog it cannot use.
 */
export function createFsApi(
  overrides: {
    home?: () => string;
    list?: (directory: string, options?: FsListOptions) => Promise<FsEntry[]>;
  } = {},
) {
  const home = overrides.home ?? (() => os.homedir());

  const list =
    overrides.list ??
    (async (directory: string, options?: FsListOptions): Promise<FsEntry[]> => {
      const dirents = await readdir(directory, { withFileTypes: true });

      // Hidden entries are configuration, not work you came here to open.
      const directories = dirents
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((name) => !name.startsWith("."));

      const files = options?.includeFiles
        ? dirents
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
            .filter((name) => !name.startsWith(".") && isMediaFile(name))
        : [];

      const directoryEntries = await Promise.all(
        directories.map(async (name): Promise<FsEntry> => {
          const childPath = path.join(directory, name);
          const summary = await summariseProject(childPath);
          return summary === null
            ? { name, path: childPath, isProject: false, kind: "directory" }
            : { name, path: childPath, isProject: true, kind: "directory", summary };
        }),
      );

      const fileEntries: FsEntry[] = files.map((name) => ({
        name,
        path: path.join(directory, name),
        isProject: false,
        kind: "file",
        isMedia: true,
      }));

      // Projects first, then folders, then media files: the order of intent.
      return [...directoryEntries, ...fileEntries].sort((left, right) => {
        const rank = (entry: FsEntry) =>
          entry.isProject ? 0 : entry.kind === "directory" ? 1 : 2;
        if (rank(left) !== rank(right)) {
          return rank(left) - rank(right);
        }
        return left.name.localeCompare(right.name);
      });
    });

  return {
    async listing(
      requested: string | undefined,
      options: FsListOptions = {},
    ): Promise<FsListing> {
      const target = requested === undefined || requested.trim() === "" ? home() : requested;

      if (!path.isAbsolute(target)) {
        throw new ProjectError("invalid-path", "path must be an absolute folder");
      }

      let entries: FsEntry[];
      try {
        entries = await list(target, options);
      } catch (error) {
        if (isNotFound(error)) {
          throw new ProjectError("not-found", `no folder at ${target}`);
        }
        throw error;
      }

      const normalised = path.resolve(target);
      return {
        path: normalised,
        parent: normalised === path.parse(normalised).root ? null : path.dirname(normalised),
        entries,
      };
    },
  };
}
