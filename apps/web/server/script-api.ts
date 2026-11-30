import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { nodeFileSystem, ProjectError, writeFileAtomic, type FileSystem } from "@verbal/core";
import { PROJECT_DB_FILE, ProjectDb, hashScriptSnapshot } from "@verbal/core/project-db";
import { canonicalJson } from "@verbal/storyboard/hash";
import { scriptSnapshot } from "@verbal/takes";
import { assertCurrentProject } from "./project-guard";
import { withProjectLock } from "./project-lock";
import { asRecord, requireAbsolutePath } from "./validation";

const SCRIPT_FILE = "script.md";
/** A script is prose, not a document store; this is a generous ceiling. */
const MAX_SCRIPT_CHARS = 200_000;
const EMPTY_SETTINGS_JSON = canonicalJson({});
const EMPTY_SETTINGS_HASH = createHash("sha256").update(EMPTY_SETTINGS_JSON).digest("hex");

export type ScriptApiDeps = {
  fs: FileSystem;
};

export type ScriptWriteResult = {
  script: string;
  scriptRevision: string;
  settingsHash: string;
};

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function readScriptFile(fs: FileSystem, file: string): Promise<string> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (isNotFound(error)) {
      return "";
    }
    throw error;
  }
}

/** Reads the optional editor speech settings as a plain object. */
function readSettings(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ProjectError("invalid-document", "settings must be an object");
  }
  return value as Record<string, unknown>;
}

/** Stores the script snapshot with the empty settings object. */
function saveScriptSnapshot(db: ProjectDb, script: string): void {
  const snapshot = scriptSnapshot(script);
  db.saveEditorScript({
    scriptText: script,
    snapshotJson: snapshot.snapshotJson,
    scriptRevision: hashScriptSnapshot(snapshot.snapshotJson),
    speechSettingsJson: EMPTY_SETTINGS_JSON,
    settingsHash: EMPTY_SETTINGS_HASH,
  });
}

/**
 * Reads and writes the project's teleprompter script.
 *
 * The canonical copy is the `editor_scripts` row. A missing row reads
 * `script.md` once and stores it, so an older project needs one read. A write
 * updates the row and the `script.md` mirror under the project lock.
 */
export function createScriptApi(overrides: Partial<ScriptApiDeps> = {}) {
  const fs = overrides.fs ?? nodeFileSystem;

  return {
    async read(root: string): Promise<string> {
      const safeRoot = requireAbsolutePath(root, "root");
      const hasDatabase = existsSync(path.join(safeRoot, PROJECT_DB_FILE));
      const db = hasDatabase ? ProjectDb.open(safeRoot) : null;
      try {
        if (db !== null) {
          const row = db.editorScript();
          if (row !== null) {
            return row.scriptText;
          }
        }

        const script = await readScriptFile(fs, path.join(safeRoot, SCRIPT_FILE));
        if (db === null || scriptSnapshot(script).beats.length === 0) {
          return script;
        }

        return withProjectLock(safeRoot, async () => {
          const lockedDb = ProjectDb.open(safeRoot);
          try {
            const row = lockedDb.editorScript();
            if (row !== null) {
              return row.scriptText;
            }
            saveScriptSnapshot(lockedDb, script);
            return script;
          } finally {
            lockedDb.close();
          }
        });
      } finally {
        db?.close();
      }
    },

    async write(input: unknown): Promise<ScriptWriteResult> {
      const body = asRecord(input);
      const root = requireAbsolutePath(body.root, "root");
      await assertCurrentProject(root);
      const script = body.script;

      if (typeof script !== "string") {
        throw new ProjectError("invalid-document", "script must be a string");
      }
      if (script.length > MAX_SCRIPT_CHARS) {
        throw new ProjectError(
          "invalid-document",
          `script must be at most ${MAX_SCRIPT_CHARS} characters`,
        );
      }
      const snapshot = scriptSnapshot(script);
      const scriptRevision = hashScriptSnapshot(snapshot.snapshotJson);
      const settingsProvided = body.settings !== undefined;

      return withProjectLock(root, async () => {
        const db = ProjectDb.open(root);
        let settingsHash = EMPTY_SETTINGS_HASH;
        try {
          const existing = db.editorScript();
          const settingsJson = settingsProvided
            ? canonicalJson(readSettings(body.settings))
            : (existing?.speechSettingsJson ?? EMPTY_SETTINGS_JSON);
          settingsHash = settingsProvided
            ? createHash("sha256").update(settingsJson).digest("hex")
            : (existing?.settingsHash ?? EMPTY_SETTINGS_HASH);

          db.saveEditorScript({
            scriptText: script,
            snapshotJson: snapshot.snapshotJson,
            scriptRevision,
            speechSettingsJson: settingsJson,
            settingsHash,
          });
        } finally {
          db.close();
        }

        await writeFileAtomic(fs, path.join(root, SCRIPT_FILE), script);
        return { script, scriptRevision, settingsHash };
      });
    },
  };
}
