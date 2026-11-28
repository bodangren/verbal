import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import handler from "../pages/api/cleanup/freeze";
import { createFreezeApi } from "./freeze-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const WORDS = sampleWords(["keep", "drop", "tail"]);

type CutResult = { revision: number; opId: string; sequenceId: string };

/** Cuts the middle word out of the first clip, so the freeze reads one edit. */
function cutMiddleWord(project: TestProject, expectedRevision = 0): CutResult {
  const db = project.open();
  try {
    const view = db.view();
    const sequenceId = view.sequenceId;
    const clip = view.items[0];
    if (sequenceId === null || clip === undefined || clip.kind !== "clip") {
      throw new Error("the test project has no clip");
    }
    const opId = randomUUID();
    const outcome = db.applyOperation(
      {
        opId,
        sequenceId,
        expectedRevision,
        op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0.6, outSeconds: 1 }] },
      },
      'cut "drop"',
    );
    if (outcome.status !== 200) {
      throw new Error(`the cut was refused with status ${outcome.status}`);
    }
    return { revision: outcome.view.revision, opId, sequenceId };
  } finally {
    db.close();
  }
}

function projectWithWords(): TestProject {
  return makeTestProject({
    media: { fileName: "take.mp4", durationSeconds: 3 },
    words: WORDS,
  });
}

describe("freeze service", () => {
  it("stores the freeze in project.db and never writes edit.json", async () => {
    const project = projectWithWords();
    try {
      const { revision, opId, sequenceId } = cutMiddleWord(project);
      expect(revision).toBe(1);

      const result = await createFreezeApi().freeze(project.root);

      expect(result.revision).toBe(1);
      expect(result.master.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(result.master.cutList.kept).toEqual([
        { start: 0, end: 0.6 },
        { start: 1, end: 3 },
      ]);
      expect(result.master.anchorWords).toEqual([
        { id: `w0@${sequenceId}:c0`, start: 0, end: 0.4 },
        { id: expect.stringMatching(new RegExp(`^w2@${opId}:\\d+$`)), start: 0.6, end: 1 },
      ]);
      expect(result.master.masterDurationSeconds).toBe(2.6);
      expect(existsSync(path.join(project.root, "edit.json"))).toBe(false);

      const db = project.open();
      try {
        const stored = db.latestFreeze(sequenceId);
        expect(stored).not.toBeNull();
        expect(stored?.revision).toBe(1);
        expect(stored?.fingerprint).toBe(result.master.fingerprint);
        expect(stored?.cutlist).toEqual(result.master);
      } finally {
        db.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("reports a project without an active source as no media", async () => {
    const project = makeTestProject();
    try {
      await expect(createFreezeApi().freeze(project.root)).rejects.toThrow(/no media/i);
    } finally {
      project.cleanup();
    }
  });

  it("reports a project without a transcript as no transcript", async () => {
    const project = makeTestProject({ media: { fileName: "take.mp4" } });
    try {
      await expect(createFreezeApi().freeze(project.root)).rejects.toThrow(/no transcript/i);
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/cleanup/freeze", () => {
  let project: TestProject;
  let server: ReturnType<typeof createServer>;
  let base = "";

  beforeAll(async () => {
    project = projectWithWords();
    cutMiddleWord(project);
    server = createServer((request, response) => {
      void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    project.cleanup();
  });

  async function post(root: string): Promise<Response> {
    return fetch(`${base}/api/cleanup/freeze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root }),
    });
  }

  it("freezes the project and reports the cut list, anchors and revision", async () => {
    const response = await post(project.root);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      revision: number;
      master: { cutList: { kept: unknown[] }; anchorWords: unknown[]; fingerprint: string };
    };
    expect(body.revision).toBe(1);
    expect(body.master.cutList.kept).toHaveLength(2);
    expect(body.master.anchorWords).toHaveLength(2);
    expect(body.master.fingerprint).toHaveLength(64);
    expect(existsSync(path.join(project.root, "edit.json"))).toBe(false);
  });

  it("rejects a relative root and another method", async () => {
    const relative = await post("relative/path");
    expect(relative.status).toBe(400);

    const get = await fetch(`${base}/api/cleanup/freeze?root=${encodeURIComponent(project.root)}`);
    expect(get.status).toBe(405);
  });

  it("reports a project without a transcript as 404", async () => {
    const silent = makeTestProject({ media: { fileName: "take.mp4" } });
    try {
      const response = await post(silent.root);
      expect(response.status).toBe(404);
    } finally {
      silent.cleanup();
    }
  });

  it("reports a folder with no project as 404", async () => {
    const empty = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-freeze-"));
    try {
      const response = await post(empty);
      expect(response.status).toBe(404);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("reports an old project.json folder as 410 with the old-version message", async () => {
    const old = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-freeze-old-"));
    try {
      await writeFile(
        path.join(old, "project.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "p1",
          name: "Old",
          createdAt: "2026-11-21T00:00:00.000Z",
        }),
      );

      const response = await post(old);

      expect(response.status).toBe(410);
      const body = (await response.json()) as { code: string; error: string };
      expect(body.code).toBe("old-project");
      expect(body.error).toBe(OLD_PROJECT_MESSAGE);
    } finally {
      await rm(old, { recursive: true, force: true });
    }
  });
});
