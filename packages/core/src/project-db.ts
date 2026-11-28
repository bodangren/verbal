import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  promises as fsPromises,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  apply,
  checkRedo,
  checkUndo,
  createSequence,
  normalizeWords,
  project,
  toTranscriptDocument,
  type LogEntry,
  type OperationRequest,
  type ProjectedWord,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { ProjectError } from "./errors";
import { projectPaths } from "./project";
import type { TranscriptDocument } from "./transcript";

/** The project database file name inside a project folder. */
export const PROJECT_DB_FILE = "project.db";

/** The database schema version written by this build. */
export const PROJECT_DB_VERSION = 2;

/** The message for a project.db this build cannot read (spec "Database schema"). */
export const UNSUPPORTED_VERSION_MESSAGE =
  "This project database was made by a different build of Verbal and cannot be opened.";

/** The message shown when project.db is damaged or is not a database. */
export const UNREADABLE_DATABASE_MESSAGE =
  "This project database is damaged and cannot be opened.";

/** The message shown for a folder that holds an old project.json project. */
export const OLD_PROJECT_MESSAGE =
  "This project was made with an older version of Verbal and cannot be opened.";

/** The one project row. */
export type ProjectRow = {
  id: string;
  name: string;
  createdAt: string;
  activeSourceId: string | null;
};

/** One immutable media source. */
export type SourceRow = {
  id: string;
  contentHash: string;
  path: string;
  mode: "copy" | "external";
  sizeBytes: number;
  mtimeMs: number;
  durationSeconds: number;
  hasVideo: boolean;
  hasAudio: boolean;
  createdAt: string;
};

/** The fields a caller gives when it adds a source; the store makes the id and the time. */
export type NewSource = Omit<SourceRow, "id" | "createdAt">;

/** One stored transcript version. The words never change after the insert. */
export type TranscriptVersionRow = {
  id: string;
  sourceId: string;
  version: number;
  engine: string;
  language: string;
  words: SourceWord[];
  createdAt: string;
};

/** The Edit view of the active sequence (spec "HTTP contract"). */
export type SequenceView = {
  sequenceId: string | null;
  sourceId: string | null;
  revision: number;
  items: SequenceItem[];
  paragraphBreaks: number[];
  projection: ProjectedWord[];
  transcriptVersion: number | null;
  undo: { label: string } | null;
  redo: { label: string } | null;
};

/** The result of one operation request. */
export type ApplyOutcome =
  | { status: 200; view: SequenceView; replayed?: true }
  | { status: 409; code: "stale-revision"; revision: number }
  | {
      status: 422;
      code: "invalid-operation" | "nothing-to-undo" | "nothing-to-redo" | "no-source";
      message: string;
    };

/** A freeze record for an export. */
export type FreezeRow = {
  revision: number;
  fingerprint: string;
  cutlist: unknown;
  createdAt: string;
};

/** A database row, before mapping to the exported types. */
type Row = Record<string, unknown>;

