import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { apply, fold, isNormalized, type JumpRequest, type LogEntry, type Operation, type OperationRequest, type SourceWord, type StoredPunchInOperation, type Target } from "@verbal/sequence";
import { ProjectError, type ProjectErrorCode } from "./errors";
import {
  LINKED_SOURCE_CHANGED_MESSAGE,
  LINKED_SOURCE_MISSING_MESSAGE,
  OLD_PROJECT_MESSAGE,
  PROJECT_DB_FILE,
  PROJECT_DB_VERSION,
  ProjectDb,
  VOICE_CONSENT_SENTENCE,
  checkLinkedSource,
  hashScriptSnapshot,
  initialState,
  type NewSource,
  type NewTake,
  type NewTakeMarker,
  type SequenceView,
  type SourceRow,
} from "./project-db";
import { scriptSnapshot } from "@verbal/takes";
import { validateTranscript } from "./transcript";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(SCRATCH, "verbal-project-db-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function sourceOf(overrides: Partial<NewSource> = {}): NewSource {
  const contentHash = overrides.contentHash ?? HASH_A;
  return {
    contentHash,
    path: `assets/sources/${contentHash}.mp4`,
    mode: "copy",
    sizeBytes: 1024,
    mtimeMs: 1_700_000_000_000,
    durationSeconds: 10,
    hasVideo: true,
    hasAudio: true,
    ...overrides,
  };
}

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0.5, end: 1 },
  { id: "w1", text: "two", start: 1.5, end: 2 },
  { id: "w2", text: "three", start: 2.5, end: 3 },
  { id: "w3", text: "four", start: 3.5, end: 4 },
];

const NOW = () => new Date("2026-11-28T09:00:00.000Z");

function raw(root: string): DatabaseSync {
  return new DatabaseSync(path.join(root, PROJECT_DB_FILE));
}

function scalar(root: string, sql: string): string | number | null {
  const db = raw(root);
  try {
    const row = db.prepare(sql).get();
    const value = row ? Object.values(row)[0] : null;
    if (typeof value === "string" || typeof value === "number") return value;
    return null;
  } finally {
    db.close();
  }
}

function operationCount(root: string): number {
  return Number(scalar(root, "SELECT COUNT(*) AS total FROM operations") ?? 0);
}

function journalMode(root: string): string {
  return String(scalar(root, "PRAGMA journal_mode"));
}

function userVersion(root: string): number {
  return Number(scalar(root, "PRAGMA user_version"));
}

function errorCode(run: () => unknown): ProjectErrorCode | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ProjectError ? error.code : undefined;
  }
  return undefined;
}

function cutRequest(
  sequenceId: string,
  expectedRevision: number,
  opId: string,
  inSeconds = 2,
  outSeconds = 3,
): OperationRequest {
  const clipId = `${sequenceId}:c0`;
  return {
    opId,
    sequenceId,
    expectedRevision,
    op: { kind: "cut", targets: [{ itemId: clipId, inSeconds, outSeconds }] },
  };
}

function swapRequest(
  sequenceId: string,
  expectedRevision: number,
  opId: string,
  restore: Target[],
  cut: Target[],
  card?: { takeId: string; scriptRevision: string; beatId: string },
): OperationRequest {
  return {
    opId,
    sequenceId,
    expectedRevision,
    op: { kind: "swap", restore, cut, ...(card === undefined ? {} : { card }) },
  };
}

function pairedProject(root: string): { db: ProjectDb; source: SourceRow; sequenceId: string } {
  const db = ProjectDb.create(root, { name: "Demo", id: "p-1", now: NOW });
  const added = db.addSource(sourceOf(), NOW);
  return { db, source: added.source, sequenceId: added.sequenceId };
}

describe("ProjectDb.create", () => {
  it("creates the database and the project folders", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "  Demo  ", id: "p-1", now: NOW });
    try {
      expect(existsSync(path.join(root, PROJECT_DB_FILE))).toBe(true);
      expect(existsSync(path.join(root, "project.json"))).toBe(false);
      expect(existsSync(path.join(root, "assets", "sources"))).toBe(true);
      expect(existsSync(path.join(root, "cache"))).toBe(true);
      expect(existsSync(path.join(root, "exports"))).toBe(true);
      expect(db.project()).toEqual({
        id: "p-1",
        name: "Demo",
        createdAt: "2026-11-28T09:00:00.000Z",
        activeSourceId: null,
      });
      expect(db.activeSource()).toBeNull();
      expect(db.view()).toEqual({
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
      });
    } finally {
      db.close();
    }
    expect(userVersion(root)).toBe(PROJECT_DB_VERSION);
    expect(journalMode(root)).toBe("wal");
  });

  it("refuses an empty name", () => {
    const root = tempRoot();
    expect(errorCode(() => ProjectDb.create(root, { name: "   " }))).toBe("invalid-document");
  });

  it("refuses a folder that already holds project.json", () => {
    const root = tempRoot();
    writeFileSync(path.join(root, "project.json"), "{}");
    expect(errorCode(() => ProjectDb.create(root, { name: "Demo" }))).toBe("already-exists");
  });

  it("refuses a folder that already holds project.db", () => {
    const root = tempRoot();
    ProjectDb.create(root, { name: "Demo" }).close();
    expect(errorCode(() => ProjectDb.create(root, { name: "Demo" }))).toBe("already-exists");
  });
});

describe("ProjectDb.open", () => {
  it("reports not-found for a folder with no project", () => {
    const root = tempRoot();
    mkdirSync(root, { recursive: true });
    expect(errorCode(() => ProjectDb.open(root))).toBe("not-found");
  });

  it("reports old-project for a folder with project.json only", () => {
    const root = tempRoot();
    writeFileSync(path.join(root, "project.json"), "{}\n");
    expect(ProjectDb.isOldProject(root)).toBe(true);
    expect(errorCode(() => ProjectDb.open(root))).toBe("old-project");
    try {
      ProjectDb.open(root);
    } catch (error) {
      expect(error instanceof ProjectError ? error.message : "").toBe(OLD_PROJECT_MESSAGE);
    }
    expect(existsSync(path.join(root, "project.db"))).toBe(false);
  });

  it("isOldProject is false when project.db exists", () => {
    const root = tempRoot();
    ProjectDb.create(root, { name: "Demo" }).close();
    writeFileSync(path.join(root, "project.json"), "{}\n");
    expect(ProjectDb.isOldProject(root)).toBe(false);
  });

  it("refuses a database of any other version with the foreign-build message", () => {
    const root = tempRoot();
    ProjectDb.create(root, { name: "Demo" }).close();
    const handle = raw(root);
    handle.exec(`PRAGMA user_version = ${PROJECT_DB_VERSION + 1}`);
    handle.close();
    expect(errorCode(() => ProjectDb.open(root))).toBe("invalid-document");
    try {
      ProjectDb.open(root);
    } catch (error) {
      expect(error instanceof ProjectError ? error.message : "").toBe(
        "This project database was made by a different build of Verbal and cannot be opened.",
      );
    }
  });

  it("reopens a closed database", () => {
    const root = tempRoot();
    const created = ProjectDb.create(root, { name: "Demo", now: NOW });
    created.close();
    const opened = ProjectDb.open(root);
    try {
      expect(opened.project()).toMatchObject({ name: "Demo" });
    } finally {
      opened.close();
    }
  });

});

