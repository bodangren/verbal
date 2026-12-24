import { createHash, randomUUID } from "node:crypto";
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
  historyEntries,
  normalizeWords,
  planJump,
  project,
  toTranscriptDocument,
  validateState,
  type HistoryEntry,
  type InspectorPresentation,
  type JumpRequest,
  type LogEntry,
  type EditOperation,
  type OperationRequest,
  type ProjectedWord,
  type RefusalCode,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
  type StoredPunchInOperation,
} from "@verbal/sequence";
import { ProjectError } from "./errors";
import { projectPaths } from "./project";
import type { TranscriptDocument } from "./transcript";

/** The project database file name inside a project folder. */
export const PROJECT_DB_FILE = "project.db";

/** The database schema version written by this build. */
export const PROJECT_DB_VERSION = 5;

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

/** Where a source came from: a recording or a synthetic preview. */
export type SourceOrigin = "recording" | "preview";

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
  origin: SourceOrigin;
  /** Plain sha256 for a preview source; null for a recording. */
  mediaHash: string | null;
  createdAt: string;
};

/** The fields a caller gives when it adds a source; the store makes the id and the time. */
export type NewSource = Omit<SourceRow, "id" | "createdAt" | "origin" | "mediaHash"> & {
  origin?: SourceOrigin;
  mediaHash?: string | null;
};

/** The voice facts stored on the one project row. */
export type ProjectVoice = {
  voiceId: string | null;
  voiceConsentAt: string | null;
};

import { VOICE_CONSENT_SENTENCE } from "./voice-consent";

/** The sentence a creator accepts before a voice is used. */
export { VOICE_CONSENT_SENTENCE };

/** One saved editor script snapshot. */
export type EditorScriptRow = {
  projectId: string;
  scriptText: string;
  snapshotJson: string;
  scriptRevision: string;
  speechSettingsJson: string;
  settingsHash: string;
  updatedAt: string;
};

export type SaveEditorScriptInput = Omit<EditorScriptRow, "projectId" | "updatedAt">;

/** The fields a caller gives when it registers a synthetic preview source. */
export type NewPreviewSource = {
  previewIdentity: string;
  mediaHash: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  durationSeconds: number;
};

/** One project's pointer to the immutable synthetic preview it last published. */
export type PreviewPointerRow = {
  projectId: string;
  sourceId: string;
  sequenceId: string;
  transcriptVersion: number;
  scriptRevision: string;
  settingsHash: string;
  orderedKeysHash: string;
  beatKeysHash: string;
  bytesHash: string;
  timingHash: string;
  previewIdentity: string;
  snapshotJson: string;
  createdAt: string;
};

/** The caller-supplied fields of a preview pointer. */
export type NewPreviewPointer = Omit<PreviewPointerRow, "projectId" | "createdAt">;

/** The one publication of a preview: source, transcript and pointer in one transaction. */
export type NewPreviewPublication = {
  pointer: NewPreviewPointer;
  mediaHash: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  durationSeconds: number;
  engine: string;
  language: string;
  words: SourceWord[];
  validate?: (db: DatabaseSync) => void;
};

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

/** The spoken language of a project or of a take (spec D4). */
export type ProjectLanguage = "th" | "en" | "auto";

/** The machine reason for a failed draft step (spec "Schema version 4"). */
export type DraftErrorCode =
  | "normalize"
  | "register"
  | "transcribe"
  | "engine"
  | "detection"
  | "markers"
  | "script"
  | "apply"
  | "unknown";

const DRAFT_ERROR_CODES: readonly DraftErrorCode[] = [
  "normalize",
  "register",
  "transcribe",
  "engine",
  "detection",
  "markers",
  "script",
  "apply",
  "unknown",
];

/** One step of the draft pipeline (spec "Data"). */
export type DraftStep =
  | "uploaded"
  | "normalized"
  | "registered"
  | "transcribed"
  | "drafted"
  | "skipped";

/** One take and its draft state. */
export type TakeRow = {
  id: string;
  sourceId: string | null;
  uploadPath: string;
  normalizedPath: string | null;
  scriptJson: string;
  scriptRevision: string;
  language: ProjectLanguage;
  recordedSeconds: number;
  draftStep: DraftStep;
  draftError: string | null;
  draftErrorCode: DraftErrorCode | null;
  draftTranscriptVersion: number | null;
  draftFirstRevision: number | null;
  draftLastRevision: number | null;
  createdAt: string;
};

/** The fields a caller gives when it adds a take. The store makes the revision and the time. */
export type NewTake = {
  id: string;
  uploadPath: string;
  scriptJson: string;
  language: ProjectLanguage;
  recordedSeconds: number;
};

/** One uploaded take with its markers, or with the reason they were refused. */
export type TakeUpload = {
  take: NewTake;
  markers?: readonly NewTakeMarker[];
  error?: string;
};

/** One take input with the values the store writes. */
type PreparedTake = {
  id: string;
  uploadPath: string;
  scriptJson: string;
  scriptRevision: string;
  language: ProjectLanguage;
  recordedSeconds: number;
  createdAt: string;
};

/** The kind of one take marker (spec D2). */
export type TakeMarkerKind = "start" | "next" | "retry";

/** One marker inside a recording. */
export type TakeMarkerRow = {
  takeId: string;
  seq: number;
  kind: TakeMarkerKind;
  beatId: string;
  attempt: number;
  recordedSeconds: number;
};

/** One marker a caller stores. */
export type NewTakeMarker = Omit<TakeMarkerRow, "takeId">;

/** The artifact of one completed draft step. */
export type StepCompletion =
  | { step: "normalized"; normalizedPath: string }
  | { step: "registered"; sourceId: string }
  | { step: "transcribed"; transcriptVersion: number }
  | { step: "drafted"; firstRevision: number; lastRevision: number }
  | { step: "skipped"; sourceId?: string };

/** One stored review decision. Swap and Cut live in the operations table (spec D9). */
export type ReviewDecisionRow = {
  takeId: string;
  scriptRevision: string;
  beatId: string;
  choice: "keep";
  rangesFingerprint: string;
  decidedAt: string;
};

/** One Keep decision a caller stores. */
export type NewKeepDecision = Omit<ReviewDecisionRow, "choice" | "decidedAt">;

/** One stored speech byte asset: a provider result or a matched punch-in clip. */
export type SpeechAssetRow = {
  assetId: string;
  provider: string;
  kind: string;
  path: string;
  mediaType: string;
  durationSeconds: number;
};

/** The Hear binding and server facts read on the active project connection. */
export type HearOperationRow = {
  heardId: string;
  projectId: string;
  sourceId: string;
  sequenceId: string;
  transcriptVersion: number;
  revision: number;
  targetsJson: string;
  cardJson: string | null;
  textHash: string;
  settingsHash: string;
  assetId: string;
  providerAssetId: string;
  durationSeconds: number;
  wordsJson: string;
  coverSourceSeconds: number;
  expiresAt: string;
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
  history: HistoryEntry[];
};

/** The result of one operation request. */
export type ApplyOutcome =
  | { status: 200; view: SequenceView; replayed?: true }
  | { status: 409; code: "stale-revision"; revision: number }
  | {
      status: 409;
      code:
        | "heard-not-ready"
        | "heard-expired"
        | "heard-mismatch"
        | "stale-transcript"
        | "asset-missing"
        | "card-changed";
      message: string;
      /** The latest version that the write read, for `stale-transcript`. */
      transcriptVersion?: number;
    }
  | {
      status: 422;
      code: "invalid-operation" | "nothing-to-undo" | "nothing-to-redo" | "no-source" | "limit-duration";
      message: string;
      /** The active sequence that the write read, when the request named another. */
      sequenceId?: string;
    };

/**
 * A card decision check that runs inside the operation's transaction. A
 * string refuses 422 `invalid-operation`; a typed refusal answers 409.
 */
export type CardOperationCheck = (
  db: ProjectDb,
) => string | {
  code:
    | "card-changed"
    | "heard-not-ready"
    | "heard-expired"
    | "heard-mismatch"
    | "stale-transcript"
    | "asset-missing"
    | "limit-duration";
  message: string;
} | null;

/** The result of a card Keep decision, checked and stored in one transaction. */
export type CardKeepOutcome =
  | { status: 200; decision: ReviewDecisionRow }
  | { status: 409; revision: number }
  | { status: 422; code: string; message: string };

/** Returns the fingerprint to store, or the refusal sentence. */
export type CardKeepCheck = (db: ProjectDb) =>
  | { ok: true; rangesFingerprint: string }
  | { ok: false; code: string; message: string };

export type DraftOperationBuilder = (
  state: SequenceState,
) => { opId: string; op: EditOperation; label: string } | null;

export type DraftApplyInput = {
  takeId: string;
  sequenceId: string;
  expectedRevision: number;
  transcriptVersion: number;
  steps: DraftOperationBuilder[];
};

export type DraftApplyOutcome =
  | { status: 200; firstRevision: number; lastRevision: number; replayed?: true }
  | { status: 409; code: "stale-revision"; revision: number }
  | { status: 422; code: "draft-refused"; message: string };

/** A freeze record for an export. */
export type FreezeRow = {
  revision: number;
  fingerprint: string;
  cutlist: unknown;
  createdAt: string;
};

/** A database row, before mapping to the exported types. */
type Row = Record<string, unknown>;

