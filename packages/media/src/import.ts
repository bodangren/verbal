import { createHash } from "node:crypto";
import path from "node:path";
import { createReadStream, promises as nodeFs } from "node:fs";
import { projectPaths } from "@verbal/core";

export type MediaErrorCode =
  | "invalid-filename"
  | "invalid-source"
  | "invalid-option"
  | "already-exists";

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
  copyFile(from: string, to: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Size of a file in bytes, so an existing destination can be compared cheaply. */
  size(path: string): Promise<number>;
  /** SHA-256 of a file, read as a stream so a large video never sits in memory. */
  sha256(path: string): Promise<string>;
}

export type ImportMode = "copy" | "reference";

/** Production file operations for import. */
export const nodeImportFileSystem: ImportFileSystem = {
  async mkdir(path: string): Promise<void> {
    await nodeFs.mkdir(path, { recursive: true });
  },

  async copyFile(from: string, to: string): Promise<void> {
    await nodeFs.copyFile(from, to);
  },

  async exists(path: string): Promise<boolean> {
    try {
      await nodeFs.access(path);
      return true;
    } catch {
      return false;
    }
  },

  async size(path: string): Promise<number> {
    return (await nodeFs.stat(path)).size;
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
  | { mode: "copy"; assetPath: string; absolutePath: string }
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

/**
 * Brings a media file into a project.
 *
 * `copy` places the file under `assets/` and returns a project-relative path.
 * `reference` leaves the file where it is and returns an absolute external
 * path, so large footage does not get duplicated. An existing destination with
 * the same bytes is a reuse; different bytes stay an error.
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

  const source = path.resolve(request.sourcePath);
  const fileName = safeFileName(request.fileName ?? path.basename(source));
  const paths = projectPaths(request.projectRoot);
  const destination = path.join(paths.assets, fileName);
  const assetPath = path.posix.join("assets", fileName);

  await fs.mkdir(paths.assets);

  if (await fs.exists(destination)) {
    if (await hasSameContent(fs, source, destination)) {
      return { mode: "copy", assetPath, absolutePath: destination };
    }
    throw new MediaError("already-exists", `asset already exists: ${fileName}`);
  }

  await fs.copyFile(source, destination);

  return {
    mode: "copy",
    assetPath,
    absolutePath: destination,
  };
}

/**
 * True when two files hold the same bytes: equal size first, then equal
 * SHA-256. Both hashes stream, so a repeated import of a large video costs
 * reads, not memory.
 */
async function hasSameContent(
  fs: ImportFileSystem,
  source: string,
  destination: string,
): Promise<boolean> {
  const [sourceSize, destinationSize] = await Promise.all([fs.size(source), fs.size(destination)]);
  if (sourceSize !== destinationSize) {
    return false;
  }
  const [left, right] = await Promise.all([fs.sha256(source), fs.sha256(destination)]);
  return left === right;
}
