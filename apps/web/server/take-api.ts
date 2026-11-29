import { randomUUID } from "node:crypto";
import { createWriteStream, promises as nodeFs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  nodeFileSystem,
  openProject,
  ProjectError,
  type FileSystem,
  type JobRegistry,
} from "@verbal/core";
import { ProjectDb, type NewTakeMarker, type ProjectLanguage } from "@verbal/core/project-db";
import { splitBeats, validateMarkers } from "@verbal/takes";
import { failure } from "./api-errors";
import { PayloadTooLargeError } from "./http";
import type { ApiResponse } from "./jobs-api";
import type { NormalizeJobInput } from "./normalize-job";
import { withProjectLock } from "./project-lock";
import {
  registerProjectMedia,
  type MediaProbe,
  type RegisterProjectMediaOptions,
  type RegisterProjectMediaResult,
} from "./project-sources";
import { addTakeUnlocked, readTakes, TAKES_DIR, takeUploadRelativePath } from "./take-store";
import { asRecord, requireAbsolutePath } from "./validation";

/** A 30-minute 1080p WebM is well under this; it is a guard, not a target. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
/** Base64 grows a body by 4/3. The extra 64 KiB covers the JSON envelope. */
export const MAX_UPLOAD_BODY_BYTES = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 64 * 1024;
const BASE64_CHUNK_CHARS = 4 * 1024 * 1024;
const TAKE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Counts the decoded bytes from the text length alone. Nothing is decoded. */
export function decodedBase64Bytes(encoded: string): number {
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return Math.floor((encoded.length * 3) / 4) - padding;
}

