import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath as nodeRealpath, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ProjectError, resolveInsideProject, type RealpathFn } from "@verbal/core";
import {
  ensurePlaybackCacheDir,
  resolvePlaybackCacheDir,
  readPlaybackSidecar,
  resolvePlaybackFile,
  writePlaybackSidecar,
  type PlaybackSidecar,
} from "./media-file";
import { ProjectDb, checkLinkedSource, type SourceRow } from "@verbal/core/project-db";
import type { MediaInfo } from "@verbal/media";
import { probeMedia, runCommand } from "@verbal/media";
import { resolvePreset } from "@verbal/media/presets";
import { compileSequence, type SequenceState, type SourceWord } from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { JobRegistry } from "@verbal/core";
import type { FfmpegRun } from "@verbal/compose";
import type { ApiResponse } from "./jobs-api";
import { chooseCover } from "./cover";
import { frameRoundItems } from "./export-job";
import { runPlainGeneratedExport } from "./plain-generated-export";
import { failure } from "./api-errors";
import { asRecord, requireAbsolutePath, requireString } from "./validation";
import {
  RENDERER_MISSING_MESSAGE,
  rendererDependenciesInstalled,
  resolveRendererPath,
} from "./remotion-renderer";
import { resolveMatchedAsset } from "./matched-asset";
import { createSpeechRuntime } from "./speech-provider";
import { resolveGeneratedCoverContext } from "./generated-cover-context";
import type { TimelineCover } from "@verbal/media";

const PLAYBACK_DIR = "playback";
const PLAYBACK_PRESET_ID = "web-h264" as const;

/** The step-renderer pipeline version a playback render uses. */
export const PLAYBACK_RENDERER_VERSION = "1";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** The exact inputs one play-edit render reads. A repeat render is a cache hit. */
export type PlaybackInputs = {
  sequenceId: string;
  revision: number;
  sourceId: string;
  /** The bytes the source file held when the key was made. */
  sourceContentHash: string;
  transcriptVersion: number;
  geometry: { width: number; height: number; fps: number };
  /** The probed video length the covers clamp to. */
  videoDurationSeconds: number;
  preset: typeof PLAYBACK_PRESET_ID;
  /** The step-renderer pipeline version. */
  renderer: string;
  /** The matched audio content hash of every generated asset id. */
  matchedAssets: Record<string, string>;
  /** The D12 cover selected for every generated item. */
  covers?: Record<string, TimelineCover>;
  /** The content hash of each referenced storyboard asset. */
  coverAssets?: Record<string, string>;
};

/**
 * Hashes the exact inputs one play-edit render reads, so the same revision
 * reuses one cached file and any change (edit, new transcript version,
 * re-recorded source, re-matched asset) renders anew.
 */
export function playbackIdFor(input: PlaybackInputs): string {
  return createHash("sha256").update(`playback-v1\n${canonicalJson(input)}`).digest("hex");
}

/** The published play-edit file of a project. */
export function playbackFileFor(root: string, playbackId: string): string {
  return path.join(root, "cache", PLAYBACK_DIR, `${playbackId}.mp4`);
}

/** The private file one playback job renders into; never served. */
function privatePlaybackFile(root: string, playbackId: string): string {
  return path.join(root, "cache", PLAYBACK_DIR, `${playbackId}.${randomUUID()}.render.mp4`);
}

/** The sidecar next to a cached play-edit: the key and the planned duration. */
export function playbackSidecarFor(root: string, playbackId: string): string {
  return path.join(root, "cache", PLAYBACK_DIR, `${playbackId}.json`);
}

/** The running playback job of each project and cache key, if any. */
const playbackJobs = new Map<string, string>();

/**
 * The start of each project and cache key that has not answered yet. A
 * request reserves its key before the first await, so simultaneous first
 * requests share one start and one job.
 */
const playbackStarts = new Map<string, Promise<ApiResponse>>();
const playbackSequenceLocks = new Map<string, Promise<void>>();

