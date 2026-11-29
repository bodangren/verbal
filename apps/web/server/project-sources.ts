import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { ProjectError } from "@verbal/core";
import { ProjectDb, type SourceRow } from "@verbal/core/project-db";
import { importMedia, nodeImportFileSystem, probeMedia, runCommand, type MediaInfo } from "@verbal/media";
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
  /** False keeps the project's active source; the draft job registers in the background. */
  activate?: boolean;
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the stored source for a content hash, or null when the store does
 * not hold those bytes (spec D2a).
 *
 * The store names a source `src_` plus the first 12 hex digits of its hash,
 * so the id is derived and the full hash is verified. A hash stored under
 * another id shape reads as unknown and the caller follows the normal import
 * path, which reuses the same content-addressed file.
 */
export function findSourceByHash(root: string, contentHash: string): SourceRow | null {
  const db = ProjectDb.open(root);
  try {
    return db.sourceByHash(contentHash);
  } finally {
    db.close();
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
 * `assets/sources/<hash><ext>`, written by `importMedia` through its
 * `.part` name and rename. When the bytes already sit at that path, the
 * import placed them and nothing more is written. The result is the stored
 * row, so a reused source reports the mode and path it was created with.
 * The caller passes `locked: true` when it already holds `withProjectLock`
 * for the root.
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
        { activate: options.activate },
      );

      if (options.mode === "copy") {
        const alreadyPlaced = path.resolve(media) === destination;
        const needsCopy =
          !outcome.reused ||
          (outcome.source.mode === "copy" && !(await fileExists(destination)));
        if (!alreadyPlaced && needsCopy) {
          await importMedia(nodeImportFileSystem, {
            mode: "copy",
            sourcePath: media,
            projectRoot: root,
            contentHash,
          });
        }
      }

      return outcome;
    } finally {
      db.close();
    }
  };

  return options.locked === true ? register() : withProjectLock(root, register);
}
