import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
      proposals: { category: string }[];
      audioFixes: unknown[];
    };
    expect(body.proposals).toHaveLength(1);
    expect(body.audioFixes).toEqual([]);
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
