import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectError, type ProjectErrorCode } from "./errors";
import {
  PROJECT_DB_FILE,
  PROJECT_DB_VERSION,
  ProjectDb,
  UNREADABLE_DATABASE_MESSAGE,
  UNSUPPORTED_VERSION_MESSAGE,
} from "./project-db";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

const HASH_A = "1".repeat(64);
const HASH_B = "2".repeat(64);
const SOURCE_A = `src_${HASH_A.slice(0, 12)}`;
const SOURCE_B = `src_${HASH_B.slice(0, 12)}`;

/** The version 2 schema, as the previous build wrote it. Never change this text. */
const VERSION_2_SCHEMA_SQL = `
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

function tempRoot(): string {
  const root = mkdtempSync(path.join(SCRATCH, "verbal-project-migration-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function projectFile(root: string): string {
  return path.join(root, PROJECT_DB_FILE);
}

function openRaw(root: string): DatabaseSync {
  return new DatabaseSync(projectFile(root));
}

function scalar(root: string, sql: string): string | number | null {
  const db = openRaw(root);
  try {
    const row = db.prepare(sql).get();
    const value = row ? Object.values(row)[0] : null;
    if (typeof value === "string" || typeof value === "number") return value;
    return null;
  } finally {
    db.close();
  }
}

function userVersion(root: string): number {
  return Number(scalar(root, "PRAGMA user_version"));
}

function tableNames(root: string): string[] {
  const db = openRaw(root);
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => String(row["name"]));
  } finally {
    db.close();
  }
}

function projectColumns(root: string): string[] {
  const db = openRaw(root);
  try {
    return db
      .prepare("PRAGMA table_info(project)")
      .all()
      .map((row) => String(row["name"]));
  } finally {
    db.close();
  }
}

/** Every row that the migration must not change, in a fixed order. */
function snapshotRows(root: string): string {
  const db = openRaw(root);
  try {
    return JSON.stringify({
      project: db
        .prepare("SELECT id, name, created_at, active_source_id FROM project ORDER BY id")
        .all(),
      sources: db.prepare("SELECT * FROM sources ORDER BY id").all(),
      transcripts: db.prepare("SELECT * FROM transcripts ORDER BY id").all(),
      sequences: db.prepare("SELECT * FROM sequences ORDER BY id").all(),
      operations: db.prepare("SELECT * FROM operations ORDER BY seq").all(),
      freezes: db.prepare("SELECT * FROM freezes ORDER BY id").all(),
    });
  } finally {
    db.close();
  }
}

/**
 * Builds a populated version 2 database with the exact previous schema.
 * `beforeCommit` runs inside the build transaction, so a test can inject a fault.
 */
function buildVersion2(root: string, beforeCommit?: (db: DatabaseSync) => void): void {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(projectFile(root));
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("BEGIN IMMEDIATE");
    db.exec(VERSION_2_SCHEMA_SQL);
    db.prepare(
      "INSERT INTO sources (id, content_hash, path, mode, size_bytes, mtime_ms, duration_seconds, has_video, has_audio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      SOURCE_A,
      HASH_A,
      `assets/sources/${HASH_A}.mp4`,
      "copy",
      2048,
      1_700_000_000_000,
      120.5,
      1,
      1,
      "2026-11-01T08:00:00.000Z",
    );
    db.prepare(
      "INSERT INTO sources (id, content_hash, path, mode, size_bytes, mtime_ms, duration_seconds, has_video, has_audio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      SOURCE_B,
      HASH_B,
      `assets/sources/${HASH_B}.mp4`,
      "copy",
      4096,
      1_700_000_100_000,
      60,
      1,
      1,
      "2026-11-02T08:00:00.000Z",
    );
    db.prepare(
      "INSERT INTO project (id, name, created_at, active_source_id) VALUES (?, ?, ?, ?)",
    ).run("p-v2", "Legacy project", "2026-11-01T08:00:00.000Z", SOURCE_A);

    const words = JSON.stringify([
      { id: "w0", text: "hello", start: 0.5, end: 1 },
      { id: "w1", text: "world", start: 1.5, end: 2 },
    ]);
    db.prepare(
      "INSERT INTO transcripts (id, source_id, version, engine, language, words_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(`${SOURCE_A}:t1`, SOURCE_A, 1, "whisper", "en", words, "2026-11-01T08:10:00.000Z");
    db.prepare(
      "INSERT INTO transcripts (id, source_id, version, engine, language, words_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(`${SOURCE_A}:t2`, SOURCE_A, 2, "whisper", "en", words, "2026-11-01T08:20:00.000Z");

    const state = JSON.stringify({
      items: [{ kind: "clip", id: `${SOURCE_A}:c0`, inSeconds: 0, outSeconds: 120.5 }],
      paragraphBreaks: [],
    });
    db.prepare(
      "INSERT INTO sequences (id, source_id, revision, state_json, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(`seq_${HASH_A.slice(0, 12)}`, SOURCE_A, 2, state, "2026-11-01T08:20:00.000Z");
    db.prepare(
      "INSERT INTO sequences (id, source_id, revision, state_json, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(`seq_${HASH_B.slice(0, 12)}`, SOURCE_B, 0, state, "2026-11-02T08:00:00.000Z");

    const payload = JSON.stringify({
      kind: "cut",
      targets: [{ itemId: `${SOURCE_A}:c0`, inSeconds: 1, outSeconds: 2 }],
    });
    for (const revision of [1, 2]) {
      db.prepare(
        "INSERT INTO operations (sequence_id, revision, op_id, kind, payload_json, target_seq, label, state_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        `seq_${HASH_A.slice(0, 12)}`,
        revision,
        `op-${revision}`,
        "cut",
        payload,
        null,
        `cut ${revision}`,
        state,
        `2026-11-01T08:1${revision}:00.000Z`,
      );
    }

    db.prepare(
      "INSERT INTO freezes (id, sequence_id, revision, fingerprint, cutlist_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      "frz_1",
      `seq_${HASH_A.slice(0, 12)}`,
      2,
      "fp-2",
      JSON.stringify({ cuts: [] }),
      "2026-11-01T08:30:00.000Z",
    );

    beforeCommit?.(db);
    db.exec("PRAGMA user_version = 2");
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function errorCode(run: () => unknown): ProjectErrorCode | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ProjectError ? error.code : undefined;
  }
  return undefined;
}

function errorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
  return "";
}

describe("project.db version 3 migration", () => {
  it("migrates a populated version 2 database in place and changes no row", () => {
    const root = tempRoot();
    buildVersion2(root);
    const before = snapshotRows(root);

    const db = ProjectDb.open(root);
    try {
      expect(db.projectLanguage()).toBeNull();
      expect(db.project()).toMatchObject({ id: "p-v2", activeSourceId: SOURCE_A });
      expect(db.latestTranscript(SOURCE_A)?.version).toBe(2);
      expect(db.view().revision).toBe(2);
    } finally {
      db.close();
    }

    expect(userVersion(root)).toBe(3);
    expect(PROJECT_DB_VERSION).toBe(3);
    expect(projectColumns(root)).toContain("language");
    expect(tableNames(root)).toEqual(
      expect.arrayContaining(["takes", "take_markers", "review_decisions"]),
    );
    expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM takes"))).toBe(0);
    expect(snapshotRows(root)).toBe(before);
  });

  it("does not migrate a second time", () => {
    const root = tempRoot();
    buildVersion2(root);

    ProjectDb.open(root).close();
    const migrated = snapshotRows(root);
    ProjectDb.open(root).close();

    expect(userVersion(root)).toBe(3);
    expect(snapshotRows(root)).toBe(migrated);
  });

  it("rolls back a failed migration and leaves a valid version 2 file", () => {
    const root = tempRoot();
    // A stray `takes` table makes the migration's CREATE TABLE fail after its ALTER.
    buildVersion2(root, (db) => {
      db.exec("CREATE TABLE takes (stray TEXT)");
    });
    const before = snapshotRows(root);

    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    expect(errorMessage(() => ProjectDb.open(root))).toBe(UNREADABLE_DATABASE_MESSAGE);

    expect(userVersion(root)).toBe(2);
    expect(projectColumns(root)).not.toContain("language");
    expect(tableNames(root)).not.toContain("take_markers");
    expect(tableNames(root)).not.toContain("review_decisions");
    expect(snapshotRows(root)).toBe(before);

    const raw = openRaw(root);
    try {
      raw.exec("DROP TABLE takes");
    } finally {
      raw.close();
    }
    const db = ProjectDb.open(root);
    try {
      expect(db.projectLanguage()).toBeNull();
    } finally {
      db.close();
    }
    expect(userVersion(root)).toBe(3);
    expect(snapshotRows(root)).toBe(before);
  });

  it("refuses versions 1 and 4 as before", () => {
    const root = tempRoot();
    buildVersion2(root);
    const before = snapshotRows(root);

    const raw = openRaw(root);
    try {
      raw.exec("PRAGMA user_version = 1");
    } finally {
      raw.close();
    }
    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    expect(errorMessage(() => ProjectDb.open(root))).toBe(UNSUPPORTED_VERSION_MESSAGE);
    expect(userVersion(root)).toBe(1);
    expect(projectColumns(root)).not.toContain("language");
    expect(snapshotRows(root)).toBe(before);

    const newer = openRaw(root);
    try {
      newer.exec("PRAGMA user_version = 4");
    } finally {
      newer.close();
    }
    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    expect(errorMessage(() => ProjectDb.open(root))).toBe(UNSUPPORTED_VERSION_MESSAGE);
    expect(userVersion(root)).toBe(4);
    expect(projectColumns(root)).not.toContain("language");
    expect(snapshotRows(root)).toBe(before);
  });

  it("leaves legacy take files on disk unchanged", () => {
    const root = tempRoot();
    buildVersion2(root);
    const takesFile = path.join(root, "takes.json");
    const legacyJson = `${JSON.stringify([{ id: "take-1", durationSeconds: 12 }], null, 2)}\n`;
    writeFileSync(takesFile, legacyJson);

    const mediaFile = path.join(root, "takes", "take-1.mp4");
    const mediaBytes = Buffer.from("legacy take media");
    mkdirSync(path.dirname(mediaFile), { recursive: true });
    writeFileSync(mediaFile, mediaBytes);

    const transcriptFile = path.join(root, "takes", "take-1.transcript.json");
    const legacyTranscript = `${JSON.stringify(
      { words: [{ text: "hello", start: 0.5, end: 1 }] },
      null,
      2,
    )}\n`;
    writeFileSync(transcriptFile, legacyTranscript);

    ProjectDb.open(root).close();

    expect(existsSync(takesFile)).toBe(true);
    expect(readFileSync(takesFile, "utf8")).toBe(legacyJson);
    expect(existsSync(mediaFile)).toBe(true);
    expect(readFileSync(mediaFile).equals(mediaBytes)).toBe(true);
    expect(existsSync(transcriptFile)).toBe(true);
    expect(readFileSync(transcriptFile, "utf8")).toBe(legacyTranscript);
    expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM takes"))).toBe(0);
  });
});
