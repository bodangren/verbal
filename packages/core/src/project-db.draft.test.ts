import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { EditOperation, SequenceState } from "@verbal/sequence";
import { PROJECT_DB_FILE, ProjectDb, type NewSource } from "./project-db";

const roots: string[] = [];
const now = () => new Date("2026-11-28T09:00:00.000Z");
const sourceInput: NewSource = {
  contentHash: "a".repeat(64),
  path: `assets/sources/${"a".repeat(64)}.mp4`,
  mode: "copy",
  sizeBytes: 100,
  mtimeMs: 1,
  durationSeconds: 10,
  hasVideo: true,
  hasAudio: true,
};

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "verbal-draft-"));
  roots.push(root);
  const db = ProjectDb.create(root, { name: "Draft", id: "p-draft", now });
  const { source, sequenceId } = db.addSource(sourceInput, now);
  const transcript = db.addTranscriptVersion(
    source.id,
    { engine: "whisper", language: "en", words: [{ id: "w0", text: "hello", start: 1, end: 2 }] },
    now,
  );
  db.addTake({
    id: "take-draft",
    uploadPath: "assets/takes/take-draft.webm",
    scriptJson: JSON.stringify([{ beatId: "b0", text: "hello" }]),
    language: "en",
    recordedSeconds: 10,
  }, now);
  db.completeStep("take-draft", { step: "normalized", normalizedPath: "cache/take.wav" });
  db.completeStep("take-draft", { step: "registered", sourceId: source.id });
  db.completeStep("take-draft", { step: "transcribed", transcriptVersion: transcript.version });
  return { db, root, sequenceId };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cut(id: string, inSeconds: number, outSeconds: number) {
  return (state: SequenceState) => {
    const item = state.items.find((entry) => entry.kind === "clip" && entry.inSeconds <= inSeconds && entry.outSeconds >= outSeconds);
    if (!item) return null;
    return { opId: id, label: id, op: { kind: "cut", targets: [{ itemId: item.id, inSeconds, outSeconds }] } satisfies EditOperation };
  };
}

function otherSourceInput(): NewSource {
  return { ...sourceInput, contentHash: "b".repeat(64), path: `assets/sources/${"b".repeat(64)}.mp4` };
}

function rawDb(root: string): DatabaseSync {
  return new DatabaseSync(path.join(root, PROJECT_DB_FILE));
}

function operationCount(root: string, sequenceId: string): number {
  const db = rawDb(root);
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS total FROM operations WHERE sequence_id = ?")
      .get(sequenceId);
    return Number(row?.["total"] ?? 0);
  } finally {
    db.close();
  }
}

type StoredOperation = {
  seq: number;
  revision: number;
  opId: string;
  kind: string;
  label: string | null;
  targetSeq: number | null;
};

function readOperations(root: string): StoredOperation[] {
  const db = rawDb(root);
  try {
    return db
      .prepare("SELECT seq, revision, op_id, kind, label, target_seq FROM operations ORDER BY seq")
      .all()
      .map((row) => ({
        seq: Number(row["seq"]),
        revision: Number(row["revision"]),
        opId: String(row["op_id"]),
        kind: String(row["kind"]),
        label: row["label"] === null ? null : String(row["label"]),
        targetSeq: row["target_seq"] === null ? null : Number(row["target_seq"]),
      }));
  } finally {
    db.close();
  }
}