function* decodeBase64Chunks(encoded: string): Generator<Buffer> {
  for (let start = 0; start < encoded.length; start += BASE64_CHUNK_CHARS) {
    yield Buffer.from(encoded.slice(start, start + BASE64_CHUNK_CHARS), "base64");
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Writes the decoded bytes to a private temporary file, then moves it into place. */
async function writeRecording(encoded: string, target: string): Promise<void> {
  const tempPath = `${target}.${randomUUID()}.part`;
  try {
    await pipeline(
      Readable.from(decodeBase64Chunks(encoded)),
      createWriteStream(tempPath, { mode: 0o600 }),
    );
    await nodeFs.rename(tempPath, target);
  } catch (error) {
    await nodeFs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export function normalizeTakeId(value: unknown): string {
  if (typeof value !== "string" || !TAKE_ID.test(value)) {
    throw new ProjectError("invalid-document", "takeId must be a short slug");
  }
  return value;
}

export function uploadedTakePath(root: string, takeId: string): string {
  return path.join(root, takeUploadRelativePath(takeId));
}

export function normalizedTakePath(root: string, takeId: string): string {
  return path.join(root, TAKES_DIR, `${takeId}.mp4`);
}

/**
 * The language a take stores (spec D4).
 *
 * An explicit project language wins. A migrated project follows the requested
 * language of the environment, then the automatic policy.
 */
export function takeLanguageFor(
  projectLanguage: ProjectLanguage | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProjectLanguage {
  if (projectLanguage !== null) {
    return projectLanguage;
  }
  const requested = env.VERBAL_ASR_LANGUAGE?.trim().toLowerCase();
  return requested === "th" || requested === "en" ? requested : "auto";
}

/** Reads the take language of an untrusted upload body. */
function readLanguage(value: unknown): ProjectLanguage | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value === "th" || value === "en" || value === "auto") {
    return value;
  }
  throw new ProjectError("invalid-document", "language must be th, en, auto or null");
}

/** Reads the script snapshot of an untrusted upload body. */
function readScript(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProjectError("invalid-document", "script must not be empty");
  }
  return value;
}

/** Reads the markers of an untrusted upload body. */
function readMarkers(value: unknown): NewTakeMarker[] {
  if (!Array.isArray(value)) {
    throw new ProjectError("invalid-document", "markers must be an array");
  }
  return value.map((entry, index) => {
    const record = typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : {};
    const kind = record.kind;
    if (kind !== "start" && kind !== "next" && kind !== "retry") {
      throw new ProjectError("invalid-document", "each marker needs a kind of start, next or retry");
    }
    if (typeof record.beatId !== "string" || record.beatId.trim() === "") {
      throw new ProjectError("invalid-document", "each marker needs a beatId");
    }
    if (typeof record.attempt !== "number" || !Number.isFinite(record.attempt)) {
      throw new ProjectError("invalid-document", "each marker needs an attempt");
    }
    if (typeof record.recordedSeconds !== "number" || !Number.isFinite(record.recordedSeconds)) {
      throw new ProjectError("invalid-document", "each marker needs recordedSeconds");
    }
    return {
      seq: index,
      kind,
      beatId: record.beatId,
      attempt: record.attempt,
      recordedSeconds: record.recordedSeconds,
    };
  });
}

/** Reads the recorded duration of an untrusted upload body. */
function readRecordedSeconds(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > 3600
  ) {
    throw new ProjectError("invalid-document", "recordedSeconds must be between 0 and 3600");
  }
  return value;
}

/** Dependencies of the take endpoints. */
export type TakeApiDeps = {
  registry: JobRegistry;
  runNormalize: (input: NormalizeJobInput) => Promise<void>;
  fs?: FileSystem;
  now?: () => Date;
  /** The environment the take language resolves from; tests inject one. */
  env?: Readonly<Record<string, string | undefined>>;
  maxUploadBytes?: number;
  /** Overrides the source registration; tests inject a stub. */
  register?: (
    root: string,
    mediaPath: string,
    options: RegisterProjectMediaOptions,
  ) => Promise<RegisterProjectMediaResult>;
  /** Overrides ffprobe for the source summary; tests inject a stub. */
  probe?: MediaProbe;
};

/**
 * Lists a project's takes and accepts one browser recording.
 *
 * The upload is written to a temporary `.upload` file, normalized to MP4, and
 * only then copied into a new source and added to `takes.json`. A failed
 * normalize leaves neither a partial MP4 nor a manifest entry.
 */
export function createTakeApi(overrides: TakeApiDeps) {
  const fs = overrides.fs ?? nodeFileSystem;
  const now = overrides.now ?? (() => new Date());
  const env = overrides.env ?? process.env;
  const maxUploadBytes = overrides.maxUploadBytes ?? MAX_UPLOAD_BYTES;
  const register = overrides.register ?? registerProjectMedia;

  return {
    async list(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        return { status: 200, body: await readTakes(fs, root) };
      } catch (error) {
        return failure(error);
      }
    },

    async upload(input: {
      root: unknown;
      takeId: unknown;
      durationSeconds: unknown;
      recordedSeconds: unknown;
      script: unknown;
      markers: unknown;
      language: unknown;
      dataBase64: string;
    }): Promise<ApiResponse> {
      try {
        const root = requireAbsolutePath(input.root, "root");
        const takeId = normalizeTakeId(input.takeId);
        const duration = input.durationSeconds;

        if (
          typeof duration !== "number" ||
          !Number.isFinite(duration) ||
          duration <= 0 ||
          duration > 3600
        ) {
          throw new ProjectError("invalid-document", "duration must be between 0 and 3600");
        }
        const decodedBytes = decodedBase64Bytes(input.dataBase64);
        if (decodedBytes > maxUploadBytes) {
          throw new PayloadTooLargeError(maxUploadBytes);
        }
        if (decodedBytes <= 0) {
          throw new ProjectError("invalid-document", "recording is empty");
        }

        // The take data is checked before the bytes reach the disk.
        const recordedSeconds = readRecordedSeconds(input.recordedSeconds);
        const scriptBeats = splitBeats(readScript(input.script));
        if (scriptBeats.length === 0) {
          throw new ProjectError("invalid-document", "script must have at least one beat");
        }
        const snapshot = JSON.stringify(
          scriptBeats.map((beat) => ({ beatId: beat.id, text: beat.text })),
        );
        const takeLanguage = takeLanguageFor(readLanguage(input.language), env);
        const markers = readMarkers(input.markers);
        const markerCheck = validateMarkers(markers, scriptBeats, recordedSeconds);

        await openProject(fs, root);
        await nodeFs.mkdir(path.join(root, TAKES_DIR), { recursive: true });

        const uploadPath = uploadedTakePath(root, takeId);
        await writeRecording(input.dataBase64, uploadPath);

        // The take and its markers are stored before the job starts, so a
        // refused marker list keeps the upload and its reason together.
        await withProjectLock(root, async () => {
          const db = ProjectDb.open(root);
          try {
            const takeInput = {
              id: takeId,
              uploadPath: takeUploadRelativePath(takeId),
              scriptJson: snapshot,
              language: takeLanguage,
              recordedSeconds,
            };
            if (db.take(takeId) === null) {
              db.addTake(takeInput, now);
            } else {
              db.reuploadTake(takeInput, now);
            }
            if (markerCheck.ok) {
              db.replaceMarkers(takeId, markers);
            } else {
              db.recordDraftError(takeId, markerCheck.reason);
            }
          } finally {
            db.close();
          }
        });

        if (!markerCheck.ok) {
          return { status: 422, body: { error: markerCheck.reason } };
        }

        const job = await overrides.registry.create("capture");

        // Normalize to a unique temporary name, then rename it over the
        // canonical path only after the source and manifest saves succeed.
        const fileName = `${takeId}.mp4`;
        const canonicalPath = normalizedTakePath(root, takeId);
        const outputPath = path.join(root, TAKES_DIR, `${takeId}.${job.id}.mp4`);

        void overrides
          .runNormalize({
            jobId: job.id,
            inputPath: uploadPath,
            outputPath,
            durationSeconds: duration,
            onOutput: async () => {
              try {
                await withProjectLock(root, async () => {
                  await register(root, outputPath, {
                    mode: "copy",
                    probe: overrides.probe,
                    locked: true,
                  });
                  await addTakeUnlocked(fs, root, {
                    id: takeId,
                    fileName,
                    createdAt: now().toISOString(),
                    durationSeconds: duration,
                  });
                });
                // Both saves succeeded; move the new file over the canonical path.
                await fs.rename(outputPath, canonicalPath).catch((error: unknown) => {
                  // A normalize that produced no output leaves nothing to rename.
                  if (!isNotFound(error)) throw error;
                });
              } catch (error) {
                // A failed save or rename leaves the old file and manifest intact.
                await nodeFs.unlink(outputPath).catch(() => undefined);
                throw error;
              }
            },
          })
          .finally(() => {
            void nodeFs.unlink(uploadPath).catch(() => undefined);
          });

        return { status: 202, body: job };
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          return { status: 413, body: { error: error.message } };
        }
        return failure(error);
      }
    },
  };
}