const SPEECH_SCHEMA_SQL = `
CREATE TABLE editor_scripts (
  project_id TEXT PRIMARY KEY,
  script_text TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  script_revision TEXT NOT NULL,
  speech_settings_json TEXT NOT NULL,
  settings_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE speech_pricing (
  model TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  currency TEXT NOT NULL CHECK (currency = 'USD'),
  usd_per_character REAL NOT NULL CHECK (usd_per_character > 0),
  first_use_fee_usd REAL NOT NULL CHECK (first_use_fee_usd >= 0),
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE speech_live_languages (
  language TEXT PRIMARY KEY CHECK (language IN ('th', 'en')),
  model TEXT NOT NULL,
  probe_id TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE speech_live_texts (
  text_hash TEXT PRIMARY KEY,
  language TEXT NOT NULL CHECK (language = 'th'),
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE speech_quotes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('punch-in', 'preview')),
  kind TEXT NOT NULL CHECK (kind IN ('single', 'batch')),
  voice_id TEXT NOT NULL,
  model TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('th', 'en')),
  context_json TEXT NOT NULL,
  context_hash TEXT NOT NULL,
  script_revision TEXT,
  settings_hash TEXT,
  characters INTEGER NOT NULL CHECK (characters > 0),
  part_count INTEGER NOT NULL CHECK (part_count >= 1),
  beat_count INTEGER NOT NULL CHECK (beat_count >= 0),
  ordered_keys_hash TEXT NOT NULL,
  quote_hash TEXT NOT NULL,
  pricing_revision INTEGER NOT NULL,
  voice_consent_at TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  confirmed_price_cents INTEGER CHECK (confirmed_price_cents >= 0),
  currency TEXT NOT NULL CHECK (currency = 'USD'),
  breakdown_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  confirmation_id TEXT UNIQUE,
  job_id TEXT
);

CREATE TABLE speech_quote_parts (
  quote_id TEXT NOT NULL REFERENCES speech_quotes(id),
  request_key TEXT NOT NULL,
  first_ordinal INTEGER NOT NULL CHECK (first_ordinal >= 0),
  text TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  characters INTEGER NOT NULL CHECK (characters > 0),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  confirmed_price_cents INTEGER CHECK (confirmed_price_cents >= 0),
  cached INTEGER NOT NULL CHECK (cached IN (0, 1)),
  asset_id TEXT,
  duration_seconds REAL,
  failure_revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (quote_id, request_key)
);

CREATE TABLE speech_quote_beats (
  quote_id TEXT NOT NULL REFERENCES speech_quotes(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  beat_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  PRIMARY KEY (quote_id, ordinal)
);

CREATE TABLE speech_requests (
  request_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('minimax', 'fake')),
  project_id TEXT NOT NULL,
  voice_id TEXT NOT NULL,
  model TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('th', 'en')),
  text TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  characters INTEGER NOT NULL CHECK (characters > 0),
  pricing_revision INTEGER,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'running', 'ready', 'failed')),
  charge_state TEXT NOT NULL CHECK (charge_state IN ('none', 'unknown', 'charged')),
  asset_id TEXT,
  duration_seconds REAL,
  words_json TEXT,
  usage_characters INTEGER,
  voice_fee_incurred INTEGER NOT NULL DEFAULT 0 CHECK (voice_fee_incurred IN (0, 1)),
  trace_id TEXT,
  cost_usd REAL,
  error_code TEXT,
  error_message TEXT,
  job_id TEXT,
  sent_at TEXT,
  failure_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE speech_assets (
  asset_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('minimax', 'fake')),
  kind TEXT NOT NULL CHECK (kind IN ('provider', 'matched')),
  path TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  duration_seconds REAL NOT NULL CHECK (duration_seconds > 0),
  sample_rate INTEGER NOT NULL CHECK (sample_rate > 0),
  channels INTEGER NOT NULL CHECK (channels IN (1, 2)),
  created_at TEXT NOT NULL
);

CREATE TABLE hear_records (
  heard_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  sequence_id TEXT NOT NULL,
  transcript_version INTEGER NOT NULL CHECK (transcript_version >= 1),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  targets_json TEXT NOT NULL,
  card_json TEXT,
  text_hash TEXT NOT NULL,
  settings_hash TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  provider_asset_id TEXT NOT NULL,
  duration_seconds REAL NOT NULL CHECK (duration_seconds > 0),
  words_json TEXT NOT NULL,
  cover_source_seconds REAL NOT NULL CHECK (cover_source_seconds >= 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE preview_sources (
  project_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  sequence_id TEXT NOT NULL REFERENCES sequences(id),
  transcript_version INTEGER NOT NULL CHECK (transcript_version >= 1),
  script_revision TEXT NOT NULL,
  settings_hash TEXT NOT NULL,
  ordered_keys_hash TEXT NOT NULL,
  beat_keys_hash TEXT NOT NULL,
  bytes_hash TEXT NOT NULL,
  timing_hash TEXT NOT NULL,
  preview_identity TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX speech_requests_status ON speech_requests(status);
`;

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
  origin TEXT NOT NULL DEFAULT 'recording' CHECK (origin IN ('recording', 'preview')),
  media_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active_source_id TEXT REFERENCES sources(id),
  single_row INTEGER NOT NULL DEFAULT 1 CHECK (single_row = 1) UNIQUE,
  language TEXT CHECK (language IN ('th', 'en', 'auto')),
  voice_id TEXT,
  voice_consent_at TEXT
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
  draft_error_code TEXT,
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

${SPEECH_SCHEMA_SQL}
`;

/** The version 2 to 3 migration. One transaction, version last (spec "Data"). */
const MIGRATION_V2_TO_V3_SQL = `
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

/** The version 3 to 4 migration: the draft error code. One transaction (spec "Schema version 4"). */
const MIGRATION_V3_TO_V4_SQL = `
ALTER TABLE takes ADD COLUMN draft_error_code TEXT;
`;