describe("ProjectDb.rename", () => {
  it("trims the name and stores it", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(db.rename("  Take two  ")).toMatchObject({ name: "Take two" });
      expect(errorCode(() => db.rename("   "))).toBe("invalid-document");
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb.addSource", () => {
  it("adds a source and its one-clip sequence", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const added = db.addSource(sourceOf(), NOW);
      expect(added.reused).toBe(false);
      expect(added.source.id).toBe("src_aaaaaaaaaaaa");
      expect(added.sequenceId).toBe("seq_aaaaaaaaaaaa");
      expect(added.source.createdAt).toBe("2026-11-28T09:00:00.000Z");
      expect(db.source(added.source.id)).toEqual(added.source);
      expect(db.activeSource()).toEqual(added.source);
      expect(db.project().activeSourceId).toBe(added.source.id);
      expect(db.view()).toEqual({
        sequenceId: "seq_aaaaaaaaaaaa",
        sourceId: "src_aaaaaaaaaaaa",
        revision: 0,
        items: [
          {
            kind: "clip",
            id: "seq_aaaaaaaaaaaa:c0",
            inSeconds: 0,
            outSeconds: 10,
          },
        ],
        paragraphBreaks: [],
        projection: [],
        transcriptVersion: null,
        undo: null,
        redo: null,
        history: [],
      });
    } finally {
      db.close();
    }
  });

  it("reuses a source with the same content hash", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const first = db.addSource(sourceOf(), NOW);
      const again = db.addSource(sourceOf({ path: "elsewhere.mp4", sizeBytes: 4096 }), NOW);
      expect(again.reused).toBe(true);
      expect(again.source).toEqual(first.source);
      expect(again.sequenceId).toBe(first.sequenceId);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM sources"))).toBe(1);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM sequences"))).toBe(1);
      expect(db.sourceByHash(first.source.contentHash)).toEqual(first.source);
      expect(db.sourceByHash("0".repeat(64))).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps the old source and sequence when the active source changes", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const first = db.addSource(sourceOf(), NOW);
      const second = db.addSource(sourceOf({ contentHash: HASH_B, durationSeconds: 20 }), NOW);
      expect(second.reused).toBe(false);
      expect(db.activeSource()?.id).toBe(second.source.id);
      expect(db.source(first.source.id)).toEqual(first.source);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM sequences"))).toBe(2);
      expect(db.view().sequenceId).toBe(second.sequenceId);
      expect(db.view().items).toEqual([
        { kind: "clip", id: `${second.sequenceId}:c0`, inSeconds: 0, outSeconds: 20 },
      ]);
    } finally {
      db.close();
    }
  });

  it("makes a reused source active again", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const first = db.addSource(sourceOf(), NOW);
      db.addSource(sourceOf({ contentHash: HASH_B, durationSeconds: 20 }), NOW);
      expect(db.view().sequenceId).not.toBe(first.sequenceId);
      const again = db.addSource(sourceOf(), NOW);
      expect(again.reused).toBe(true);
      expect(db.activeSource()?.id).toBe(first.source.id);
      expect(db.view().sequenceId).toBe(first.sequenceId);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb transcripts", () => {
  it("increments the version and keeps the sequence revision", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      const first = db.addTranscriptVersion(
        source.id,
        { engine: "typhoon", language: "th", words: WORDS },
        NOW,
      );
      expect(first).toEqual({
        id: `${source.id}:t1`,
        sourceId: source.id,
        version: 1,
        engine: "typhoon",
        language: "th",
        words: WORDS,
        createdAt: "2026-11-28T09:00:00.000Z",
      });
      const second = db.addTranscriptVersion(source.id, {
        engine: "typhoon",
        language: "th",
        words: WORDS.slice(0, 2),
      });
      expect(second.version).toBe(2);
      expect(db.latestTranscript(source.id)).toEqual(second);
      expect(db.view().transcriptVersion).toBe(2);
      expect(db.view().projection).toHaveLength(2);
      expect(db.stateAt(sequenceId, 0)?.items).toHaveLength(1);
      expect(db.view().revision).toBe(0);
    } finally {
      db.close();
    }
  });

  it("normalises overlapping words when it stores a version", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      const stored = db.addTranscriptVersion(source.id, {
        engine: "whisper",
        language: "th",
        words: [
          { id: "a", text: "สวัสดี", start: 1, end: 3 },
          { id: "b", text: "ครับ", start: 1.5, end: 2 },
          { id: "c", text: "วันนี้", start: 3.5, end: 4 },
        ],
      });
      // "b" lies inside "a", so the two merge into one word with Thai text joined.
      expect(stored.words).toEqual([
        { id: "a", text: "สวัสดีครับ", start: 1, end: 3 },
        { id: "c", text: "วันนี้", start: 3.5, end: 4 },
      ]);
      expect(db.latestTranscript(source.id)?.words).toEqual(stored.words);
      expect(isNormalized(db.latestTranscript(source.id)?.words ?? [])).toBe(true);
    } finally {
      db.close();
    }
  });

  it("refuses a transcript for an unknown source", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(
        errorCode(() =>
          db.addTranscriptVersion("src_missing", {
            engine: "typhoon",
            language: "th",
            words: WORDS,
          }),
        ),
      ).toBe("not-found");
    } finally {
      db.close();
    }
  });

  it("gives no transcript view without a transcript", () => {
    const root = tempRoot();
    const { db } = pairedProject(root);
    try {
      expect(db.readTranscriptView()).toBeNull();
    } finally {
      db.close();
    }
  });

  it("reads a validated transcript view after a cut", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "typhoon", language: "th", words: WORDS });
      const outcome = db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), 'cut "three"');
      expect(outcome.status).toBe(200);
      const document = db.readTranscriptView();
      expect(document).not.toBeNull();
      const parsed = validateTranscript(document);
      expect(parsed.removedWordIds).toEqual(["w2"]);
      expect(parsed.words).toHaveLength(4);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb.applyOperation", () => {
  it("refuses an invalid saved state and saves a legal moved state", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const initial = db.stateAt(sequenceId, 0)!;
      const invalid = { ...initial, sourceDurationSeconds: 11 };
      const rawDb = raw(root);
      try {
        rawDb.prepare("UPDATE sequences SET state_json = ? WHERE id = ?").run(
          JSON.stringify(invalid),
          sequenceId,
        );
      } finally {
        rawDb.close();
      }
      const refused = db.applyOperation(
        {
          opId: "invalid-state",
          sequenceId,
          expectedRevision: 0,
          op: { kind: "cut", targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }] },
        },
        "move",
      );
      expect(refused).toMatchObject({
        status: 422,
        code: "invalid-operation",
        message: "Clips and removed ranges must cover the source exactly once.",
      });
      expect(db.view().revision).toBe(0);
      expect(operationCount(root)).toBe(0);
    } finally {
      db.close();
    }

    const legalRoot = tempRoot();
    const legal = pairedProject(legalRoot);
    try {
      const saved = legal.db.applyOperation(
        {
          opId: "legal-move",
          sequenceId: legal.sequenceId,
          expectedRevision: 0,
          op: {
            kind: "move",
            targets: [{ itemId: `${legal.sequenceId}:c0`, inSeconds: 0, outSeconds: 2 }],
            to: null,
          },
        },
        "move",
      );
      expect(saved.status).toBe(200);
      expect(legal.db.view().revision).toBe(1);
      expect(legal.db.stateAt(legal.sequenceId, 1)?.items).toHaveLength(2);
    } finally {
      legal.db.close();
    }
  });

  it("applies a cut in one revision", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const outcome = db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), 'cut "three"');
      expect(outcome.status).toBe(200);
      if (outcome.status !== 200) throw new Error("the cut must succeed");
      expect(outcome.view.revision).toBe(1);
      expect(outcome.view.items).toEqual([
        { kind: "clip", id: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 2 },
        { kind: "removed", id: "op-cut:1", inSeconds: 2, outSeconds: 3 },
        { kind: "clip", id: "op-cut:2", inSeconds: 3, outSeconds: 10 },
      ]);
      expect(outcome.view.undo).toEqual({ label: 'cut "three"' });
      expect(outcome.view.redo).toBeNull();
      expect(operationCount(root)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("refuses a carded operation when the card check fails, in the same transaction", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.recordKeepDecision(
        { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0", rangesFingerprint: "fp-1" },
        NOW,
      );
      const request: OperationRequest = {
        opId: "op-card",
        sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }],
          card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
        },
      };

      const outcome = db.applyOperation(request, "Cut beat 1", NOW, (transaction) => {
        expect(transaction).toBe(db);
        return "The card is not open.";
      });

      expect(outcome).toMatchObject({
        status: 422,
        code: "invalid-operation",
        message: "The card is not open.",
      });
      expect(db.view().revision).toBe(0);
      expect(operationCount(root)).toBe(0);
      expect(db.reviewDecisions("take-1")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("applies a carded operation when the card check passes", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      const request: OperationRequest = {
        opId: "op-card",
        sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }],
          card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
        },
      };

      const outcome = db.applyOperation(request, "Cut beat 1", NOW, () => null);

      expect(outcome.status).toBe(200);
      expect(db.view().revision).toBe(1);
      expect(db.reviewDecisions("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("answers 409 for a stale card Keep revision and stores nothing", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });
      const outcome = db.recordCardKeep(
        {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beatId: "b0",
          sequenceId,
          expectedRevision: 5,
        },
        () => ({ ok: true, rangesFingerprint: "none" }),
        NOW,
      );

      expect(outcome).toEqual({ status: 409, revision: 0 });
      expect(db.reviewDecisions("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps a refused card Keep out of the decision rows", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });
      const outcome = db.recordCardKeep(
        {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beatId: "b0",
          sequenceId,
          expectedRevision: 0,
        },
        () => ({ ok: false, code: "invalid-operation", message: "The card is not open." }),
        NOW,
      );

      expect(outcome).toMatchObject({
        status: 422,
        code: "invalid-operation",
        message: "The card is not open.",
      });
      expect(db.reviewDecisions("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("stores a card Keep with the fingerprint the check returns", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });
      const outcome = db.recordCardKeep(
        {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beatId: "b0",
          sequenceId,
          expectedRevision: 0,
        },
        () => ({ ok: true, rangesFingerprint: "1000000-2000000" }),
        NOW,
      );

      expect(outcome).toMatchObject({
        status: 200,
        decision: { takeId: "take-1", beatId: "b0", rangesFingerprint: "1000000-2000000" },
      });
      expect(db.reviewDecisions("take-1")).toMatchObject([
        { choice: "keep", rangesFingerprint: "1000000-2000000" },
      ]);
    } finally {
      db.close();
    }
  });

  it("deletes the Keep row of a cut that carries a card", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.recordKeepDecision(
        {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beatId: "b0",
          rangesFingerprint: "fp-1",
        },
        NOW,
      );

      const outcome = db.applyOperation(
        {
          opId: "op-cut",
          sequenceId,
          expectedRevision: 0,
          op: {
            kind: "cut",
            targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }],
            card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
          },
        },
        "Cut beat 1",
      );

      expect(outcome.status).toBe(200);
      expect(db.reviewDecisions("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("deletes the Keep row of a swap, and Undo does not bring it back", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      const cut = db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), "cut");
      expect(cut.status).toBe(200);
      if (cut.status !== 200) throw new Error("the cut must succeed");
      db.recordKeepDecision(
        {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beatId: "b0",
          rangesFingerprint: "fp-1",
        },
        NOW,
      );

      const swap = db.applyOperation(
        swapRequest(
          sequenceId,
          1,
          "op-swap",
          [{ itemId: "op-cut:1", inSeconds: 2, outSeconds: 3 }],
          [{ itemId: "op-cut:2", inSeconds: 3, outSeconds: 5 }],
          { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
        ),
        "Swap beat 1",
      );
      expect(swap.status).toBe(200);
      expect(db.reviewDecisions("take-1")).toEqual([]);

      const undo = db.applyOperation(
        { opId: "op-undo", sequenceId, expectedRevision: 2, op: { kind: "undo" } },
        null,
      );
      expect(undo.status).toBe(200);
      expect(db.reviewDecisions("take-1")).toEqual([]);

      const redo = db.applyOperation(
        { opId: "op-redo", sequenceId, expectedRevision: 3, op: { kind: "redo" } },
        null,
      );
      expect(redo.status).toBe(200);
      expect(db.reviewDecisions("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rolls the operation back when deleting the Keep row fails", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      const cut = db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), "cut");
      expect(cut.status).toBe(200);
      db.recordKeepDecision(
        {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beatId: "b0",
          rangesFingerprint: "fp-1",
        },
        NOW,
      );

      const trigger = raw(root);
      try {
        trigger.exec(
          "CREATE TRIGGER fail_keep_delete BEFORE DELETE ON review_decisions BEGIN SELECT RAISE(ABORT, 'injected keep delete failure'); END;",
        );
      } finally {
        trigger.close();
      }

      expect(() =>
        db.applyOperation(
          swapRequest(
            sequenceId,
            1,
            "op-swap",
            [{ itemId: "op-cut:1", inSeconds: 2, outSeconds: 3 }],
            [{ itemId: "op-cut:2", inSeconds: 3, outSeconds: 5 }],
            { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
          ),
          "Swap beat 1",
        ),
      ).toThrow(/injected keep delete failure/);

      expect(db.view().revision).toBe(1);
      expect(operationCount(root)).toBe(1);
      expect(db.reviewDecisions("take-1")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("answers 409 and changes no log entry for a stale revision", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), "cut");
      const stale = db.applyOperation(cutRequest(sequenceId, 0, "op-stale"), "cut");
      expect(stale).toEqual({ status: 409, code: "stale-revision", revision: 1 });
      expect(operationCount(root)).toBe(1);
      expect(db.view().revision).toBe(1);
      expect(db.view().items).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it("answers 422 and changes no log entry for a refused operation", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const refused = db.applyOperation(
        cutRequest(sequenceId, 0, "op-outside", 20, 21),
        "cut",
      );
      expect(refused).toMatchObject({ status: 422, code: "invalid-operation" });
      expect(operationCount(root)).toBe(0);
      expect(db.view().revision).toBe(0);
    } finally {
      db.close();
    }
  });

  it("answers 422 for a request on another sequence", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const outcome = db.applyOperation(cutRequest("seq_other", 0, "op-other"), "cut");
      expect(outcome).toMatchObject({ status: 422, code: "invalid-operation" });
      expect(operationCount(root)).toBe(0);
      expect(db.stateAt(sequenceId, 0)?.items).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("answers 422 no-source for a project with no active source", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const outcome = db.applyOperation(cutRequest("seq_none", 0, "op-none"), "cut");
      expect(outcome).toEqual({
        status: 422,
        code: "no-source",
        message: expect.any(String),
      });
      expect(operationCount(root)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("replays a known opId and appends nothing", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const request = cutRequest(sequenceId, 0, "op-cut");
      const first = db.applyOperation(request, "cut");
      expect(first.status).toBe(200);
      const replay = db.applyOperation(request, "cut");
      expect(replay.status).toBe(200);
      if (replay.status !== 200) throw new Error("the replay must succeed");
      expect(replay.replayed).toBe(true);
      expect(replay.view.revision).toBe(1);
      expect(operationCount(root)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("keeps undo and redo through close and open", () => {
    const root = tempRoot();
    let db: ProjectDb = ProjectDb.create(root, { name: "Demo", now: NOW });
    const added = db.addSource(sourceOf(), NOW);
    const { sequenceId } = added;
    try {
      const cut = db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), 'cut "three"');
      expect(cut.status).toBe(200);
      if (cut.status !== 200) throw new Error("the cut must succeed");
      const cutItems = cut.view.items;
      const undone = db.applyOperation(
        { opId: "op-undo", sequenceId, expectedRevision: 1, op: { kind: "undo" } },
        null,
      );
      expect(undone.status).toBe(200);
      if (undone.status !== 200) throw new Error("the undo must succeed");
      expect(undone.view.revision).toBe(2);
      expect(undone.view.undo).toBeNull();
      expect(undone.view.redo).toEqual({ label: 'cut "three"' });
      expect(undone.view.items).toEqual([
        { kind: "clip", id: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 10 },
      ]);
      db.close();

      db = ProjectDb.open(root);
      const reopened = db.view();
      expect(reopened.revision).toBe(2);
      expect(reopened.redo).toEqual({ label: 'cut "three"' });
      const redone = db.applyOperation(
        { opId: "op-redo", sequenceId, expectedRevision: 2, op: { kind: "redo" } },
        null,
      );
      expect(redone.status).toBe(200);
      if (redone.status !== 200) throw new Error("the redo must succeed");
      expect(redone.view.revision).toBe(3);
      expect(redone.view.items).toEqual(cutItems);
      expect(redone.view.redo).toBeNull();
    } finally {
      db.close();
    }
  });

  it("clears redo after a new edit", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), "cut");
      db.applyOperation(
        { opId: "op-undo", sequenceId, expectedRevision: 1, op: { kind: "undo" } },
        null,
      );
      expect(db.view().redo).toEqual({ label: "cut" });
      const fresh = db.applyOperation(cutRequest(sequenceId, 2, "op-cut-2", 5, 6), "cut again");
      expect(fresh.status).toBe(200);
      if (fresh.status !== 200) throw new Error("the cut must succeed");
      expect(fresh.view.redo).toBeNull();
      expect(fresh.view.undo).toEqual({ label: "cut again" });
      expect(fresh.view.revision).toBe(3);
    } finally {
      db.close();
    }
  });

  it("refuses undo with nothing to undo and redo with nothing to redo", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const undo = db.applyOperation(
        { opId: "op-undo", sequenceId, expectedRevision: 0, op: { kind: "undo" } },
        null,
      );
      expect(undo).toMatchObject({ status: 422, code: "nothing-to-undo" });
      db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), "cut");
      const redo = db.applyOperation(
        { opId: "op-redo", sequenceId, expectedRevision: 1, op: { kind: "redo" } },
        null,
      );
      expect(redo).toMatchObject({ status: 422, code: "nothing-to-redo" });
      expect(operationCount(root)).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb.stateAt", () => {
  it("folds each revision and refuses an unknown one", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const initial = db.stateAt(sequenceId, 0);
      expect(initial?.items).toEqual([
        { kind: "clip", id: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 10 },
      ]);
      db.applyOperation(cutRequest(sequenceId, 0, "op-cut"), "cut");
      expect(db.stateAt(sequenceId, 1)?.items).toEqual([
        { kind: "clip", id: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 2 },
        { kind: "removed", id: "op-cut:1", inSeconds: 2, outSeconds: 3 },
        { kind: "clip", id: "op-cut:2", inSeconds: 3, outSeconds: 10 },
      ]);
      db.applyOperation(
        { opId: "op-undo", sequenceId, expectedRevision: 1, op: { kind: "undo" } },
        null,
      );
      expect(db.stateAt(sequenceId, 2)?.items).toEqual(initial?.items);
      expect(db.stateAt(sequenceId, 3)).toBeNull();
      expect(db.stateAt("seq_unknown", 0)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb.view performance", () => {
  it("reads the view of a 2,000-operation log in under 50 ms", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const added = db.addSource(sourceOf({ durationSeconds: 500 }), NOW);
      const sequenceId = added.sequenceId;

      for (let index = 0; index < 2000; index += 1) {
        const view = db.view();
        const clip = view.items.find((item) => item.kind === "clip");
        if (view.sequenceId === null || clip === undefined || clip.kind !== "clip") {
          throw new Error(`the sequence is not editable at operation ${index}`);
        }
        const outcome = db.applyOperation(
          {
            opId: `perf-${index}`,
            sequenceId: view.sequenceId,
            expectedRevision: view.revision,
            op: {
              kind: "cut",
              targets: [
                {
                  itemId: clip.id,
                  inSeconds: clip.inSeconds,
                  outSeconds: clip.inSeconds + 0.1,
                },
              ],
            },
          },
          "cut",
        );
        if (outcome.status !== 200) {
          throw new Error(`the cut at ${index} was refused: ${JSON.stringify(outcome)}`);
        }
      }

      const samples: number[] = [];
      for (let index = 0; index < 5; index += 1) {
        const start = performance.now();
        const view = db.view();
        samples.push(performance.now() - start);
        expect(view.revision).toBe(2000);
        expect(view.sequenceId).toBe(sequenceId);
        expect(view.undo).toEqual({ label: "cut" });
      }

      samples.sort((a, b) => a - b);
      const median = samples[Math.floor(samples.length / 2)] ?? Number.POSITIVE_INFINITY;
      expect(median).toBeLessThan(50);
    } finally {
      db.close();
    }
  }, 240_000);
});

