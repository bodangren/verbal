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

/** The version 3 additions, as the version 3 build wrote them. Never change this text. */
const VERSION_3_EXTRA_SQL = `
ALTER TABLE project ADD COLUMN language TEXT
  CHECK (language IN ('th', 'en', 'auto'));

CREATE TABLE takes (
  id TEXT PRIMARY KEY,
  source_id TEXT REFERENCES sources(id),
  upload_path TEXT NOT NULL,
  normalized_path TEXT,
  script_json TEXT NOT NULL,
  script_revision TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('th', 'en', 'auto')),
  recorded_seconds REAL NOT NULL CHECK (recorded_seconds > 0),
  draft_step TEXT NOT NULL CHECK (draft_step IN
    ('uploaded', 'normalized', 'registered', 'transcribed', 'drafted', 'skipped')),
  draft_error TEXT,
  draft_transcript_version INTEGER,
  draft_first_revision INTEGER,
  draft_last_revision INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE take_markers (
  take_id TEXT NOT NULL REFERENCES takes(id),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('start', 'next', 'retry')),
  beat_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  recorded_seconds REAL NOT NULL CHECK (recorded_seconds >= 0),
  PRIMARY KEY (take_id, seq)
);

CREATE TABLE review_decisions (
  take_id TEXT NOT NULL REFERENCES takes(id),
  script_revision TEXT NOT NULL,
  beat_id TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('keep')),
  ranges_fingerprint TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (take_id, script_revision, beat_id)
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
      sources: db
        .prepare(
          "SELECT id, content_hash, path, mode, size_bytes, mtime_ms, duration_seconds, has_video, has_audio, created_at FROM sources ORDER BY id",
        )
        .all(),
      transcripts: db.prepare("SELECT * FROM transcripts ORDER BY id").all(),
      sequences: db.prepare("SELECT * FROM sequences ORDER BY id").all(),
      operations: db.prepare("SELECT * FROM operations ORDER BY seq").all(),
      freezes: db.prepare("SELECT * FROM freezes ORDER BY id").all(),
      // The version 3 columns only: version 4 adds draft_error_code.
      takes: tableRows(db, "takes").map((row) => {
        const record = { ...(row as Record<string, unknown>) };
        delete record.draft_error_code;
        return record;
      }),
      take_markers: tableRows(db, "take_markers"),
      review_decisions: tableRows(db, "review_decisions"),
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

/** Builds a populated version 3 database, then marks it version 3. */
function buildVersion3(root: string, beforeCommit?: (db: DatabaseSync) => void): void {
  buildVersion2(root, (db) => {
    db.exec(VERSION_3_EXTRA_SQL);
    db.prepare("UPDATE project SET language = 'en'").run();
    db.prepare(
      `INSERT INTO takes
         (id, source_id, upload_path, normalized_path, script_json, script_revision, language,
          recorded_seconds, draft_step, draft_error, draft_transcript_version,
          draft_first_revision, draft_last_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
    ).run(
      "take-v3",
      SOURCE_A,
      "takes/take-v3.0b9e6c1e-7f2a-4c3d-9e8f-1a2b3c4d5e6f.upload",
      "takes/take-v3.mp4",
      JSON.stringify([{ beatId: "b0", text: "Hello" }]),
      "a".repeat(64),
      "en",
      5,
      "registered",
      "Source registration failed, so retry the take.",
      "2026-11-29T08:00:00.000Z",
    );
    db.prepare(
      "INSERT INTO take_markers (take_id, seq, kind, beat_id, attempt, recorded_seconds) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("take-v3", 0, "start", "b0", 1, 0);
    beforeCommit?.(db);
  });
  const raw = new DatabaseSync(projectFile(root));
  try {
    raw.exec("PRAGMA user_version = 3");
  } finally {
    raw.close();
  }
}

function takeColumns(root: string): string[] {
  const db = openRaw(root);
  try {
    return db
      .prepare("PRAGMA table_info(takes)")
      .all()
      .map((row) => String(row["name"]));
  } finally {
    db.close();
  }
}

