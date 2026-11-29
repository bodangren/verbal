import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EditOperation, SequenceState } from "@verbal/sequence";
import { ProjectDb, type NewSource } from "./project-db";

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

describe("ProjectDb.applyDraft", () => {
  it("commits both steps atomically and undoes them in reverse order", () => {
    const { db, sequenceId } = setup();
    try {
      const outcome = db.applyDraft({
        takeId: "take-draft", sequenceId, expectedRevision: 0, transcriptVersion: 1,
        steps: [cut("draft:take-draft:attempts", 2, 3), cut("draft:take-draft:pauses", 6, 7)],
      });
      expect(outcome).toMatchObject({ status: 200, firstRevision: 1, lastRevision: 2 });
      expect(db.take("take-draft")).toMatchObject({ draftStep: "drafted", draftFirstRevision: 1, draftLastRevision: 2 });
      expect(db.applyOperation({ opId: "undo-pause", sequenceId, expectedRevision: 2, op: { kind: "undo" } }, null)).toMatchObject({ status: 200, view: { revision: 3 } });
      expect(db.applyOperation({ opId: "undo-attempt", sequenceId, expectedRevision: 3, op: { kind: "undo" } }, null)).toMatchObject({ status: 200, view: { revision: 4 } });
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