describe("ProjectDb freezes", () => {
  it("records the latest freeze", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      db.recordFreeze(
        { sequenceId, revision: 0, fingerprint: "fp-0", cutlist: { cuts: [] } },
        NOW,
      );
      expect(db.latestFreeze(sequenceId)).toEqual({
        revision: 0,
        fingerprint: "fp-0",
        cutlist: { cuts: [] },
        createdAt: "2026-11-28T09:00:00.000Z",
      });
      db.recordFreeze(
        { sequenceId, revision: 1, fingerprint: "fp-1", cutlist: { cuts: [1] } },
        NOW,
      );
      expect(db.latestFreeze(sequenceId)).toMatchObject({ revision: 1, fingerprint: "fp-1" });
      expect(db.latestFreeze("seq_unknown")).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("checkLinkedSource", () => {
  function storedSource(overrides: Partial<SourceRow> = {}): SourceRow {
    return {
      id: "src_test",
      createdAt: NOW().toISOString(),
      origin: "recording",
      mediaHash: null,
      ...sourceOf(),
      ...overrides,
    };
  }

  /** A real file outside the project, plus the source row that links it. */
  function linkedSource(root: string, bytes = "linked-media"): { file: string; source: SourceRow } {
    const file = path.join(root, "linked.mp4");
    writeFileSync(file, bytes);
    const info = statSync(file);
    return {
      file,
      source: storedSource({
        contentHash: HASH_B,
        path: file,
        mode: "external",
        sizeBytes: info.size,
        mtimeMs: Math.round(info.mtimeMs),
      }),
    };
  }

  it("accepts a copied source without touching the disk", async () => {
    const root = tempRoot();

    await expect(checkLinkedSource(root, storedSource())).resolves.toEqual({ ok: true });
  });

  it("accepts a linked source whose file still matches", async () => {
    const root = tempRoot();
    const { source } = linkedSource(root);

    await expect(checkLinkedSource(root, source)).resolves.toEqual({ ok: true });
  });

  it("rejects a linked source whose file is missing", async () => {
    const root = tempRoot();
    const { file, source } = linkedSource(root);
    rmSync(file);

    await expect(checkLinkedSource(root, source)).resolves.toEqual({
      ok: false,
      message: LINKED_SOURCE_MISSING_MESSAGE,
    });
  });

  it("rejects a linked source whose file changed size", async () => {
    const root = tempRoot();
    const { file, source } = linkedSource(root);
    appendFileSync(file, "extra bytes");

    await expect(checkLinkedSource(root, source)).resolves.toEqual({
      ok: false,
      message: LINKED_SOURCE_CHANGED_MESSAGE,
    });
  });

  it("rejects a linked source whose file changed mtime", async () => {
    const root = tempRoot();
    const { file, source } = linkedSource(root);
    utimesSync(file, new Date(), new Date(1_700_000_100_000));

    await expect(checkLinkedSource(root, source)).resolves.toEqual({
      ok: false,
      message: LINKED_SOURCE_CHANGED_MESSAGE,
    });
  });
});

describe("ProjectDb source origin", () => {
  it("defaults a new source to recording with no media hash", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const added = db.addSource(sourceOf(), NOW);

      expect(added.source.origin).toBe("recording");
      expect(added.source.mediaHash).toBeNull();
      expect(db.source(added.source.id)).toMatchObject({
        origin: "recording",
        mediaHash: null,
      });
    } finally {
      db.close();
    }
  });

  it("refuses to activate a preview source and keeps the recording active", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const recording = db.addSource(sourceOf(), NOW);

      expect(
        errorCode(() =>
          db.addSource(
            sourceOf({
              contentHash: `preview:${HASH_B}`,
              origin: "preview",
              mediaHash: HASH_A,
            }),
            NOW,
            { activate: true },
          ),
        ),
      ).toBe("preview-not-a-recording");
      expect(db.project().activeSourceId).toBe(recording.source.id);
      expect(db.sourceByHash(`preview:${HASH_B}`)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("stores a preview source next to the same bytes as a recording", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const recording = db.addSource(sourceOf({ contentHash: HASH_A }), NOW);
      const preview = db.addPreviewSource(
        {
          previewIdentity: HASH_B,
          mediaHash: HASH_A,
          path: "cache/preview.wav",
          sizeBytes: 512,
          mtimeMs: 1_700_000_100_000,
          durationSeconds: 4,
        },
        NOW,
      );

      expect(preview.reused).toBe(false);
      expect(preview.source).toMatchObject({
        contentHash: `preview:${HASH_B}`,
        origin: "preview",
        mediaHash: HASH_A,
        mode: "copy",
        hasVideo: false,
        hasAudio: true,
      });
      expect(preview.sequenceId).not.toBe(recording.sequenceId);
      expect(db.project().activeSourceId).toBe(recording.source.id);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM sources"))).toBe(2);
    } finally {
      db.close();
    }
  });

  it("refuses to activate a take whose source is a preview", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const recording = db.addSource(sourceOf(), NOW);
      const preview = db.addPreviewSource(
        {
          previewIdentity: HASH_B,
          mediaHash: HASH_A,
          path: "cache/preview.wav",
          sizeBytes: 512,
          mtimeMs: 1_700_000_100_000,
          durationSeconds: 4,
        },
        NOW,
      );
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: preview.source.id });

      expect(errorCode(() => db.activateTakeSource("take-1"))).toBe("preview-not-a-recording");
      expect(db.project().activeSourceId).toBe(recording.source.id);
    } finally {
      db.close();
    }
  });

  it("reads and replaces the preview pointer without activating the preview", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const recording = db.addSource(sourceOf(), NOW);
      const preview = db.addPreviewSource(
        {
          previewIdentity: HASH_B,
          mediaHash: HASH_A,
          path: "cache/preview.wav",
          sizeBytes: 512,
          mtimeMs: 1_700_000_100_000,
          durationSeconds: 4,
        },
        NOW,
      );
      expect(db.previewPointer()).toBeNull();

      const pointer = {
        sourceId: preview.source.id,
        sequenceId: preview.sequenceId,
        transcriptVersion: 1,
        scriptRevision: HASH_A,
        settingsHash: HASH_B,
        orderedKeysHash: HASH_A,
        beatKeysHash: HASH_B,
        bytesHash: HASH_A,
        timingHash: HASH_B,
        previewIdentity: HASH_B,
        snapshotJson: "[]",
      };
      db.setPreviewPointer(pointer, NOW);

      expect(db.previewPointer()).toMatchObject(pointer);
      expect(db.project().activeSourceId).toBe(recording.source.id);

      const replaced = { ...pointer, scriptRevision: HASH_B, transcriptVersion: 2 };
      db.setPreviewPointer(replaced, NOW);
      expect(db.previewPointer()).toMatchObject(replaced);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM preview_sources"))).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb editor script", () => {
  it("saves and replaces the editor script row", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", id: "p-1", now: NOW });
    try {
      const first = scriptSnapshot("Hello.\nWorld.");
      const firstRevision = hashScriptSnapshot(first.snapshotJson);
      const firstSettings = JSON.stringify({ speed: 1.1 });
      const firstSettingsHash = createHash("sha256").update(firstSettings).digest("hex");

      const saved = db.saveEditorScript(
        {
          scriptText: "Hello.\nWorld.",
          snapshotJson: first.snapshotJson,
          scriptRevision: firstRevision,
          speechSettingsJson: firstSettings,
          settingsHash: firstSettingsHash,
        },
        NOW,
      );

      expect(saved).toEqual({
        projectId: "p-1",
        scriptText: "Hello.\nWorld.",
        snapshotJson: first.snapshotJson,
        scriptRevision: firstRevision,
        speechSettingsJson: firstSettings,
        settingsHash: firstSettingsHash,
        updatedAt: NOW().toISOString(),
      });
      expect(db.editorScript()).toEqual(saved);

      const second = scriptSnapshot("Only one.");
      const replaced = db.saveEditorScript(
        {
          scriptText: "Only one.",
          snapshotJson: second.snapshotJson,
          scriptRevision: hashScriptSnapshot(second.snapshotJson),
          speechSettingsJson: "{}",
          settingsHash: createHash("sha256").update("{}").digest("hex"),
        },
        () => new Date("2026-11-29T10:00:00.000Z"),
      );

      expect(replaced.scriptText).toBe("Only one.");
      expect(replaced.updatedAt).toBe("2026-11-29T10:00:00.000Z");
      expect(db.editorScript()).toEqual(replaced);
    } finally {
      db.close();
    }
  });

  it("returns null before the first editor save and refuses an invalid snapshot", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(db.editorScript()).toBeNull();
      expect(
        errorCode(() =>
          db.saveEditorScript({
            scriptText: "Hi.",
            snapshotJson: "{}",
            scriptRevision: "a".repeat(64),
            speechSettingsJson: "{}",
            settingsHash: "b".repeat(64),
          }),
        ),
      ).toBe("invalid-document");
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb voice consent", () => {
  it("starts empty and records consent for the stored voice", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(db.voice()).toEqual({ voiceId: null, voiceConsentAt: null });

      expect(db.setVoiceId("  moss_audio_1  ")).toEqual({
        voiceId: "moss_audio_1",
        voiceConsentAt: null,
      });
      expect(db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW)).toEqual({
        voiceId: "moss_audio_1",
        voiceConsentAt: NOW().toISOString(),
      });
    } finally {
      db.close();
    }
  });

  it("refuses consent without a voice and a different sentence", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(errorCode(() => db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW))).toBe(
        "invalid-document",
      );

      db.setVoiceId("moss_audio_1");
      expect(errorCode(() => db.recordVoiceConsent("I accept.", NOW))).toBe("invalid-document");
      expect(db.voice().voiceConsentAt).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps consent for the same voice and clears it on a change", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.setVoiceId("moss_audio_1");
      db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW);
      const consented = db.voice();
      expect(consented.voiceConsentAt).toBe(NOW().toISOString());

      expect(db.setVoiceId("moss_audio_1")).toEqual(consented);
      expect(db.setVoiceId("moss_audio_2")).toEqual({
        voiceId: "moss_audio_2",
        voiceConsentAt: null,
      });

      db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW);
      expect(db.setVoiceId(null)).toEqual({ voiceId: null, voiceConsentAt: null });
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb speech schema", () => {
  it("creates every speech table and keeps the documented constraints", () => {
    const root = tempRoot();
    ProjectDb.create(root, { name: "Demo", now: NOW }).close();
    const db = raw(root);
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row["name"]));
      expect(tables).toEqual(
        expect.arrayContaining([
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
      const requestColumns = db
        .prepare("PRAGMA table_info(speech_requests)")
        .all()
        .map((row) => String(row["name"]));
      expect(requestColumns).toEqual(
        expect.arrayContaining(["sent_at", "voice_fee_incurred", "failure_revision"]),
      );
      const partColumns = db
        .prepare("PRAGMA table_info(speech_quote_parts)")
        .all()
        .map((row) => String(row["name"]));
      expect(partColumns).toContain("failure_revision");

      db.prepare(
        "INSERT INTO speech_pricing (model, revision, currency, usd_per_character, first_use_fee_usd, approved_by, approved_at) VALUES (?, 1, 'USD', 0.0001, 0.01, 'owner', ?)",
      ).run("speech-2.8-hd", NOW().toISOString());
      expect(() =>
        db
          .prepare(
            "INSERT INTO speech_pricing (model, revision, currency, usd_per_character, first_use_fee_usd, approved_by, approved_at) VALUES (?, 0, 'USD', 0.0001, 0.01, 'owner', ?)",
          )
          .run("bad-model", NOW().toISOString()),
      ).toThrow();

      db.prepare(
        "INSERT INTO speech_live_languages (language, model, probe_id, approved_by, approved_at) VALUES ('en', 'speech-2.8-hd', 'probe-1', 'owner', ?)",
      ).run(NOW().toISOString());
      expect(() =>
        db
          .prepare(
            "INSERT INTO speech_live_languages (language, model, probe_id, approved_by, approved_at) VALUES ('fr', 'speech-2.8-hd', 'probe-2', 'owner', ?)",
          )
          .run(NOW().toISOString()),
      ).toThrow();

      db.prepare(
        "INSERT INTO speech_live_texts (text_hash, language, approved_by, approved_at) VALUES (?, 'th', 'owner', ?)",
      ).run("c".repeat(64), NOW().toISOString());
      expect(() =>
        db
          .prepare(
            "INSERT INTO speech_live_texts (text_hash, language, approved_by, approved_at) VALUES (?, 'en', 'owner', ?)",
          )
          .run("d".repeat(64), NOW().toISOString()),
      ).toThrow();

      db.prepare(
        `INSERT INTO speech_quotes
           (id, project_id, purpose, kind, voice_id, model, language, context_json,
            context_hash, characters, part_count, beat_count, ordered_keys_hash,
            quote_hash, pricing_revision, voice_consent_at, price_cents,
            confirmed_price_cents, currency, breakdown_json, created_at, expires_at)
         VALUES ('q1', 'p1', 'preview', 'batch', 'v1', 'speech-2.8-hd', 'en', '{}',
                 ?, 10, 1, 1, ?, ?, 1, ?, 5, 3, 'USD', '{}', ?, ?)`,
      ).run(
        "e".repeat(64),
        "f".repeat(64),
        "a".repeat(64),
        NOW().toISOString(),
        NOW().toISOString(),
        NOW().toISOString(),
      );
      db.prepare(
        "INSERT INTO speech_quote_parts (quote_id, request_key, first_ordinal, text, settings_json, characters, price_cents, confirmed_price_cents, cached) VALUES ('q1', 'k1', 0, 'Hello.', '{}', 6, 5, 3, 0)",
      ).run();
      db.prepare(
        "INSERT INTO speech_quote_beats (quote_id, ordinal, beat_id, request_key) VALUES ('q1', 0, 'b0', 'k1')",
      ).run();

      expect(
        db.prepare("SELECT confirmed_price_cents FROM speech_quotes WHERE id = 'q1'").get(),
      ).toEqual({
        confirmed_price_cents: 3,
      });
      expect(
        db.prepare("SELECT request_key FROM speech_quote_beats WHERE quote_id = 'q1'").get(),
      ).toEqual({
        request_key: "k1",
      });

      db.prepare(
        `INSERT INTO speech_requests
           (request_key, provider, project_id, voice_id, model, language, text,
            settings_json, characters, status, charge_state, created_at, updated_at)
         VALUES ('k1', 'minimax', 'p1', 'v1', 'speech-2.8-hd', 'en', 'Hello.', '{}', 6, 'reserved', 'none', ?, ?)`,
      ).run(NOW().toISOString(), NOW().toISOString());
      expect(() =>
        db
          .prepare(
            `INSERT INTO speech_requests
               (request_key, provider, project_id, voice_id, model, language, text,
                settings_json, characters, status, charge_state, created_at, updated_at)
             VALUES ('k2', 'minimax', 'p1', 'v1', 'speech-2.8-hd', 'en', 'Hello.', '{}', 6, 'new', 'none', ?, ?)`,
          )
          .run(NOW().toISOString(), NOW().toISOString()),
      ).toThrow();

      db.prepare(
        `INSERT INTO speech_assets
           (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate, channels, created_at)
         VALUES ('asset-1', 'fake', 'provider', 'assets/speech/asset-1.wav', 'audio/wav', 1.2, 44100, 1, ?)`,
      ).run(NOW().toISOString());
      expect(() =>
        db
          .prepare(
            `INSERT INTO speech_assets
               (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate, channels, created_at)
             VALUES ('asset-2', 'other', 'provider', 'assets/speech/asset-2.wav', 'audio/wav', 1.2, 44100, 1, ?)`,
          )
          .run(NOW().toISOString()),
      ).toThrow();

      db.prepare(
        `INSERT INTO hear_records
           (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
            targets_json, text_hash, settings_hash, asset_id, provider_asset_id,
            duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
         VALUES ('h1', 'p1', 's1', 'q1', 1, 0, '[]', ?, ?, 'asset-1', 'asset-1',
                 1.2, '[]', 0, ?, ?)`,
      ).run("a".repeat(64), "b".repeat(64), NOW().toISOString(), NOW().toISOString());
      expect(db.prepare("SELECT asset_id FROM hear_records WHERE heard_id = 'h1'").get()).toEqual({
        asset_id: "asset-1",
      });
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb language", () => {
  it("stores 'auto' in a new project", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(db.projectLanguage()).toBe("auto");
      expect(userVersion(root)).toBe(PROJECT_DB_VERSION);
    } finally {
      db.close();
    }
  });

  it("stores and reads the project language", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(db.setProjectLanguage("th")).toBe("th");
      expect(db.projectLanguage()).toBe("th");
    } finally {
      db.close();
    }
    const reopened = ProjectDb.open(root);
    try {
      expect(reopened.projectLanguage()).toBe("th");
      expect(reopened.setProjectLanguage("en")).toBe("en");
    } finally {
      reopened.close();
    }
  });

  it("refuses a language outside th, en and auto", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(errorCode(() => db.setProjectLanguage("fr" as never))).toBe("invalid-document");
      expect(errorCode(() => db.setProjectLanguage("" as never))).toBe("invalid-document");
      expect(db.projectLanguage()).toBe("auto");
    } finally {
      db.close();
    }
  });
});