function sourceColumns(root: string): string[] {
  const db = openRaw(root);
  try {
    return db
      .prepare("PRAGMA table_info(sources)")
      .all()
      .map((row) => String(row["name"]));
  } finally {
    db.close();
  }
}

function speechRequestColumns(root: string): string[] {
  const db = openRaw(root);
  try {
    return db
      .prepare("PRAGMA table_info(speech_requests)")
      .all()
      .map((row) => String(row["name"]));
  } finally {
    db.close();
  }
}

function speechQuotePartColumns(root: string): string[] {
  const db = openRaw(root);
  try {
    return db
      .prepare("PRAGMA table_info(speech_quote_parts)")
      .all()
      .map((row) => String(row["name"]));
  } finally {
    db.close();
  }
}

/** Builds a populated version 4 database with the version 4 draft error column. */
function buildVersion4(root: string): void {
  buildVersion3(root);
  const raw = new DatabaseSync(projectFile(root));
  try {
    raw.exec("ALTER TABLE takes ADD COLUMN draft_error_code TEXT");
    raw
      .prepare(
        "INSERT INTO review_decisions (take_id, script_revision, beat_id, choice, ranges_fingerprint, decided_at) VALUES (?, ?, ?, 'keep', ?, ?)",
      )
      .run("take-v3", "a".repeat(64), "b0", "fp-v4", "2026-11-30T08:00:00.000Z");
    raw.exec("PRAGMA user_version = 4");
  } finally {
    raw.close();
  }
}

