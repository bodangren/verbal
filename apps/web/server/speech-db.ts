import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProjectError } from "@verbal/core";
import { PROJECT_DB_FILE, ProjectDb } from "@verbal/core/project-db";

export const SPEECH_ASSET_DIR = "assets/speech";

export type ProjectSpeechContext = {
  id: string;
  activeSourceId: string | null;
  voiceId: string | null;
  voiceConsentAt: string | null;
};

/** Validates a local project root and migrates its database before use. */
export function requireSpeechRoot(root: string): string {
  if (typeof root !== "string" || !path.isAbsolute(root) || root.includes("\0")) {
    throw new ProjectError("invalid-path", "root must be an absolute project path");
  }
  const safeRoot = path.normalize(root);
  const project = ProjectDb.open(safeRoot);
  project.close();
  if (!existsSync(path.join(safeRoot, PROJECT_DB_FILE))) {
    throw new ProjectError("not-found", `no project at ${safeRoot}`);
  }
  return safeRoot;
}

/** Opens the project database for the speech store. */
export function openSpeechDatabase(root: string): DatabaseSync {
  const safeRoot = requireSpeechRoot(root);
  const db = new DatabaseSync(path.join(safeRoot, PROJECT_DB_FILE));
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** Reads the project row fields the speech store needs. */
export function readProjectSpeechContext(db: DatabaseSync): ProjectSpeechContext {
  const row = db
    .prepare("SELECT id, active_source_id, voice_id, voice_consent_at FROM project")
    .get() as Record<string, unknown> | undefined;
  if (row === undefined) {
    throw new ProjectError("not-found", "the project row is missing");
  }
  return {
    id: String(row["id"]),
    activeSourceId: typeof row["active_source_id"] === "string" ? row["active_source_id"] : null,
    voiceId: typeof row["voice_id"] === "string" ? row["voice_id"] : null,
    voiceConsentAt: typeof row["voice_consent_at"] === "string" ? row["voice_consent_at"] : null,
  };
}

/** Runs one transaction and rolls back on any error. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export type SpeechRecoveryOptions = {
  /** Jobs that this process still runs. Their claims are never recovered. */
  activeJobIds?: readonly string[];
  /** Only rows updated at or before now minus this age are recovered. */
  olderThanMs?: number;
  now?: Date;
};

/**
 * Fails interrupted speech claims.
 *
 * A sent claim becomes `unknown`; an unsent claim becomes `none`. Each failure
 * increments `failure_revision`, so an earlier quote cannot reuse the attempt.
 */
export function recoverSpeechClaims(root: string, options: SpeechRecoveryOptions = {}): number {
  const active = new Set(options.activeJobIds ?? []);
  const olderThanMs = Math.max(0, options.olderThanMs ?? 0);
  const nowDate = options.now ?? new Date();
  const cutoff = new Date(nowDate.getTime() - olderThanMs).toISOString();
  const nowIso = nowDate.toISOString();
  const db = openSpeechDatabase(root);
  try {
    return inTransaction(db, () => {
      const rows = db
        .prepare(
          "SELECT request_key, job_id FROM speech_requests WHERE status = 'running' AND updated_at <= ?",
        )
        .all(cutoff) as { request_key: string; job_id: string | null }[];
      const update = db.prepare(
        `UPDATE speech_requests SET status = 'failed',
           charge_state = CASE WHEN sent_at IS NULL THEN 'none' ELSE 'unknown' END,
           error_code = CASE WHEN sent_at IS NULL THEN 'not-sent' ELSE 'interrupted' END,
           error_message = ?, updated_at = ?, failure_revision = failure_revision + 1
         WHERE request_key = ? AND status = 'running'`,
      );
      let count = 0;
      for (const row of rows) {
        if (typeof row.job_id === "string" && active.has(row.job_id)) continue;
        count += Number(
          update.run(
            "The speech request was interrupted. Check the provider before retrying.",
            nowIso,
            row.request_key,
          ).changes,
        );
      }
      return count;
    });
  } finally {
    db.close();
  }
}

const recoveredProjects = new Set<string>();

/**
 * Recovers a project once per server process.
 *
 * The mark is written only after recovery succeeds, so a failed recovery is
 * retried on the next access. A live in-process job is excluded by id.
 */
export function recoverSpeechClaimsOnce(
  root: string,
  activeJobIds: readonly string[] = [],
  now: Date = new Date(),
): number {
  const key = path.resolve(root);
  if (recoveredProjects.has(key)) return 0;
  const count = recoverSpeechClaims(root, { activeJobIds, olderThanMs: 0, now });
  recoveredProjects.add(key);
  return count;
}

/** Test seam: clear the per-process recovery marks. */
export function resetSpeechRecoveryForTests(): void {
  recoveredProjects.clear();
}

/** Resolves a stored speech asset path, refusing traversal outside `assets/speech`. */
export function resolveSpeechAssetPath(root: string, relative: string): string | null {
  if (typeof relative !== "string" || relative.trim() === "") {
    return null;
  }
  const directory = path.resolve(root, SPEECH_ASSET_DIR);
  const resolved = path.resolve(root, relative);
  if (resolved !== directory && !resolved.startsWith(`${directory}${path.sep}`)) {
    return null;
  }
  return resolved;
}

/** The relative path of one published speech asset. */
export function speechAssetRelativePath(assetId: string): string {
  return path.posix.join(SPEECH_ASSET_DIR, `${assetId}.wav`);
}
