import { createHash } from "node:crypto";
import path from "node:path";
import { constants, createReadStream, promises as nodeFs } from "node:fs";
import { projectPaths } from "@verbal/core";

export type MediaErrorCode = "invalid-filename" | "invalid-source" | "invalid-option";

/** Error raised by media import operations. */
export class MediaError extends Error {
  readonly code: MediaErrorCode;

  constructor(code: MediaErrorCode, message: string) {
    super(message);
    this.name = "MediaError";
    this.code = code;
  }
}

/** File operations needed to bring a file into a project. */
export interface ImportFileSystem {
  mkdir(path: string): Promise<void>;
  /**
   * Copies a file. With `exclusive`, an existing destination rejects with
   * `EEXIST` and leaves both files unchanged.
   */
  copyFile(from: string, to: string, exclusive?: boolean): Promise<void>;
  /** SHA-256 of a file, read as a stream so a large video never sits in memory. */
  sha256(path: string): Promise<string>;
  /** Size of a file in bytes, or null when the file does not exist. */
  size(path: string): Promise<number | null>;
  /** Removes a file. A missing file is fine. */
  remove(path: string): Promise<void>;
  /** Renames a file over an existing destination. */
  rename(from: string, to: string): Promise<void>;
  /** Flushes a file's bytes to disk before it is renamed into place. */
  sync(path: string): Promise<void>;
}

export type ImportMode = "copy" | "reference";

/** Production file operations for import. */
export const nodeImportFileSystem: ImportFileSystem = {
  async mkdir(path: string): Promise<void> {
    await nodeFs.mkdir(path, { recursive: true });
  },

  async copyFile(from: string, to: string, exclusive = false): Promise<void> {
    await nodeFs.copyFile(from, to, exclusive ? constants.COPYFILE_EXCL : 0);
  },

  sha256(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      createReadStream(path)
        .on("data", (chunk) => hash.update(chunk))
        .on("error", reject)
        .on("end", () => resolve(hash.digest("hex")));
    });
  },

  async size(path: string): Promise<number | null> {
    try {
      return (await nodeFs.stat(path)).size;
    } catch {
      return null;
    }
  },

  async remove(path: string): Promise<void> {
    await nodeFs.rm(path, { force: true });
  },

  async rename(from: string, to: string): Promise<void> {
    await nodeFs.rename(from, to);
  },

  async sync(path: string): Promise<void> {
    const handle = await nodeFs.open(path, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

export type ImportRequest = {
  mode: ImportMode;
  sourcePath: string;
  projectRoot: string;
  /** Overrides the destination file name; must not contain a path. */
  fileName?: string;
  /** A SHA-256 the caller already computed, so the import does not hash the file again. */
  contentHash?: string;
};

export type ImportResult =
  | { mode: "copy"; assetPath: string; absolutePath: string; hash: string }
  | { mode: "reference"; externalPath: string };

function safeFileName(candidate: string): string {
  if (candidate.trim() === "") {
    throw new MediaError("invalid-filename", "file name must not be empty");
  }

  const base = path.basename(candidate);
  if (base !== candidate || base === "." || base === "..") {
    throw new MediaError("invalid-filename", `file name must not contain a path: ${candidate}`);
  }

  return base;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/**
 * Brings a media file into a project (spec D2a).
 *
 * `copy` hashes the original file first, then writes it to a `.part` name
 * beside its content-addressed path, flushes it, and renames it into place.
 * An interrupted copy therefore never sits at the final name: a destination
 * that exists must match the original's size, and a short one is replaced.
 * A stale `.part` is removed before the copy. The name is the hash, so a
 * complete destination is reused and two different files with the same name
 * become two sources. No hard link is made, so the stored bytes never share
 * an inode with the user's file. `reference` leaves the file where it is and
 * returns an absolute external path, so large footage does not get duplicated.
 */
export async function importMedia(
  fs: ImportFileSystem,
  request: ImportRequest,
): Promise<ImportResult> {
  if (request.mode === "reference") {
    if (!path.isAbsolute(request.sourcePath)) {
      throw new MediaError(
        "invalid-source",
        `reference imports require an absolute path: ${request.sourcePath}`,
      );
    }
    return { mode: "reference", externalPath: path.resolve(request.sourcePath) };
  }

  const fileName = safeFileName(request.fileName ?? path.basename(request.sourcePath));
  const source = path.resolve(request.sourcePath);
  const hash = request.contentHash ?? (await fs.sha256(source));
  const sourceSize = await fs.size(source);
  if (sourceSize === null) {
    throw errno("ENOENT", `no such file: ${source}`);
  }

  const stored = `${hash}${path.extname(fileName)}`;
  const paths = projectPaths(request.projectRoot);
  const destination = path.join(paths.assets, "sources", stored);
  const assetPath = path.posix.join("assets", "sources", stored);
  const part = `${destination}.part`;

  await fs.mkdir(path.join(paths.assets, "sources"));

  // A destination of the same size already holds these bytes; a short one is
  // the remains of an interrupted copy and must be replaced.
  const currentSize = await fs.size(destination);
  if (currentSize !== sourceSize) {
    await fs.remove(part);
    try {
      await fs.copyFile(source, part, true);
    } catch (error) {
      // Another writer is placing these same bytes; its rename completes them.
      if (!isErrno(error, "EEXIST")) throw error;
      return { mode: "copy", assetPath, absolutePath: destination, hash };
    }
    await fs.sync(part);
    await fs.rename(part, destination);
  }

  return { mode: "copy", assetPath, absolutePath: destination, hash };
}