/** Every row of one table the file holds, or none when the table is absent yet. */
function tableRows(db: DatabaseSync, table: string): unknown[] {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (!exists) return [];
  return db.prepare(`SELECT * FROM ${table}`).all();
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

    expect(userVersion(root)).toBe(5);
    expect(PROJECT_DB_VERSION).toBe(5);
    expect(projectColumns(root)).toEqual(
      expect.arrayContaining(["language", "voice_id", "voice_consent_at"]),
    );
    expect(sourceColumns(root)).toEqual(expect.arrayContaining(["origin", "media_hash"]));
    expect(speechRequestColumns(root)).toEqual(
      expect.arrayContaining(["sent_at", "voice_fee_incurred", "failure_revision"]),
    );
    expect(speechQuotePartColumns(root)).toContain("failure_revision");
    expect(tableNames(root)).toEqual(
      expect.arrayContaining([
        "takes",
        "take_markers",
        "review_decisions",
        "editor_scripts",
        "speech_pricing",
        "speech_live_languages",
        "speech_live_texts",
        "speech_quotes",
        "speech_quote_parts",
        "speech_quote_beats",
        "speech_requests",
        "speech_assets",
        "hear_records",
        "preview_sources",
      ]),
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

    expect(userVersion(root)).toBe(5);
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
    expect(tableNames(root)).not.toContain("speech_quotes");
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
    expect(userVersion(root)).toBe(5);
    expect(snapshotRows(root)).toBe(before);
  });

  it("refuses versions 1 and 6 as before", () => {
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
      newer.exec("PRAGMA user_version = 6");
    } finally {
      newer.close();
    }
    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    expect(errorMessage(() => ProjectDb.open(root))).toBe(UNSUPPORTED_VERSION_MESSAGE);
    expect(userVersion(root)).toBe(6);
    expect(projectColumns(root)).not.toContain("language");
    expect(snapshotRows(root)).toBe(before);
  });

  it("migrates a populated version 3 database to 5 and changes no row", () => {
    const root = tempRoot();
    buildVersion3(root);
    const before = snapshotRows(root);

    const db = ProjectDb.open(root);
    try {
      expect(db.projectLanguage()).toBe("en");
      expect(db.take("take-v3")).toMatchObject({
        draftStep: "registered",
        draftError: "Source registration failed, so retry the take.",
        draftErrorCode: null,
      });
      expect(db.markers("take-v3")).toHaveLength(1);
      expect(db.take("take-v3")?.sourceId).toBe(SOURCE_A);
    } finally {
      db.close();
    }

    expect(userVersion(root)).toBe(5);
    expect(takeColumns(root)).toContain("draft_error_code");
    expect(projectColumns(root)).toEqual(
      expect.arrayContaining(["language", "voice_id", "voice_consent_at"]),
    );
    expect(sourceColumns(root)).toEqual(expect.arrayContaining(["origin", "media_hash"]));
    expect(snapshotRows(root)).toBe(before);
  });

  it("does not migrate a version 3 database a second time", () => {
    const root = tempRoot();
    buildVersion3(root);

    ProjectDb.open(root).close();
    const migrated = snapshotRows(root);
    ProjectDb.open(root).close();

    expect(userVersion(root)).toBe(5);
    expect(snapshotRows(root)).toBe(migrated);
  });

  it("rolls back a failed version 3 to 4 step", () => {
    const root = tempRoot();
    buildVersion3(root, (db) => {
      db.exec("ALTER TABLE takes ADD COLUMN draft_error_code TEXT");
    });
    const before = snapshotRows(root);

    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    expect(userVersion(root)).toBe(3);
    expect(snapshotRows(root)).toBe(before);

    const raw = openRaw(root);
    try {
      raw.exec("ALTER TABLE takes DROP COLUMN draft_error_code");
    } finally {
      raw.close();
    }
    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-v3")?.draftErrorCode).toBeNull();
    } finally {
      db.close();
    }
    expect(userVersion(root)).toBe(5);
    expect(snapshotRows(root)).toBe(before);
  });

  it("migrates a version 2 database through 3 and 4 to 5", () => {
    const root = tempRoot();
    buildVersion2(root);

    const db = ProjectDb.open(root);
    try {
      expect(db.projectLanguage()).toBeNull();
    } finally {
      db.close();
    }

    expect(userVersion(root)).toBe(5);
    expect(projectColumns(root)).toContain("language");
    expect(takeColumns(root)).toContain("draft_error_code");
    expect(sourceColumns(root)).toContain("origin");
  });

  it("migrates a populated version 4 database to 5 and preserves takes and decisions", () => {
    const root = tempRoot();
    buildVersion4(root);
    const before = snapshotRows(root);

    const db = ProjectDb.open(root);
    try {
      expect(db.voice()).toEqual({ voiceId: null, voiceConsentAt: null });
      expect(db.source(SOURCE_A)).toMatchObject({ origin: "recording", mediaHash: null });
      expect(db.editorScript()).toBeNull();
      expect(db.take("take-v3")?.draftErrorCode).toBeNull();
      expect(db.reviewDecisions("take-v3")).toEqual([
        {
          takeId: "take-v3",
          scriptRevision: "a".repeat(64),
          beatId: "b0",
          choice: "keep",
          rangesFingerprint: "fp-v4",
          decidedAt: "2026-11-30T08:00:00.000Z",
        },
      ]);
    } finally {
      db.close();
    }

    expect(userVersion(root)).toBe(5);
    expect(speechRequestColumns(root)).toEqual(
      expect.arrayContaining(["sent_at", "voice_fee_incurred", "failure_revision"]),
    );
    expect(speechQuotePartColumns(root)).toContain("failure_revision");
    expect(snapshotRows(root)).toBe(before);
  });

  it("rolls back a failed version 4 to 5 step", () => {
    const root = tempRoot();
    buildVersion4(root);
    const raw = openRaw(root);
    try {
      raw.exec("CREATE TABLE editor_scripts (stray TEXT)");
    } finally {
      raw.close();
    }
    const before = snapshotRows(root);

    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    expect(userVersion(root)).toBe(4);
    expect(projectColumns(root)).not.toContain("voice_id");
    expect(projectColumns(root)).not.toContain("voice_consent_at");
    expect(sourceColumns(root)).not.toContain("origin");
    expect(sourceColumns(root)).not.toContain("media_hash");
    expect(tableNames(root)).not.toContain("speech_quotes");
    expect(snapshotRows(root)).toBe(before);

    const cleanup = openRaw(root);
    try {
      cleanup.exec("DROP TABLE editor_scripts");
    } finally {
      cleanup.close();
    }
    const db = ProjectDb.open(root);
    try {
      expect(db.voice()).toEqual({ voiceId: null, voiceConsentAt: null });
    } finally {
      db.close();
    }
    expect(userVersion(root)).toBe(5);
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