async function withPlaybackSequenceLock<T>(
  root: string,
  sequenceId: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${path.resolve(root)}\n${sequenceId}`;
  const previous = playbackSequenceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  playbackSequenceLocks.set(key, queued);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (playbackSequenceLocks.get(key) === queued) playbackSequenceLocks.delete(key);
  }
}

/** The job still rendering this cache key, if any. */
function runningPlaybackJob(registry: JobRegistry, key: string): string | undefined {
  const jobId = playbackJobs.get(key);
  if (jobId === undefined) return undefined;
  const status = registry.get(jobId)?.status;
  if (status === "queued" || status === "running") return jobId;
  playbackJobs.delete(key);
  return undefined;
}

/** Play-edit renders kept per sequence, newest first. */
const PLAYBACK_KEEP_PER_SEQUENCE = 3;

/**
 * Prunes an old play-edit render of one sequence to the newest few.
 *
 * Only regular files that pass the same lstat and realpath checks as a
 * resolve are ever removed, and never the file just published. Entries the
 * sidecar does not attribute to this sequence, and symlinks, stay untouched,
 * so other sequences, other caches and link targets are never removed.
 */
async function prunePlaybackCache(root: string, sequenceId: string, keepId: string): Promise<void> {
  const directory = await resolvePlaybackCacheDir(root);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  const entries: { playbackId: string; mtimeMs: number }[] = [];
  for (const name of names) {
    const match = /^([0-9a-f]{64})\.mp4$/.exec(name);
    if (match === null) continue;
    const playbackId = match[1]!;
    const filePath = path.join(directory, name);
    const entry = await lstat(filePath).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (entry === null || !entry.isFile() || entry.isSymbolicLink()) continue;
    if ((await nodeRealpath(filePath)) !== filePath) continue;
    let sidecar: PlaybackSidecar;
    try {
      sidecar = await readPlaybackSidecar(root, playbackId);
    } catch {
      continue;
    }
    if (sidecar.sequenceId !== sequenceId) continue;
    const sidecarEntry = await lstat(playbackSidecarFor(root, playbackId)).catch(
      (error: unknown) => {
        if (isNotFound(error)) return null;
        throw error;
      },
    );
    if (sidecarEntry === null || !sidecarEntry.isFile() || sidecarEntry.isSymbolicLink()) continue;
    entries.push({ playbackId, mtimeMs: sidecarEntry.mtimeMs });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const doomed = entries.filter((entry) => entry.playbackId !== keepId).slice(PLAYBACK_KEEP_PER_SEQUENCE - 1);
  for (const entry of doomed) {
    for (const filePath of [playbackFileFor(root, entry.playbackId), playbackSidecarFor(root, entry.playbackId)]) {
      const checkedDirectory = await resolvePlaybackCacheDir(root).catch(() => null);
      if (checkedDirectory !== directory) continue;
      const target = await lstat(filePath).catch(() => null);
      if (target === null || !target.isFile() || target.isSymbolicLink()) continue;
      if ((await nodeRealpath(filePath).catch(() => null)) !== filePath) continue;
      await rm(filePath, { force: true }).catch(() => undefined);
    }
  }
}

/** Refuses when the cache path already exists as a symlink. */
async function assertNoSymlink(filePath: string): Promise<void> {
  try {
    if ((await lstat(filePath)).isSymbolicLink()) {
      throw new ProjectError("invalid-path", "the playback cache is not a directory inside the project");
    }
  } catch (error) {
    if (error instanceof ProjectError) throw error;
    if (!isNotFound(error)) throw error;
  }
}

export type StartPlaybackDeps = {
  registry: JobRegistry;
  /** Runs each segment; the route never spawns in the handler. */
  run: FfmpegRun;
  /** Reads a source's streams and probes a render. Defaults to ffprobe. */
  probe?: (file: string) => Promise<MediaInfo>;
  /** Resolves asset and cache paths to their real locations. Defaults to the real file system. */
  realpath?: RealpathFn;
  /** Reports whether the slide renderer is installed. Defaults to the Remotion check. */
  rendererReady?: () => boolean;
};

function requireRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectError("invalid-document", "revision must be a non-negative integer");
  }
  return value;
}

function unknownRevision(revision: number): ApiResponse {
  return { status: 422, body: { code: "unknown-revision", error: `revision ${revision} does not exist` } };
}

/**
 * Starts a play-edit render, or answers the cached file.
 *
 * The revision renders through the plain-export segment path: the same
 * `chooseCover` with a null scene, the probed-duration clamp, and the same
 * generated-step renderer as the storyboard export. A hit on a valid cached
 * file returns it without a new render; a miss renders into a private file
 * in a job, probes it against the planned duration, renames it over the
 * cache file, and pins a sidecar. The handler never spawns: the render runs
 * in the job registry and reports progress through job events.
 */
export async function startPlaybackRender(
  deps: StartPlaybackDeps,
  input: unknown,
): Promise<ApiResponse> {
  try {
    const body = asRecord(input);
    const root = requireAbsolutePath(body.root, "root");
    const sequenceId = requireString(body.sequenceId, "sequenceId");
    const revision = requireRevision(body.revision);
    const probe = deps.probe ?? ((file: string) => probeMedia(runCommand, file));

    const db = ProjectDb.open(root);
    let source: SourceRow | null;
    let state: SequenceState | null;
    let transcriptVersion: number;
    let transcriptWords: SourceWord[];
    try {
      source = db.activeSource();
      state = db.stateAt(sequenceId, revision);
      const transcript = db.latestTranscript(source?.id ?? "");
      transcriptVersion = transcript?.version ?? 0;
      transcriptWords = transcript?.words ?? [];
    } finally {
      db.close();
    }
    if (source === null) {
      return { status: 400, body: { error: "project has no media" } };
    }
    const linked = await checkLinkedSource(root, source);
    if (!linked.ok) {
      return { status: 409, body: { code: "source-changed", error: linked.message } };
    }
    if (state === null) {
      return unknownRevision(revision);
    }
    if (state.sourceId !== source.id) {
      return unknownRevision(revision);
    }

    const mediaPath =
      source.mode === "copy" ? resolveInsideProject(root, source.path) : source.path;
    const info = await probe(mediaPath);
    const hasAudio = info.streams.some((stream) => stream.kind === "audio");
    const videoStream = info.streams.find((stream) => stream.kind === "video");
    const videoWidth = videoStream?.displayWidth ?? videoStream?.width;
    const videoHeight = videoStream?.displayHeight ?? videoStream?.height;
    if (
      videoWidth === undefined ||
      videoHeight === undefined ||
      videoStream?.frameRate === undefined
    ) {
      return { status: 400, body: { error: "playback needs the source video size and rate" } };
    }
    const geometry = { width: videoWidth, height: videoHeight, fps: videoStream.frameRate };
    const videoDurationSeconds = videoStream.durationSeconds ?? source.durationSeconds;

    // A missing matched asset refuses before the job with the D10 sentence.
    const wanted = new Map<string, string>();
    for (const item of state.items) {
      if (item.kind === "generated" && !wanted.has(item.assetId)) {
        wanted.set(item.assetId, item.id);
      }
    }
    const matched: Record<string, string> = {};
    const matchedHashes: Record<string, string> = {};
    {
      const db = ProjectDb.open(root);
      try {
        for (const [assetId, itemId] of wanted) {
          const row = db.speechAsset(assetId);
          if (row === null) {
            return {
              status: 409,
              body: {
                code: "asset-missing",
                error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
                itemId,
              },
            };
          }
          const expectedProvider = createSpeechRuntime(root).provider.id;
          const resolved = await resolveMatchedAsset(root, row, expectedProvider);
          if (resolved === null) {
            return {
              status: 409,
              body: {
                code: "asset-missing",
                error: `The generated clip in ${itemId} is missing. Undo the punch-in.`,
                itemId,
              },
            };
          }
          matched[assetId] = resolved;
          matchedHashes[assetId] = assetId;
        }
      } finally {
        db.close();
      }
    }

    const coverContext = await resolveGeneratedCoverContext({
      root,
      state,
      sourceId: source.id,
      transcriptVersion,
      words: transcriptWords,
      sequenceId,
      revision,
      fps: geometry.fps,
      sourceDurationSeconds: videoDurationSeconds,
      realpath: deps.realpath,
    });
    const compiled = compileSequence(state, {
      coverFor: (item) =>
        coverContext.get(item.id)?.cover ?? chooseCover({
          cover: item.cover,
          coverSourceSeconds: item.coverSourceSeconds,
          visualOffsetSeconds: item.inSeconds,
          sourceDurationSeconds: videoDurationSeconds,
          scene: null,
          hasSceneAsset: false,
          punchedText: item.text,
        }).cover,
    });
    const generatedCoverDurations = new Map(
      state.items
        .filter((entry) => entry.kind === "generated")
        .map((entry) => [entry.id, entry.assetDurationSeconds]),
    );
    const timeline = compiled.map((item) =>
      item.kind === "generated"
        ? {
            kind: "generated" as const,
            itemId: item.itemId,
            assetId: item.assetId,
            inSeconds: item.inSeconds,
            durationSeconds: item.durationSeconds,
            cover: item.cover,
            visualOffsetSeconds: item.visualOffsetSeconds,
            coverDurationSeconds: generatedCoverDurations.get(item.itemId) ?? item.durationSeconds,
          }
        : item,
    );
    const items = frameRoundItems(timeline, geometry.fps, {
      durationSeconds: videoDurationSeconds,
      fps: geometry.fps,
    });
    if (items.length === 0) {
      return { status: 400, body: { error: "the sequence has no playable items" } };
    }

    // A text-card cover renders its frames first; without the slide renderer
    // the job would fail, so refuse before it starts, as the export does.
    const needsRenderer = compiled.some(
      (item) =>
        item.kind === "generated" &&
        (item.cover.kind === "text-card" || item.cover.kind === "slide"),
    );
    const rendererReady =
      deps.rendererReady ?? (() => rendererDependenciesInstalled(resolveRendererPath(), existsSync));
    if (needsRenderer && !rendererReady()) {
      return { status: 503, body: { error: RENDERER_MISSING_MESSAGE } };
    }

    const playbackId = playbackIdFor({
      sequenceId,
      revision,
      sourceId: source.id,
      sourceContentHash: source.contentHash,
      transcriptVersion,
      geometry,
      videoDurationSeconds,
      preset: PLAYBACK_PRESET_ID,
      renderer: PLAYBACK_RENDERER_VERSION,
      matchedAssets: matchedHashes,
      covers: Object.fromEntries(
        compiled
          .filter((item) => item.kind === "generated")
          .map((item) => [item.itemId, item.cover]),
      ),
      coverAssets: Object.fromEntries(
        [...coverContext.entries()]
          .filter(([, cover]) => cover.assetHash !== undefined)
          .map(([itemId, cover]) => [itemId, cover.assetHash!]),
      ),
    });
    const outPath = playbackFileFor(root, playbackId);
    const jobKey = `${path.resolve(root)}\0${playbackId}`;
    const pending = playbackStarts.get(jobKey);
    if (pending !== undefined) {
      return await pending;
    }
    const start = (async (): Promise<ApiResponse> => {
      try {
        const resolved = await resolvePlaybackFile(root, playbackId).catch(() => null);
        if (resolved !== null) {
          const sidecar = await readPlaybackSidecar(root, playbackId).catch(() => null);
          if (sidecar !== null) {
            const probed = await probe(resolved.path).catch(() => null);
            if (
              probed?.durationSeconds !== null &&
              probed?.durationSeconds !== undefined &&
              Number.isFinite(probed.durationSeconds) &&
              Math.abs(probed.durationSeconds - sidecar.durationSeconds) <= 1 / geometry.fps
            ) {
              return { status: 200, body: { ready: true as const, playbackId } };
            }
          }
        }
        try {
          await ensurePlaybackCacheDir(
            root,
            deps.realpath === undefined ? {} : { realpath: deps.realpath },
          );
          await assertNoSymlink(outPath);
        } catch (error) {
          if (error instanceof ProjectError) {
            return {
              status: 409,
              body: {
                code: "playback-cache-invalid",
                error: "the playback cache is not a directory inside the project",
              },
            };
          }
          return failure(error);
        }
        const running = runningPlaybackJob(deps.registry, jobKey);
        if (running !== undefined) {
          return { status: 202, body: { jobId: running, playbackId } };
        }
        const renderPath = privatePlaybackFile(root, playbackId);
        let plannedDurationSeconds = 0;
        const job = await deps.registry.create("playback");
        const codecs = resolvePreset(PLAYBACK_PRESET_ID).codecs;
        playbackJobs.set(jobKey, job.id);
        void runPlainGeneratedExport({
          projectRoot: root,
          mediaPath,
          outputPath: renderPath,
          presetId: PLAYBACK_PRESET_ID,
          sequenceId,
          revision,
          items,
          generated: matched,
          warnings: [...new Set(
            [...coverContext.values()]
              .map((cover) => cover.warning)
              .filter((warning): warning is string => warning !== undefined),
          )],
          coverAssets: Object.fromEntries(
            [...coverContext.entries()]
              .filter(([, cover]) => cover.assetPath !== undefined)
              .map(([itemId, cover]) => [itemId, cover.assetPath!]),
          ),
          hasAudio,
          geometry,
          codecs,
          sourceDurationSeconds: videoDurationSeconds,
          registry: deps.registry,
          jobId: job.id,
          run: deps.run,
          probeOutput: async (file) => {
            let result: MediaInfo;
            try {
              result = await probe(file);
            } catch {
              throw new Error("playback-off-plan: the rendered play-edit could not be probed.");
            }
            if (
              result.durationSeconds === null ||
              !Number.isFinite(result.durationSeconds) ||
              Math.abs(result.durationSeconds - plannedDurationSeconds) > 1 / geometry.fps
            ) {
              throw new Error(
                `playback-off-plan: the render is ${result.durationSeconds} s, the plan is ${plannedDurationSeconds} s.`,
              );
            }
            return { durationSeconds: result.durationSeconds };
          },
          onPlanned: (durationSeconds) => {
            plannedDurationSeconds = durationSeconds;
          },
          afterPublish: async (renderedPath) => {
            let probed: MediaInfo;
            try {
              probed = await probe(renderedPath);
            } catch {
              await rm(renderedPath, { force: true }).catch(() => undefined);
              throw new Error("playback-off-plan: the rendered play-edit could not be probed.");
            }
            if (
              probed.durationSeconds === null ||
              !Number.isFinite(probed.durationSeconds) ||
              Math.abs(probed.durationSeconds - plannedDurationSeconds) > 1 / geometry.fps
            ) {
              await rm(renderedPath, { force: true }).catch(() => undefined);
              throw new Error(
                `playback-off-plan: the render is ${probed.durationSeconds} s, the plan is ${plannedDurationSeconds} s.`,
              );
            }
            await withPlaybackSequenceLock(root, sequenceId, async () => {
              await rename(renderedPath, outPath);
              await writePlaybackSidecar(root, playbackId, plannedDurationSeconds, sequenceId);
              await prunePlaybackCache(root, sequenceId, playbackId).catch(() => undefined);
            });
            return outPath;
          },
        });
        return { status: 202, body: { jobId: job.id, playbackId } };
      } catch (error) {
        return failure(error);
      }
    })();
    playbackStarts.set(jobKey, start);
    try {
      return await start;
    } finally {
      playbackStarts.delete(jobKey);
    }
  } catch (error) {
    return failure(error);
  }
}
