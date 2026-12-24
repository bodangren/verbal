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
import {
  ProjectDb,
  type NewTakeMarker,
  type ProjectLanguage,
  type TakeRow,
  type TakeUpload,
} from "@verbal/core/project-db";
import { scriptSnapshot, validateMarkers } from "@verbal/takes";
import { failure } from "./api-errors";
import { takeLanguage } from "./asr-resolve";
import { PayloadTooLargeError } from "./http";
import type { ApiResponse } from "./jobs-api";
import type { NormalizeJobInput, NormalizeJobOutcome } from "./normalize-job";
import { withProjectLock } from "./project-lock";
import {
  type MediaProbe,
  type RegisterProjectMediaOptions,
  type RegisterProjectMediaResult,
} from "./project-sources";
import { isTakeUploadPath, readTakes, TAKES_DIR, takeUploadRelativePath } from "./take-store";
import {
  createDraftJobDeps,
  isDraftRunning,
  startDraft,
  type DraftTranscript,
} from "./draft-job";
import { asRecord, requireAbsolutePath } from "./validation";

/**
 * A guard, not a target. The longest text of Node binds first: a body holds at
 * most 536870888 bytes, about 384 MiB of recording. The constant follows in
 * take_keep_20261223.
 */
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
 * stay, so the creator can retry or edit manually (spec "Failures that a retry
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
  runNormalize: (input: NormalizeJobInput) => Promise<NormalizeJobOutcome | void>;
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
  /** Overrides the local speech engine; tests inject a fake. */
  transcribe?: (input: { mediaPath: string; language: ProjectLanguage }) => Promise<DraftTranscript>;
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

  const draftDeps = createDraftJobDeps({
    registry: overrides.registry,
    env,
    runNormalize: overrides.runNormalize,
    register: overrides.register,
    transcribe: overrides.transcribe,
    probe: overrides.probe,
    fs: overrides.fs,
    now: overrides.now,
    openDb: overrides.openDb,
  });

  return {
    async list(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const document = await readTakes(fs, root);
        const db = openDb(root);
        try {
          const draftOf = (row: TakeRow) => ({
            step: row.draftStep,
            error: row.draftError,
            code: row.draftErrorCode,
            sourceId: row.sourceId,
            firstRevision: row.draftFirstRevision,
            lastRevision: row.draftLastRevision,
            running: isDraftRunning(root, row.id, row.uploadPath),
          });
          const rows = new Map(db.listTakes().map((row) => [row.id, row]));
          const listed = new Set<string>();
          // Manifest entries keep their order and take their draft state from
          // project.db. A take that failed before registration exists only in
          // the database, and is listed after them so it can be retried.
          const takes: unknown[] = document.takes.map((take) => {
            listed.add(take.id);
            const row = rows.get(take.id);
            return row === undefined ? take : { ...take, draft: draftOf(row) };
          });
          for (const row of rows.values()) {
            if (listed.has(row.id)) continue;
            takes.push({
              id: row.id,
              fileName: `${row.id}.mp4`,
              createdAt: row.createdAt,
              durationSeconds: row.recordedSeconds,
              draft: draftOf(row),
            });
          }
          return { status: 200, body: { takes } };
        } finally {
          db.close();
        }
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
        const snapshot = scriptSnapshot(readScript(input.script));
        const scriptBeats = snapshot.beats;
        if (scriptBeats.length === 0) {
          throw new ProjectError("invalid-document", "script must have at least one beat");
        }
        if (scriptBeats.length > MAX_SCRIPT_BEATS) {
          throw new ProjectError(
            "invalid-document",
            `a script holds at most ${MAX_SCRIPT_BEATS.toLocaleString("en-US")} beats`,
          );
        }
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
                scriptJson: snapshot.snapshotJson,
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

        // One draft job runs after the upload: normalize, register, transcribe,
        // plan and apply. It never changes the active source.
        const job = await startDraft(draftDeps, {
          root,
          takeId,
          uploadPath: uploadRelativePath,
          recordedSeconds: duration,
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
