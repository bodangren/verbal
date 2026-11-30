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