const SCRIPT_JSON = JSON.stringify([
  { beatId: "b0", text: "First beat." },
  { beatId: "b1", text: "Second beat." },
]);
const SCRIPT_REVISION = createHash("sha256").update(SCRIPT_JSON).digest("hex");

function takeInput(overrides: Partial<NewTake> = {}): NewTake {
  return {
    id: "take-1",
    uploadPath: "assets/takes/take-1.webm",
    scriptJson: SCRIPT_JSON,
    language: "th",
    recordedSeconds: 12.5,
    ...overrides,
  };
}

function markerInput(overrides: Partial<NewTakeMarker> = {}): NewTakeMarker {
  return {
    seq: 0,
    kind: "start",
    beatId: "b0",
    attempt: 1,
    recordedSeconds: 0,
    ...overrides,
  };
}

describe("ProjectDb takes", () => {
  it("creates a take at the uploaded step with its script revision", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const row = db.addTake(takeInput(), NOW);
      expect(row).toEqual({
        id: "take-1",
        sourceId: null,
        uploadPath: "assets/takes/take-1.webm",
        normalizedPath: null,
        scriptJson: SCRIPT_JSON,
        scriptRevision: SCRIPT_REVISION,
        language: "th",
        recordedSeconds: 12.5,
        draftStep: "uploaded",
        draftError: null,
        draftErrorCode: null,
        draftTranscriptVersion: null,
        draftFirstRevision: null,
        draftLastRevision: null,
        createdAt: "2026-11-28T09:00:00.000Z",
      });
      expect(db.take("take-1")).toEqual(row);
      expect(db.take("take-missing")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("lists takes newest first", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput({ id: "take-old" }), () => new Date("2026-11-28T08:00:00.000Z"));
      db.addTake(takeInput({ id: "take-new" }), () => new Date("2026-11-28T09:00:00.000Z"));
      expect(db.listTakes().map((take) => take.id)).toEqual(["take-new", "take-old"]);
    } finally {
      db.close();
    }
  });

  it("refuses a bad take input", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      expect(errorCode(() => db.addTake(takeInput({ id: "  " }), NOW))).toBe("invalid-document");
      expect(errorCode(() => db.addTake(takeInput({ uploadPath: "" }), NOW))).toBe(
        "invalid-document",
      );
      expect(errorCode(() => db.addTake(takeInput({ language: "fr" as never }), NOW))).toBe(
        "invalid-document",
      );
      expect(errorCode(() => db.addTake(takeInput({ recordedSeconds: 0 }), NOW))).toBe(
        "invalid-document",
      );
      expect(errorCode(() => db.addTake(takeInput({ scriptJson: "not json" }), NOW))).toBe(
        "invalid-document",
      );
      expect(errorCode(() => db.addTake(takeInput({ scriptJson: "[]" }), NOW))).toBe(
        "invalid-document",
      );
      expect(
        errorCode(() =>
          db.addTake(takeInput({ scriptJson: JSON.stringify([{ beatId: "b0" }]) }), NOW),
        ),
      ).toBe("invalid-document");
      expect(
        errorCode(() =>
          db.addTake(
            takeInput({
              scriptJson: JSON.stringify([
                { beatId: "b0", text: "One" },
                { beatId: "b0", text: "Two" },
              ]),
            }),
            NOW,
          ),
        ),
      ).toBe("invalid-document");

      db.addTake(takeInput(), NOW);
      expect(errorCode(() => db.addTake(takeInput(), NOW))).toBe("conflict");
      expect(db.listTakes()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("commits each completed step with its artifact", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      const transcript = db.addTranscriptVersion(
        source.id,
        { engine: "whisper", language: "th", words: WORDS },
        NOW,
      );
      db.addTake(takeInput(), NOW);

      expect(
        db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" }),
      ).toMatchObject({
        normalizedPath: "cache/take-1.wav",
        draftStep: "normalized",
        draftError: null,
      });
      expect(db.completeStep("take-1", { step: "registered", sourceId: source.id })).toMatchObject({
        sourceId: source.id,
        draftStep: "registered",
      });
      expect(
        db.completeStep("take-1", { step: "transcribed", transcriptVersion: transcript.version }),
      ).toMatchObject({ draftStep: "transcribed", draftTranscriptVersion: 1 });
      expect(
        errorCode(() =>
          db.completeStep("take-1", { step: "drafted", firstRevision: 0, lastRevision: 0 }),
        ),
      ).toBe("conflict");
      expect(db.take("take-1")).toMatchObject({ draftStep: "transcribed" });
    } finally {
      db.close();
    }

    const reopened = ProjectDb.open(root);
    try {
      expect(reopened.take("take-1")).toMatchObject({
        draftStep: "transcribed",
        normalizedPath: "cache/take-1.wav",
        draftTranscriptVersion: 1,
      });
    } finally {
      reopened.close();
    }
  });

  it("records a skipped take with its reused source", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });
      expect(db.completeStep("take-1", { step: "skipped", sourceId: source.id })).toMatchObject({
        draftStep: "skipped",
        sourceId: source.id,
      });
      expect(
        errorCode(() =>
          db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/late.wav" }),
        ),
      ).toBe("conflict");
    } finally {
      db.close();
    }
  });

  it("refuses a step that goes backwards", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });

      expect(
        errorCode(() =>
          db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/again.wav" }),
        ),
      ).toBe("conflict");
      expect(db.take("take-1")).toMatchObject({
        draftStep: "registered",
        normalizedPath: "cache/take-1.wav",
      });
    } finally {
      db.close();
    }
  });

  it("refuses a step with a missing artifact or an unknown take", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      expect(
        errorCode(() =>
          db.completeStep("take-missing", { step: "normalized", normalizedPath: "cache/x.wav" }),
        ),
      ).toBe("not-found");

      db.addTake(takeInput(), NOW);
      expect(
        errorCode(() => db.completeStep("take-1", { step: "normalized", normalizedPath: "  " })),
      ).toBe("invalid-document");
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      expect(
        errorCode(() => db.completeStep("take-1", { step: "registered", sourceId: "src_missing" })),
      ).toBe("not-found");
      expect(db.take("take-1")).toMatchObject({ draftStep: "normalized", sourceId: null });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });
      expect(
        errorCode(() => db.completeStep("take-1", { step: "transcribed", transcriptVersion: 1 })),
      ).toBe("not-found");
      expect(db.take("take-1")).toMatchObject({
        draftStep: "registered",
        draftTranscriptVersion: null,
      });
    } finally {
      db.close();
    }
  });

  it("refuses the drafted step, a jump and a repeated step", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);

      expect(
        errorCode(() =>
          db.completeStep("take-1", { step: "drafted", firstRevision: 0, lastRevision: 0 }),
        ),
      ).toBe("conflict");
      expect(
        errorCode(() => db.completeStep("take-1", { step: "registered", sourceId: source.id })),
      ).toBe("conflict");
      expect(
        errorCode(() => db.completeStep("take-1", { step: "transcribed", transcriptVersion: 1 })),
      ).toBe("conflict");
      expect(
        errorCode(() => db.completeStep("take-1", { step: "skipped", sourceId: source.id })),
      ).toBe("conflict");
      expect(db.take("take-1")).toMatchObject({ draftStep: "uploaded", sourceId: null });

      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      expect(
        errorCode(() =>
          db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" }),
        ),
      ).toBe("conflict");
      expect(
        errorCode(() => db.completeStep("take-1", { step: "transcribed", transcriptVersion: 1 })),
      ).toBe("conflict");
      expect(
        errorCode(() => db.completeStep("take-1", { step: "skipped", sourceId: source.id })),
      ).toBe("conflict");
      expect(db.take("take-1")).toMatchObject({
        draftStep: "normalized",
        normalizedPath: "cache/take-1.wav",
      });
    } finally {
      db.close();
    }
  });

  it("records and clears a draft error sentence", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput(), NOW);
      expect(db.recordDraftError("take-1", "  Normalization failed.  ", "normalize")).toMatchObject(
        {
          draftError: "Normalization failed.",
          draftErrorCode: "normalize",
          draftStep: "uploaded",
        },
      );
      expect(errorCode(() => db.recordDraftError("take-1", "   ", "normalize"))).toBe(
        "invalid-document",
      );
      expect(errorCode(() => db.recordDraftError("take-1", "Failed.", "nope" as never))).toBe(
        "invalid-document",
      );
      expect(errorCode(() => db.recordDraftError("take-missing", "Failed.", "apply"))).toBe(
        "not-found",
      );

      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      expect(db.take("take-1")?.draftError).toBeNull();
      expect(db.take("take-1")?.draftErrorCode).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb recordTakeUpload", () => {
  const UPLOAD_MARKERS: NewTakeMarker[] = [
    { seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
    { seq: 1, kind: "retry", beatId: "b0", attempt: 2, recordedSeconds: 3.25 },
  ];

  it("stores the take with its markers in one transaction", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const row = db.recordTakeUpload({ take: takeInput(), markers: UPLOAD_MARKERS }, NOW);
      expect(row).toMatchObject({
        id: "take-1",
        draftStep: "uploaded",
        draftError: null,
        draftErrorCode: null,
      });
      expect(db.markers("take-1")).toEqual(
        UPLOAD_MARKERS.map((marker) => ({ takeId: "take-1", ...marker })),
      );
      expect(userVersion(root)).toBe(PROJECT_DB_VERSION);
    } finally {
      db.close();
    }
  });

  it("stores a refused take with its reason and no markers", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const row = db.recordTakeUpload(
        { take: takeInput(), error: "  The marker names an unknown beat b9.  " },
        NOW,
      );
      expect(row).toMatchObject({
        draftStep: "uploaded",
        draftError: "The marker names an unknown beat b9.",
      });
      expect(db.markers("take-1")).toEqual([]);
      expect(
        errorCode(() =>
          db.recordTakeUpload(
            { take: takeInput(), markers: UPLOAD_MARKERS, error: "refused" },
            NOW,
          ),
        ),
      ).toBe("invalid-document");
    } finally {
      db.close();
    }
  });

  it("replaces an existing take together with its markers", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.recordTakeUpload({ take: takeInput(), markers: UPLOAD_MARKERS }, NOW);
      const replaced = db.recordTakeUpload(
        {
          take: takeInput({
            uploadPath: "takes/take-1.v2.upload",
            scriptJson: JSON.stringify([{ beatId: "b0", text: "Second script." }]),
            recordedSeconds: 8,
          }),
          markers: [{ seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
        },
        NOW,
      );
      expect(replaced).toMatchObject({
        uploadPath: "takes/take-1.v2.upload",
        recordedSeconds: 8,
        scriptRevision: createHash("sha256")
          .update(JSON.stringify([{ beatId: "b0", text: "Second script." }]))
          .digest("hex"),
      });
      expect(db.markers("take-1")).toEqual([
        { takeId: "take-1", seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it("leaves no take row when a marker write fails", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    const rawDb = raw(root);
    try {
      rawDb.exec(
        "CREATE TRIGGER fail_marker BEFORE INSERT ON take_markers BEGIN SELECT RAISE(ABORT, 'injected marker failure'); END;",
      );
    } finally {
      rawDb.close();
    }
    try {
      expect(() =>
        db.recordTakeUpload({ take: takeInput(), markers: UPLOAD_MARKERS }, NOW),
      ).toThrow(/injected marker failure/);
      expect(db.take("take-1")).toBeNull();

      const retryDb = raw(root);
      try {
        retryDb.exec("DROP TRIGGER fail_marker");
      } finally {
        retryDb.close();
      }
      expect(
        db.recordTakeUpload({ take: takeInput(), markers: UPLOAD_MARKERS }, NOW),
      ).toMatchObject({ id: "take-1" });
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb take markers", () => {
  const MARKERS: NewTakeMarker[] = [
    { seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
    { seq: 1, kind: "retry", beatId: "b0", attempt: 2, recordedSeconds: 3.25 },
    { seq: 2, kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 7.5 },
  ];

  it("replaces and reads the markers of a take in order", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput(), NOW);
      const stored = db.replaceMarkers("take-1", MARKERS);
      expect(stored).toEqual(MARKERS.map((marker) => ({ takeId: "take-1", ...marker })));
      expect(db.markers("take-1")).toEqual(stored);

      const replaced = db.replaceMarkers("take-1", [MARKERS[0]!]);
      expect(replaced).toHaveLength(1);
      expect(db.markers("take-1")).toEqual(replaced);

      expect(db.replaceMarkers("take-1", [])).toEqual([]);
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses bad markers and keeps the stored ones", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput(), NOW);
      db.replaceMarkers("take-1", MARKERS);

      const refusals: NewTakeMarker[][] = [
        [markerInput({ seq: 1 })],
        [markerInput(), markerInput({ seq: 2, recordedSeconds: 1 })],
        [markerInput({ kind: "pause" as never })],
        [markerInput({ attempt: 0 })],
        [markerInput({ recordedSeconds: -1 })],
        [markerInput({ beatId: "  " })],
        [markerInput(), markerInput({ seq: 1, recordedSeconds: 0 })],
        [markerInput(), markerInput({ seq: 1, recordedSeconds: -0.5 })],
      ];
      for (const markers of refusals) {
        expect(errorCode(() => db.replaceMarkers("take-1", markers))).toBe("invalid-document");
      }
      expect(db.markers("take-1")).toEqual(
        MARKERS.map((marker) => ({ takeId: "take-1", ...marker })),
      );
      expect(errorCode(() => db.replaceMarkers("take-missing", []))).toBe("not-found");
      expect(errorCode(() => db.markers("take-missing"))).toBe("not-found");
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb transcription and skip steps", () => {
  function atRegistered(root: string) {
    const { db, source } = pairedProject(root);
    db.addTake(takeInput(), NOW);
    db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
    db.completeStep("take-1", { step: "registered", sourceId: source.id });
    return { db, source };
  }

  it("stores a transcript version and the transcribed step in one transaction", () => {
    const root = tempRoot();
    const { db, source } = atRegistered(root);
    try {
      const version = db.recordTranscription(
        "take-1",
        { engine: "whisper", language: "en", words: WORDS },
        NOW,
      );
      expect(version).toMatchObject({ id: `${source.id}:t1`, version: 1, engine: "whisper" });
      expect(db.take("take-1")).toMatchObject({
        draftStep: "transcribed",
        draftTranscriptVersion: 1,
        draftError: null,
      });
      expect(db.transcriptVersion(source.id, 1)).toEqual(version);
    } finally {
      db.close();
    }
  });

  it("rolls back the transcript when the step update fails", () => {
    const root = tempRoot();
    const { db, source } = atRegistered(root);
    const rawDb = raw(root);
    try {
      rawDb.exec(
        "CREATE TRIGGER fail_transcribed BEFORE UPDATE OF draft_step ON takes WHEN NEW.draft_step = 'transcribed' BEGIN SELECT RAISE(ABORT, 'injected step failure'); END;",
      );
    } finally {
      rawDb.close();
    }
    try {
      expect(() =>
        db.recordTranscription("take-1", { engine: "whisper", language: "en", words: WORDS }, NOW),
      ).toThrow(/injected step failure/);
      expect(db.transcriptVersion(source.id, 1)).toBeNull();
      expect(db.take("take-1")).toMatchObject({
        draftStep: "registered",
        draftTranscriptVersion: null,
      });
    } finally {
      db.close();
    }
  });

  it("commits the source association and the skipped step together", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.recordSkippedTake("take-1", source.id);
      expect(db.take("take-1")).toMatchObject({
        draftStep: "skipped",
        sourceId: source.id,
        draftError: null,
      });
    } finally {
      db.close();
    }
  });

  it("rolls back the skipped step and its source when the update fails", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    db.addTake(takeInput(), NOW);
    db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
    const rawDb = raw(root);
    try {
      rawDb.exec(
        "CREATE TRIGGER fail_skipped BEFORE UPDATE OF draft_step ON takes WHEN NEW.draft_step = 'skipped' BEGIN SELECT RAISE(ABORT, 'injected skip failure'); END;",
      );
    } finally {
      rawDb.close();
    }
    try {
      expect(() => db.recordSkippedTake("take-1", source.id)).toThrow(/injected skip failure/);
      expect(db.take("take-1")).toMatchObject({ draftStep: "normalized", sourceId: null });
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb.activateTakeSource", () => {
  it("makes the take's source active without adding a source", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      const second = db.addSource(sourceOf({ contentHash: HASH_B }), NOW);
      expect(db.project().activeSourceId).toBe(second.source.id);
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });

      expect(db.activateTakeSource("take-1")).toEqual({ sourceId: source.id });
      expect(db.project().activeSourceId).toBe(source.id);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM sources"))).toBe(2);
      expect(Number(scalar(root, "SELECT COUNT(*) AS total FROM sequences"))).toBe(2);
      expect(db.view().sequenceId).toBe(`seq_${HASH_A.slice(0, 12)}`);
    } finally {
      db.close();
    }
  });

  it("activates only when the active source still matches", () => {
    const root = tempRoot();
    const { db, source } = pairedProject(root);
    try {
      const second = db.addSource(sourceOf({ contentHash: HASH_B }), NOW);
      expect(db.project().activeSourceId).toBe(second.source.id);
      db.addTake(takeInput(), NOW);
      db.completeStep("take-1", { step: "normalized", normalizedPath: "cache/take-1.wav" });
      db.completeStep("take-1", { step: "registered", sourceId: source.id });

      expect(
        errorCode(() => db.activateTakeSource("take-1", { expectedActiveSourceId: source.id })),
      ).toBe("conflict");
      expect(db.project().activeSourceId).toBe(second.source.id);

      expect(db.activateTakeSource("take-1", { expectedActiveSourceId: second.source.id })).toEqual(
        { sourceId: source.id },
      );
      expect(db.project().activeSourceId).toBe(source.id);

      // null expects the project to still have no active source.
      expect(
        errorCode(() => db.activateTakeSource("take-1", { expectedActiveSourceId: null })),
      ).toBe("conflict");
      expect(db.project().activeSourceId).toBe(source.id);
    } finally {
      db.close();
    }
  });

  it("refuses a take without a source and an unknown take", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput(), NOW);
      expect(errorCode(() => db.activateTakeSource("take-1"))).toBe("not-found");
      expect(errorCode(() => db.activateTakeSource("take-missing"))).toBe("not-found");
      expect(db.project().activeSourceId).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb review decisions", () => {
  it("records, replaces and deletes a keep decision", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput(), NOW);
      const first = db.recordKeepDecision(
        {
          takeId: "take-1",
          scriptRevision: SCRIPT_REVISION,
          beatId: "b0",
          rangesFingerprint: "fp-1",
        },
        NOW,
      );
      expect(first).toEqual({
        takeId: "take-1",
        scriptRevision: SCRIPT_REVISION,
        beatId: "b0",
        choice: "keep",
        rangesFingerprint: "fp-1",
        decidedAt: "2026-11-28T09:00:00.000Z",
      });

      const second = db.recordKeepDecision(
        {
          takeId: "take-1",
          scriptRevision: SCRIPT_REVISION,
          beatId: "b0",
          rangesFingerprint: "fp-2",
        },
        () => new Date("2026-11-28T10:00:00.000Z"),
      );
      expect(second).toMatchObject({
        rangesFingerprint: "fp-2",
        decidedAt: "2026-11-28T10:00:00.000Z",
      });
      expect(db.reviewDecisions("take-1")).toEqual([second]);

      const other = db.recordKeepDecision(
        {
          takeId: "take-1",
          scriptRevision: SCRIPT_REVISION,
          beatId: "b1",
          rangesFingerprint: "fp-3",
        },
        NOW,
      );
      expect(db.reviewDecisions("take-1")).toEqual([second, other]);

      db.deleteKeepDecision("take-1", SCRIPT_REVISION, "b0");
      expect(db.reviewDecisions("take-1")).toEqual([other]);
      expect(() => db.deleteKeepDecision("take-1", SCRIPT_REVISION, "b0")).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("refuses a decision without a take, a beat or a fingerprint", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      db.addTake(takeInput(), NOW);
      const decision = {
        takeId: "take-1",
        scriptRevision: SCRIPT_REVISION,
        beatId: "b0",
        rangesFingerprint: "fp-1",
      };
      expect(
        errorCode(() => db.recordKeepDecision({ ...decision, takeId: "take-missing" }, NOW)),
      ).toBe("not-found");
      expect(errorCode(() => db.recordKeepDecision({ ...decision, beatId: "  " }, NOW))).toBe(
        "invalid-document",
      );
      expect(
        errorCode(() => db.recordKeepDecision({ ...decision, rangesFingerprint: "" }, NOW)),
      ).toBe("invalid-document");
      expect(errorCode(() => db.recordKeepDecision({ ...decision, scriptRevision: "" }, NOW))).toBe(
        "invalid-document",
      );
      expect(db.reviewDecisions("take-1")).toEqual([]);
      expect(errorCode(() => db.reviewDecisions("take-missing"))).toBe("not-found");
    } finally {
      db.close();
    }
  });
});

describe("stored operation states", () => {
  type RawRow = {
    seq: number;
    opId: string;
    op: Operation;
    label: string | null;
    stateJson: string;
  };

  function readRows(root: string): { rows: RawRow[]; stored: string } {
    const db = raw(root);
    try {
      const rows = db
        .prepare("SELECT seq, op_id, payload_json, label, state_json FROM operations ORDER BY seq")
        .all()
        .map((row) => ({
          seq: Number(row["seq"]),
          opId: String(row["op_id"]),
          op: JSON.parse(String(row["payload_json"])) as Operation,
          label: row["label"] === null ? null : String(row["label"]),
          stateJson: String(row["state_json"]),
        }));
      const stored = String(
        db.prepare("SELECT state_json FROM sequences").get()?.["state_json"] ?? "",
      );
      return { rows, stored };
    } finally {
      db.close();
    }
  }

  function foldAt(
    source: SourceRow,
    sequenceId: string,
    rows: readonly RawRow[],
    count: number,
  ): unknown {
    const entries: LogEntry[] = rows.slice(0, count).map((row) => ({
      seq: row.seq,
      opId: row.opId,
      op: row.op,
      label: row.label,
    }));
    return fold(initialState(source, sequenceId), entries, apply).state;
  }

  function cutFor(view: SequenceView): Operation | null {
    const clip = view.items.find((item) => item.kind === "clip");
    if (clip === undefined || clip.kind !== "clip") return null;
    const width = Math.min(0.4, clip.outSeconds - clip.inSeconds);
    if (width <= 0) return null;
    return {
      kind: "cut",
      targets: [{ itemId: clip.id, inSeconds: clip.inSeconds, outSeconds: clip.inSeconds + width }],
    };
  }

  function runRandomOp(db: ProjectDb, view: SequenceView, opId: string, roll: number): void {
    const cut = roll < 0.6 ? cutFor(view) : null;
    const op: Operation = cut ?? (roll < 0.8 ? { kind: "undo" } : { kind: "redo" });
    const outcome = db.applyOperation(
      {
        opId,
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        op,
      },
      "test",
    );
    if (outcome.status !== 200 && outcome.status !== 422) {
      throw new Error(`unexpected outcome ${outcome.status}`);
    }
  }

  it("keeps every stored state equal to the fold of the log", () => {
    let seed = 0x5eed;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) | 0;
      return ((seed >>> 16) & 0x7fff) / 0x8000;
    };

    for (let trial = 0; trial < 300; trial += 1) {
      const root = tempRoot();
      const { db, source, sequenceId } = pairedProject(root);
      try {
        let view = db.view();
        for (let step = 0; step < 12; step += 1) {
          runRandomOp(db, view, `t${trial}-${step}`, random());
          view = db.view();

          const { rows, stored } = readRows(root);
          const entries: LogEntry[] = rows.map((row) => ({
            seq: row.seq,
            opId: row.opId,
            op: row.op,
            label: row.label,
          }));
          const folded = fold(initialState(source, sequenceId), entries, apply);
          expect(JSON.parse(stored)).toEqual(folded.state);
          for (let index = 0; index < rows.length; index += 1) {
            expect(JSON.parse(rows[index]!.stateJson)).toEqual(
              foldAt(source, sequenceId, rows, index + 1),
            );
          }
        }
      } finally {
        db.close();
      }
    }
  }, 240_000);

  it("answers undo and redo far faster than a replay of the log (no replay)", () => {
    // Undo and redo read stored states; only the target lookup walks the log.
    // A replay applies every operation. Both run in this process, so machine
    // load affects both alike (S3-20).
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Timing", now: NOW });
    try {
      const { source, sequenceId } = db.addSource(sourceOf({ durationSeconds: 1000 }), NOW);
      for (let index = 0; index < 2000; index += 1) {
        const view = db.view();
        const cut = cutFor(view);
        if (cut === null || view.sequenceId === null) throw new Error("no clip to cut");
        const outcome = db.applyOperation(
          {
            opId: `t-${index}`,
            sequenceId: view.sequenceId,
            expectedRevision: view.revision,
            op: cut,
          },
          "cut",
        );
        if (outcome.status !== 200) throw new Error(`cut ${index} refused`);
      }

      const median = (values: number[]): number =>
        [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]!;
      const { rows } = readRows(root);
      const replayTimes: number[] = [];
      for (let index = 0; index < 5; index += 1) {
        const started = performance.now();
        foldAt(source, sequenceId, rows, rows.length);
        replayTimes.push(performance.now() - started);
      }

      const undoTimes: number[] = [];
      const redoTimes: number[] = [];
      for (let index = 0; index < 21; index += 1) {
        const view = db.view();
        const kind = index % 2 === 0 ? "undo" : "redo";
        const started = performance.now();
        const outcome = db.applyOperation(
          {
            opId: `h-${index}`,
            sequenceId: view.sequenceId!,
            expectedRevision: view.revision,
            op: { kind },
          },
          null,
        );
        const ms = performance.now() - started;
        if (outcome.status !== 200) throw new Error(`${kind} refused`);
        (kind === "undo" ? undoTimes : redoTimes).push(ms);
      }

      const replay = median(replayTimes);
      expect(median(undoTimes)).toBeLessThan(replay / 3);
      expect(median(redoTimes)).toBeLessThan(replay / 3);
    } finally {
      db.close();
    }
  }, 180_000);

  it("answers stateAt from the stored state of that revision", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      const first = db.view();
      runRandomOp(db, first, "s-1", 0.1);
      const second = db.view();
      runRandomOp(db, second, "s-2", 0.2);

      const { rows } = readRows(root);
      expect(rows.length).toBe(2);
      expect(db.stateAt(sequenceId, 0)).toEqual(initialState(source, sequenceId));
      expect(db.stateAt(sequenceId, 1)).toEqual(foldAt(source, sequenceId, rows, 1));
      expect(db.stateAt(sequenceId, 2)).toEqual(foldAt(source, sequenceId, rows, 2));
      expect(db.stateAt(sequenceId, 3)).toBeNull();
      expect(db.stateAt(sequenceId, -1)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("stores the pre-edit state for an undo and the post-edit state for a redo", () => {
    const root = tempRoot();
    const { db } = pairedProject(root);
    try {
      const first = db.view();
      runRandomOp(db, first, "h-1", 0.1);
      const second = db.view();
      runRandomOp(db, second, "h-2", 0.1);
      const { rows } = readRows(root);
      const stateAfterFirst = rows[0]!.stateJson;
      const stateAfterSecond = rows[1]!.stateJson;

      const undo = db.view();
      runRandomOp(db, undo, "h-3", 0.7);
      expect(readRows(root).stored).toBe(JSON.stringify(JSON.parse(stateAfterFirst)));

      const redo = db.view();
      runRandomOp(db, redo, "h-4", 0.9);
      expect(readRows(root).stored).toBe(stateAfterSecond);
      expect(readRows(root).rows[2]!.stateJson).toBe(stateAfterFirst);
      expect(readRows(root).rows[3]!.stateJson).toBe(stateAfterSecond);
    } finally {
      db.close();
    }
  });

  it("keeps the database usable after a view read", () => {
    const root = tempRoot();
    const { db, sequenceId } = pairedProject(root);
    try {
      const view = db.view();
      const outcome = db.applyOperation(
        { opId: "v-1", sequenceId, expectedRevision: view.revision, op: { kind: "undo" } },
        null,
      );
      expect(outcome.status).toBe(422);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb cleanup cuts (F3)", () => {
  function cleanupRequest(
    sequenceId: string,
    expectedRevision: number,
    opId: string,
    transcriptVersion: number,
    proposalIds: string[] = ["p1"],
  ): OperationRequest {
    return {
      opId,
      sequenceId,
      expectedRevision,
      op: {
        kind: "cut",
        targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }],
        cleanup: { transcriptVersion, proposalIds },
      },
    };
  }

  function transcribedProject(root: string) {
    const paired = pairedProject(root);
    paired.db.addTranscriptVersion(paired.source.id, { engine: "test", language: "en", words: WORDS });
    return paired;
  }

  it("applies a cut bound to the latest transcript version", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribedProject(root);
    try {
      const outcome = db.applyOperation(cleanupRequest(sequenceId, 0, "cleanup-1", 1), 'cut "two"');

      expect(outcome.status).toBe(200);
      expect(operationCount(root)).toBe(1);
      expect(db.view().revision).toBe(1);
    } finally {
      db.close();
    }
  });

  it("refuses a new transcript at the same revision with 409 and writes nothing", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = transcribedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS.slice(0, 3) });
      expect(db.view().revision).toBe(0);

      const outcome = db.applyOperation(cleanupRequest(sequenceId, 0, "cleanup-stale", 1), null);

      expect(outcome).toMatchObject({ status: 409, code: "stale-transcript" });
      expect(operationCount(root)).toBe(0);
      expect(db.view().revision).toBe(0);
    } finally {
      db.close();
    }
  });

  it("reports a stale revision before a stale transcript", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = transcribedProject(root);
    try {
      expect(db.applyOperation(cutRequest(sequenceId, 0, "plain", 0.5, 1), 'cut "one"').status).toBe(200);
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS });

      const outcome = db.applyOperation(cleanupRequest(sequenceId, 0, "cleanup-old", 1), null);

      expect(outcome).toMatchObject({ status: 409, code: "stale-revision", revision: 1 });
      expect(operationCount(root)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("checks the active sequence before the transcript version", () => {
    const root = tempRoot();
    const { db, source } = transcribedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS });

      const outcome = db.applyOperation(cleanupRequest("seq_other", 0, "cleanup-foreign", 1), null);

      expect(outcome).toMatchObject({ status: 422, code: "invalid-operation" });
      expect(operationCount(root)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("replays an identical request after a new transcript without writing again", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = transcribedProject(root);
    try {
      const request = cleanupRequest(sequenceId, 0, "cleanup-replay", 1);
      expect(db.applyOperation(request, 'cut "two"').status).toBe(200);
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS });

      const replay = db.applyOperation(request, 'cut "two"');

      expect(replay).toMatchObject({ status: 200, replayed: true });
      expect(operationCount(root)).toBe(1);
      expect(db.view().revision).toBe(1);
    } finally {
      db.close();
    }
  });

  it("runs the in-transaction check only after the version matches", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = transcribedProject(root);
    try {
      let calls = 0;
      const check = () => {
        calls += 1;
        return null;
      };
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS });

      const stale = db.applyOperation(
        cleanupRequest(sequenceId, 0, "cleanup-check-stale", 1),
        null,
        undefined,
        check,
      );
      expect(stale).toMatchObject({ status: 409, code: "stale-transcript" });
      expect(calls).toBe(0);

      const fresh = db.applyOperation(
        cleanupRequest(sequenceId, 0, "cleanup-check-fresh", 2),
        'cut "two"',
        undefined,
        check,
      );
      expect(fresh.status).toBe(200);
      expect(calls).toBe(1);
    } finally {
      db.close();
    }
  });

  it("writes nothing when the in-transaction check refuses the targets", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribedProject(root);
    try {
      const outcome = db.applyOperation(
        cleanupRequest(sequenceId, 0, "cleanup-targets", 1),
        null,
        undefined,
        () => "The cleanup targets changed.",
      );

      expect(outcome).toMatchObject({
        status: 422,
        code: "invalid-operation",
        message: "The cleanup targets changed.",
      });
      expect(operationCount(root)).toBe(0);
      expect(db.view().revision).toBe(0);
    } finally {
      db.close();
    }
  });

  it("does not bind an ordinary cut to the transcript version", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = transcribedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS });

      expect(db.applyOperation(cutRequest(sequenceId, 0, "plain-after-v2"), 'cut "two"').status).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb history and jump (Phase 3, F6-F7)", () => {
  // Planned API: `ProjectDb.applyJump(request: JumpRequest, options?: { now?: () => Date;
  // newId?: () => string }): ApplyOutcome`, and `SequenceView.history: HistoryEntry[]`.
  // A jump appends one ordinary undo or redo row per step, in one BEGIN IMMEDIATE transaction.
  function transcribed(root: string) {
    const paired = pairedProject(root);
    paired.db.addTranscriptVersion(paired.source.id, { engine: "test", language: "en", words: WORDS });
    return paired;
  }

  /** Cuts the clip that holds [inSeconds, outSeconds] and returns the new log seq. */
  function cutAt(root: string, db: ProjectDb, opId: string, inSeconds: number, outSeconds: number): number {
    const view = db.view();
    const clip = view.items.find(
      (item) => item.kind === "clip" && item.inSeconds <= inSeconds && item.outSeconds >= outSeconds,
    );
    if (clip === undefined || view.sequenceId === null) throw new Error("no clip holds the range");
    const outcome = db.applyOperation(
      {
        opId,
        sequenceId: view.sequenceId,
        expectedRevision: view.revision,
        op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds, outSeconds }] },
      },
      `cut ${opId}`,
      NOW,
    );
    if (outcome.status !== 200) throw new Error(`cut refused: ${JSON.stringify(outcome)}`);
    return Number(scalar(root, `SELECT seq FROM operations WHERE op_id = '${opId}'`));
  }

  function jumpRequest(sequenceId: string, expectedRevision: number, opId: string, targetSeq: number): JumpRequest {
    return { opId, sequenceId, expectedRevision, targetSeq };
  }

  function rows(root: string): { seq: number; revision: number; opId: string; kind: string; targetSeq: number | null }[] {
    const handle = raw(root);
    try {
      return handle
        .prepare("SELECT seq, revision, op_id AS opId, kind, target_seq AS targetSeq FROM operations ORDER BY seq")
        .all() as { seq: number; revision: number; opId: string; kind: string; targetSeq: number | null }[];
    } finally {
      handle.close();
    }
  }

  function counter(prefix: string): () => string {
    let next = 0;
    return () => {
      next += 1;
      return `${prefix}-${next}`;
    };
  }

  it("lists stored labels newest first with no invented time for legacy rows", () => {
    const root = tempRoot();
    const { db } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      const second = cutAt(root, db, "e2", 1.5, 2);
      expect(db.view().history).toEqual([
        { seq: second, label: "cut e2", atSeconds: null, state: "current" },
        { seq: first, label: "cut e1", atSeconds: null, state: "past" },
      ]);
    } finally {
      db.close();
    }
  });

  it("returns an empty history for a view with no edit and for an empty project", () => {
    const root = tempRoot();
    const { db } = transcribed(root);
    try {
      expect(db.view().history).toEqual([]);
    } finally {
      db.close();
    }
    const emptyRoot = tempRoot();
    const empty = ProjectDb.create(emptyRoot, { name: "Empty", now: NOW });
    try {
      expect(empty.view().history).toEqual([]);
    } finally {
      empty.close();
    }
  });

  it("keeps schema version 5 and never stores a jump as an operation kind", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      cutAt(root, db, "e2", 1.5, 2);
      expect(db.applyJump(jumpRequest(sequenceId, 2, "j1", first), { now: NOW, newId: counter("mid") }).status).toBe(200);
      expect(userVersion(root)).toBe(5);
      expect(rows(root).map((row) => row.kind)).toEqual(["cut", "cut", "undo"]);
    } finally {
      db.close();
    }
  });

  it("jumps back as ordinary undo rows: one revision per step, the request id on the last row only", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      const second = cutAt(root, db, "e2", 1.5, 2);
      const third = cutAt(root, db, "e3", 2.5, 3);
      const stateAfterFirst = db.stateAt(sequenceId, 1);

      const outcome = db.applyJump(jumpRequest(sequenceId, 3, "jump-1", first), { now: NOW, newId: counter("mid") });

      expect(outcome.status).toBe(200);
      const log = rows(root);
      expect(log.map((row) => [row.revision, row.kind, row.targetSeq])).toEqual([
        [1, "cut", null],
        [2, "cut", null],
        [3, "cut", null],
        [4, "undo", third],
        [5, "undo", second],
      ]);
      expect(log[3]?.opId).toBe("mid-1");
      expect(log[4]?.opId).toBe("jump-1");
      expect(db.stateAt(sequenceId, 5)).toEqual(stateAfterFirst);
      const view = outcome.status === 200 ? outcome.view : null;
      expect(view?.revision).toBe(5);
      expect(view?.history.map((row) => [row.seq, row.state])).toEqual([
        [third, "redo"],
        [second, "redo"],
        [first, "current"],
      ]);
      expect(view?.undo).toEqual({ label: "cut e1" });
      expect(view?.redo).toEqual({ label: "cut e2" });
    } finally {
      db.close();
    }
  });

  it("jumps forward as ordinary redo rows and ends at the stored state of the target", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      const second = cutAt(root, db, "e2", 1.5, 2);
      const third = cutAt(root, db, "e3", 2.5, 3);
      expect(db.applyJump(jumpRequest(sequenceId, 3, "back", first), { now: NOW, newId: counter("a") }).status).toBe(200);

      const outcome = db.applyJump(jumpRequest(sequenceId, 5, "forward", third), { now: NOW, newId: counter("b") });

      expect(outcome.status).toBe(200);
      const log = rows(root);
      expect(log.slice(5).map((row) => [row.revision, row.kind, row.targetSeq, row.opId])).toEqual([
        [6, "redo", second, "b-1"],
        [7, "redo", third, "forward"],
      ]);
      expect(db.stateAt(sequenceId, 7)).toEqual(db.stateAt(sequenceId, 3));
      expect(db.view().history[0]).toMatchObject({ seq: third, state: "current" });
    } finally {
      db.close();
    }
  });

  it("answers the unchanged view for the current entry and consumes no id", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      cutAt(root, db, "e1", 0.5, 1);
      const second = cutAt(root, db, "e2", 1.5, 2);
      const before = db.view();

      const outcome = db.applyJump(jumpRequest(sequenceId, 2, "noop", second), { now: NOW, newId: counter("x") });

      expect(outcome.status).toBe(200);
      expect(outcome.status === 200 ? outcome.view : null).toEqual(before);
      expect(operationCount(root)).toBe(2);
      expect(scalar(root, "SELECT COUNT(*) AS n FROM operations WHERE op_id = 'noop'")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("replays a known request id without a second jump", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      cutAt(root, db, "e2", 1.5, 2);
      const request = jumpRequest(sequenceId, 2, "jump-r", first);
      expect(db.applyJump(request, { now: NOW, newId: counter("m") }).status).toBe(200);
      expect(operationCount(root)).toBe(3);

      const again = db.applyJump(request, { now: NOW, newId: counter("n") });

      expect(again).toMatchObject({ status: 200, replayed: true });
      expect(operationCount(root)).toBe(3);
      expect(db.view().revision).toBe(3);
    } finally {
      db.close();
    }
  });

  it("answers 409 for a stale revision and writes nothing", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      cutAt(root, db, "e2", 1.5, 2);

      const outcome = db.applyJump(jumpRequest(sequenceId, 1, "stale", first), { now: NOW, newId: counter("m") });

      expect(outcome).toEqual({ status: 409, code: "stale-revision", revision: 2 });
      expect(operationCount(root)).toBe(2);
    } finally {
      db.close();
    }
  });

  it("refuses unknown, undo-row, foreign, discarded, inactive and nonvisible targets with 422 and writes nothing", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      const second = cutAt(root, db, "e2", 1.5, 2);
      const third = cutAt(root, db, "e3", 2.5, 3);
      // Undo once, then branch: the third edit leaves the branch.
      expect(db.applyOperation({ opId: "u1", sequenceId, expectedRevision: 3, op: { kind: "undo" } }, null).status).toBe(200);
      const branch = cutAt(root, db, "e4", 3.5, 4);
      const undoSeq = Number(scalar(root, "SELECT seq FROM operations WHERE op_id = 'u1'"));
      const revision = db.view().revision;
      const count = operationCount(root);

      for (const target of [9999, undoSeq, third]) {
        const outcome = db.applyJump(jumpRequest(sequenceId, revision, `bad-${target}`, target), { now: NOW });
        expect(outcome).toMatchObject({ status: 422, code: "invalid-operation" });
      }
      const inactive = db.applyJump(jumpRequest("other-sequence", revision, "bad-seq", first), { now: NOW });
      expect(inactive).toMatchObject({ status: 422, code: "invalid-operation" });

      // A seq of another sequence is foreign.
      const other = db.addSource(sourceOf({ contentHash: HASH_B }), NOW);
      db.addTranscriptVersion(other.source.id, { engine: "test", language: "en", words: WORDS });
      const foreign = db.applyJump(jumpRequest(other.sequenceId, 0, "bad-foreign", second), { now: NOW });
      expect(foreign).toMatchObject({ status: 422, code: "invalid-operation" });

      expect(operationCount(root)).toBe(count);
      expect(branch).toBeGreaterThan(third);
    } finally {
      db.close();
    }
  });

  it("refuses an edit older than the newest 20", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e0", 0.1, 0.2);
      for (let index = 1; index <= 20; index += 1) {
        const from = Number((0.2 + index * 0.1).toFixed(2));
        cutAt(root, db, `e${index}`, from, Number((from + 0.05).toFixed(2)));
      }
      const outcome = db.applyJump(jumpRequest(sequenceId, 21, "old", first), { now: NOW });
      expect(outcome).toMatchObject({ status: 422, code: "invalid-operation" });
      expect(db.view().history).toHaveLength(20);
      expect(operationCount(root)).toBe(21);
    } finally {
      db.close();
    }
  });

  it("rolls back every row when a middle step fails", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const first = cutAt(root, db, "e1", 0.5, 1);
      cutAt(root, db, "e2", 1.5, 2);
      cutAt(root, db, "e3", 2.5, 3);
      cutAt(root, db, "e4", 3.5, 4);
      const before = db.view();
      let calls = 0;
      const failing = () => {
        calls += 1;
        if (calls === 2) throw new Error("injected failure");
        return `mid-${calls}`;
      };

      expect(() => db.applyJump(jumpRequest(sequenceId, 4, "jump-fail", first), { now: NOW, newId: failing })).toThrow(
        "injected failure",
      );

      expect(operationCount(root)).toBe(4);
      expect(db.view()).toEqual(before);
      expect(scalar(root, "SELECT COUNT(*) AS n FROM operations WHERE op_id = 'jump-fail'")).toBe(0);
      // The database stays usable after the rollback.
      // The four cuts split c0 down to [0, 0.5], so cut the clip that holds 4.5..5.
      cutAt(root, db, "after", 4.5, 5);
      expect(db.view().revision).toBe(5);
      expect(operationCount(root)).toBe(5);
    } finally {
      db.close();
    }
  });

  it("jumps across a carded cut and a punch-in with the ordinary undo and redo snapshots", () => {
    const root = tempRoot();
    const { db, sequenceId } = transcribed(root);
    try {
      const card = { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" };
      const cut = cutAt(root, db, "e1", 0.5, 1);
      const clip = db.view().items.find((item) => item.kind === "clip" && item.inSeconds <= 1.5 && item.outSeconds >= 2)!;
      const carded = db.applyOperation(
        {
          opId: "card-1",
          sequenceId,
          expectedRevision: 1,
          op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 1.5, outSeconds: 2 }], card },
        },
        "Cut beat 1",
        NOW,
      );
      expect(carded.status).toBe(200);
      const cardSeq = Number(scalar(root, "SELECT seq FROM operations WHERE op_id = 'card-1'"));
      const punchClip = db.view().items.find((item) => item.kind === "clip" && item.inSeconds <= 2.5 && item.outSeconds >= 3)!;
      const punchOp: StoredPunchInOperation = {
        kind: "punchIn",
        targets: [{ itemId: punchClip.id, inSeconds: 2.5, outSeconds: 3 }],
        assetId: "asset-sha",
        heardId: "heard-1",
        transcriptVersion: 1,
        heardSettingsHash: "settings",
        text: "fixed words",
        cover: "auto",
        assetDurationSeconds: 1.2,
        words: [{ id: "x", text: "fixed", start: 0.1, end: 0.5 }],
        coverSourceSeconds: 1,
        providerAssetId: "provider-sha",
      };
      const punched = db.applyOperation({ opId: "punch-1", sequenceId, expectedRevision: 2, op: punchOp }, 'punch in "fixed words"', NOW);
      expect(punched.status).toBe(200);
      const punchSeq = Number(scalar(root, "SELECT seq FROM operations WHERE op_id = 'punch-1'"));
      const afterCut = db.stateAt(sequenceId, 1);
      const afterPunch = db.stateAt(sequenceId, 3);

      const back = db.applyJump(jumpRequest(sequenceId, 3, "back", cut), { now: NOW, newId: counter("m") });
      expect(back.status).toBe(200);
      expect(db.stateAt(sequenceId, 5)).toEqual(afterCut);
      expect(rows(root).slice(3).map((row) => [row.kind, row.targetSeq])).toEqual([
        ["undo", punchSeq],
        ["undo", cardSeq],
      ]);

      const forward = db.applyJump(jumpRequest(sequenceId, 5, "forward", punchSeq), { now: NOW, newId: counter("n") });
      expect(forward.status).toBe(200);
      expect(db.stateAt(sequenceId, 7)).toEqual(afterPunch);
      expect(rows(root).slice(5).map((row) => [row.kind, row.targetSeq])).toEqual([
        ["redo", cardSeq],
        ["redo", punchSeq],
      ]);
    } finally {
      db.close();
    }
  });

  it("measures a jump across a long log without replaying the log", () => {
    const root = tempRoot();
    const db = ProjectDb.create(root, { name: "Demo", now: NOW });
    try {
      const added = db.addSource(sourceOf({ durationSeconds: 500 }), NOW);
      let target = 0;
      for (let index = 0; index < 400; index += 1) {
        const view = db.view();
        const clip = view.items.find((item) => item.kind === "clip");
        if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
        const outcome = db.applyOperation(
          {
            opId: `long-${index}`,
            sequenceId: added.sequenceId,
            expectedRevision: view.revision,
            op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: clip.inSeconds, outSeconds: clip.inSeconds + 0.1 }] },
          },
          "cut",
          NOW,
        );
        if (outcome.status !== 200) throw new Error("cut refused");
        if (index === 380) target = Number(scalar(root, `SELECT seq FROM operations WHERE op_id = 'long-${index}'`));
      }
      const started = performance.now();
      const outcome = db.applyJump(jumpRequest(added.sequenceId, 400, "long-jump", target), { now: NOW });
      const elapsed = performance.now() - started;
      expect(outcome.status).toBe(200);
      expect(operationCount(root)).toBe(400 + 19);
      expect(elapsed).toBeLessThan(500);
    } finally {
      db.close();
    }
  }, 60_000);
});

