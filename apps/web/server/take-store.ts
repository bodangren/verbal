import path from "node:path";
import { nodeFileSystem, writeFileAtomic, type FileSystem } from "@verbal/core";
import { withProjectLock } from "./project-lock";

export type Take = {
  id: string;
  fileName: string;
  createdAt: string;
  durationSeconds: number;
};

export type TakesDocument = {
  takes: Take[];
};

export const TAKES_DIR = "takes";
export const TAKES_FILE = "takes.json";

export function takeFilePath(root: string, take: Pick<Take, "fileName">): string {
  return path.join(root, TAKES_DIR, take.fileName);
}

/** The normalized MP4 for a take id. */
export function takeMediaPath(root: string, takeId: string): string {
  return path.join(root, TAKES_DIR, `${takeId}.mp4`);
}

/** The raw upload of one upload attempt, relative to the project root. It is kept for retry. */
export function takeUploadRelativePath(takeId: string, uploadId: string): string {
  return path.join(TAKES_DIR, `${takeId}.${uploadId}.upload`);
}

/**
 * True for a stored upload path in the shape this store writes:
 * `takes/<takeId>.<uuid>.upload`. A malformed stored path is never deleted.
 */
export function isTakeUploadPath(value: string, takeId: string): boolean {
  const normalized = path.normalize(value);
  if (path.dirname(normalized) !== TAKES_DIR) {
    return false;
  }
  const prefix = `${takeId}.`;
  const suffix = ".upload";
  const name = path.basename(normalized);
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) {
    return false;
  }
  const uploadId = name.slice(prefix.length, name.length - suffix.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uploadId);
}

/** The word-timestamped transcript for a take id. */
export function takeTranscriptPath(root: string, takeId: string): string {
  return path.join(root, TAKES_DIR, `${takeId}.transcript.json`);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isTake(value: unknown): value is Take {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.trim() !== "" &&
    typeof record.fileName === "string" &&
    record.fileName.trim() !== "" &&
    typeof record.createdAt === "string" &&
    typeof record.durationSeconds === "number" &&
    Number.isFinite(record.durationSeconds)
  );
}

/** Parses a manifest; malformed entries are dropped, not trusted. */
export function parseTakes(raw: string): TakesDocument {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) {
      return { takes: [] };
    }
    const entries = (value as { takes?: unknown }).takes;
    if (!Array.isArray(entries)) {
      return { takes: [] };
    }
    return { takes: entries.filter(isTake) };
  } catch {
    return { takes: [] };
  }
}

export async function readTakes(
  fs: FileSystem = nodeFileSystem,
  root: string,
): Promise<TakesDocument> {
  try {
    return parseTakes(await fs.readFile(path.join(root, TAKES_FILE)));
  } catch (error) {
    if (isNotFound(error)) {
      return { takes: [] };
    }
    throw error;
  }
}

export async function saveTakes(
  fs: FileSystem,
  root: string,
  document: TakesDocument,
): Promise<void> {
  await writeFileAtomic(
    fs,
    path.join(root, TAKES_FILE),
    `${JSON.stringify(document, null, 2)}\n`,
  );
}

/**
 * Adds or replaces one take and writes `takes.json`.
 *
 * The read-modify-write runs inside `withProjectLock`, so two concurrent
 * additions cannot each read an empty manifest and write back one entry.
 */
export async function addTake(
  fs: FileSystem,
  root: string,
  take: Take,
): Promise<TakesDocument> {
  return withProjectLock(root, () => addTakeUnlocked(fs, root, take));
}

/**
 * The manifest read-modify-write without the lock.
 *
 * Use it only inside `withProjectLock` for `root`, where the caller updates the
 * manifest and the project document in one section.
 */
export async function addTakeUnlocked(
  fs: FileSystem,
  root: string,
  take: Take,
): Promise<TakesDocument> {
  const document = await readTakes(fs, root);
  const next = {
    takes: [...document.takes.filter((entry) => entry.id !== take.id), take],
  };
  await saveTakes(fs, root, next);
  return next;
}

export async function removeTake(
  fs: FileSystem,
  root: string,
  id: string,
): Promise<TakesDocument> {
  return withProjectLock(root, async () => {
    const document = await readTakes(fs, root);
    const next = { takes: document.takes.filter((entry) => entry.id !== id) };
    await saveTakes(fs, root, next);
    return next;
  });
}
