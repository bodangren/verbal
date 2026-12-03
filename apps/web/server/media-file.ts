import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import type { Readable } from "node:stream";
import { lstat as nodeLstat, mkdir as nodeMkdir, readFile, realpath as nodeRealpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  ProjectError,
  formatContentRange,
  formatUnsatisfiableRange,
  nodeFileSystem,
  openProject,
  parseByteRange,
  resolveMediaPath,
  writeFileAtomic,
  type ByteRange,
  type FileSystem,
  type RealpathFn,
} from "@verbal/core";
import { openSpeechDatabase, resolveSpeechAssetPath, speechAssetRelativePath } from "./speech-db";
import { resolveMatchedAsset } from "./matched-asset";

const MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".ogv": "video/ogg",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
};

/** The content type for a media file, by extension. */
export function mimeTypeFor(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export type MediaFile = {
  path: string;
  size: number;
};

/** The status, headers, and body decision for one media request. */
export type MediaResponsePlan = {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  range: ByteRange | null;
  /** False for HEAD and for 416, where the headers are the whole answer. */
  body: boolean;
};

/**
 * Decides how to answer a media request.
 *
 * Pure so the header contract (the part Chromium silently depends on for
 * scrubbing) is testable without a socket or a file.
 */
export function planMediaResponse(input: {
  method: string;
  rangeHeader: string | null;
  size: number;
  mimeType: string;
}): MediaResponsePlan {
  const { method, rangeHeader, size, mimeType } = input;
  const body = method !== "HEAD";
  const range = parseByteRange(rangeHeader, size);

  if (range === "unsatisfiable") {
    return {
      status: 416,
      headers: {
        "Content-Range": formatUnsatisfiableRange(size),
        "Accept-Ranges": "bytes",
      },
      range: null,
      body: false,
    };
  }

  const base = {
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    // The file can change between requests (re-import), so ranges must not be
    // served from a stale cache.
    "Cache-Control": "no-store",
  };

  if (range === null) {
    return {
      status: 200,
      headers: { ...base, "Content-Length": String(size) },
      range: null,
      body,
    };
  }

  return {
    status: 206,
    headers: {
      ...base,
      "Content-Length": String(range.end - range.start + 1),
      "Content-Range": formatContentRange(range, size),
    },
    range,
    body,
  };
}

export type MediaFileDeps = {
  fs: FileSystem;
  statSize: (filePath: string) => Promise<number>;
  openStream: (filePath: string, range: ByteRange | null) => Readable;
  hashFile: (filePath: string) => Promise<string>;
  /** Resolves symlinks. Defaults to the real file system. */
  realpath?: RealpathFn;
  /** Stats without following symlinks. Defaults to the real file system. */
  lstat?: (filePath: string) => Promise<Stats>;
};

const SPEECH_ASSET_ID = /^[0-9a-f]{64}$/;

function isSpeechAssetId(value: string): boolean {
  return SPEECH_ASSET_ID.test(value);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** The file operations the animatic cache checks need. */
export type AnimaticFsOps = {
  /** Resolves symlinks. Defaults to the real file system. */
  realpath?: RealpathFn;
  /** Stats without following symlinks. Defaults to the real file system. */
  lstat?: (filePath: string) => Promise<Stats>;
  /** Writes files durably. Defaults to the real file system. */
  fs?: FileSystem;
};

type ResolvedOps = {
  realpath: RealpathFn;
  lstat: (filePath: string) => Promise<Stats>;
  fs: FileSystem;
};

function animaticOps(ops: AnimaticFsOps): ResolvedOps {
  return {
    realpath: ops.realpath ?? nodeRealpath,
    lstat: ops.lstat ?? nodeLstat,
    fs: ops.fs ?? nodeFileSystem,
  };
}

function unknownAnimatic(): ProjectError {
  return unknownCache("animatic");
}

function unknownPlayback(): ProjectError {
  return unknownCache("playback");
}

/** One named render cache under the project cache. */
export type RenderCacheKind = "animatic" | "playback";

function unknownCache(kind: RenderCacheKind): ProjectError {
  return new ProjectError("not-found", `unknown ${kind}`);
}

function isEexist(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

/**
 * Refuses unless an existing path is a real directory inside itself.
 *
 * A missing path, a symlink, a non-directory, or a path whose canonical
 * location differs refuses with an unknown cache entry, so a linked directory
 * can never stand in for the cache on read or before a render.
 */
async function assertRealDir(
  directory: string,
  ops: ResolvedOps,
  kind: RenderCacheKind,
): Promise<void> {
  let entry: Stats;
  try {
    entry = await ops.lstat(directory);
  } catch (error) {
    if (isNotFound(error)) throw unknownCache(kind);
    throw error;
  }
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw unknownCache(kind);
  if ((await ops.realpath(directory)) !== directory) throw unknownCache(kind);
}

/**
 * The real render cache directory of a project.
 *
 * Both `cache` and `cache/<kind>` must be real directories (never
 * symlinks) inside the canonical project root. Anything else refuses with
 * an unknown cache entry, so a linked directory can never stand in for the
 * cache on read.
 */
async function resolveCacheDir(
  root: string,
  kind: RenderCacheKind,
  ops: ResolvedOps,
): Promise<string> {
  const realRoot = await ops.realpath(path.resolve(root));
  await assertRealDir(path.join(realRoot, "cache"), ops, kind);
  const cacheDir = path.join(realRoot, "cache", kind);
  await assertRealDir(cacheDir, ops, kind);
  return cacheDir;
}

/**
 * The real animatic cache directory of a project.
 *
 * Both `cache` and `cache/animatic` must be real directories (never
 * symlinks) inside the canonical project root. Anything else refuses with
 * an unknown animatic, so a linked directory can never stand in for the
 * cache on read.
 */
export async function resolveAnimaticCacheDir(
  root: string,
  ops: AnimaticFsOps = {},
): Promise<string> {
  return resolveCacheDir(root, "animatic", animaticOps(ops));
}

/** The real playback cache directory of a project, checked like the animatic cache. */
export async function resolvePlaybackCacheDir(
  root: string,
  ops: AnimaticFsOps = {},
): Promise<string> {
  return resolveCacheDir(root, "playback", animaticOps(ops));
}

/**
 * Ensures the real render cache directory, creating only what is missing.
 *
 * Every existing component of `cache` and `cache/<kind>` is checked first;
 * a symlink or a non-directory refuses before anything is created. Missing
 * components are created one level at a time with a non-recursive mkdir and
 * re-checked with lstat and realpath, so a symlinked `cache` can never pull
 * directory creation outside the project.
 */
async function ensureCacheDir(
  root: string,
  kind: RenderCacheKind,
  ops: ResolvedOps,
): Promise<string> {
  const realRoot = await ops.realpath(path.resolve(root));
  const directories = [path.join(realRoot, "cache"), path.join(realRoot, "cache", kind)];
  for (const directory of directories) {
    let missing = false;
    try {
      await ops.lstat(directory);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      missing = true;
    }
    if (missing) {
      // Single level: the parent is already a checked real directory.
      // EEXIST wins a concurrent creation; anything else fails closed.
      try {
        await nodeMkdir(directory);
      } catch (error) {
        if (!isEexist(error)) throw error;
      }
    }
    await assertRealDir(directory, ops, kind);
  }
  return directories[1]!;
}

/**
 * Ensures the real animatic cache directory, creating only what is missing.
 *
 * Every existing component of `cache` and `cache/animatic` is checked first;
 * a symlink or a non-directory refuses before anything is created. Missing
 * components are created one level at a time with a non-recursive mkdir and
 * re-checked with lstat and realpath, so a symlinked `cache` can never pull
 * directory creation outside the project.
 */
export async function ensureAnimaticCacheDir(
  root: string,
  ops: AnimaticFsOps = {},
): Promise<string> {
  return ensureCacheDir(root, "animatic", animaticOps(ops));
}

/**
 * Ensures the real playback cache directory, checked like the animatic cache.
 */
export async function ensurePlaybackCacheDir(
  root: string,
  ops: AnimaticFsOps = {},
): Promise<string> {
  return ensureCacheDir(root, "playback", animaticOps(ops));
}

/**
 * Resolves one cache file by exact name with the same check as the mp4.
 *
 * The file must be a regular file, never a symlink, whose canonical path is
 * the expected path inside the real cache directory of that kind.
 */
async function resolveCacheFile(
  root: string,
  kind: RenderCacheKind,
  fileName: string,
  ops: ResolvedOps,
): Promise<{ path: string; size: number }> {
  const directory = await resolveCacheDir(root, kind, ops);
  const filePath = path.join(directory, fileName);
  let entry: Stats;
  try {
    entry = await ops.lstat(filePath);
  } catch (error) {
    if (isNotFound(error)) throw unknownCache(kind);
    throw error;
  }
  if (!entry.isFile() || entry.isSymbolicLink()) throw unknownCache(kind);
  if ((await ops.realpath(filePath)) !== filePath) throw unknownCache(kind);
  return { path: filePath, size: entry.size };
}

/**
 * Resolves one rendered animatic of a project to its real file.
 *
 * The id must be a sha256, both cache directories must be real directories
 * inside the project, and the file itself must be a nonempty regular file
 * (never a symlink) inside the real animatic directory. Anything else
 * refuses with an unknown animatic.
 */
export async function resolveAnimaticFile(
  root: string,
  animaticId: string,
  ops: AnimaticFsOps = {},
): Promise<MediaFile> {
  if (!/^[0-9a-f]{64}$/.test(animaticId)) {
    throw unknownAnimatic();
  }
  const resolved = await resolveCacheFile(root, "animatic", `${animaticId}.mp4`, animaticOps(ops));
  if (resolved.size === 0) {
    throw unknownAnimatic();
  }
  return resolved;
}

/**
 * Resolves one rendered play-edit of a project to its real file.
 *
 * The id must be a sha256, both cache directories must be real directories
 * inside the project, and the file itself must be a nonempty regular file
 * (never a symlink) inside the real playback directory. Anything else
 * refuses with an unknown playback.
 */
export async function resolvePlaybackFile(
  root: string,
  playbackId: string,
  ops: AnimaticFsOps = {},
): Promise<MediaFile> {
  if (!/^[0-9a-f]{64}$/.test(playbackId)) {
    throw unknownPlayback();
  }
  const resolved = await resolveCacheFile(root, "playback", `${playbackId}.mp4`, animaticOps(ops));
  if (resolved.size === 0) {
    throw unknownPlayback();
  }
  return resolved;
}

/** The validated content of one animatic sidecar. */
export type AnimaticSidecar = {
  animaticId: string;
  durationSeconds: number;
};

/** The validated content of one playback sidecar. */
export type PlaybackSidecar = {
  playbackId: string;
  sequenceId: string;
  durationSeconds: number;
};

/**
 * Reads one cache sidecar through the same canonical file check as the mp4.
 *
 * The sidecar must be a regular file, never a symlink, inside the real
 * cache directory, and it must name the requested id under the given field
 * with a finite positive duration. Anything else refuses, so a linked
 * sidecar is never read and a corrupt one never reuses.
 */
async function readCacheSidecar(
  root: string,
  kind: RenderCacheKind,
  fileName: string,
  idField: string,
  expectedId: string,
  ops: ResolvedOps,
): Promise<number> {
  if (!/^[0-9a-f]{64}$/.test(expectedId)) {
    throw unknownCache(kind);
  }
  const file = await resolveCacheFile(root, kind, fileName, ops);
  const sidecar = JSON.parse(await ops.fs.readFile(file.path)) as Record<string, unknown>;
  if (sidecar[idField] !== expectedId) throw unknownCache(kind);
  const durationSeconds = sidecar.durationSeconds;
  if (
    typeof durationSeconds !== "number" ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    throw unknownCache(kind);
  }
  return durationSeconds;
}

/**
 * Writes one cache sidecar atomically into the checked cache directory.
 *
 * The target must not exist as a symlink; the data lands in a temp file in
 * the checked directory and is renamed over the target, so a reader sees
 * either the previous sidecar or the new one, never a partial write.
 */
async function writeCacheSidecar(
  root: string,
  kind: RenderCacheKind,
  fileName: string,
  body: Record<string, unknown>,
  ops: ResolvedOps,
): Promise<void> {
  const directory = await ensureCacheDir(root, kind, ops);
  const target = path.join(directory, fileName);
  try {
    if ((await ops.lstat(target)).isSymbolicLink()) throw unknownCache(kind);
  } catch (error) {
    if (error instanceof ProjectError) throw error;
    if (!isNotFound(error)) throw error;
  }
  await writeFileAtomic(ops.fs, target, JSON.stringify(body));
}

/**
 * Reads one animatic sidecar through the same canonical file check as the mp4.
 *
 * The sidecar must be a regular file, never a symlink, inside the real
 * animatic directory, and it must name the requested id with a finite
 * positive duration. Anything else refuses with an unknown animatic, so a
 * linked sidecar is never read and a corrupt one never reuses.
 */
export async function readAnimaticSidecar(
  root: string,
  animaticId: string,
  ops: AnimaticFsOps = {},
): Promise<AnimaticSidecar> {
  const durationSeconds = await readCacheSidecar(
    root,
    "animatic",
    `${animaticId}.json`,
    "animaticId",
    animaticId,
    animaticOps(ops),
  );
  return { animaticId, durationSeconds };
}

/** Reads one playback sidecar, checked like the animatic sidecar. */
export async function readPlaybackSidecar(
  root: string,
  playbackId: string,
  ops: AnimaticFsOps = {},
): Promise<PlaybackSidecar> {
  const resolved = animaticOps(ops);
  const file = await resolveCacheFile(root, "playback", `${playbackId}.json`, resolved);
  const sidecar = JSON.parse(await resolved.fs.readFile(file.path)) as {
    playbackId?: unknown;
    sequenceId?: unknown;
    durationSeconds?: unknown;
  };
  if (sidecar.playbackId !== playbackId) throw unknownPlayback();
  if (typeof sidecar.sequenceId !== "string" || sidecar.sequenceId === "") {
    throw unknownPlayback();
  }
  if (
    typeof sidecar.durationSeconds !== "number" ||
    !Number.isFinite(sidecar.durationSeconds) ||
    sidecar.durationSeconds <= 0
  ) {
    throw unknownPlayback();
  }
  return { playbackId, sequenceId: sidecar.sequenceId, durationSeconds: sidecar.durationSeconds };
}

/**
 * Writes one animatic sidecar atomically into the checked cache directory.
 *
 * The target must not exist as a symlink; the data lands in a temp file in
 * the checked directory and is renamed over the target, so a reader sees
 * either the previous sidecar or the new one, never a partial write.
 */
export async function writeAnimaticSidecar(
  root: string,
  animaticId: string,
  durationSeconds: number,
  ops: AnimaticFsOps = {},
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(animaticId)) {
    throw unknownAnimatic();
  }
  await writeCacheSidecar(
    root,
    "animatic",
    `${animaticId}.json`,
    { animaticId, durationSeconds },
    animaticOps(ops),
  );
}

/** Writes one playback sidecar atomically into the checked cache directory. */
export async function writePlaybackSidecar(
  root: string,
  playbackId: string,
  durationSeconds: number,
  sequenceId: string,
  ops: AnimaticFsOps = {},
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(playbackId)) {
    throw unknownPlayback();
  }
  await writeCacheSidecar(
    root,
    "playback",
    `${playbackId}.json`,
    { playbackId, sequenceId, durationSeconds },
    animaticOps(ops),
  );
}

/** Serves the media a project references, with byte-range support. */
export function createMediaFileApi(overrides: Partial<MediaFileDeps> = {}) {
  const deps: MediaFileDeps = {
    fs: nodeFileSystem,
    statSize: async (filePath) => (await stat(filePath)).size,
    openStream: (filePath, range) =>
      range === null
        ? createReadStream(filePath)
        : createReadStream(filePath, { start: range.start, end: range.end }),
    hashFile: async (filePath) =>
      createHash("sha256")
        .update(await readFile(filePath))
        .digest("hex"),
    ...overrides,
  };

  return {
    /**
     * Resolves one rendered animatic of this project.
     *
     * The id must be a sha256, both cache directories must be real
     * directories inside the project, and the file must be the exact regular
     * cache file that id names; any other value, a missing file, a symlink,
     * or a path that escapes the animatic cache refuses with an unknown
     * animatic. No other path is ever read.
     */
    async resolveAnimatic(root: string, animaticId: string): Promise<MediaFile> {
      await openProject(deps.fs, root);
      return resolveAnimaticFile(root, animaticId, {
        ...(deps.realpath === undefined ? {} : { realpath: deps.realpath }),
        ...(deps.lstat === undefined ? {} : { lstat: deps.lstat }),
      });
    },

    /**
     * Resolves one rendered play-edit of this project.
     *
     * The id must be a sha256, both cache directories must be real
     * directories inside the project, and the file must be the exact regular
     * cache file that id names; any other value, a missing file, a symlink,
     * or a path that escapes the playback cache refuses with an unknown
     * playback. No other path is ever read.
     */
    async resolvePlayback(root: string, playbackId: string): Promise<MediaFile> {
      await openProject(deps.fs, root);
      return resolvePlaybackFile(root, playbackId, {
        ...(deps.realpath === undefined ? {} : { realpath: deps.realpath }),
        ...(deps.lstat === undefined ? {} : { lstat: deps.lstat }),
      });
    },

    /** Resolves the project's media to an absolute path and its size. */
    async resolve(root: string): Promise<MediaFile> {
      const project = await openProject(deps.fs, root);
      const filePath = resolveMediaPath(project, root);

      if (filePath === null) {
        throw new ProjectError("not-found", `the project at ${root} has no media`);
      }

      let size: number;
      try {
        size = await deps.statSize(filePath);
      } catch (error) {
        if (isNotFound(error)) {
          throw new ProjectError("not-found", `no media file at ${filePath}`);
        }
        throw error;
      }

      return { path: filePath, size };
    },

    /**
     * Resolves one published speech asset of this project.
     *
     * The id must be a sha256, the cache row must name this project and the
     * stored path must be the canonical speech path. The file bytes must still
     * hash to the asset id. No other path is ever read.
     */
    async resolveSpeechAsset(
      root: string,
      assetId: string,
      providerId: "minimax" | "fake",
    ): Promise<MediaFile> {
      const unknown = (): ProjectError => new ProjectError("not-found", "unknown speech asset");

      if (!isSpeechAssetId(assetId)) {
        throw unknown();
      }

      const project = await openProject(deps.fs, root);
      const db = openSpeechDatabase(root);
      let storedPath: string | null = null;
      let matchedAsset: { assetId: string; provider: string; kind: string; path: string } | null = null;
      try {
        const row = db
          .prepare(
            `SELECT a.path AS path, a.media_type AS media_type
             FROM speech_assets a
             JOIN speech_requests r ON r.asset_id = a.asset_id
             WHERE a.asset_id = ? AND a.kind = 'provider' AND r.project_id = ?
               AND a.provider = ? AND r.provider = ? AND r.status = 'ready'
             LIMIT 1`,
          )
          .get(assetId, project.id, providerId, providerId) as
          | Record<string, unknown>
          | undefined;
        if (row !== undefined && row["media_type"] === "audio/wav") {
          storedPath = String(row["path"]);
        }
        if (storedPath === null) {
          const matched = db
            .prepare(
              `SELECT a.asset_id AS asset_id, a.path AS path, a.media_type AS media_type,
                      a.provider AS provider, a.kind AS kind
               FROM speech_assets a
               JOIN hear_records h ON h.asset_id = a.asset_id
               WHERE a.asset_id = ? AND a.kind = 'matched' AND h.project_id = ?
                 AND a.provider = ?
               LIMIT 1`,
            )
            .get(assetId, project.id, providerId) as Record<string, unknown> | undefined;
          if (matched !== undefined && matched["media_type"] === "audio/wav") {
            storedPath = String(matched["path"]);
            matchedAsset = {
              assetId: String(matched["asset_id"]),
              provider: String(matched["provider"]),
              kind: String(matched["kind"]),
              path: String(matched["path"]),
            };
          }
        }
      } finally {
        db.close();
      }

      if (storedPath === null || storedPath !== speechAssetRelativePath(assetId)) {
        throw unknown();
      }
      if (matchedAsset !== null) {
        const filePath = await resolveMatchedAsset(root, matchedAsset, providerId);
        if (filePath === null) throw unknown();
        return { path: filePath, size: await deps.statSize(filePath) };
      }
      const filePath = resolveSpeechAssetPath(root, storedPath);
      if (filePath === null) {
        throw unknown();
      }

      let size: number;
      try {
        size = await deps.statSize(filePath);
        if ((await deps.hashFile(filePath)) !== assetId) {
          throw unknown();
        }
      } catch (error) {
        if (error instanceof ProjectError) throw error;
        if (isNotFound(error)) throw unknown();
        throw error;
      }

      return { path: filePath, size };
    },

    /** Streams the file, or the requested part of it. */
    async send(
      request: IncomingMessage,
      response: ServerResponse,
      file: MediaFile,
    ): Promise<void> {
      const plan = planMediaResponse({
        method: request.method ?? "GET",
        rangeHeader: request.headers.range ?? null,
        size: file.size,
        mimeType: mimeTypeFor(file.path),
      });

      response.statusCode = plan.status;
      for (const [name, value] of Object.entries(plan.headers)) {
        response.setHeader(name, value);
      }

      if (!plan.body) {
        response.end();
        return;
      }

      const stream = deps.openStream(file.path, plan.range);
      // The file can vanish mid-stream; failing the socket is better than
      // leaving the response open forever.
      stream.on("error", () => response.destroy());
      stream.pipe(response);
    },
  };
}
