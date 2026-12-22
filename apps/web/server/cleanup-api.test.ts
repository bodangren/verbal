import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TranscriptDocument } from "@verbal/core";
import handler from "../pages/api/cleanup";
import { createCleanupApi } from "./cleanup-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const WORDS = sampleWords(["so", "um", "today"]);

function transcriptProject(): TestProject {
  return makeTestProject({ media: { fileName: "take.mp4" }, words: WORDS });
}

describe("cleanup API", () => {
  it("returns the detected proposals and no audio fixes", async () => {
    const project = transcriptProject();
    try {
      const result = await createCleanupApi().proposals(project.root);

      expect(result.audioFixes).toEqual([]);
      expect(result.proposals).toHaveLength(1);
      expect(result.proposals[0]).toMatchObject({ category: "filler", fromIndex: 1 });
    } finally {
      project.cleanup();
    }
  });

  it("reports a project without a transcript as not found", async () => {
    const project = makeTestProject();
    try {
      await expect(createCleanupApi().proposals(project.root)).rejects.toThrow(/no transcript/i);
    } finally {
      project.cleanup();
    }
  });

  it("reads the adapter view with Thai and English words", async () => {
    const project = makeTestProject({
      media: { fileName: "take.mp4" },
      words: sampleWords(["สวัสดี", "um", "hello"]),
    });
    try {
      const view = project.open();
      const sequenceId = project.sequenceId!;
      const state = view.view();
      const clip = state.items[0];
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const outcome = view.applyOperation(
        { opId: randomUUID(), sequenceId, expectedRevision: 0, op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }] } },
        "cut \"um\"",
      );
      expect(outcome.status).toBe(200);
      view.close();

      let seen: TranscriptDocument | null = null;
      const result = await createCleanupApi({
        detect: (document) => {
          seen = document;
          return [];
        },
      }).proposals(project.root);

      expect(result.proposals).toEqual([]);
      expect(seen).not.toBeNull();
      const document = seen as unknown as TranscriptDocument;
      expect(document.words.map((word) => word.text)).toEqual(["สวัสดี", "um", "hello"]);
      expect(document.removedWordIds).toEqual(["w1"]);
    } finally {
      project.cleanup();
    }
  });
});

describe("cleanup API revision binding (F3)", () => {
  it("returns the sequence, revision and transcript version of one view", async () => {
    const project = transcriptProject();
    try {
      const result = await createCleanupApi().proposals(project.root);

      expect(result).toMatchObject({
        sequenceId: project.sequenceId,
        revision: 0,
        transcriptVersion: 1,
        audioFixes: [],
      });
      expect(result.proposals).toHaveLength(1);
    } finally {
      project.cleanup();
    }
  });

  it("follows an acknowledged edit with its revision", async () => {
    const project = transcriptProject();
    try {
      const db = project.open();
      try {
        const clip = db.view().items[0];
        if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
        const outcome = db.applyOperation(
          {
            opId: randomUUID(),
            sequenceId: project.sequenceId!,
            expectedRevision: 0,
            op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 1.45, outSeconds: 1.95 }] },
          },
          'cut "today"',
        );
        expect(outcome.status).toBe(200);
      } finally {
        db.close();
      }

      const result = await createCleanupApi().proposals(project.root);

      expect(result).toMatchObject({ revision: 1, transcriptVersion: 1 });
    } finally {
      project.cleanup();
    }
  });

  it("reports a new transcript at the same revision by its version", async () => {
    const project = transcriptProject();
    try {
      const db = project.open();
      try {
        db.addTranscriptVersion(project.sourceId!, { engine: "test", language: "en", words: WORDS });
      } finally {
        db.close();
      }

      const result = await createCleanupApi().proposals(project.root);

      expect(result).toMatchObject({ revision: 0, transcriptVersion: 2 });
    } finally {
      project.cleanup();
    }
  });

  it("numbers proposals by recorded occurrence, skipping generated words and counting removed ones", async () => {
    const words = sampleWords(["so", "um", "today", "gone", "um"]);
    const project = makeTestProject({ media: { fileName: "take.mp4" }, words });
    try {
      const sequenceId = project.sequenceId!;
      const state = {
        sequenceId,
        sourceId: project.sourceId!,
        sourceDurationSeconds: 10,
        paragraphBreaks: [],
        items: [
          { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1.5 },
          {
            kind: "generated",
            id: "g1",
            assetId: "a".repeat(64),
            assetDurationSeconds: 5,
            inSeconds: 0,
            outSeconds: 5,
            punchInId: "p-1",
            words: [
              { id: "g1:w1", text: "um", start: 0.5, end: 0.9 },
              { id: "g1:w2", text: "um", start: 1, end: 1.4 },
            ],
            text: "um um",
            cover: "auto",
            coverSourceSeconds: 0.5,
          },
          { kind: "removed", id: "r0", inSeconds: 1.5, outSeconds: 2 },
          { kind: "clip", id: "c1", inSeconds: 2, outSeconds: 10 },
        ],
      };
      const raw = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        raw.prepare("UPDATE sequences SET state_json = ? WHERE id = ?").run(JSON.stringify(state), sequenceId);
      } finally {
        raw.close();
      }

      let seen: TranscriptDocument | null = null;
      const result = await createCleanupApi({
        detect: (document) => {
          seen = document;
          return [];
        },
      }).proposals(project.root);

      expect(result.proposals).toEqual([]);
      const document = seen as unknown as TranscriptDocument;
      expect(document.words.map((word) => word.id)).toEqual(["w0", "w1", "w2", "w3", "w4"]);
      expect(document.removedWordIds).toEqual(["w3"]);
    } finally {
      project.cleanup();
    }
  });
});

describe("cleanup route", () => {
  let project: TestProject;
  let server: ReturnType<typeof createServer>;
  let base = "";

  beforeAll(async () => {
    project = transcriptProject();
    server = createServer((request, response) => {
      void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    project.cleanup();
  });

  it("serves the proposals for a project", async () => {
    const response = await fetch(`${base}/api/cleanup?root=${encodeURIComponent(project.root)}`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sequenceId: string;
      revision: number;
      transcriptVersion: number;
      proposals: { category: string }[];
      audioFixes: unknown[];
    };
    expect(body.proposals).toHaveLength(1);
    expect(body.audioFixes).toEqual([]);
    expect(body).toMatchObject({
      sequenceId: project.sequenceId,
      revision: 0,
      transcriptVersion: 1,
    });
  });

  it("rejects a relative root", async () => {
    const response = await fetch(`${base}/api/cleanup?root=relative%2Fpath`);

    expect(response.status).toBe(400);
  });

  it("rejects another method", async () => {
    const response = await fetch(`${base}/api/cleanup?root=${encodeURIComponent(project.root)}`, {
      method: "POST",
    });

    expect(response.status).toBe(405);
  });

  it("reports a project without a transcript as 404", async () => {
    const empty = makeTestProject();
    try {
      const response = await fetch(`${base}/api/cleanup?root=${encodeURIComponent(empty.root)}`);

      expect(response.status).toBe(404);
    } finally {
      empty.cleanup();
    }
  });
});
