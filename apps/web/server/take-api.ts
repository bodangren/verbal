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
import { ProjectDb, type NewTakeMarker, type ProjectLanguage, type TakeUpload } from "@verbal/core/project-db";
import { attemptIntervals, mapMarkerTimes, splitBeats, validateMarkers, type MappedMarker } from "@verbal/takes";
import { failure } from "./api-errors";
import { takeLanguage } from "./asr-resolve";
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
import { addTakeUnlocked, isTakeUploadPath, readTakes, TAKES_DIR, takeUploadRelativePath } from "./take-store";
import { asRecord, requireAbsolutePath } from "./validation";

/** A 30-minute 1080p WebM is well under this; it is a guard, not a target. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
/** Base64 grows a body by 4/3. The extra 64 KiB covers the JSON envelope. */
export const MAX_UPLOAD_BODY_BYTES = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 64 * 1024;
/** The largest script snapshot a take stores. */
export const MAX_SCRIPT_CHARACTERS = 100_000;
/** The most beats one script may hold. */
export const MAX_SCRIPT_BEATS = 2_000;
/** The most markers one take may hold. */
export const MAX_TAKE_MARKERS = 10_000;
const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64_CHUNK_CHARS = 4 * 1024 * 1024;
const TAKE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** True for a padded standard base64 body. */
export function isValidBase64(encoded: string): boolean {
  return BASE64_BODY.test(encoded) && encoded.length % 4 === 0;
}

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

/**
 * True when this job's upload is still the take's own upload (spec S3-B01).
 *
 * The check runs under the project lock, before the job publishes anything.
 */
function uploadIsCurrent(
  openDb: (root: string) => ProjectDb,
  root: string,
  takeId: string,
  uploadPath: string,
): boolean {
  const db = openDb(root);
  try {
    const take = db.take(takeId);
    return take !== null && take.uploadPath === uploadPath;
  } finally {
    db.close();
  }
}

export function normalizedTakePath(root: string, takeId: string): string {
  return path.join(root, TAKES_DIR, `${takeId}.mp4`);
}

/**
 * Maps the stored markers onto the probed source (spec D2).
 *
 * The take keeps its original recording times. Callers use this after
 * normalization, when the probed duration is known.
 */
export function mappedMarkerTimes(
  db: ProjectDb,
  takeId: string,
  probedDuration: number,
): MappedMarker[] {
  const take = db.take(takeId);
  if (take === null) {
    return [];
  }
  return mapMarkerTimes(db.markers(takeId), take.recordedSeconds, probedDuration);
}

/**
 * Maps the stored markers onto the probed source and records a refusal (spec D2).
 *
 * A marker list that no longer fits the source records a one-sentence draft
 * error, which a retry cannot fix.
 */
function recordMappedMarkers(db: ProjectDb, takeId: string, probedDuration: number): void {
  const check = attemptIntervals(
    mappedMarkerTimes(db, takeId, probedDuration),
    probedDuration,
  );
  if (!check.ok) {
    db.recordDraftError(takeId, check.reason);
  }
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
  if (value.length > MAX_SCRIPT_CHARACTERS) {
    throw new ProjectError(
      "invalid-document",
      `a script holds at most ${MAX_SCRIPT_CHARACTERS.toLocaleString("en-US")} characters`,
    );
  }
  return value;
}

type MarkerRead = { ok: true; markers: NewTakeMarker[] } | { ok: false; reason: string };

/**
 * Reads the markers of an untrusted upload body.
 *
 * A malformed list is a refusal reason, not an error: the take and the upload
 * stay, so the creator can retry or edit by hand (spec "Failures that a retry
 * cannot fix").
 */