describe("transcript binding and reason (Phase 2 Red)", () => {
  it("refuses a stale transcriptVersion with 409 stale-transcript and writes no row", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS }, NOW);
    try {
      const before = operationCount(root);
      const request = {
        ...cutRequest(sequenceId, 0, "op-stale-tv"),
        transcriptVersion: 999,
      } as unknown as OperationRequest;
      const result = db.applyOperation(request, 'cut "one"', NOW);

      expect(result.status).toBe(409);
      expect(result).toMatchObject({ status: 409, code: "stale-transcript" });
      expect(operationCount(root)).toBe(before);
    } finally {
      db.close();
    }
  });

  it("stores a reason in payload_json.inspector.reason and keeps label plain across reopen", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS }, NOW);
    try {
      const result = db.applyOperation(
        cutRequest(sequenceId, 0, "op-reason"),
        'cut "one"',
        () => new Date("2026-11-28T09:00:01.000Z"),
      );
      expect(result.status).toBe(200);
    } finally {
      db.close();
    }

    // Simulate stored inspector reason in payload_json (the store writes the full
    // inspector object). The read path must keep the reason and keep label plain.
    const handle = raw(root);
    try {
      const row = handle
        .prepare("SELECT payload_json, label FROM operations WHERE op_id = ?")
        .get("op-reason") as { payload_json: string; label: string };
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const inspector =
        typeof payload.inspector === "object" && payload.inspector !== null
          ? (payload.inspector as Record<string, unknown>)
          : {};
      payload.inspector = { ...inspector, label: 'Deleted "one"', atSeconds: 0.5, reason: "make it tight" };
      handle
        .prepare("UPDATE operations SET payload_json = ? WHERE op_id = ?")
        .run(JSON.stringify(payload), "op-reason");
      expect(row.label).toBe('cut "one"');
    } finally {
      handle.close();
    }

    // Reason survives close and reopen through the view history.
    const reopened = ProjectDb.open(root);
    try {
      const after = reopened.view();
      const entry = after.history[0] as unknown as { reason?: string; label: string };
      expect(entry).toBeDefined();
      expect(entry.reason).toBe("make it tight");
      expect(entry.label).toBe('Deleted "one"');
    } finally {
      reopened.close();
    }
  });
});