/** The version 4 to 5 migration: voice, source origin, and the speech schema. */
const MIGRATION_V4_TO_V5_SQL = `
ALTER TABLE project ADD COLUMN voice_id TEXT;
ALTER TABLE project ADD COLUMN voice_consent_at TEXT;

ALTER TABLE sources ADD COLUMN origin TEXT NOT NULL DEFAULT 'recording'
  CHECK (origin IN ('recording', 'preview'));
ALTER TABLE sources ADD COLUMN media_hash TEXT;

${SPEECH_SCHEMA_SQL}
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

/** Reads one numeric column that may be NULL. */
function readNullableNumber(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new Error(`column ${column} is not a number`);
}

const PROJECT_LANGUAGES: readonly ProjectLanguage[] = ["th", "en", "auto"];

const DRAFT_STEPS: readonly DraftStep[] = [
  "uploaded",
  "normalized",
  "registered",
  "transcribed",
  "drafted",
  "skipped",
];

/** The one step that may come before a step (spec "Step commits"). */
const STEP_BEFORE: Readonly<
  Record<Exclude<DraftStep, "uploaded" | "drafted">, DraftStep>
> = {
  normalized: "uploaded",
  registered: "normalized",
  transcribed: "registered",
  skipped: "registered",
};

/** True for a stored or caller language. */
function isProjectLanguage(value: unknown): value is ProjectLanguage {
  return typeof value === "string" && (PROJECT_LANGUAGES as readonly string[]).includes(value);
}

/** True for a stored draft step. */
function isDraftStep(value: string): value is DraftStep {
  return (DRAFT_STEPS as readonly string[]).includes(value);
}

/** Reads the stored draft error code, or null. */
function readDraftErrorCode(row: Row): DraftErrorCode | null {
  const value = readNullableText(row, "draft_error_code");
  if (value === null) return null;
  if ((DRAFT_ERROR_CODES as readonly string[]).includes(value)) {
    return value as DraftErrorCode;
  }
  throw new Error(`column draft_error_code holds an unknown value: ${value}`);
}

/** Reads the language column of the project row. */
function readProjectLanguage(row: Row): ProjectLanguage | null {
  const value = readNullableText(row, "language");
  if (value === null) return null;
  if (isProjectLanguage(value)) return value;
  throw new Error(`column language holds an unknown value: ${value}`);
}

/** Trims one caller string and refuses an empty one. */
function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProjectError("invalid-document", `${field} must be a non-empty string`);
  }
  return value.trim();
}

/** Reads one caller number and refuses a non-finite one. */
function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ProjectError("invalid-document", `${field} must be a number`);
  }
  return value;
}

/** Reads one lowercase sha256 and refuses any other shape. */
function requireHash(value: unknown, field: string): string {
  const text = requireText(value, field);
  if (!/^[0-9a-f]{64}$/.test(text)) {
    throw new ProjectError("invalid-document", `${field} must be a lowercase sha256`);
  }
  return text;
}

/** Reads one caller integer and refuses a non-integer. */
function requireInteger(value: unknown, field: string): number {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number)) {
    throw new ProjectError("invalid-document", `${field} must be an integer`);
  }
  return number;
}

/** Checks the script snapshot: an array of unique beats, empty only when allowed. */
function validateScriptSnapshot(raw: string, options: { allowEmpty?: boolean } = {}): void {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ProjectError("invalid-document", "scriptJson is not valid JSON");
  }
  if (!Array.isArray(value) || (value.length === 0 && options.allowEmpty !== true)) {
    throw new ProjectError("invalid-document", "scriptJson must be a non-empty array");
  }
  const beatIds = new Set<string>();
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new ProjectError("invalid-document", "each script beat must be an object");
    }
    const { beatId, text } = item as Record<string, unknown>;
    if (typeof beatId !== "string" || beatId.trim() === "") {
      throw new ProjectError("invalid-document", "each script beat needs a beatId");
    }
    if (typeof text !== "string") {
      throw new ProjectError("invalid-document", `script beat ${beatId} needs a text`);
    }
    if (beatIds.has(beatId)) {
      throw new ProjectError("invalid-document", `script beat ${beatId} is repeated`);
    }
    beatIds.add(beatId);
  }
}

/** Validates the artifact of one step and returns the same step with trimmed text. */
function readStepCompletion(completion: StepCompletion): StepCompletion {
  switch (completion.step) {
    case "normalized":
      return {
        step: "normalized",
        normalizedPath: requireText(completion.normalizedPath, "normalizedPath"),
      };
    case "registered":
      return { step: "registered", sourceId: requireText(completion.sourceId, "sourceId") };
    case "transcribed": {
      const transcriptVersion = requireInteger(completion.transcriptVersion, "transcriptVersion");
      if (transcriptVersion < 1) {
        throw new ProjectError("invalid-document", "transcriptVersion must be at least 1");
      }
      return { step: "transcribed", transcriptVersion };
    }
    case "drafted": {
      const firstRevision = requireInteger(completion.firstRevision, "firstRevision");
      const lastRevision = requireInteger(completion.lastRevision, "lastRevision");
      if (firstRevision < 0 || lastRevision < firstRevision) {
        throw new ProjectError("invalid-document", "draft revisions must not decrease");
      }
      return { step: "drafted", firstRevision, lastRevision };
    }
    case "skipped":
      return completion.sourceId === undefined
        ? { step: "skipped" }
        : { step: "skipped", sourceId: requireText(completion.sourceId, "sourceId") };
  }
}

/** Validates one caller marker against its position in the list. */
function readMarker(takeId: string, index: number, marker: NewTakeMarker): TakeMarkerRow {
  if (requireInteger(marker.seq, "marker seq") !== index) {
    throw new ProjectError("invalid-document", "marker seq must count from zero");
  }
  if (marker.kind !== "start" && marker.kind !== "next" && marker.kind !== "retry") {
    throw new ProjectError("invalid-document", "marker kind must be start, next or retry");
  }
  const beatId = requireText(marker.beatId, "beatId");
  const attempt = requireInteger(marker.attempt, "attempt");
  if (attempt < 1) {
    throw new ProjectError("invalid-document", "marker attempt must be at least 1");
  }
  const recordedSeconds = requireNumber(marker.recordedSeconds, "recordedSeconds");
  if (recordedSeconds < 0) {
    throw new ProjectError("invalid-document", "marker time must not be negative");
  }
  return { takeId, seq: index, kind: marker.kind, beatId, attempt, recordedSeconds };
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
  const origin = readText(row, "origin");
  if (origin !== "recording" && origin !== "preview") {
    throw new Error(`column origin holds an unknown value: ${origin}`);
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
    origin,
    mediaHash: readNullableText(row, "media_hash"),
    createdAt: readText(row, "created_at"),
  };
}

function mapEditorScriptRow(row: Row): EditorScriptRow {
  return {
    projectId: readText(row, "project_id"),
    scriptText: readText(row, "script_text"),
    snapshotJson: readText(row, "snapshot_json"),
    scriptRevision: readText(row, "script_revision"),
    speechSettingsJson: readText(row, "speech_settings_json"),
    settingsHash: readText(row, "settings_hash"),
    updatedAt: readText(row, "updated_at"),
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

function mapPreviewPointerRow(row: Row): PreviewPointerRow {
  return {
    projectId: readText(row, "project_id"),
    sourceId: readText(row, "source_id"),
    sequenceId: readText(row, "sequence_id"),
    transcriptVersion: readNumber(row, "transcript_version"),
    scriptRevision: readText(row, "script_revision"),
    settingsHash: readText(row, "settings_hash"),
    orderedKeysHash: readText(row, "ordered_keys_hash"),
    beatKeysHash: readText(row, "beat_keys_hash"),
    bytesHash: readText(row, "bytes_hash"),
    timingHash: readText(row, "timing_hash"),
    previewIdentity: readText(row, "preview_identity"),
    snapshotJson: readText(row, "snapshot_json"),
    createdAt: readText(row, "created_at"),
  };
}

function mapTakeRow(row: Row): TakeRow {
  const language = readNullableText(row, "language");
  if (language === null || !isProjectLanguage(language)) {
    throw new Error(`column language holds an unknown value: ${String(language)}`);
  }
  const draftStep = readText(row, "draft_step");
  if (!isDraftStep(draftStep)) {
    throw new Error(`column draft_step holds an unknown value: ${draftStep}`);
  }
  return {
    id: readText(row, "id"),
    sourceId: readNullableText(row, "source_id"),
    uploadPath: readText(row, "upload_path"),
    normalizedPath: readNullableText(row, "normalized_path"),
    scriptJson: readText(row, "script_json"),
    scriptRevision: readText(row, "script_revision"),
    language,
    recordedSeconds: readNumber(row, "recorded_seconds"),
    draftStep,
    draftError: readNullableText(row, "draft_error"),
    draftErrorCode: readDraftErrorCode(row),
    draftTranscriptVersion: readNullableNumber(row, "draft_transcript_version"),
    draftFirstRevision: readNullableNumber(row, "draft_first_revision"),
    draftLastRevision: readNullableNumber(row, "draft_last_revision"),
    createdAt: readText(row, "created_at"),
  };
}

function mapMarkerRow(row: Row): TakeMarkerRow {
  const kind = readText(row, "kind");
  if (kind !== "start" && kind !== "next" && kind !== "retry") {
    throw new Error(`column kind holds an unknown value: ${kind}`);
  }
  return {
    takeId: readText(row, "take_id"),
    seq: readNumber(row, "seq"),
    kind,
    beatId: readText(row, "beat_id"),
    attempt: readNumber(row, "attempt"),
    recordedSeconds: readNumber(row, "recorded_seconds"),
  };
}

function mapDecisionRow(row: Row): ReviewDecisionRow {
  const choice = readText(row, "choice");
  if (choice !== "keep") {
    throw new Error(`column choice holds an unknown value: ${choice}`);
  }
  return {
    takeId: readText(row, "take_id"),
    scriptRevision: readText(row, "script_revision"),
    beatId: readText(row, "beat_id"),
    choice,
    rangesFingerprint: readText(row, "ranges_fingerprint"),
    decidedAt: readText(row, "decided_at"),
  };
}

/** The script revision of one canonical snapshot. */
export function hashScriptSnapshot(snapshotJson: string): string {
  return createHash("sha256").update(snapshotJson).digest("hex");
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
    history: [],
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

/** Migrates a version 3 database in place, in one transaction. Rolls back on any error. */
function migrateV3ToV4(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(MIGRATION_V3_TO_V4_SQL);
    db.exec("PRAGMA user_version = 4");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Migrates a version 4 database in place, in one transaction. Rolls back on any error. */
function migrateV4ToV5(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(MIGRATION_V4_TO_V5_SQL);
    db.exec("PRAGMA user_version = 5");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Migrates a version 2 database in place, in one transaction. Rolls back on any error. */
function migrateV2ToV3(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(MIGRATION_V2_TO_V3_SQL);
    // This step always ends at version 3, even after a later version bump.
    db.exec("PRAGMA user_version = 3");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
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
          "INSERT INTO project (id, name, created_at, active_source_id, language) VALUES (?, ?, ?, NULL, 'auto')",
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
      if (version === 2) {
        migrateV2ToV3(db);
        migrateV3ToV4(db);
        migrateV4ToV5(db);
      } else if (version === 3) {
        migrateV3ToV4(db);
        migrateV4ToV5(db);
      } else if (version === 4) {
        migrateV4ToV5(db);
      } else if (version !== PROJECT_DB_VERSION) {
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

  /** Reads the stored spoken language. Null for a migrated project (spec D4). */
  projectLanguage(): ProjectLanguage | null {
    const row = this.statement("SELECT language FROM project").get();
    if (!row) {
      throw new ProjectError("not-found", "the project row is missing");
    }
    return readProjectLanguage(row);
  }

  /** Stores the spoken language of the project. */
  setProjectLanguage(language: ProjectLanguage): ProjectLanguage {
    if (!isProjectLanguage(language)) {
      throw new ProjectError("invalid-document", "language must be th, en or auto");
    }
    this.statement("UPDATE project SET language = ?").run(language);
    return language;
  }

  /** Reads the stored voice and the own-voice consent time. */
  voice(): ProjectVoice {
    const row = this.statement("SELECT voice_id, voice_consent_at FROM project").get();
    if (!row) {
      throw new ProjectError("not-found", "the project row is missing");
    }
    return {
      voiceId: readNullableText(row, "voice_id"),
      voiceConsentAt: readNullableText(row, "voice_consent_at"),
    };
  }

  /**
   * Stores the project voice. A changed voice clears the consent time; the same
   * voice keeps it. Passing null removes the voice and its consent.
   */
  setVoiceId(voiceId: string | null): ProjectVoice {
    const normalized = voiceId === null ? null : requireText(voiceId, "voiceId");
    const current = this.voice();
    if (current.voiceId === normalized) {
      return current;
    }
    this.statement("UPDATE project SET voice_id = ?, voice_consent_at = NULL").run(normalized);
    return this.voice();
  }

  /** Records the own-voice consent time for the stored voice. */
  recordVoiceConsent(sentence: string, now: () => Date = () => new Date()): ProjectVoice {
    if (sentence !== VOICE_CONSENT_SENTENCE) {
      throw new ProjectError(
        "invalid-document",
        "accept the own-voice sentence before saving the voice",
      );
    }
    const current = this.voice();
    if (current.voiceId === null) {
      throw new ProjectError("invalid-document", "set the project voice before consent");
    }
    const consentedAt = now().toISOString();
    this.statement("UPDATE project SET voice_consent_at = ?").run(consentedAt);
    return { voiceId: current.voiceId, voiceConsentAt: consentedAt };
  }

  /** Reads the saved editor script row, or null when it was never saved. */
  editorScript(): EditorScriptRow | null {
    const row = this.statement("SELECT * FROM editor_scripts WHERE project_id = ?").get(
      this.project().id,
    );
    return row ? mapEditorScriptRow(row) : null;
  }

  /** Saves or replaces the editor script snapshot in one row. */
  saveEditorScript(
    input: SaveEditorScriptInput,
    now: () => Date = () => new Date(),
  ): EditorScriptRow {
    const projectId = this.project().id;
    if (typeof input.scriptText !== "string") {
      throw new ProjectError("invalid-document", "scriptText must be a string");
    }
    const scriptText = input.scriptText;
    const snapshotJson = requireText(input.snapshotJson, "snapshotJson");
    validateScriptSnapshot(snapshotJson, { allowEmpty: true });
    const scriptRevision = requireHash(input.scriptRevision, "scriptRevision");
    if (hashScriptSnapshot(snapshotJson) !== scriptRevision) {
      throw new ProjectError("invalid-document", "scriptRevision does not match snapshotJson");
    }
    const speechSettingsJson = requireText(input.speechSettingsJson, "speechSettingsJson");
    try {
      JSON.parse(speechSettingsJson);
    } catch {
      throw new ProjectError("invalid-document", "speechSettingsJson is not valid JSON");
    }
    const settingsHash = requireHash(input.settingsHash, "settingsHash");
    const updatedAt = now().toISOString();

    this.statement(
      `INSERT INTO editor_scripts
         (project_id, script_text, snapshot_json, script_revision, speech_settings_json,
          settings_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET
         script_text = excluded.script_text,
         snapshot_json = excluded.snapshot_json,
         script_revision = excluded.script_revision,
         speech_settings_json = excluded.speech_settings_json,
         settings_hash = excluded.settings_hash,
         updated_at = excluded.updated_at`,
    ).run(
      projectId,
      scriptText,
      snapshotJson,
      scriptRevision,
      speechSettingsJson,
      settingsHash,
      updatedAt,
    );

    return {
      projectId,
      scriptText,
      snapshotJson,
      scriptRevision,
      speechSettingsJson,
      settingsHash,
      updatedAt,
    };
  }

  /**
   * Adds a source and its sequence, or reuses the source with the same content hash.
   * Either way the new source becomes active. One transaction.
   */
  addSource(
    input: NewSource,
    now: () => Date = () => new Date(),
    options: { activate?: boolean } = {},
  ): { source: SourceRow; sequenceId: string; reused: boolean } {
    const contentHash = input.contentHash.trim();
    if (contentHash === "") {
      throw new ProjectError("invalid-document", "contentHash must not be empty");
    }
    const origin = input.origin ?? "recording";
    if (origin !== "recording" && origin !== "preview") {
      throw new ProjectError("invalid-document", "origin must be recording or preview");
    }
    const mediaHash = input.mediaHash ?? null;
    if (mediaHash !== null && mediaHash.trim() === "") {
      throw new ProjectError("invalid-document", "mediaHash must not be empty");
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
        if (options.activate !== false) {
          this.setActiveSource(source.id);
        }
        this.db.exec("COMMIT");
        return { source, sequenceId: sequence.id, reused: true };
      }

      const suffix = contentHash.slice(0, 12);
      const id = `src_${suffix}`;
      const sequenceId = `seq_${suffix}`;
      const createdAt = now().toISOString();

      this.insertSourceRow({
        id,
        contentHash,
        path: input.path,
        mode: input.mode,
        sizeBytes: input.sizeBytes,
        mtimeMs: input.mtimeMs,
        durationSeconds: input.durationSeconds,
        hasVideo: input.hasVideo,
        hasAudio: input.hasAudio,
        origin,
        mediaHash,
        createdAt,
      });
      this.insertSequenceRow(sequenceId, id, input.durationSeconds, createdAt);
      if (options.activate !== false) {
        this.setActiveSource(id);
      }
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
          origin,
          mediaHash,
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

  /**
   * Registers one synthetic preview source. It never becomes the active source.
   * The content hash uses the preview identity; the media hash names the bytes.
   */
  addPreviewSource(
    input: NewPreviewSource,
    now: () => Date = () => new Date(),
  ): { source: SourceRow; sequenceId: string; reused: boolean } {
    const previewIdentity = requireHash(input.previewIdentity, "previewIdentity");
    const mediaHash = requireHash(input.mediaHash, "mediaHash");
    const sourcePath = requireText(input.path, "path");
    const sizeBytes = requireNumber(input.sizeBytes, "sizeBytes");
    const mtimeMs = requireNumber(input.mtimeMs, "mtimeMs");
    const durationSeconds = requireNumber(input.durationSeconds, "durationSeconds");
    if (sizeBytes < 0 || mtimeMs < 0) {
      throw new ProjectError(
        "invalid-document",
        "preview source size and time must not be negative",
      );
    }
    if (durationSeconds <= 0) {
      throw new ProjectError("invalid-document", "preview source needs a positive duration");
    }

    const contentHash = `preview:${previewIdentity}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.statement("SELECT * FROM sources WHERE content_hash = ?").get(
        contentHash,
      );
      if (existing) {
        const source = mapSourceRow(existing);
        if (source.origin !== "preview") {
          throw new ProjectError("invalid-document", "the content hash belongs to a recording");
        }
        const sequence = this.sequenceForSource(source.id);
        if (!sequence) {
          throw new Error(`source ${source.id} has no sequence`);
        }
        this.db.exec("COMMIT");
        return { source, sequenceId: sequence.id, reused: true };
      }

      const suffix = previewIdentity.slice(0, 12);
      const id = `src_${suffix}`;
      const sequenceId = `seq_${suffix}`;
      const createdAt = now().toISOString();

      this.insertSourceRow({
        id,
        contentHash,
        path: sourcePath,
        mode: "copy",
        sizeBytes,
        mtimeMs,
        durationSeconds,
        hasVideo: false,
        hasAudio: true,
        origin: "preview",
        mediaHash,
        createdAt,
      });
      this.insertSequenceRow(sequenceId, id, durationSeconds, createdAt);
      this.db.exec("COMMIT");

      return {
        source: {
          id,
          contentHash,
          path: sourcePath,
          mode: "copy",
          sizeBytes,
          mtimeMs,
          durationSeconds,
          hasVideo: false,
          hasAudio: true,
          origin: "preview",
          mediaHash,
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

  /** Reads the project's preview pointer, or null when no preview was published. */
  previewPointer(): PreviewPointerRow | null {
    const row = this.statement("SELECT * FROM preview_sources WHERE project_id = ?").get(
      this.project().id,
    );
    return row ? mapPreviewPointerRow(row) : null;
  }

  /**
   * Replaces the project's one preview pointer.
   *
   * V3-2 owns the real publication; this writer lets readers be tested with a
   * published pointer. It never activates the preview source.
   */
  setPreviewPointer(
    input: NewPreviewPointer,
    now: () => Date = () => new Date(),
  ): PreviewPointerRow {
    const sourceId = requireText(input.sourceId, "sourceId");
    const sequenceId = requireText(input.sequenceId, "sequenceId");
    const transcriptVersion = requireInteger(input.transcriptVersion, "transcriptVersion");
    if (transcriptVersion < 1) {
      throw new ProjectError("invalid-document", "transcriptVersion must be at least 1");
    }
    const fields = {
      sourceId,
      sequenceId,
      transcriptVersion,
      scriptRevision: requireText(input.scriptRevision, "scriptRevision"),
      settingsHash: requireText(input.settingsHash, "settingsHash"),
      orderedKeysHash: requireText(input.orderedKeysHash, "orderedKeysHash"),
      beatKeysHash: requireText(input.beatKeysHash, "beatKeysHash"),
      bytesHash: requireText(input.bytesHash, "bytesHash"),
      timingHash: requireText(input.timingHash, "timingHash"),
      previewIdentity: requireText(input.previewIdentity, "previewIdentity"),
      snapshotJson: requireText(input.snapshotJson, "snapshotJson"),
    };
    JSON.parse(fields.snapshotJson);
    const projectId = this.project().id;
    const createdAt = now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statement("DELETE FROM preview_sources WHERE project_id = ?").run(projectId);
      this.statement(
        `INSERT INTO preview_sources
          (project_id, source_id, sequence_id, transcript_version, script_revision,
           settings_hash, ordered_keys_hash, beat_keys_hash, bytes_hash, timing_hash,
           preview_identity, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        fields.sourceId,
        fields.sequenceId,
        fields.transcriptVersion,
        fields.scriptRevision,
        fields.settingsHash,
        fields.orderedKeysHash,
        fields.beatKeysHash,
        fields.bytesHash,
        fields.timingHash,
        fields.previewIdentity,
        fields.snapshotJson,
        createdAt,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { projectId, ...fields, createdAt };
  }

  /**
   * Publishes one preview source, its first transcript and the pointer together.
   * The validation hook runs inside the transaction before any row is written.
   */
  publishPreview(
    input: NewPreviewPublication,
    now: () => Date = () => new Date(),
  ): { source: SourceRow; sequenceId: string; transcriptVersion: number; reused: boolean } {
    const identity = requireHash(input.pointer.previewIdentity, "previewIdentity");
    const mediaHash = requireHash(input.mediaHash, "mediaHash");
    const sourcePath = requireText(input.path, "path");
    const sizeBytes = requireNumber(input.sizeBytes, "sizeBytes");
    const mtimeMs = requireNumber(input.mtimeMs, "mtimeMs");
    const durationSeconds = requireNumber(input.durationSeconds, "durationSeconds");
    if (sizeBytes < 0 || mtimeMs < 0 || durationSeconds <= 0) {
      throw new ProjectError("invalid-document", "invalid preview publication");
    }
    const engine = requireText(input.engine, "engine");
    const language = requireText(input.language, "language");
    const projectId = this.project().id;
    const createdAt = now().toISOString();
    const contentHash = `preview:${identity}`;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      input.validate?.(this.db);

      let source: SourceRow;
      let sequenceId: string;
      let reused = false;
      const existing = this.statement("SELECT * FROM sources WHERE content_hash = ?").get(
        contentHash,
      );
      if (existing) {
        source = mapSourceRow(existing);
        if (source.origin !== "preview") {
          throw new ProjectError("invalid-document", "the content hash belongs to a recording");
        }
        const sequence = this.sequenceForSource(source.id);
        if (!sequence) throw new Error(`source ${source.id} has no sequence`);
        sequenceId = sequence.id;
        reused = true;
      } else {
        const suffix = identity.slice(0, 12);
        source = {
          id: `src_${suffix}`,
          contentHash,
          path: sourcePath,
          mode: "copy",
          sizeBytes,
          mtimeMs,
          durationSeconds,
          hasVideo: false,
          hasAudio: true,
          origin: "preview",
          mediaHash,
          createdAt,
        };
        sequenceId = `seq_${suffix}`;
        this.insertSourceRow({
          id: source.id,
          contentHash,
          path: sourcePath,
          mode: "copy",
          sizeBytes,
          mtimeMs,
          durationSeconds,
          hasVideo: false,
          hasAudio: true,
          origin: "preview",
          mediaHash,
          createdAt,
        });
        this.insertSequenceRow(sequenceId, source.id, durationSeconds, createdAt);
      }

      const words = normalizeWords(input.words);
      const wordsJson = JSON.stringify(words);
      const transcript = this.statement(
        `SELECT version FROM transcripts
         WHERE source_id = ? AND engine = ? AND language = ? AND words_json = ?
         ORDER BY version LIMIT 1`,
      ).get(source.id, engine, language, wordsJson) as { version: number } | undefined;
      let transcriptVersion = transcript === undefined ? 0 : Number(transcript.version);
      if (transcript === undefined) {
        const latest = this.statement(
          "SELECT MAX(version) AS version FROM transcripts WHERE source_id = ?",
        ).get(source.id);
        transcriptVersion = Number(latest?.["version"] ?? 0) + 1;
        this.statement(
          `INSERT INTO transcripts (id, source_id, version, engine, language, words_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `${source.id}:t${transcriptVersion}`,
          source.id,
          transcriptVersion,
          engine,
          language,
          wordsJson,
          createdAt,
        );
      }

      this.statement("DELETE FROM preview_sources WHERE project_id = ?").run(projectId);
      this.statement(
        `INSERT INTO preview_sources
          (project_id, source_id, sequence_id, transcript_version, script_revision,
           settings_hash, ordered_keys_hash, beat_keys_hash, bytes_hash, timing_hash,
           preview_identity, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        source.id,
        sequenceId,
        transcriptVersion,
        requireText(input.pointer.scriptRevision, "scriptRevision"),
        requireText(input.pointer.settingsHash, "settingsHash"),
        requireText(input.pointer.orderedKeysHash, "orderedKeysHash"),
        requireText(input.pointer.beatKeysHash, "beatKeysHash"),
        requireText(input.pointer.bytesHash, "bytesHash"),
        requireText(input.pointer.timingHash, "timingHash"),
        identity,
        requireText(input.pointer.snapshotJson, "snapshotJson"),
        createdAt,
      );
      this.db.exec("COMMIT");
      return { source, sequenceId, transcriptVersion, reused };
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

  /** Reads each source of the project, the active one and the others. */
  sources(): SourceRow[] {
    return this.statement("SELECT * FROM sources").all().map(mapSourceRow);
  }

  /** Reads the source with this content hash (the UNIQUE column), or null. */
  sourceByHash(contentHash: string): SourceRow | null {
    const row = this.statement("SELECT * FROM sources WHERE content_hash = ?").get(contentHash);
    return row ? mapSourceRow(row) : null;
  }

  /** Reads one speech byte asset by id, or null when no row names it. */
  speechAsset(assetId: string): SpeechAssetRow | null {
    const row = this.statement("SELECT * FROM speech_assets WHERE asset_id = ?").get(assetId);
    if (!row) return null;
    return {
      assetId: readText(row, "asset_id"),
      provider: readText(row, "provider"),
      kind: readText(row, "kind"),
      path: readText(row, "path"),
      mediaType: readText(row, "media_type"),
      durationSeconds: readNumber(row, "duration_seconds"),
    };
  }

  /** Reads a Hear binding through this project's active SQLite connection. */
  hearOperation(heardId: string): HearOperationRow | null {
    const row = this.statement("SELECT * FROM hear_records WHERE heard_id = ?").get(heardId) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) return null;
    return {
      heardId: String(row["heard_id"]),
      projectId: String(row["project_id"]),
      sourceId: String(row["source_id"]),
      sequenceId: String(row["sequence_id"]),
      transcriptVersion: Number(row["transcript_version"]),
      revision: Number(row["revision"]),
      targetsJson: String(row["targets_json"]),
      cardJson: row["card_json"] === null ? null : String(row["card_json"]),
      textHash: String(row["text_hash"]),
      settingsHash: String(row["settings_hash"]),
      assetId: String(row["asset_id"]),
      providerAssetId: String(row["provider_asset_id"]),
      durationSeconds: Number(row["duration_seconds"]),
      wordsJson: String(row["words_json"]),
      coverSourceSeconds: Number(row["cover_source_seconds"]),
      expiresAt: String(row["expires_at"]),
    };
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

  /** Reads one stored transcript version, or null. */
  transcriptVersion(sourceId: string, version: number): TranscriptVersionRow | null {
    const row = this.statement(
      "SELECT * FROM transcripts WHERE source_id = ? AND version = ?",
    ).get(sourceId, version);
    return row ? mapTranscriptRow(row) : null;
  }

  /** True when the log holds a row with this request id. */
  hasOperation(opId: string): boolean {
    return this.statement("SELECT 1 FROM operations WHERE op_id = ?").get(opId) !== undefined;
  }

  /** Reads the newest transcript version of a source, or null. */
  latestTranscript(sourceId: string): TranscriptVersionRow | null {
    const row = this.statement(
      "SELECT * FROM transcripts WHERE source_id = ? ORDER BY version DESC LIMIT 1",
    ).get(sourceId);
    return row ? mapTranscriptRow(row) : null;
  }

  /** Adds one take at the uploaded step and returns it. */
  addTake(input: NewTake, now: () => Date = () => new Date()): TakeRow {
    const take = this.prepareTake(input, now);
    if (this.take(take.id)) {
      throw new ProjectError("conflict", `take ${take.id} already exists`);
    }
    this.insertTakeRow(take, null);
    return this.takeOrFail(take.id);
  }

  /** Reads one take, or null. */
  take(id: string): TakeRow | null {
    const row = this.statement("SELECT * FROM takes WHERE id = ?").get(id);
    return row ? mapTakeRow(row) : null;
  }

  /**
   * Replaces the stored upload of an existing take and clears its draft state.
   * Markers and review decisions go with it. One transaction.
   */
  reuploadTake(input: NewTake, now: () => Date = () => new Date()): TakeRow {
    const take = this.prepareTake(input, now);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.take(take.id)) {
        throw new ProjectError("not-found", `no take ${take.id}`);
      }
      this.replaceTakeRow(take, null);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.takeOrFail(take.id);
  }

  /**
   * Stores one uploaded take with its markers, or with its refusal reason.
   * The take row and the marker rows commit in one transaction. An existing
   * take with the same id is replaced.
   */
  recordTakeUpload(input: TakeUpload, now: () => Date = () => new Date()): TakeRow {
    const take = this.prepareTake(input.take, now);
    if (input.markers !== undefined && input.error !== undefined) {
      throw new ProjectError("invalid-document", "a take upload holds markers or a reason, not both");
    }
    const error = input.error === undefined ? null : requireText(input.error, "error");
    const markers = input.markers;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.take(take.id) === null) {
        this.insertTakeRow(take, error);
      } else {
        this.replaceTakeRow(take, error);
      }
      if (markers !== undefined) {
        this.insertMarkerRows(take.id, markers);
      }
      this.db.exec("COMMIT");
    } catch (throwable) {
      this.db.exec("ROLLBACK");
      throw throwable;
    }
    return this.takeOrFail(take.id);
  }

  /** Validates one take input and returns the values the store writes. */
  private prepareTake(input: NewTake, now: () => Date): PreparedTake {
    const id = requireText(input.id, "take id");
    const uploadPath = requireText(input.uploadPath, "uploadPath");
    if (!isProjectLanguage(input.language)) {
      throw new ProjectError("invalid-document", "language must be th, en or auto");
    }
    const recordedSeconds = requireNumber(input.recordedSeconds, "recordedSeconds");
    if (recordedSeconds <= 0) {
      throw new ProjectError("invalid-document", "recordedSeconds must be greater than zero");
    }
    validateScriptSnapshot(input.scriptJson);
    return {
      id,
      uploadPath,
      scriptJson: input.scriptJson,
      scriptRevision: hashScriptSnapshot(input.scriptJson),
      language: input.language,
      recordedSeconds,
      createdAt: now().toISOString(),
    };
  }

  /** Inserts one take row at the uploaded step with an optional refusal reason. */
  private insertTakeRow(take: PreparedTake, error: string | null): void {
    this.statement(
      `INSERT INTO takes
         (id, source_id, upload_path, normalized_path, script_json, script_revision,
          language, recorded_seconds, draft_step, draft_error, draft_error_code,
          draft_transcript_version, draft_first_revision, draft_last_revision, created_at)
       VALUES (?, NULL, ?, NULL, ?, ?, ?, ?, 'uploaded', ?, ?, NULL, NULL, NULL, ?)`,
    ).run(
      take.id,
      take.uploadPath,
      take.scriptJson,
      take.scriptRevision,
      take.language,
      take.recordedSeconds,
      error,
      error === null ? null : "markers",
      take.createdAt,
    );
  }

  /** Replaces one take row and clears its markers, decisions and draft state. */
  private replaceTakeRow(take: PreparedTake, error: string | null): void {
    this.statement("DELETE FROM take_markers WHERE take_id = ?").run(take.id);
    this.statement("DELETE FROM review_decisions WHERE take_id = ?").run(take.id);
    this.statement(
      `UPDATE takes SET source_id = NULL, upload_path = ?, normalized_path = NULL,
         script_json = ?, script_revision = ?, language = ?, recorded_seconds = ?,
         draft_step = 'uploaded', draft_error = ?, draft_error_code = ?,
         draft_transcript_version = NULL, draft_first_revision = NULL,
         draft_last_revision = NULL, created_at = ?
       WHERE id = ?`,
    ).run(
      take.uploadPath,
      take.scriptJson,
      take.scriptRevision,
      take.language,
      take.recordedSeconds,
      error,
      error === null ? null : "markers",
      take.createdAt,
      take.id,
    );
  }

  /** Validates and inserts the marker rows of one take, in order. */
  private insertMarkerRows(takeId: string, markers: readonly NewTakeMarker[]): void {
    const rows = markers.map((marker, index) => readMarker(takeId, index, marker));
    for (let index = 1; index < rows.length; index += 1) {
      if (rows[index]!.recordedSeconds <= rows[index - 1]!.recordedSeconds) {
        throw new ProjectError("invalid-document", "marker times must increase");
      }
    }
    const insert = this.statement(
      `INSERT INTO take_markers (take_id, seq, kind, beat_id, attempt, recorded_seconds)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const row of rows) {
      insert.run(row.takeId, row.seq, row.kind, row.beatId, row.attempt, row.recordedSeconds);
    }
  }

  /** Reads every take, newest first. */
  listTakes(): TakeRow[] {
    return this.statement("SELECT * FROM takes ORDER BY created_at DESC, rowid DESC")
      .all()
      .map(mapTakeRow);
  }

  /**
   * Stores one transcript version and the take's `transcribed` step in one
   * transaction (spec "Step commits"). A failure leaves neither behind.
   */
  recordTranscription(
    takeId: string,
    input: { engine: string; language: string; words: SourceWord[] },
    now: () => Date = () => new Date(),
  ): TranscriptVersionRow {
    const id = requireText(takeId, "takeId");
    const words = normalizeWords(input.words);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const take = this.take(id);
      if (!take) {
        throw new ProjectError("not-found", `no take ${id}`);
      }
      if (take.draftStep !== "registered") {
        throw new ProjectError("conflict", "the transcribed step needs the registered step");
      }
      if (take.sourceId === null || !this.source(take.sourceId)) {
        throw new ProjectError("not-found", "the take has no source");
      }
      const latest = this.statement(
        "SELECT MAX(version) AS version FROM transcripts WHERE source_id = ?",
      ).get(take.sourceId);
      const version = Number(latest?.["version"] ?? 0) + 1;
      const transcriptId = `${take.sourceId}:t${version}`;
      const createdAt = now().toISOString();
      this.statement(
        `INSERT INTO transcripts
           (id, source_id, version, engine, language, words_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        transcriptId,
        take.sourceId,
        version,
        input.engine,
        input.language,
        JSON.stringify(words),
        createdAt,
      );
      this.statement(
        "UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL, draft_transcript_version = ? WHERE id = ?",
      ).run("transcribed", version, id);
      this.db.exec("COMMIT");
      return {
        id: transcriptId,
        sourceId: take.sourceId,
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

  /**
   * Commits a reused source's association and the take's `skipped` step in one
   * transaction (spec "Deduplicated sources").
   */
  recordSkippedTake(takeId: string, sourceId: string): TakeRow {
    const id = requireText(takeId, "takeId");
    const source = requireText(sourceId, "sourceId");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const take = this.take(id);
      if (!take) {
        throw new ProjectError("not-found", `no take ${id}`);
      }
      if (take.draftStep !== "normalized") {
        throw new ProjectError("conflict", "the skipped step needs the normalized step");
      }
      if (!this.source(source)) {
        throw new ProjectError("not-found", `no source ${source}`);
      }
      this.statement(
        "UPDATE takes SET draft_step = 'skipped', draft_error = NULL, draft_error_code = NULL, source_id = ? WHERE id = ?",
      ).run(source, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.takeOrFail(id);
  }

  /**
   * Commits one completed step with its artifact in one transaction (spec "Step commits").
   * The step must not go backwards.
   */
  completeStep(takeId: string, completion: StepCompletion): TakeRow {
    const id = requireText(takeId, "takeId");
    const plan = readStepCompletion(completion);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const take = this.take(id);
      if (!take) {
        throw new ProjectError("not-found", `no take ${id}`);
      }
      if (plan.step === "drafted") {
        throw new ProjectError("conflict", "the drafted step comes only from applyDraft");
      }
      const required = STEP_BEFORE[plan.step];
      if (take.draftStep !== required) {
        throw new ProjectError(
          "conflict",
          `the ${plan.step} step needs the ${required} step`,
        );
      }

      switch (plan.step) {
        case "normalized":
          this.statement(
            "UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL, normalized_path = ? WHERE id = ?",
          ).run(plan.step, plan.normalizedPath, id);
          break;
        case "registered":
          if (!this.source(plan.sourceId)) {
            throw new ProjectError("not-found", `no source ${plan.sourceId}`);
          }
          this.statement(
            "UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL, source_id = ? WHERE id = ?",
          ).run(plan.step, plan.sourceId, id);
          break;
        case "transcribed": {
          if (take.sourceId === null) {
            throw new ProjectError("conflict", "the take has no source");
          }
          const transcript = this.statement(
            "SELECT id FROM transcripts WHERE source_id = ? AND version = ?",
          ).get(take.sourceId, plan.transcriptVersion);
          if (!transcript) {
            throw new ProjectError(
              "not-found",
              `no transcript version ${plan.transcriptVersion}`,
            );
          }
          this.statement(
            "UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL, draft_transcript_version = ? WHERE id = ?",
          ).run(plan.step, plan.transcriptVersion, id);
          break;
        }
        case "skipped":
          if (plan.sourceId === undefined) {
            this.statement(
              "UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL WHERE id = ?",
            ).run(plan.step, id);
          } else {
            if (!this.source(plan.sourceId)) {
              throw new ProjectError("not-found", `no source ${plan.sourceId}`);
            }
            this.statement(
              "UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL, source_id = ? WHERE id = ?",
            ).run(plan.step, plan.sourceId, id);
          }
          break;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return this.takeOrFail(id);
  }

  /**
   * Sends a take back to an earlier step and clears the artifacts that step no
   * longer has (spec "Step commits"). A retry calls this when a stored artifact
   * is missing.
   */
  rewindTake(
    takeId: string,
    step: DraftStep,
    options: { language?: ProjectLanguage } = {},
  ): TakeRow {
    const id = requireText(takeId, "takeId");
    const cleared: Record<"uploaded" | "normalized" | "registered" | "transcribed", string> = {
      uploaded:
        "normalized_path = NULL, source_id = NULL, draft_transcript_version = NULL, draft_first_revision = NULL, draft_last_revision = NULL",
      normalized:
        "source_id = NULL, draft_transcript_version = NULL, draft_first_revision = NULL, draft_last_revision = NULL",
      registered:
        "draft_transcript_version = NULL, draft_first_revision = NULL, draft_last_revision = NULL",
      transcribed: "draft_first_revision = NULL, draft_last_revision = NULL",
    };
    if (step !== "uploaded" && step !== "normalized" && step !== "registered" && step !== "transcribed") {
      throw new ProjectError(
        "invalid-document",
        "a take rewinds to uploaded, normalized, registered or transcribed",
      );
    }
    if (options.language !== undefined) {
      if (!isProjectLanguage(options.language)) {
        throw new ProjectError("invalid-document", "language must be th, en or auto");
      }
      this.statement(
        `UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL,
           language = ?, ${cleared[step]} WHERE id = ?`,
      ).run(step, options.language, id);
      return this.takeOrFail(id);
    }
    this.statement(
      `UPDATE takes SET draft_step = ?, draft_error = NULL, draft_error_code = NULL, ${cleared[step]} WHERE id = ?`,
    ).run(step, id);
    return this.takeOrFail(id);
  }

  /** The sequence id of one source, or null. */
  sequenceIdForSource(sourceId: string): string | null {
    const row = this.statement("SELECT id FROM sequences WHERE source_id = ?").get(sourceId);
    return row ? readText(row, "id") : null;
  }

  /**
   * Reads the current state and the whole operation log of one source's
   * sequence, or null when the source has no sequence. The take's source need
   * not be the active source.
   */
  sequenceHistory(sourceId: string): {
    sequenceId: string;
    revision: number;
    state: SequenceState;
    log: LogEntry[];
  } | null {
    const id = requireText(sourceId, "sourceId");
    const sequence = this.sequenceForSource(id);
    if (!sequence) return null;
    return {
      sequenceId: sequence.id,
      revision: sequence.revision,
      state: parseState(sequence.state_json),
      log: this.logEntries(sequence.id),
    };
  }

  /**
   * Makes a take's stored source the active source (spec S4 "open Edit").
   *
   * It touches only `active_source_id`: no source row, sequence or file changes.
   * A take without a source, or a source row that is gone, is refused.
   */
  activateTakeSource(
    takeId: string,
    options: { expectedActiveSourceId?: string | null } = {},
  ): { sourceId: string } {
    const id = requireText(takeId, "takeId");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        options.expectedActiveSourceId !== undefined &&
        this.project().activeSourceId !== options.expectedActiveSourceId
      ) {
        throw new ProjectError(
          "conflict",
          "the active source changed, so open the draft again",
        );
      }
      const take = this.take(id);
      if (!take) {
        throw new ProjectError("not-found", `no take ${id}`);
      }
      if (take.sourceId === null) {
        throw new ProjectError("not-found", `the take has no source`);
      }
      const source = this.source(take.sourceId);
      if (!source) {
        throw new ProjectError("not-found", `no source ${take.sourceId}`);
      }
      this.setActiveSource(source.id);
      this.db.exec("COMMIT");
      return { sourceId: source.id };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Stores the failed step's sentence and its machine code on the take. */
  recordDraftError(takeId: string, message: string, code: DraftErrorCode): TakeRow {
    const id = requireText(takeId, "takeId");
    const sentence = requireText(message, "message");
    if (!(DRAFT_ERROR_CODES as readonly string[]).includes(code)) {
      throw new ProjectError("invalid-document", "an unknown draft error code");
    }
    if (!this.take(id)) {
      throw new ProjectError("not-found", `no take ${id}`);
    }
    this.statement("UPDATE takes SET draft_error = ?, draft_error_code = ? WHERE id = ?").run(
      sentence,
      code,
      id,
    );
    return this.takeOrFail(id);
  }

  /** Replaces every marker of a take in one transaction, in recording order. */
  replaceMarkers(takeId: string, markers: readonly NewTakeMarker[]): TakeMarkerRow[] {
    const id = requireText(takeId, "takeId");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.take(id)) {
        throw new ProjectError("not-found", `no take ${id}`);
      }
      this.statement("DELETE FROM take_markers WHERE take_id = ?").run(id);
      this.insertMarkerRows(id, markers);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.markers(id);
  }

  /** Reads the markers of a take in recording order. */
  markers(takeId: string): TakeMarkerRow[] {
    const id = requireText(takeId, "takeId");
    if (!this.take(id)) {
      throw new ProjectError("not-found", `no take ${id}`);
    }
    return this.statement("SELECT * FROM take_markers WHERE take_id = ? ORDER BY seq")
      .all(id)
      .map(mapMarkerRow);
  }

  /** Stores one Keep decision and returns it. A new Keep replaces the earlier one. */
  recordKeepDecision(
    input: NewKeepDecision,
    now: () => Date = () => new Date(),
  ): ReviewDecisionRow {
    const takeId = requireText(input.takeId, "takeId");
    const scriptRevision = requireText(input.scriptRevision, "scriptRevision");
    const beatId = requireText(input.beatId, "beatId");
    const rangesFingerprint = requireText(input.rangesFingerprint, "rangesFingerprint");
    if (!this.take(takeId)) {
      throw new ProjectError("not-found", `no take ${takeId}`);
    }
    const decidedAt = now().toISOString();
    this.statement(
      `INSERT INTO review_decisions
         (take_id, script_revision, beat_id, choice, ranges_fingerprint, decided_at)
       VALUES (?, ?, ?, 'keep', ?, ?)
       ON CONFLICT (take_id, script_revision, beat_id) DO UPDATE SET
         ranges_fingerprint = excluded.ranges_fingerprint,
         decided_at = excluded.decided_at`,
    ).run(takeId, scriptRevision, beatId, rangesFingerprint, decidedAt);
    return { takeId, scriptRevision, beatId, choice: "keep", rangesFingerprint, decidedAt };
  }

  /**
   * Stores a card Keep decision in one transaction (spec D9, S5-A03/A04). The
   * check runs inside the transaction and returns the fingerprint to store.
   * A stale reviewed revision answers 409 before the decision is checked.
   */
  recordCardKeep(
    input: {
      takeId: string;
      scriptRevision: string;
      beatId: string;
      sequenceId: string;
      expectedRevision: number;
    },
    check: CardKeepCheck,
    now: () => Date = () => new Date(),
  ): CardKeepOutcome {
    const takeId = requireText(input.takeId, "takeId");
    const scriptRevision = requireText(input.scriptRevision, "scriptRevision");
    const beatId = requireText(input.beatId, "beatId");
    const sequenceId = requireText(input.sequenceId, "sequenceId");
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new ProjectError(
        "invalid-document",
        "expectedRevision must be a non-negative integer",
      );
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const take = this.take(takeId);
      if (take === null) {
        this.db.exec("COMMIT");
        return { status: 422, code: "invalid-operation", message: "The take does not exist." };
      }
      const sequence = this.sequence(sequenceId);
      if (sequence === null) {
        this.db.exec("COMMIT");
        return { status: 422, code: "invalid-operation", message: "The sequence does not exist." };
      }
      if (
        take.sourceId === null ||
        this.sequenceIdForSource(take.sourceId) !== sequence.id
      ) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "invalid-operation",
          message: "The card belongs to another sequence.",
        };
      }
      if (sequence.revision !== input.expectedRevision) {
        this.db.exec("COMMIT");
        return { status: 409, revision: sequence.revision };
      }
      const checked = check(this);
      if (!checked.ok) {
        this.db.exec("COMMIT");
        return { status: 422, code: checked.code, message: checked.message };
      }
      const decision = this.recordKeepDecision(
        { takeId, scriptRevision, beatId, rangesFingerprint: checked.rangesFingerprint },
        now,
      );
      this.db.exec("COMMIT");
      return { status: 200, decision };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Deletes the Keep decision of one card. A missing row is not an error. */
  deleteKeepDecision(takeId: string, scriptRevision: string, beatId: string): void {
    this.statement(
      "DELETE FROM review_decisions WHERE take_id = ? AND script_revision = ? AND beat_id = ?",
    ).run(
      requireText(takeId, "takeId"),
      requireText(scriptRevision, "scriptRevision"),
      requireText(beatId, "beatId"),
    );
  }

  /** Reads the review decisions of a take, in beat order. */
  reviewDecisions(takeId: string): ReviewDecisionRow[] {
    const id = requireText(takeId, "takeId");
    if (!this.take(id)) {
      throw new ProjectError("not-found", `no take ${id}`);
    }
    return this.statement(
      "SELECT * FROM review_decisions WHERE take_id = ? ORDER BY beat_id",
    )
      .all(id)
      .map(mapDecisionRow);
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

  /** The current view without starting a transaction, for checks inside a write transaction. */
  currentViewInTransaction(): SequenceView {
    return this.viewUnlocked();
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
      history: historyEntries(log),
    };
  }

  /**
   * The refusal when a named transcript version is not the latest one of the
   * source, or null. The caller holds the write transaction.
   */
  private staleTranscript(
    sourceId: string,
    named: readonly number[],
    advice: string,
  ): ApplyOutcome | null {
    if (named.length === 0) return null;
    const latest = this.latestTranscript(sourceId)?.version ?? 0;
    if (named.every((version) => version === latest)) return null;
    return {
      status: 409,
      code: "stale-transcript",
      message: `The transcript changed. ${advice}`,
      transcriptVersion: latest,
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
    cardCheck?: CardOperationCheck,
    presentation?: (
      view: SequenceView,
      state: SequenceState,
      projectState: (state: SequenceState) => ProjectedWord[],
    ) => InspectorPresentation | null,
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
          sequenceId: sequence.id,
        };
      }

      if (request.expectedRevision !== sequence.revision) {
        this.db.exec("COMMIT");
        return { status: 409, code: "stale-revision", revision: sequence.revision };
      }

      // A request and a cleanup cut can each name the transcript version that
      // they were made from. A retranscription at the same revision must refuse
      // them before the in-transaction target check runs (spec F3).
      const cleanup = request.op.kind === "cut" ? request.op.cleanup : undefined;
      const bound = [request.transcriptVersion, cleanup?.transcriptVersion].filter(
        (version) => version !== undefined,
      );
      const stale = this.staleTranscript(
        source.id,
        bound,
        cleanup === undefined ? "Read the words again." : "Refresh Cleanup.",
      );
      if (stale !== null) {
        this.db.exec("COMMIT");
        return stale;
      }

      if (cardCheck !== undefined) {
        const refusal = cardCheck(this);
        if (typeof refusal === "string") {
          this.db.exec("COMMIT");
          return { status: 422, code: "invalid-operation", message: refusal };
        }
        if (refusal !== null) {
          this.db.exec("COMMIT");
          if (refusal.code === "limit-duration") {
            return { status: 422, code: refusal.code, message: refusal.message };
          }
          return {
            status: 409,
            code: refusal.code,
            message: refusal.message,
          };
        }
      }

      const op = request.op;
      if (op.kind === "punchIn") {
        const stored = op as StoredPunchInOperation;
        if (
          stored.assetDurationSeconds === undefined ||
          stored.words === undefined ||
          stored.coverSourceSeconds === undefined ||
          stored.providerAssetId === undefined
        ) {
          this.db.exec("COMMIT");
          return {
            status: 422,
            code: "invalid-operation",
            message: "The punch-in needs its heard clip before it can be inserted.",
          };
        }
        const transcript = this.latestTranscript(source.id);
        const hasWord =
          transcript !== null &&
          transcript.words.some((word) =>
            op.targets.some(
              (target) =>
                "inSeconds" in target &&
                (word.start + word.end) / 2 >= target.inSeconds &&
                (word.start + word.end) / 2 < target.outSeconds,
            ),
          );
        if (!hasWord) {
          this.db.exec("COMMIT");
          return {
            status: 422,
            code: "invalid-operation",
            message: "The punch-in needs at least one word.",
          };
        }
      }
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
        const built =
          presentation === undefined
            ? null
            : presentation(
                this.viewUnlocked(),
                parseState(sequence.state_json),
                (next) => {
                  const transcript = this.latestTranscript(source.id);
                  return transcript ? project(next, transcript.words) : [];
                },
              );
        const inspector = built === null ? undefined : built;
        const result = this.applyEditOperation(
          sequence,
          op,
          request.opId,
          label,
          now,
          inspector,
        );
        if (!result.ok) {
          this.db.exec("COMMIT");
          return { status: 422, code: result.code, message: result.message };
        }
        if ((op.kind === "cut" || op.kind === "swap" || op.kind === "punchIn") && op.card !== undefined) {
          this.deleteKeepDecision(
            op.card.takeId,
            op.card.scriptRevision,
            op.card.beatId,
          );
        }
        this.db.exec("COMMIT");
        return { status: 200, view: this.viewUnlocked() };
      }

      const invalidState = validateState(state);
      if (invalidState !== null) {
        this.db.exec("COMMIT");
        return { status: 422, code: "invalid-operation", message: invalidState };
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

  /**
   * Moves the cursor to the state right after one edit in the visible history
   * (spec F6). Under one write transaction, it appends one ordinary undo or
   * redo row per step, in stack order. Only the final row carries the request
   * id. A known request id replays the current view without a second jump. A
   * current target returns the unchanged view and consumes no id.
   */
  applyJump(
    request: JumpRequest,
    options: { now?: () => Date; newId?: () => string } = {},
  ): ApplyOutcome {
    const now = options.now ?? (() => new Date());
    const newId = options.newId ?? (() => randomUUID());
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
          sequenceId: sequence.id,
        };
      }

      if (request.expectedRevision !== sequence.revision) {
        this.db.exec("COMMIT");
        return { status: 409, code: "stale-revision", revision: sequence.revision };
      }

      const stale = this.staleTranscript(
        source.id,
        request.transcriptVersion === undefined ? [] : [request.transcriptVersion],
        "Read the words again.",
      );
      if (stale !== null) {
        this.db.exec("COMMIT");
        return stale;
      }

      const log = this.logEntries(sequence.id);
      const plan = planJump(log, request.targetSeq);
      if (!plan.ok) {
        this.db.exec("COMMIT");
        return { status: 422, code: plan.code, message: plan.message };
      }
      if (plan.steps.length === 0) {
        this.db.exec("COMMIT");
        return { status: 200, view: this.viewUnlocked() };
      }

      const simulated = [...log];
      let revision = sequence.revision;
      for (let index = 0; index < plan.steps.length; index += 1) {
        const step = plan.steps[index]!;
        const check = step === "undo" ? checkUndo(simulated) : checkRedo(simulated);
        if (!check.ok) {
          this.db.exec("ROLLBACK");
          return { status: 422, code: check.code, message: check.message };
        }
        let state: SequenceState;
        if (step === "undo") {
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
        const invalidState = validateState(state);
        if (invalidState !== null) {
          this.db.exec("ROLLBACK");
          return { status: 422, code: "invalid-operation", message: invalidState };
        }
        revision += 1;
        const opId = index === plan.steps.length - 1 ? request.opId : newId();
        const createdAt = now().toISOString();
        const payload = JSON.stringify({ kind: step });
        const inserted = this.statement(
          `INSERT INTO operations
             (sequence_id, revision, op_id, kind, payload_json, target_seq, label, state_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          sequence.id,
          revision,
          opId,
          step,
          payload,
          check.targetSeq,
          JSON.stringify(state),
          createdAt,
        );
        const rowSeq = Number(inserted.lastInsertRowid);
        simulated.push({ seq: rowSeq, opId, op: { kind: step }, label: null });
        if (index === plan.steps.length - 1) {
          this.statement(
            "UPDATE sequences SET revision = ?, state_json = ?, updated_at = ? WHERE id = ?",
          ).run(revision, JSON.stringify(state), createdAt, sequence.id);
        }
      }
      this.db.exec("COMMIT");
      return { status: 200, view: this.viewUnlocked() };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  applyDraft(input: DraftApplyInput, now: () => Date = () => new Date()): DraftApplyOutcome {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const take = this.take(input.takeId);
      if (!take) {
        this.db.exec("COMMIT");
        return { status: 422, code: "draft-refused", message: "The take does not exist." };
      }
      if (input.steps.length > 2) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "draft-refused",
          message: "A draft can contain at most two steps.",
        };
      }
      if (take.draftStep !== "transcribed" && take.draftStep !== "drafted") {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "draft-refused",
          message: "The take is not ready for drafting.",
        };
      }
      if (
        take.draftTranscriptVersion === null ||
        input.transcriptVersion !== take.draftTranscriptVersion
      ) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "draft-refused",
          message: "The transcript version is not the take's draft transcript.",
        };
      }
      if (take.sourceId === null) {
        this.db.exec("COMMIT");
        return { status: 422, code: "draft-refused", message: "The take has no source." };
      }
      const transcript = this.statement(
        "SELECT id FROM transcripts WHERE source_id = ? AND version = ?",
      ).get(take.sourceId, input.transcriptVersion);
      if (!transcript) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "draft-refused",
          message: "The take's transcript version is missing.",
        };
      }
      const sequence = this.sequence(input.sequenceId);
      if (!sequence) {
        this.db.exec("COMMIT");
        return { status: 422, code: "draft-refused", message: "The sequence does not exist." };
      }
      if (sequence.source_id !== take.sourceId) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "draft-refused",
          message: "The sequence does not belong to this take.",
        };
      }
      if (take.draftStep === "drafted") {
        this.db.exec("COMMIT");
        return {
          status: 200,
          firstRevision: take.draftFirstRevision ?? 0,
          lastRevision: take.draftLastRevision ?? 0,
          replayed: true,
        };
      }
      if (sequence.revision !== 0) {
        this.db.exec("COMMIT");
        return {
          status: 422,
          code: "draft-refused",
          message: "The source has edits, so the draft was not applied.",
        };
      }
      if (sequence.revision !== input.expectedRevision) {
        this.db.exec("COMMIT");
        return { status: 409, code: "stale-revision", revision: sequence.revision };
      }
      let state = parseState(sequence.state_json);
      let revision = sequence.revision;
      let firstRevision: number | null = null;
      const usedIds = new Set<string>();
      for (const build of input.steps) {
        const step = build(state);
        if (!step) continue;
        if (usedIds.has(step.opId)) {
          this.db.exec("ROLLBACK");
          return {
            status: 422,
            code: "draft-refused",
            message: "A draft cannot use one operation id twice.",
          };
        }
        usedIds.add(step.opId);
        const known = this.statement(
          "SELECT sequence_id, revision FROM operations WHERE op_id = ?",
        ).get(step.opId);
        if (known) {
          if (readText(known, "sequence_id") !== sequence.id) {
            this.db.exec("ROLLBACK");
            return {
              status: 422,
              code: "draft-refused",
              message: "The operation id belongs to another sequence.",
            };
          }
          const saved = this.statement(
            "SELECT state_json FROM operations WHERE sequence_id = ? AND revision = ?",
          ).get(sequence.id, readNumber(known, "revision"));
          if (saved) state = parseState(readText(saved, "state_json"));
          revision = Math.max(revision, readNumber(known, "revision"));
          continue;
        }
        const applied = this.applyEditOperation(
          { ...sequence, revision, state_json: JSON.stringify(state) },
          step.op,
          step.opId,
          step.label,
          now,
        );
        if (!applied.ok) {
          this.db.exec("ROLLBACK");
          return { status: 422, code: "draft-refused", message: applied.message };
        }
        state = applied.state;
        revision = applied.revision;
        firstRevision ??= revision;
      }
      firstRevision ??= revision;
      this.statement(
        `UPDATE takes SET draft_transcript_version = ?, draft_first_revision = ?,
         draft_last_revision = ?, draft_step = 'drafted', draft_error = NULL,
         draft_error_code = NULL WHERE id = ?`,
      ).run(input.transcriptVersion, firstRevision, revision, input.takeId);
      this.db.exec("COMMIT");
      return { status: 200, firstRevision, lastRevision: revision };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private applyEditOperation(
    sequence: { id: string; revision: number; state_json: string },
    op: EditOperation,
    opId: string,
    label: string | null,
    now: () => Date,
    inspector?: InspectorPresentation,
  ):
    | { ok: true; state: SequenceState; revision: number }
    | { ok: false; code: RefusalCode; message: string } {
    const applied = apply(parseState(sequence.state_json), op, opId);
    if (!applied.ok) return applied;
    const invalidState = validateState(applied.state);
    if (invalidState !== null) {
      return { ok: false, code: "invalid-operation", message: invalidState };
    }
    const revision = sequence.revision + 1;
    const createdAt = now().toISOString();
    this.statement(
      `INSERT INTO operations
         (sequence_id, revision, op_id, kind, payload_json, target_seq, label, state_json, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      sequence.id,
      revision,
      opId,
      op.kind,
      JSON.stringify(inspector === undefined ? op : { ...op, inspector }),
      label,
      JSON.stringify(applied.state),
      createdAt,
    );
    this.statement(
      "UPDATE sequences SET revision = ?, state_json = ?, updated_at = ? WHERE id = ?",
    ).run(revision, JSON.stringify(applied.state), createdAt, sequence.id);
    return { ok: true, state: applied.state, revision };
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

  /**
   * Reads the transcript of the recorded source only: generated words are
   * left out, so Cleanup never proposes a filler cut on synthetic speech.
   * Null when the project has no transcript.
   */
  readSourceTranscriptView(): TranscriptDocument | null {
    const source = this.activeSource();
    if (!source) return null;
    const sequence = this.sequenceForSource(source.id);
    if (!sequence) return null;
    const transcript = this.latestTranscript(source.id);
    if (!transcript) return null;

    const state = parseState(sequence.state_json);
    const projection = project(state, transcript.words).filter(
      (entry) => entry.origin === undefined || entry.origin === "source",
    );
    return toTranscriptDocument(state, projection).document;
  }

  /**
   * Reads the recorded transcript of the active source and the view that
   * produced it in one WAL snapshot, so a Cleanup answer binds to one
   * consistent tuple (spec F3). Null when the project has no transcript.
   */
  readCleanupView(): { transcript: TranscriptDocument; view: SequenceView } | null {
    this.db.exec("BEGIN");
    try {
      const view = this.viewUnlocked();
      const transcript = this.readSourceTranscriptView();
      this.db.exec("COMMIT");
      return transcript === null ? null : { transcript, view };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already be gone; the original error is what counts.
      }
      throw error;
    }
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

  /** Reads one take and fails loudly when it is missing. */
  private takeOrFail(id: string): TakeRow {
    const row = this.take(id);
    if (!row) {
      throw new ProjectError("not-found", `no take ${id}`);
    }
    return row;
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

  /** Inserts one source row. The caller owns the transaction. */
  private insertSourceRow(input: {
    id: string;
    contentHash: string;
    path: string;
    mode: "copy" | "external";
    sizeBytes: number;
    mtimeMs: number;
    durationSeconds: number;
    hasVideo: boolean;
    hasAudio: boolean;
    origin: SourceOrigin;
    mediaHash: string | null;
    createdAt: string;
  }): void {
    this.statement(
      `INSERT INTO sources
         (id, content_hash, path, mode, size_bytes, mtime_ms, duration_seconds,
          has_video, has_audio, origin, media_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.contentHash,
      input.path,
      input.mode,
      input.sizeBytes,
      input.mtimeMs,
      input.durationSeconds,
      input.hasVideo ? 1 : 0,
      input.hasAudio ? 1 : 0,
      input.origin,
      input.mediaHash,
      input.createdAt,
    );
  }

  /** Inserts one one-clip sequence for a source. The caller owns the transaction. */
  private insertSequenceRow(
    sequenceId: string,
    sourceId: string,
    durationSeconds: number,
    createdAt: string,
  ): void {
    const state = createSequence(sequenceId, sourceId, durationSeconds);
    this.statement(
      `INSERT INTO sequences (id, source_id, revision, state_json, updated_at)
       VALUES (?, ?, 0, ?, ?)`,
    ).run(sequenceId, sourceId, JSON.stringify(state), createdAt);
  }

  /** Points the project at one recording source. A preview is refused. */
  private setActiveSource(sourceId: string): void {
    const source = this.source(sourceId);
    if (!source) {
      throw new ProjectError("not-found", `no source ${sourceId}`);
    }
    if (source.origin === "preview") {
      throw new ProjectError(
        "preview-not-a-recording",
        "A preview source cannot become the active recording.",
      );
    }
    this.statement("UPDATE project SET active_source_id = ?").run(sourceId);
  }

  /** Reads the whole log of a sequence, in log order. */
  private logEntries(sequenceId: string): LogEntry[] {
    const rows = this.statement(
      "SELECT seq, revision, op_id, payload_json, label FROM operations WHERE sequence_id = ? ORDER BY seq",
    ).all(sequenceId);
    return rows.map(mapLogEntry);
  }
}

