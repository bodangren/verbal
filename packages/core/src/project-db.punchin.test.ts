import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SourceWord, StoredPunchInOperation } from "@verbal/sequence";
import { ProjectDb, type NewSource, type SourceRow } from "./project-db";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(SCRATCH, "verbal-project-db-punchin-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const NOW = () => new Date("2026-11-28T09:00:00.000Z");

function sourceOf(overrides: Partial<NewSource> = {}): NewSource {
  return {
    contentHash: "a".repeat(64),
    path: `assets/sources/${"a".repeat(64)}.mp4`,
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
];

function pairedProject(root: string): { db: ProjectDb; source: SourceRow; sequenceId: string } {
  const db = ProjectDb.create(root, { name: "Demo", id: "p-1", now: NOW });
  const added = db.addSource(sourceOf(), NOW);
  return { db, source: added.source, sequenceId: added.sequenceId };
}

const OP_ID = "11111111-2222-4333-8444-555555555555";

function punchRequest(
  sequenceId: string,
  expectedRevision: number,
  opId: string,
  extra?: Partial<StoredPunchInOperation>,
): { opId: string; sequenceId: string; expectedRevision: number; op: StoredPunchInOperation } {
  return {
    opId,
    sequenceId,
    expectedRevision,
    op: {
      kind: "punchIn",
      targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 1, outSeconds: 2 }],
      assetId: "asset-sha",
      heardId: "heard-1",
      transcriptVersion: 1,
      heardSettingsHash: "settings-hash",
      text: "fixed words",
      cover: "auto",
      assetDurationSeconds: 1.2,
      words: [
        { id: "x", text: "fixed", start: 0.1, end: 0.5 },
        { id: "x", text: "words", start: 0.6, end: 1 },
      ],
      coverSourceSeconds: 1,
      providerAssetId: "provider-sha",
      ...extra,
    },
  };
}

describe("ProjectDb.applyOperation with a punch-in", () => {
  it("inserts the generated item, refuses a wordless target, and replays the op id", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "fake-t2a", language: "en", words: WORDS }, NOW);
      const outcome = db.applyOperation(punchRequest(sequenceId, 0, OP_ID), 'punch in "fixed words"', NOW);
      expect(outcome.status).toBe(200);
      if (outcome.status !== 200) throw new Error("expected ok");
      expect(outcome.view.revision).toBe(1);
      expect(outcome.view.items.map((item) => item.kind)).toEqual([
        "clip",
        "generated",
        "removed",
        "clip",
      ]);
      const generated = outcome.view.items.find((item) => item.kind === "generated");
      expect(generated).toEqual(expect.objectContaining({ punchInId: OP_ID }));
      expect(outcome.view.undo).toEqual({ label: 'punch in "fixed words"' });
      const projection = outcome.view.projection.filter((entry) => entry.origin === "generated");
      expect(projection.map((entry) => entry.key)).toEqual([
        `${OP_ID}:w1@${generated?.id}`,
        `${OP_ID}:w2@${generated?.id}`,
      ]);

      const replayed = db.applyOperation(punchRequest(sequenceId, 5, OP_ID), "again", NOW);
      expect(replayed).toEqual({ status: 200, view: expect.anything(), replayed: true });
      if (replayed.status !== 200) throw new Error("expected replay");
      expect(replayed.view.revision).toBe(1);

      const stale = db.applyOperation(punchRequest(sequenceId, 0, "stale-op"), "stale", NOW);
      expect(stale).toEqual({ status: 409, code: "stale-revision", revision: 1 });
    } finally {
      db.close();
    }
  });

  it("refuses a punch-in without the heard clip and without a covered word", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "fake-t2a", language: "en", words: WORDS }, NOW);
      const { words: _words, ...client } = punchRequest(sequenceId, 0, OP_ID).op;
      void _words;
      const missing = db.applyOperation(
        { opId: OP_ID, sequenceId, expectedRevision: 0, op: client as StoredPunchInOperation },
        "punch",
        NOW,
      );
      expect(missing).toEqual({
        status: 422,
        code: "invalid-operation",
        message: expect.stringContaining("heard clip"),
      });
      const wordless = db.applyOperation(
        punchRequest(sequenceId, 0, OP_ID, {
          targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 8, outSeconds: 9 }],
        }),
        "punch",
        NOW,
      );
      expect(wordless).toEqual({
        status: 422,
        code: "invalid-operation",
        message: "The punch-in needs at least one word.",
      });
      const silent = db.applyOperation(punchRequest(sequenceId, 0, OP_ID), "punch", NOW);
      expect(silent.status).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe("retranscription with a punch-in", () => {
  it("leaves the generated item and its words unchanged", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTranscriptVersion(source.id, { engine: "fake-t2a", language: "en", words: WORDS }, NOW);
      const outcome = db.applyOperation(punchRequest(sequenceId, 0, OP_ID), "punch", NOW);
      expect(outcome.status).toBe(200);
      db.addTranscriptVersion(
        source.id,
        {
          engine: "fake-t2a",
          language: "en",
          words: [
            { id: "w0", text: "one", start: 0.5, end: 1 },
            { id: "w1", text: "TWO", start: 1.5, end: 2 },
            { id: "w2", text: "three", start: 2.5, end: 3 },
          ],
        },
        NOW,
      );
      const view = db.view();
      const generated = view.projection.filter((entry) => entry.origin === "generated");
      expect(generated.map((entry) => entry.wordId)).toEqual([`${OP_ID}:w1`, `${OP_ID}:w2`]);
      expect(view.items.filter((item) => item.kind === "generated")).toHaveLength(1);
      expect(view.transcriptVersion).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe("source transcript view with a punch-in", () => {
  it("leaves generated words out of the Cleanup view", () => {
    const root = tempRoot();
    const { db, source, sequenceId } = pairedProject(root);
    try {
      db.addTranscriptVersion(
        source.id,
        {
          engine: "fake-t2a",
          language: "en",
          words: [
            { id: "w0", text: "um", start: 0.5, end: 1 },
            { id: "w1", text: "two", start: 1.5, end: 2 },
          ],
        },
        NOW,
      );
      const outcome = db.applyOperation(punchRequest(sequenceId, 0, OP_ID, {
        text: "um",
        words: [{ id: "x", text: "um", start: 0.1, end: 0.5 }],
      }), "punch", NOW);
      expect(outcome.status).toBe(200);
      expect(db.readTranscriptView()?.words.map((word) => word.id)).toContain(`${OP_ID}:w1`);
      expect(
        db.readSourceTranscriptView()?.words.map((word) => word.id),
      ).toEqual(["w0", "w1"]);
    } finally {
      db.close();
    }
  });
});