describe("ProjectDb.applyDraft refusals", () => {
  it("refuses one operation id twice in one draft request", () => {
    const { db, sequenceId } = setup();
    try {
      const result = db.applyDraft({
        takeId: "take-draft",
        sequenceId,
        expectedRevision: 0,
        transcriptVersion: 1,
        steps: [cut("draft:same", 2, 3), cut("draft:same", 5, 6)],
      });
      expect(result).toMatchObject({
        status: 422,
        code: "draft-refused",
        message: "A draft cannot use one operation id twice.",
      });
      expect(db.view().revision).toBe(0);
    } finally {
      db.close();
    }
  });

  it("refuses a draft whose first operation already exists", () => {
    const { db, sequenceId } = setup();
    try {
      const manual = db.applyOperation(
        {
          opId: "draft:take-draft:attempts",
          sequenceId,
          expectedRevision: 0,
          op: { kind: "cut", targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }] },
        },
        "manual",
      );
      expect(manual.status).toBe(200);

      const result = db.applyDraft({
        takeId: "take-draft",
        sequenceId,
        expectedRevision: 0,
        transcriptVersion: 1,
        steps: [cut("draft:take-draft:attempts", 5, 6)],
      });
      expect(result).toMatchObject({
        status: 422,
        code: "draft-refused",
        message: "The source has edits, so the draft was not applied.",
      });
      expect(db.view().revision).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("ProjectDb.applyDraft", () => {
  it("commits both steps atomically and undoes them in reverse order", () => {
    const { db, root, sequenceId } = setup();
    try {
      const clip = `${sequenceId}:c0`;
      const initial = [{ kind: "clip", id: clip, inSeconds: 0, outSeconds: 10 }];
      const afterAttempts = [
        { kind: "clip", id: clip, inSeconds: 0, outSeconds: 2 },
        { kind: "removed", id: "draft:take-draft:attempts:1", inSeconds: 2, outSeconds: 3 },
        { kind: "clip", id: "draft:take-draft:attempts:2", inSeconds: 3, outSeconds: 10 },
      ];
      const afterPauses = [
        { kind: "clip", id: clip, inSeconds: 0, outSeconds: 2 },
        { kind: "removed", id: "draft:take-draft:attempts:1", inSeconds: 2, outSeconds: 3 },
        { kind: "clip", id: "draft:take-draft:attempts:2", inSeconds: 3, outSeconds: 6 },
        { kind: "removed", id: "draft:take-draft:pauses:1", inSeconds: 6, outSeconds: 7 },
        { kind: "clip", id: "draft:take-draft:pauses:2", inSeconds: 7, outSeconds: 10 },
      ];

      const outcome = db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [cut("draft:take-draft:attempts", 2, 3), cut("draft:take-draft:pauses", 6, 7)],
      });
      expect(outcome).toMatchObject({ status: 200, firstRevision: 1, lastRevision: 2 });
      expect(db.take("take-draft")).toMatchObject({ draftStep: "drafted", draftFirstRevision: 1, draftLastRevision: 2 });
      expect(db.view().items).toEqual(afterPauses);
      expect(db.view().revision).toBe(2);

      const undoPause = db.applyOperation({ opId: "undo-pause", sequenceId, expectedRevision: 2, op: { kind: "undo" } }, null);
      expect(undoPause).toMatchObject({
        status: 200,
        view: {
          revision: 3,
          items: afterAttempts,
          undo: { label: "draft:take-draft:attempts" },
          redo: { label: "draft:take-draft:pauses" },
        },
      });

      const undoAttempt = db.applyOperation({ opId: "undo-attempt", sequenceId, expectedRevision: 3, op: { kind: "undo" } }, null);
      expect(undoAttempt).toMatchObject({
        status: 200,
        view: {
          revision: 4,
          items: initial,
          undo: null,
          redo: { label: "draft:take-draft:attempts" },
        },
      });

      const redoAttempt = db.applyOperation({ opId: "redo-attempt", sequenceId, expectedRevision: 4, op: { kind: "redo" } }, null);
      expect(redoAttempt).toMatchObject({
        status: 200,
        view: {
          revision: 5,
          items: afterAttempts,
          undo: { label: "draft:take-draft:attempts" },
          redo: { label: "draft:take-draft:pauses" },
        },
      });

      const redoPause = db.applyOperation({ opId: "redo-pause", sequenceId, expectedRevision: 5, op: { kind: "redo" } }, null);
      expect(redoPause).toMatchObject({
        status: 200,
        view: { revision: 6, items: afterPauses, redo: null },
      });

      expect(readOperations(root)).toEqual([
        { seq: 1, revision: 1, opId: "draft:take-draft:attempts", kind: "cut", label: "draft:take-draft:attempts", targetSeq: null },
        { seq: 2, revision: 2, opId: "draft:take-draft:pauses", kind: "cut", label: "draft:take-draft:pauses", targetSeq: null },
        { seq: 3, revision: 3, opId: "undo-pause", kind: "undo", label: null, targetSeq: 2 },
        { seq: 4, revision: 4, opId: "undo-attempt", kind: "undo", label: null, targetSeq: 1 },
        { seq: 5, revision: 5, opId: "redo-attempt", kind: "redo", label: null, targetSeq: 1 },
        { seq: 6, revision: 6, opId: "redo-pause", kind: "redo", label: null, targetSeq: 2 },
      ]);
    } finally { db.close(); }
  });

  it("refuses a replay for a sequence of another source", () => {
    const { db, sequenceId } = setup();
    try {
      db.applyDraft({ takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [] });
      const other = db.addSource(otherSourceInput(), now);
      const before = db.take("take-draft");

      expect(db.applyDraft({
        takeId: "take-draft", sequenceId: other.sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [],
      })).toMatchObject({ status: 422, code: "draft-refused" });
      expect(db.take("take-draft")).toEqual(before);
    } finally { db.close(); }
  });

  it("refuses an opId that another sequence owns", () => {
    const { db, root, sequenceId } = setup();
    try {
      const other = db.addSource(otherSourceInput(), now);
      db.applyOperation({
        opId: "draft:take-draft:pauses",
        sequenceId: other.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets: [{ itemId: `${other.sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }],
        },
      }, "manual");

      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [cut("draft:take-draft:pauses", 2, 3)],
      })).toMatchObject({ status: 422, code: "draft-refused" });
      expect(operationCount(root, sequenceId)).toBe(0);

      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [cut("draft:take-draft:attempts", 2, 3), cut("draft:take-draft:pauses", 6, 7)],
      })).toMatchObject({ status: 422, code: "draft-refused" });
      expect(operationCount(root, sequenceId)).toBe(0);
      expect(db.stateAt(sequenceId, 1)).toBeNull();
      expect(db.take("take-draft")).toMatchObject({
        draftStep: "transcribed",
        draftFirstRevision: null,
        draftLastRevision: null,
      });
    } finally { db.close(); }
  });

  it("refuses a transcript version that is not the take's transcript", () => {
    const { db, root, sequenceId } = setup();
    try {
      const before = db.take("take-draft");
      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 2, steps: [],
      })).toMatchObject({ status: 422, code: "draft-refused" });
      expect(db.take("take-draft")).toEqual(before);
      expect(operationCount(root, sequenceId)).toBe(0);

      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [],
      })).toMatchObject({ status: 200 });
      const drafted = db.take("take-draft");

      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 2, steps: [],
      })).toMatchObject({ status: 422, code: "draft-refused" });
      expect(db.take("take-draft")).toEqual(drafted);
    } finally { db.close(); }
  });

  it("refuses a transcript version the source does not have", () => {
    const { db, root, sequenceId } = setup();
    try {
      const raw = rawDb(root);
      try {
        raw.exec("DELETE FROM transcripts");
      } finally {
        raw.close();
      }

      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [],
      })).toMatchObject({ status: 422, code: "draft-refused" });
      expect(db.take("take-draft")).toMatchObject({ draftStep: "transcribed", draftTranscriptVersion: 1 });
      expect(operationCount(root, sequenceId)).toBe(0);
    } finally { db.close(); }
  });


  it("replays a committed request and records a zero-operation draft", () => {
    const { db, sequenceId } = setup();
    try {
      const input = { takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [] };
      expect(db.applyDraft(input)).toMatchObject({ status: 200, firstRevision: 0, lastRevision: 0 });
      expect(db.applyDraft(input)).toMatchObject({ status: 200, replayed: true });
    } finally { db.close(); }
  });

  it("omits a null builder and applies the later step", () => {
    const { db, sequenceId } = setup();
    try {
      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [() => null, cut("draft:take-draft:pauses", 6, 7)],
      })).toMatchObject({ status: 200, firstRevision: 1, lastRevision: 1 });
      expect(db.take("take-draft")).toMatchObject({ draftStep: "drafted", draftFirstRevision: 1, draftLastRevision: 1 });
    } finally { db.close(); }
  });

  it("refuses a source with manual edits without changing the take", () => {
    const { db, sequenceId } = setup();
    try {
      db.applyOperation({ opId: "manual", sequenceId, expectedRevision: 0, op: { kind: "cut", targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }] } }, "manual");
      const before = db.take("take-draft");
      expect(db.applyDraft({ takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [] })).toMatchObject({ status: 422, message: "The source has edits, so the draft was not applied." });
      expect(db.take("take-draft")).toEqual(before);
    } finally { db.close(); }
  });

  it("passes the state after the first cut to the next builder", () => {
    const { db, sequenceId } = setup();
    try {
      let secondBuilderState: SequenceState | undefined;
      const second = (state: SequenceState) => {
        secondBuilderState = state;
        const clip = state.items.find((item) => item.kind === "clip" && item.inSeconds === 3);
        if (!clip) return null;
        return { opId: "draft:take-draft:pauses", label: "pauses", op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 6, outSeconds: 7 }] } satisfies EditOperation };
      };
      db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [cut("draft:take-draft:attempts", 2, 3), second],
      });
      expect(secondBuilderState?.items.some((item) => item.id === "draft:take-draft:attempts:1")).toBe(true);
    } finally { db.close(); }
  });

  it("isolates the named sequence from the active source", () => {
    const { db, sequenceId } = setup();
    try {
      const other = db.addSource({ ...sourceInput, contentHash: "b".repeat(64), path: `assets/sources/${"b".repeat(64)}.mp4` }, now);
      const activeBefore = db.project().activeSourceId;
      expect(db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [cut("draft:take-draft:attempts", 2, 3)],
      })).toMatchObject({ status: 200, lastRevision: 1 });
      expect(db.project().activeSourceId).toBe(activeBefore);
      expect(db.view().sequenceId).toBe(other.sequenceId);
      expect(db.stateAt(sequenceId, 1)?.items.some((item) => item.kind === "removed")).toBe(true);
    } finally { db.close(); }
  });

  it("rolls back earlier steps when a later step is invalid", () => {
    const { db, sequenceId } = setup();
    try {
      const before = db.take("take-draft");
      const result = db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [
          cut("draft:take-draft:attempts", 2, 3),
          () => ({ opId: "draft:take-draft:pauses", label: "invalid", op: { kind: "cut", targets: [{ itemId: "missing", inSeconds: 6, outSeconds: 7 }] } }),
        ],
      });
      expect(result).toMatchObject({ status: 422 });
      expect(db.stateAt(sequenceId, 0)?.items).toEqual(db.view().items);
      expect(db.take("take-draft")).toEqual(before);
    } finally { db.close(); }
  });

  it("refuses a take that is not transcribed", () => {
    const { db, sequenceId } = setup();
    try {
      db.addTake({ id: "take-other", uploadPath: "assets/takes/other.webm", scriptJson: JSON.stringify([{ beatId: "b0", text: "hello" }]), language: "en", recordedSeconds: 10 }, now);
      const result = db.applyDraft({ takeId: "take-other", sequenceId, expectedRevision: 0, transcriptVersion: 1, steps: [] });
      expect(result).toMatchObject({ status: 422 });
      expect(db.take("take-other")).toMatchObject({ draftStep: "uploaded" });
    } finally { db.close(); }
  });
});