/** Reads the stored inspector presentation, or undefined when absent or malformed. */
function readInspectorPresentation(value: unknown): InspectorPresentation | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.label !== "string") return undefined;
  const atSeconds = record.atSeconds;
  if (atSeconds !== null && (typeof atSeconds !== "number" || !Number.isFinite(atSeconds))) {
    return undefined;
  }
  const presentation: InspectorPresentation = { label: record.label, atSeconds };
  if (record.direction === "earlier" || record.direction === "later") {
    presentation.direction = record.direction;
  }
  if (
    typeof record.cleanupWordCount === "number" &&
    Number.isSafeInteger(record.cleanupWordCount) &&
    record.cleanupWordCount >= 0
  ) {
    presentation.cleanupWordCount = record.cleanupWordCount;
  }
  if (typeof record.reason === "string") presentation.reason = record.reason;
  return presentation;
}

/** Maps one operations row. */
function mapLogEntry(row: Row): LogEntry {
  const payload = JSON.parse(readText(row, "payload_json")) as Record<string, unknown>;
  const inspector = readInspectorPresentation(payload.inspector);
  const op = { ...payload };
  delete op.inspector;
  return {
    seq: readNumber(row, "seq"),
    revision: readNumber(row, "revision"),
    opId: readText(row, "op_id"),
    op: op as unknown as LogEntry["op"],
    label: readNullableText(row, "label"),
    ...(inspector === undefined ? {} : { inspector }),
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
