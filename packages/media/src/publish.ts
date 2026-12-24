import { createHash } from "node:crypto";
import { promises as nodeFs } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

/**
 * The sibling partial path an atomic publication writes before it renames.
 *
 * The partial keeps the destination's extension so ffmpeg still picks the
 * right muxer, and the job id makes concurrent exports of one destination
 * write to different files.
 */
export function partialPathFor(outputPath: string, jobId: string): string {
  const extension = extname(outputPath);
  const stem = extension === "" ? outputPath : outputPath.slice(0, -extension.length);
  return `${stem}.${jobId}.partial${extension}`;
}

/** The facts of one directory entry that name the file there. */
export type EntryStat = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** The kind of the entry, as `fs.Stats` tells it. */
  isFile?: () => boolean;
  isDirectory?: () => boolean;
  isSymbolicLink?: () => boolean;
};

export type Lstat = (path: string) => Promise<EntryStat>;

/** Reads one directory entry, not the target of a symlink. */
export const lstatEntry: Lstat = (target) => nodeFs.lstat(target);

/**
 * Names the file at a destination: a hash of dev, ino, size and mtimeMs, or
 * null when nothing is there. It reads the entry itself, because a rename
 * replaces the entry and not the target of a symlink. A stat error other than
 * ENOENT throws.
 */
export async function destinationSignature(
  path: string,
  lstat: Lstat = lstatEntry,
): Promise<string | null> {
  let entry: EntryStat;
  try {
    entry = await lstat(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw error;
  }
  return createHash("sha256")
    .update(JSON.stringify([entry.dev, entry.ino, entry.size, entry.mtimeMs]))
    .digest("hex");
}

/**
 * Throws when the destination is not the one that `observed` names: a file
 * appeared, disappeared or changed.
 */
export async function assertDestinationUnchanged(
  path: string,
  observed: string | null,
  lstat?: Lstat,
): Promise<void> {
  if ((await destinationSignature(path, lstat)) !== observed) {
    throw new Error("The destination changed while the export ran. The export did not replace it.");
  }
}

export type PublishOptions = {
  outputPath: string;
  jobId: string;
  /** Writes the content to the partial path. */
  write: (partialPath: string) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
  /** Runs after a successful rename, before the publication resolves. */
  afterRename?: () => Promise<void>;
  /**
   * Runs after `write`, before the rename. Return false to skip the rename and
   * remove the partial, so a cancelled job publishes nothing.
   */
  beforeRename?: () => boolean | Promise<boolean>;
};

/** The publication that holds each destination, by real folder and name. */
const publishing = new Map<string, Promise<void>>();

/**
 * Runs `work` when no other publication in this process holds the destination.
 * A link to the folder names the same destination.
 */
async function alone(outputPath: string, work: () => Promise<void>): Promise<void> {
  const folder = await nodeFs.realpath(dirname(outputPath)).catch(() => resolve(dirname(outputPath)));
  const key = join(folder, basename(outputPath));
  const before = publishing.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const own = new Promise<void>((done) => {
    release = done;
  });
  const last = before.then(() => own);
  publishing.set(key, last);
  await before;
  try {
    await work();
  } finally {
    release();
    if (publishing.get(key) === last) publishing.delete(key);
  }
}

/**
 * Publishes an export atomically.
 *
 * The content lands in a unique partial file next to the destination. The
 * partial is renamed over the destination only after `write` resolves, and
 * `afterRename` runs only after that rename. On any failure the partial is
 * removed and an existing destination is left byte-identical.
 *
 * `beforeRename`, the rename and `afterRename` run for one publication of a
 * destination at a time. `write` runs outside of that, so no render waits.
 */
export async function publishAtomically(options: PublishOptions): Promise<void> {
  const partialPath = partialPathFor(options.outputPath, options.jobId);
  const rename = options.rename ?? ((from: string, to: string) => nodeFs.rename(from, to));
  const unlink =
    options.unlink ??
    (async (path: string) => {
      await nodeFs.unlink(path);
    });

  try {
    await options.write(partialPath);
    await alone(options.outputPath, async () => {
      const proceed = await options.beforeRename?.();
      if (proceed === false) {
        await unlink(partialPath).catch(() => undefined);
        return;
      }
      await rename(partialPath, options.outputPath);
      await options.afterRename?.();
    });
  } catch (error) {
    await unlink(partialPath).catch(() => undefined);
    throw error;
  }
}