const SCHEMA_SQL = `
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  content_hash TEXT UNIQUE NOT NULL,
  path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('copy', 'external')),
  size_bytes INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  duration_seconds REAL NOT NULL CHECK (duration_seconds > 0),
  has_video INTEGER NOT NULL CHECK (has_video IN (0, 1)),
  has_audio INTEGER NOT NULL CHECK (has_audio IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active_source_id TEXT REFERENCES sources(id),
  single_row INTEGER NOT NULL DEFAULT 1 CHECK (single_row = 1) UNIQUE
);

CREATE TABLE transcripts (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  engine TEXT NOT NULL,
  language TEXT NOT NULL,
  words_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_id, version)
);

CREATE TABLE sequences (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL UNIQUE REFERENCES sources(id),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE operations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sequence_id TEXT NOT NULL REFERENCES sequences(id),
  revision INTEGER NOT NULL,
  op_id TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  target_seq INTEGER,
  label TEXT,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (sequence_id, revision)
);

CREATE TABLE freezes (
  id TEXT PRIMARY KEY,
  sequence_id TEXT REFERENCES sequences(id),
  revision INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  cutlist_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** Reads one text column and fails loudly when the database is not what the schema says. */
function readText(row: Row, column: string): string {
  const value = row[column];
  if (typeof value === "string") return value;
  throw new Error(`column ${column} is not text`);
}

/** Reads one nullable text column. */
function readNullableText(row: Row, column: string): string | null {
  const value = row[column];
  return typeof value === "string" ? value : null;
}

/** Reads one numeric column, accepting the bigint form SQLite may return. */
function readNumber(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`column ${column} is not a number`);
}

/** Reads one boolean column, stored as 0 or 1. */
function readBoolean(row: Row, column: string): boolean {
  return readNumber(row, column) === 1;
}

function mapProjectRow(row: Row): ProjectRow {
  return {
    id: readText(row, "id"),
    name: readText(row, "name"),
    createdAt: readText(row, "created_at"),
    activeSourceId: readNullableText(row, "active_source_id"),
  };
}

function mapSourceRow(row: Row): SourceRow {
  const mode = readText(row, "mode");
  if (mode !== "copy" && mode !== "external") {
    throw new Error(`column mode holds an unknown value: ${mode}`);
  }
  return {
    id: readText(row, "id"),
    contentHash: readText(row, "content_hash"),
    path: readText(row, "path"),
    mode,
    sizeBytes: readNumber(row, "size_bytes"),
    mtimeMs: readNumber(row, "mtime_ms"),
    durationSeconds: readNumber(row, "duration_seconds"),
    hasVideo: readBoolean(row, "has_video"),
    hasAudio: readBoolean(row, "has_audio"),
    createdAt: readText(row, "created_at"),
  };
}

function mapTranscriptRow(row: Row): TranscriptVersionRow {
  const words = JSON.parse(readText(row, "words_json")) as SourceWord[];
  return {
    id: readText(row, "id"),
    sourceId: readText(row, "source_id"),
    version: readNumber(row, "version"),
    engine: readText(row, "engine"),
    language: readText(row, "language"),
    words,
    createdAt: readText(row, "created_at"),
  };
}

/** Parses a stored sequence state. The store wrote it, so it is trusted. */
function parseState(raw: string): SequenceState {
  return JSON.parse(raw) as SequenceState;
}

/** The state of a sequence that no operation has changed yet (spec D5). */
export function initialState(source: SourceRow, sequenceId: string): SequenceState {
  return createSequence(sequenceId, source.id, source.durationSeconds);
}

/** The view of a project that has no active source. */
function emptyView(): SequenceView {
  return {
    sequenceId: null,
    sourceId: null,
    revision: 0,
    items: [],
    paragraphBreaks: [],
    projection: [],
    transcriptVersion: null,
    undo: null,
    redo: null,
  };
}

/** Applies the connection settings that spec NFR2 requires. */
function configure(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

/** Reads the schema version of an open database. */
function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  return row ? readNumber(row, "user_version") : 0;
}

/** Removes a database file and its WAL side files. */
function removeDatabaseFiles(file: string): void {
  rmSync(file, { force: true });
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
}

/**
 * True when the file can only be a half-made create: a zero-byte file, or a
 * SQLite database with no table in `sqlite_master`. Anything else — another
 * program's database with tables and data, a damaged file, a project of
 * another build — is refused by `create` and never deleted.
 */
function isHalfMadeDatabase(file: string): boolean {
  if (statSync(file).size === 0) {
    return true;
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file);
  } catch {
    return false;
  }
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS tables FROM sqlite_master WHERE type = 'table'")
      .get();
    return row !== undefined && readNumber(row, "tables") === 0;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** One project database. Synchronous: SQLite is synchronous. */
export class ProjectDb {
  private readonly statements = new Map<string, StatementSync>();

  private constructor(private readonly db: DatabaseSync) {}

  /**
   * Creates a project database and its folders.
   * Refuses a folder that already holds project.db or project.json.
   */
  static create(
    root: string,
    options: { name: string; id?: string; now?: () => Date },
  ): ProjectDb {
    const name = options.name.trim();
    if (name === "") {
      throw new ProjectError("invalid-document", "project name must not be empty");
    }

    const paths = projectPaths(root);
    const file = path.join(root, PROJECT_DB_FILE);
    if (existsSync(file) || existsSync(paths.project)) {
      // Only a half-made create is removed: a zero-byte file or a database
      // with no tables. Anything else is never deleted (spec "Database schema").
      const halfMade = existsSync(file) && !existsSync(paths.project) && isHalfMadeDatabase(file);
      if (!halfMade) {
        throw new ProjectError("already-exists", `a project already exists at ${root}`);
      }
      removeDatabaseFiles(file);
    }

    mkdirSync(path.join(paths.assets, "sources"), { recursive: true });
    mkdirSync(paths.cache, { recursive: true });
    mkdirSync(paths.exports, { recursive: true });

    const db = new DatabaseSync(file);
    try {
      configure(db);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(SCHEMA_SQL);
        db.exec(`PRAGMA user_version = ${PROJECT_DB_VERSION}`);
        db.prepare(
          "INSERT INTO project (id, name, created_at, active_source_id) VALUES (?, ?, ?, NULL)",
        ).run(options.id ?? randomUUID(), name, (options.now?.() ?? new Date()).toISOString());
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      db.close();
      removeDatabaseFiles(file);
      throw error;
    }

    return new ProjectDb(db);
  }

  /**
   * Opens an existing project database.
   * A folder with project.json only gives `old-project` and the old-version message.
   */
  static open(root: string): ProjectDb {
    const paths = projectPaths(root);
    const file = path.join(root, PROJECT_DB_FILE);
    if (!existsSync(file)) {
      if (existsSync(paths.project)) {
        throw new ProjectError("old-project", OLD_PROJECT_MESSAGE);
      }
      throw new ProjectError("not-found", `no project at ${root}`);
    }

    let db: DatabaseSync;
    try {
      db = new DatabaseSync(file);
    } catch {
      throw new ProjectError("invalid-document", UNREADABLE_DATABASE_MESSAGE);
    }
    try {
      configure(db);
      const version = readUserVersion(db);
      if (version !== PROJECT_DB_VERSION) {
        throw new ProjectError("invalid-document", UNSUPPORTED_VERSION_MESSAGE);
      }
    } catch (error) {
      db.close();
      // A file that is not a database fails inside SQLite; name it plainly
      // instead of passing the raw driver error to the API.
      if (error instanceof ProjectError) throw error;
      throw new ProjectError("invalid-document", UNREADABLE_DATABASE_MESSAGE);
    }

    return new ProjectDb(db);
  }

  /** True for a folder that holds project.json and no project.db. */
  static isOldProject(root: string): boolean {
    return (
      existsSync(path.join(root, "project.json")) &&
      !existsSync(path.join(root, PROJECT_DB_FILE))
    );
  }

  /** Closes the database connection. */
  close(): void {
    this.statements.clear();
    this.db.close();
  }

  /** Reads the project row. */
  project(): ProjectRow {
    const row = this.statement("SELECT id, name, created_at, active_source_id FROM project").get();
    if (!row) {
      throw new ProjectError("not-found", "the project row is missing");
    }
    return mapProjectRow(row);
  }

  /** Renames the project and returns the new row. */
  rename(name: string): ProjectRow {
    const trimmed = name.trim();
    if (trimmed === "") {
      throw new ProjectError("invalid-document", "project name must not be empty");
    }
    this.statement("UPDATE project SET name = ?").run(trimmed);
    return this.project();
  }

  /**
   * Adds a source and its sequence, or reuses the source with the same content hash.
   * Either way the new source becomes active. One transaction.
   */
  addSource(
    input: NewSource,
    now: () => Date = () => new Date(),
  ): { source: SourceRow; sequenceId: string; reused: boolean } {
    const contentHash = input.contentHash.trim();
    if (contentHash === "") {
      throw new ProjectError("invalid-document", "contentHash must not be empty");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.statement("SELECT * FROM sources WHERE content_hash = ?").get(
        contentHash,
      );
      if (existing) {
        const source = mapSourceRow(existing);
        const sequence = this.sequenceForSource(source.id);
        if (!sequence) {
          throw new Error(`source ${source.id} has no sequence`);
        }
        this.setActiveSource(source.id);
        this.db.exec("COMMIT");
        return { source, sequenceId: sequence.id, reused: true };
      }

      const suffix = contentHash.slice(0, 12);
      const id = `src_${suffix}`;
      const sequenceId = `seq_${suffix}`;
      const createdAt = now().toISOString();

      this.statement(
        `INSERT INTO sources
           (id, content_hash, path, mode, size_bytes, mtime_ms, duration_seconds,
            has_video, has_audio, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        contentHash,
        input.path,
        input.mode,
        input.sizeBytes,
        input.mtimeMs,
        input.durationSeconds,
        input.hasVideo ? 1 : 0,
        input.hasAudio ? 1 : 0,
        createdAt,
      );

      const state = createSequence(sequenceId, id, input.durationSeconds);
      this.statement(
        `INSERT INTO sequences (id, source_id, revision, state_json, updated_at)
         VALUES (?, ?, 0, ?, ?)`,
      ).run(sequenceId, id, JSON.stringify(state), createdAt);
      this.setActiveSource(id);
      this.db.exec("COMMIT");

      return {
        source: {
          id,
          contentHash,
          path: input.path,
          mode: input.mode,
          sizeBytes: input.sizeBytes,
          mtimeMs: input.mtimeMs,
          durationSeconds: input.durationSeconds,
          hasVideo: input.hasVideo,
          hasAudio: input.hasAudio,
          createdAt,
        },
        sequenceId,
        reused: false,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Reads one source, or null. */
  source(id: string): SourceRow | null {
    const row = this.statement("SELECT * FROM sources WHERE id = ?").get(id);
    return row ? mapSourceRow(row) : null;
  }

  /** Reads the source with this content hash (the UNIQUE column), or null. */
  sourceByHash(contentHash: string): SourceRow | null {
    const row = this.statement("SELECT * FROM sources WHERE content_hash = ?").get(contentHash);
    return row ? mapSourceRow(row) : null;
  }

  /** Reads the active source, or null. */
  activeSource(): SourceRow | null {
    const activeId = this.project().activeSourceId;
    return activeId === null ? null : this.source(activeId);
  }

  /** Stores the next transcript version of a source. It never touches a sequence. */
  addTranscriptVersion(
    sourceId: string,
    input: { engine: string; language: string; words: SourceWord[] },
    now: () => Date = () => new Date(),
  ): TranscriptVersionRow {
    if (!this.source(sourceId)) {
      throw new ProjectError("not-found", `no source ${sourceId}`);
    }

    // Normalise once here, so every reader (projection, selection, export)
    // sees words whose midpoints are at least a microsecond apart.
    const words = normalizeWords(input.words);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const latest = this.statement(
        "SELECT MAX(version) AS version FROM transcripts WHERE source_id = ?",
      ).get(sourceId);
      const version = Number(latest?.["version"] ?? 0) + 1;
      const id = `${sourceId}:t${version}`;
      const createdAt = now().toISOString();

      this.statement(
        `INSERT INTO transcripts
           (id, source_id, version, engine, language, words_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        sourceId,
        version,
        input.engine,
        input.language,
        JSON.stringify(words),
        createdAt,
      );
      this.db.exec("COMMIT");

      return {
        id,
        sourceId,
        version,
        engine: input.engine,
        language: input.language,
        words,
        createdAt,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Reads the newest transcript version of a source, or null. */
  latestTranscript(sourceId: string): TranscriptVersionRow | null {
    const row = this.statement(
      "SELECT * FROM transcripts WHERE source_id = ? ORDER BY version DESC LIMIT 1",
    ).get(sourceId);
    return row ? mapTranscriptRow(row) : null;
  }

  /** Reads the Edit view of the active sequence in one WAL snapshot. */
  view(): SequenceView {
    this.db.exec("BEGIN");
    try {
      const result = this.viewUnlocked();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already be gone; the original error is what counts.
      }
      throw error;
    }
  }

  /** The view body without its own transaction, for callers inside a write transaction. */
  private viewUnlocked(): SequenceView {
    const source = this.activeSource();
    if (!source) return emptyView();

    const sequence = this.sequenceForSource(source.id);
    if (!sequence) return emptyView();

    const state = parseState(sequence.state_json);
    const transcript = this.latestTranscript(source.id);
    const log = this.logEntries(sequence.id);
    const undo = checkUndo(log);
    const redo = checkRedo(log);

    return {
      sequenceId: sequence.id,
      sourceId: source.id,
      revision: sequence.revision,
      items: state.items,
      paragraphBreaks: state.paragraphBreaks,
      projection: transcript ? project(state, transcript.words) : [],
      transcriptVersion: transcript ? transcript.version : null,
      undo: undo.ok ? { label: undo.label } : null,
      redo: redo.ok ? { label: redo.label } : null,
    };
  }

  /**
   * Applies one operation in one transaction (spec D6).
   * A known opId appends nothing and replays the current view.
   */
  applyOperation(
    request: OperationRequest,
    label: string | null,
    now: () => Date = () => new Date(),
  ): ApplyOutcome {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const known = this.statement("SELECT revision FROM operations WHERE op_id = ?").get(
        request.opId,
      );
      if (known) {
        this.db.exec("COMMIT");
        return { status: 200, view: this.viewUnlocked(), replayed: true };
      }

      const source = this.activeSource();
      if (!source) {
        this.db.exec("COMMIT");
        return { status: 422, code: "no-source", message: "The project has no active source." };
      }

      const sequence = this.sequenceForSource(source.id);
      if (!sequence) {
        this.db.exec("COMMIT");
        return { status: 422, code: "no-source", message: "The project has no active source." };
      }

      if (request.sequenceId !== sequence.id) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "invalid-operation",
          message: "The sequence is not the active sequence.",
        };
      }

      if (request.expectedRevision !== sequence.revision) {
        this.db.exec("COMMIT");
        return { status: 409, code: "stale-revision", revision: sequence.revision };
      }

      const op = request.op;
      let targetSeq: number | null = null;
      let storedLabel: string | null = label;
      let state: SequenceState;

      if (op.kind === "undo" || op.kind === "redo") {
        storedLabel = null;
        const log = this.logEntries(sequence.id);
        const check = op.kind === "undo" ? checkUndo(log) : checkRedo(log);
        if (!check.ok) {
          this.db.exec("COMMIT");
          return { status: 422, code: check.code, message: check.message };
        }
        targetSeq = check.targetSeq;
        if (op.kind === "undo") {
          // The log's seq order and its revision order are the same order, so
          // the row before the target's push is its predecessor revision. The
          // UNIQUE (sequence_id, revision) index serves that point lookup.
          const target = this.statement(
            "SELECT revision FROM operations WHERE sequence_id = ? AND seq = ?",
          ).get(sequence.id, check.targetSeq);
          if (!target) {
            throw new Error(`corrupt log: the undo target at seq ${check.targetSeq} is missing`);
          }
          const previousRevision = readNumber(target, "revision") - 1;
          const previous =
            previousRevision >= 1
              ? this.statement(
                  "SELECT state_json FROM operations WHERE sequence_id = ? AND revision = ?",
                ).get(sequence.id, previousRevision)
              : undefined;
          state = previous
            ? parseState(readText(previous, "state_json"))
            : initialState(source, sequence.id);
        } else {
          const target = this.statement(
            "SELECT state_json FROM operations WHERE sequence_id = ? AND seq = ?",
          ).get(sequence.id, check.targetSeq);
          if (!target) {
            throw new Error(`corrupt log: the redo target at seq ${check.targetSeq} is missing`);
          }
          state = parseState(readText(target, "state_json"));
        }
      } else {
        const applied = apply(parseState(sequence.state_json), op, request.opId);
        if (!applied.ok) {
          this.db.exec("COMMIT");
          return { status: 422, code: applied.code, message: applied.message };
        }
        state = applied.state;
      }

      const revision = sequence.revision + 1;
      const createdAt = now().toISOString();
      this.statement(
        `INSERT INTO operations
           (sequence_id, revision, op_id, kind, payload_json, target_seq, label, state_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sequence.id,
        revision,
        request.opId,
        op.kind,
        JSON.stringify(op),
        targetSeq,
        storedLabel,
        JSON.stringify(state),
        createdAt,
      );
      this.statement(
        "UPDATE sequences SET revision = ?, state_json = ?, updated_at = ? WHERE id = ?",
      ).run(revision, JSON.stringify(state), createdAt, sequence.id);
      this.db.exec("COMMIT");

      return { status: 200, view: this.viewUnlocked() };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Reads the stored state of one revision. Null when the revision does not exist. */
  stateAt(sequenceId: string, revision: number): SequenceState | null {
    if (!Number.isInteger(revision) || revision < 0) return null;
    const sequence = this.sequence(sequenceId);
    if (!sequence || revision > sequence.revision) return null;
    const source = this.source(sequence.source_id);
    if (!source) return null;
    if (revision === 0) return initialState(source, sequenceId);

    const row = this.statement(
      "SELECT state_json FROM operations WHERE sequence_id = ? AND revision = ?",
    ).get(sequenceId, revision);
    return row ? parseState(readText(row, "state_json")) : null;
  }

  /**
   * Reads the current TranscriptDocument of the active source.
   * Null when the project has no transcript.
   */
  readTranscriptView(): TranscriptDocument | null {
    const source = this.activeSource();
    if (!source) return null;
    const sequence = this.sequenceForSource(source.id);
    if (!sequence) return null;
    const transcript = this.latestTranscript(source.id);
    if (!transcript) return null;

    const state = parseState(sequence.state_json);
    return toTranscriptDocument(state, project(state, transcript.words)).document;
  }

  /** Stores the freeze of one sequence revision for an export. */
  recordFreeze(
    input: { sequenceId: string; revision: number; fingerprint: string; cutlist: unknown },
    now: () => Date = () => new Date(),
  ): void {
    this.statement(
      `INSERT INTO freezes
         (id, sequence_id, revision, fingerprint, cutlist_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      `frz_${randomUUID()}`,
      input.sequenceId,
      input.revision,
      input.fingerprint,
      JSON.stringify(input.cutlist),
      now().toISOString(),
    );
  }

  /** Reads the newest freeze of a sequence, or null. */
  latestFreeze(sequenceId: string): FreezeRow | null {
    const row = this.statement(
      `SELECT revision, fingerprint, cutlist_json, created_at FROM freezes
       WHERE sequence_id = ? ORDER BY revision DESC, created_at DESC LIMIT 1`,
    ).get(sequenceId);
    if (!row) return null;
    return {
      revision: readNumber(row, "revision"),
      fingerprint: readText(row, "fingerprint"),
      cutlist: JSON.parse(readText(row, "cutlist_json")) as unknown,
      createdAt: readText(row, "created_at"),
    };
  }

  /** Prepares a statement once per connection. */
  private statement(sql: string): StatementSync {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  /** Reads one sequence row by id. */
  private sequence(
    sequenceId: string,
  ): { id: string; source_id: string; revision: number; state_json: string } | null {
    const row = this.statement("SELECT * FROM sequences WHERE id = ?").get(sequenceId);
    if (!row) return null;
    return {
      id: readText(row, "id"),
      source_id: readText(row, "source_id"),
      revision: readNumber(row, "revision"),
      state_json: readText(row, "state_json"),
    };
  }

  /** Reads the sequence of a source. */
  private sequenceForSource(
    sourceId: string,
  ): { id: string; revision: number; state_json: string } | null {
    const row = this.statement("SELECT * FROM sequences WHERE source_id = ?").get(sourceId);
    if (!row) return null;
    return {
      id: readText(row, "id"),
      revision: readNumber(row, "revision"),
      state_json: readText(row, "state_json"),
    };
  }

  /** Points the project at one source. */
  private setActiveSource(sourceId: string): void {
    this.statement("UPDATE project SET active_source_id = ?").run(sourceId);
  }

  /** Reads the whole log of a sequence, in log order. */
  private logEntries(sequenceId: string): LogEntry[] {
    const rows = this.statement(
      "SELECT seq, op_id, payload_json, label FROM operations WHERE sequence_id = ? ORDER BY seq",
    ).all(sequenceId);
    return rows.map(mapLogEntry);
  }
}

/** Maps one operations row. */
function mapLogEntry(row: Row): LogEntry {
  return {
    seq: readNumber(row, "seq"),
    opId: readText(row, "op_id"),
    op: JSON.parse(readText(row, "payload_json")) as LogEntry["op"],
    label: readNullableText(row, "label"),
  };
}

/** The message for a linked media file that is gone from disk (spec D3). */
export const LINKED_SOURCE_MISSING_MESSAGE =
  "The linked media file is missing. Import it again.";

/** The message for a linked media file that changed on disk (spec D3). */
export const LINKED_SOURCE_CHANGED_MESSAGE =
  "The linked media file changed on disk. Import it again.";

/**
 * Checks a source's file against the size and modification time recorded at
 * import (spec D3).
 *
 * A copied source lives under `assets/` and is never checked. A linked
 * (external) source records an absolute path, so the check stats that path
 * directly; `root` stays in the signature because callers hold it and a
 * future mode may need it. The file's mtime is rounded before the compare,
 * which is how registration stores it.
 */
export async function checkLinkedSource(
  root: string,
  source: SourceRow,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (source.mode !== "external") return { ok: true };

  let info: Stats;
  try {
    info = await fsPromises.stat(source.path);
  } catch {
    return { ok: false, message: LINKED_SOURCE_MISSING_MESSAGE };
  }
  if (info.size !== source.sizeBytes || Math.round(info.mtimeMs) !== source.mtimeMs) {
    return { ok: false, message: LINKED_SOURCE_CHANGED_MESSAGE };
  }
  return { ok: true };
}
