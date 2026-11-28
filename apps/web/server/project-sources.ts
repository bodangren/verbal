import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, stat } from "node:fs/promises";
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

/**
 * Places the bytes at the destination once.
 *
 * A hard link costs no space; when that is impossible, a copy keeps the two
 * files separate. An existing destination is never overwritten: the content
 * hash already names it.
 */
async function placeCopy(sourcePath: string, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });

  try {
    await link(sourcePath, destination);
    return;
  } catch (error) {
    if (isErrno(error, "EEXIST")) return;
  }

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
 * The hash is read before any copy. A known hash reuses its source and
 * sequence and copies nothing. A new copy lives at
 * `assets/sources/<hash><ext>`; an external source keeps its absolute path.
 * The new source becomes active. The caller passes `locked: true` when it
 * already holds `withProjectLock` for the root.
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
  const contentHash = await hashFile(media);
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

  const register = async (): Promise<RegisterProjectMediaResult> => {
    const db = ProjectDb.open(root);
    try {
      if (options.mode === "copy") {
        await placeCopy(media, path.join(root, relativePath));
      }
      return db.addSource(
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
    } finally {
      db.close();
    }
  };

  return options.locked === true ? register() : withProjectLock(root, register);
}