describe("transcript binding and reason on the real write path", () => {
  function pairedWithWords() {
    const root = tempRoot();
    const paired = pairedProject(root);
    const transcript = paired.db.addTranscriptVersion(
      paired.source.id,
      { engine: "test", language: "en", words: WORDS },
      NOW,
    );
    return { root, transcript, ...paired };
  }

  it("applies a request with the latest transcriptVersion", () => {
    const { db, sequenceId, transcript } = pairedWithWords();
    try {
      const request = {
        ...cutRequest(sequenceId, 0, "op-equal-tv"),
        transcriptVersion: transcript.version,
      };

      expect(db.applyOperation(request, 'cut "one"', NOW).status).toBe(200);
    } finally {
      db.close();
    }
  });

  it("applies a request without transcriptVersion after a new transcript", () => {
    const { db, source, sequenceId } = pairedWithWords();
    try {
      db.addTranscriptVersion(source.id, { engine: "test", language: "en", words: WORDS }, NOW);

      const result = db.applyOperation(cutRequest(sequenceId, 0, "op-unbound"), "cut", NOW);

      expect(result.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it("stores the reason of the presentation and reads it after a reopen", () => {
    const { db, root, sequenceId } = pairedWithWords();
    try {
      const result = db.applyOperation(
        cutRequest(sequenceId, 0, "op-real-reason"),
        'cut "one"',
        NOW,
        undefined,
        () => ({ label: 'Deleted "one"', atSeconds: 0.5, reason: "make it tight" }),
      );
      expect(result.status).toBe(200);
    } finally {
      db.close();
    }

    const handle = raw(root);
    try {
      const row = handle
        .prepare("SELECT payload_json, label FROM operations WHERE op_id = ?")
        .get("op-real-reason") as { payload_json: string; label: string };
      expect(JSON.parse(row.payload_json)).toMatchObject({
        inspector: { reason: "make it tight" },
      });
      expect(row.label).toBe('cut "one"');
    } finally {
      handle.close();
    }

    const reopened = ProjectDb.open(root);
    try {
      expect(reopened.view().history[0]).toMatchObject({
        label: 'Deleted "one"',
        reason: "make it tight",
      });
      expect(reopened.hasOperation("op-real-reason")).toBe(true);
      expect(reopened.hasOperation("op-never-sent")).toBe(false);
    } finally {
      reopened.close();
    }
  });
});
