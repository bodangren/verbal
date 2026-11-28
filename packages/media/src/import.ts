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
};

export type ImportRequest = {
  mode: ImportMode;
  sourcePath: string;
  projectRoot: string;
  /** Overrides the destination file name; must not contain a path. */
  fileName?: string;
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

/**
 * Brings a media file into a project (spec D2a).
 *
 * `copy` hashes the original file first, then places it once at
 * `assets/sources/<hash><ext>` with an exclusive copy. The name is the hash,
 * so an existing destination already holds these bytes and is reused: a
 * repeated import copies nothing, and two different files with the same name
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
  const hash = await fs.sha256(source);
  const stored = `${hash}${path.extname(fileName)}`;
  const paths = projectPaths(request.projectRoot);
  const destination = path.join(paths.assets, "sources", stored);
  const assetPath = path.posix.join("assets", "sources", stored);

  await fs.mkdir(path.join(paths.assets, "sources"));

  try {
    await fs.copyFile(source, destination, true);
  } catch (error) {
    if (!isErrno(error, "EEXIST")) {
      throw error;
    }
  }

  return { mode: "copy", assetPath, absolutePath: destination, hash };
}
