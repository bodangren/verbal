/**
 * The documents of a project, the folders of its recordings and each file that
 * a source row names are never an export destination (spec FR9).
 *
 * Both export routes check the requested path and the final path, before they
 * ask for consent to replace a file.
 */
import { realpath as nodeRealpath, stat } from "node:fs/promises";
import path from "node:path";
import { resolveInsideProject } from "@verbal/core";
import { ProjectDb, type SourceRow } from "@verbal/core/project-db";
import { ExportError, resolveDestinationRealPath, resolveExportDestination } from "@verbal/media";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";

const PROJECT_DOCUMENTS = [
  "project.json",
  "project.db",
  "project.db-wal",
  "project.db-shm",
  "storyboard.json",
];

/** The folders of a project that hold the recordings and the other sources. */
const RECORDING_FOLDERS = ["takes", "assets"];

/** The entry at `target`, or null when nothing is there. */
async function entryOf(target: string) {
  try {
    return await stat(target);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** True when a folder above `target` is `folder`: by real path or as the same entry. */
async function isBelow(target: string, folder: string): Promise<boolean> {
  const same = await entryOf(folder);
  let above = path.dirname(target);
  for (;;) {
    if (above === folder) return true;
    if (same !== null) {
      const entry = await entryOf(above);
      if (entry !== null && entry.dev === same.dev && entry.ino === same.ino) return true;
    }
    if (path.dirname(above) === above) return false;
    above = path.dirname(above);
  }
}

/** True when the destination is in a recording folder, or a link leads into one. */
async function inRecordingFolder(
  realRoot: string,
  destination: string,
  realpath: (path: string) => Promise<string>,
): Promise<boolean> {
  // The entry that a rename replaces, and the file that a link at it names.
  const places = [
    path.join(
      await resolveDestinationRealPath(path.dirname(destination), realpath),
      path.basename(destination),
    ),
    await resolveDestinationRealPath(destination, realpath),
  ];
  for (const name of RECORDING_FOLDERS) {
    const folder = await resolveDestinationRealPath(path.join(realRoot, name), realpath);
    for (const place of places) {
      if (await isBelow(place, folder)) return true;
    }
  }
  return false;
}

function refusal(error: unknown): ApiResponse {
  if (error instanceof ExportError) {
    return { status: 400, body: { error: error.message } };
  }
  return failure(error);
}

/**
 * Answers 400 when a destination is a document of the project: the same real
 * path, or the same file. A document that does not exist yet counts too.
 */
export async function refuseProjectDocument(
  root: string,
  destinations: readonly string[],
  realpath: (path: string) => Promise<string> = nodeRealpath,
): Promise<ApiResponse | undefined> {
  try {
    // An absent document has no real path, so the folder must give it.
    const realRoot = await realpath(root);
    for (const name of PROJECT_DOCUMENTS) {
      for (const destination of destinations) {
        await resolveExportDestination(path.join(realRoot, name), destination, realpath, {
          aliasMessage: "outputPath must not be a project document",
        });
      }
    }
    return undefined;
  } catch (error) {
    return refusal(error);
  }
}

const RECORDING_MESSAGE = "This file is a recording of this project. Choose another name.";

/** The path that a source row names; null for a row that names no file. */
function recordingPath(root: string, source: SourceRow): string | null {
  if (source.mode !== "copy") return path.resolve(source.path);
  try {
    return resolveInsideProject(root, source.path);
  } catch {
    return null;
  }
}

/**
 * True when a destination is the file of a source row, active or not: the same
 * real path, or the same file.
 *
 * A recording that is missing or cannot be read still has its path. It does not
 * stop an export to another file.
 */
async function isRecording(
  root: string,
  destinations: readonly string[],
  realpath: (path: string) => Promise<string>,
): Promise<boolean> {
  const db = ProjectDb.open(root);
  let sources: SourceRow[];
  try {
    sources = db.sources();
  } finally {
    db.close();
  }
  const recordings = await Promise.all(
    sources.map(async (source) => {
      const named = recordingPath(root, source);
      if (named === null) return null;
      return {
        named,
        real: await resolveDestinationRealPath(named, realpath).catch(() => named),
        entry: await entryOf(named).catch(() => null),
      };
    }),
  );
  for (const destination of destinations) {
    const real = await resolveDestinationRealPath(destination, realpath);
    const entry = await entryOf(destination);
    for (const recording of recordings) {
      if (recording === null) continue;
      if (recording.real === real || recording.named === path.resolve(destination)) return true;
      if (entry !== null && recording.entry !== null &&
        entry.dev === recording.entry.dev && entry.ino === recording.entry.ino) {
        return true;
      }
    }
  }
  return false;
}

/** Answers 400 when a destination is a recording of the project. */
export async function refuseRecordingFile(
  root: string,
  destinations: readonly string[],
  realpath: (path: string) => Promise<string> = nodeRealpath,
): Promise<ApiResponse | undefined> {
  try {
    return (await isRecording(root, destinations, realpath))
      ? { status: 400, body: { error: RECORDING_MESSAGE } }
      : undefined;
  } catch (error) {
    return refusal(error);
  }
}

/**
 * The check of a running job directly before it publishes, in its fixed order.
 *
 * The recordings come first: a person can link a file while the export runs,
 * and to read them takes time. The consent comes last, so a file that changes
 * during that time stays. The caller goes on to `beginPublish` and the rename
 * with no other await.
 */
export function publishCheck(
  root: string,
  destinations: readonly string[],
  checkConsent: () => Promise<void>,
  realpath: (path: string) => Promise<string> = nodeRealpath,
): () => Promise<void> {
  return async () => {
    if (await isRecording(root, destinations, realpath)) {
      throw new ExportError("invalid-option", RECORDING_MESSAGE);
    }
    await checkConsent();
  };
}

/**
 * Answers 400 when a destination is in a recording folder of the project. A
 * route calls this after its input-file checks, so their answers stay.
 */
export async function refuseRecordingFolder(
  root: string,
  destinations: readonly string[],
  realpath: (path: string) => Promise<string> = nodeRealpath,
): Promise<ApiResponse | undefined> {
  try {
    const realRoot = await realpath(root);
    for (const destination of destinations) {
      if (await inRecordingFolder(realRoot, destination, realpath)) {
        return {
          status: 400,
          body: { error: "Verbal keeps your recordings in this folder. Choose another folder." },
        };
      }
    }
    return undefined;
  } catch (error) {
    return refusal(error);
  }
}
