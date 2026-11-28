import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { ProjectError } from "@verbal/core";
import { ProjectDb, type SourceRow } from "@verbal/core/project-db";
import { probeMedia, runCommand, type MediaInfo } from "@verbal/media";
import { withProjectLock } from "./project-lock";

/** The summary of one media file that a source stores. */
export type MediaProbeResult = {
  durationSeconds: number;
  hasVideo: boolean;
  hasAudio: boolean;
};

/** Reads the duration and streams of a media file. Tests inject a stub. */
export type MediaProbe = (filePath: string) => Promise<MediaProbeResult>;

/** Options for registering a media file as a project source. */
export type RegisterProjectMediaOptions = {
  /** `copy` stores the bytes under `assets/sources`; `external` keeps the path. */
  mode: "copy" | "external";
  /** Overrides the ffprobe summary; tests inject a stub. */
  probe?: MediaProbe;
  /** Injectable clock for the source's creation time. */
  now?: () => Date;
  /** True when the caller already holds the project lock (the lock is not re-entrant). */
  locked?: boolean;
  /** A SHA-256 the caller already computed for the file, so an import does not hash it twice. */
  contentHash?: string;
};

/** The source, its one-clip sequence, and whether the bytes were already known. */
export type RegisterProjectMediaResult = {
  source: SourceRow;
  sequenceId: string;
  reused: boolean;
};

/** Reads a media file's SHA-256 without loading the whole file. */
function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies the bytes to their content-addressed path once (spec D2a).
 *
 * An exclusive copy never overwrites: the destination name is the hash, so an
 * existing file already holds these bytes. No hard link is made, so the stored
 * source never shares an inode with the user's file.
 */
async function placeCopy(sourcePath: string, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });

  try {
    await copyFile(sourcePath, destination, constants.COPYFILE_EXCL);
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
}

/** Turns a probe result into the summary a source stores. */
export function summariseMediaInfo(info: MediaInfo): MediaProbeResult {
  return {
    durationSeconds: info.durationSeconds ?? 0,
    hasVideo: info.streams.some((stream) => stream.kind === "video"),
    hasAudio: info.streams.some((stream) => stream.kind === "audio"),
  };
}

async function probeWithFfprobe(filePath: string): Promise<MediaProbeResult> {
  return summariseMediaInfo(await probeMedia(runCommand, filePath));
}

/**
 * Registers a media file as a project source (spec D2 and D2a).
 *
 * The store's hash lookup runs first: a hash it already knows reuses its
 * source and sequence and places no copy. Only a new hash gains a copy at
 * `assets/sources/<hash><ext>`. When the bytes already sit at that path (the
 * import placed them) but the store keeps an external source, the file names
 * nobody and is removed. The result is the stored row, so a reused source
 * reports the mode and path it was created with. The caller passes
 * `locked: true` when it already holds `withProjectLock` for the root.
 */
export async function registerProjectMedia(
  root: string,
  mediaPath: string,
  options: RegisterProjectMediaOptions,
): Promise<RegisterProjectMediaResult> {
  if (!path.isAbsolute(mediaPath)) {
    throw new ProjectError("invalid-path", `media paths must be absolute: ${mediaPath}`);
  }

  const media = path.resolve(mediaPath);
  const contentHash = options.contentHash ?? (await hashFile(media));
  const info = await stat(media);
  const probe = options.probe ?? probeWithFfprobe;
  const summary = await probe(media);

  if (!Number.isFinite(summary.durationSeconds) || summary.durationSeconds <= 0) {
    throw new ProjectError("invalid-document", "the media file has no duration");
  }

  const relativePath = path.posix.join(
    "assets",
    "sources",
    `${contentHash}${path.extname(media)}`,
  );
  const storedPath = options.mode === "copy" ? relativePath : media;
  const destination = path.join(root, relativePath);

  const register = async (): Promise<RegisterProjectMediaResult> => {
    const db = ProjectDb.open(root);
    try {
      // addSource holds the hash lookup, so placement below runs only for a
      // hash the store does not know.
      const outcome = db.addSource(
        {
          contentHash,
          path: storedPath,
          mode: options.mode,
          sizeBytes: info.size,
          mtimeMs: Math.round(info.mtimeMs),
          durationSeconds: summary.durationSeconds,
          hasVideo: summary.hasVideo,
          hasAudio: summary.hasAudio,
        },
        options.now,
      );

      if (options.mode === "copy") {
        if (path.resolve(media) === destination) {
          if (outcome.source.mode === "external") {
            await rm(destination, { force: true });
          }
        } else if (
          !outcome.reused ||
          (outcome.source.mode === "copy" && !(await fileExists(destination)))
        ) {
          await placeCopy(media, destination);
        }
      }

      // Report the stored row: a reused source keeps the mode and path it was
      // created with, so the caller never sees a "copy" pointing outside the
      // project.
      return outcome;
    } finally {
      db.close();
    }
  };

  return options.locked === true ? register() : withProjectLock(root, register);
}