function readMarkers(value: unknown): MarkerRead {
  if (!Array.isArray(value)) {
    return { ok: false, reason: "The markers must be a list." };
  }
  if (value.length > MAX_TAKE_MARKERS) {
    return {
      ok: false,
      reason: `A take can hold at most ${MAX_TAKE_MARKERS.toLocaleString("en-US")} markers.`,
    };
  }
  const markers: NewTakeMarker[] = [];
  for (const [index, entry] of value.entries()) {
    const record = typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : {};
    const kind = record.kind;
    if (kind !== "start" && kind !== "next" && kind !== "retry") {
      return { ok: false, reason: "Each marker needs a kind of start, next or retry." };
    }
    if (typeof record.beatId !== "string" || record.beatId.trim() === "") {
      return { ok: false, reason: "Each marker needs a beatId." };
    }
    if (typeof record.attempt !== "number" || !Number.isInteger(record.attempt)) {
      return { ok: false, reason: "Each marker needs a whole-number attempt." };
    }
    if (typeof record.recordedSeconds !== "number" || !Number.isFinite(record.recordedSeconds)) {
      return { ok: false, reason: "Each marker needs a recordedSeconds number." };
    }
    markers.push({
      seq: index,
      kind,
      beatId: record.beatId,
      attempt: record.attempt,
      recordedSeconds: record.recordedSeconds,
    });
  }
  return { ok: true, markers };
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
  /** Overrides the project database opener; tests inject a failure. */
  openDb?: (root: string) => ProjectDb;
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
 * The upload is written under the project lock as a `.upload` file, then the
 * take, its snapshot, its language and its markers commit in one transaction.
 * The upload stays for a retry. The job normalizes it to MP4, registers the
 * source and adds the take to `takes.json`; a failed normalize leaves the
 * upload and no partial MP4.
 */
export function createTakeApi(overrides: TakeApiDeps) {
  const fs = overrides.fs ?? nodeFileSystem;
  const now = overrides.now ?? (() => new Date());
  const env = overrides.env ?? process.env;
  const openDb = overrides.openDb ?? ((root: string) => ProjectDb.open(root));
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
        if (!isValidBase64(input.dataBase64)) {
          throw new ProjectError("invalid-document", "the recording is not valid base64");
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
        if (scriptBeats.length > MAX_SCRIPT_BEATS) {
          throw new ProjectError(
            "invalid-document",
            `a script holds at most ${MAX_SCRIPT_BEATS.toLocaleString("en-US")} beats`,
          );
        }
        const snapshot = JSON.stringify(
          scriptBeats.map((beat) => ({ beatId: beat.id, text: beat.text })),
        );
        const language = takeLanguage(readLanguage(input.language), env.VERBAL_ASR_LANGUAGE);
        const parsedMarkers = readMarkers(input.markers);
        const markerCheck = parsedMarkers.ok
          ? validateMarkers(parsedMarkers.markers, scriptBeats, recordedSeconds)
          : null;
        const refusal = parsedMarkers.ok
          ? markerCheck !== null && !markerCheck.ok
            ? markerCheck.reason
            : null
          : parsedMarkers.reason;

        await openProject(fs, root);
        await nodeFs.mkdir(path.join(root, TAKES_DIR), { recursive: true });

        const uploadId = randomUUID();
        const uploadRelativePath = takeUploadRelativePath(takeId, uploadId);
        const uploadPath = path.join(root, uploadRelativePath);

        // The upload file and the take commit under one lock. A failed commit
        // removes the new file, so the earlier take and its file stay intact.
        await withProjectLock(root, async () => {
          await writeRecording(input.dataBase64, uploadPath);
          let previousUploadPath: string | null = null;
          try {
            const db = openDb(root);
            try {
              previousUploadPath = db.take(takeId)?.uploadPath ?? null;
              const take = {
                id: takeId,
                uploadPath: uploadRelativePath,
                scriptJson: snapshot,
                language,
                recordedSeconds,
              };
              const record: TakeUpload =
                refusal === null
                  ? { take, markers: parsedMarkers.ok ? parsedMarkers.markers : [] }
                  : { take, error: refusal };
              db.recordTakeUpload(record, now);
            } finally {
              db.close();
            }
          } catch (error) {
            await nodeFs.unlink(uploadPath).catch(() => undefined);
            throw error;
          }
          // Only after the commit may the replaced upload go, and only when the
          // stored path is a shape this route writes.
          if (
            previousUploadPath !== null &&
            previousUploadPath !== uploadRelativePath &&
            isTakeUploadPath(previousUploadPath, takeId)
          ) {
            await nodeFs.unlink(path.join(root, previousUploadPath)).catch(() => undefined);
          }
        });

        if (refusal !== null) {
          return { status: 422, body: { error: refusal } };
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
                const published = await withProjectLock(root, async () => {
                  if (!uploadIsCurrent(openDb, root, takeId, uploadRelativePath)) {
                    return false;
                  }
                  const registered = await register(root, outputPath, {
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
                  const db = openDb(root);
                  try {
                    recordMappedMarkers(db, takeId, registered.source.durationSeconds);
                  } finally {
                    db.close();
                  }
                  // The canonical media lands inside the same identity-checked
                  // section, so an earlier job cannot replace newer media.
                  await fs.rename(outputPath, canonicalPath).catch((error: unknown) => {
                    // A normalize that produced no output leaves nothing to rename.
                    if (!isNotFound(error)) throw error;
                  });
                  return true;
                });
                if (!published) {
                  // A later upload replaced this one; publish nothing.
                  await nodeFs.unlink(outputPath).catch(() => undefined);
                  return { status: "superseded" as const };
                }
                return { status: "published" as const };
              } catch (error) {
                // A failed save or rename leaves the old file and manifest intact.
                await nodeFs.unlink(outputPath).catch(() => undefined);
                throw error;
              }
            },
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
