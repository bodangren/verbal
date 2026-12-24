import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import {
  LINKED_SOURCE_CHANGED_MESSAGE,
  LINKED_SOURCE_MISSING_MESSAGE,
  OLD_PROJECT_MESSAGE,
  ProjectDb,
  type SequenceView,
} from "@verbal/core/project-db";
import { canonicalJson } from "@verbal/storyboard/hash";
import type { Operation, Removed } from "@verbal/sequence";
import { recordedCutInput, resolveCut } from "@verbal/sequence";
import {
  attemptCutStep,
  mapMarkerTimes,
  attemptIntervals,
  pauseCutStep,
  planDraft,
} from "@verbal/takes";
import opsHandler from "../pages/api/sequence/ops";
import { SEQUENCE_BODY_LIMIT_BYTES, createSequenceApi, describeOperation } from "./sequence-api";
import { setJobRegistry } from "./registry";
import { openSpeechDatabase } from "./speech-db";
import { createReviewCardsApi } from "./review-cards";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const api = createSequenceApi();
const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon"];

let project: TestProject;
const extraFolders: string[] = [];

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
  project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: 10 },
    words: sampleWords(WORDS),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  project.cleanup();
  while (extraFolders.length > 0) {
    rmSync(extraFolders.pop()!, { recursive: true, force: true });
  }
});

/** A folder with `project.json` only; the test removes it afterwards. */
function oldProjectFolder(): string {
  const parent = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-test-old-"));
  extraFolders.push(parent);
  const root = path.join(parent, "old");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "project.json"), "{}");
  return root;
}

async function currentView(): Promise<SequenceView> {
  const result = await api.get({ root: project.root });
  if (result.status !== 200) throw new Error(`GET failed with status ${result.status}`);
  return result.body as SequenceView;
}

function clipIdOf(view: SequenceView): string {
  const item = view.items[0];
  if (item === undefined || item.kind !== "clip") throw new Error("no initial clip");
  return item.id;
}

function opBody(
  overrides: {
    op?: Operation;
    opId?: string;
    expectedRevision?: number;
    root?: string;
    sequenceId?: string;
  } = {},
): Record<string, unknown> {
  return {
    root: overrides.root ?? project.root,
    opId: overrides.opId ?? randomUUID(),
    sequenceId: overrides.sequenceId ?? project.sequenceId,
    expectedRevision: overrides.expectedRevision ?? 0,
    op: overrides.op ?? { kind: "undo" },
  };
}

describe("GET /api/sequence", () => {
  it("returns the view of the active sequence", async () => {
    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    const view = result.body as SequenceView;
    expect(view.sequenceId).toBe(project.sequenceId);
    expect(view.sourceId).toBe(project.sourceId);
    expect(view.revision).toBe(0);
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ kind: "clip", inSeconds: 0, outSeconds: 10 });
    expect(view.projection.map((word) => word.text)).toEqual(WORDS);
    expect(view.transcriptVersion).toBe(1);
    expect(view.undo).toBeNull();
    expect(view.redo).toBeNull();
  });

  it("returns the empty view for a project with no active source", async () => {
    const empty = makeTestProject();
    try {
      const result = await api.get({ root: empty.root });

      expect(result.status).toBe(200);
      expect(result.body).toEqual({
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
        sourceWarning: null,
      });
    } finally {
      empty.cleanup();
    }
  });

  it("answers 404 for a folder with no project", async () => {
    const result = await api.get({ root: path.join(project.root, "missing") });

    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: "no project" });
  });

  it("answers 410 for a folder with project.json only", async () => {
    const result = await api.get({ root: oldProjectFolder() });

    expect(result.status).toBe(410);
    expect(result.body).toEqual({ code: "old-project", error: OLD_PROJECT_MESSAGE });
  });

  it("reports no warning for a copied source", async () => {
    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    expect((result.body as { sourceWarning?: unknown }).sourceWarning).toBeNull();
  });

  it("reports no warning while the linked file still matches", async () => {
    addLinkedSource(project);

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    expect((result.body as { sourceWarning?: unknown }).sourceWarning).toBeNull();
  });

  it("reports the D3 message when the linked file changed on disk", async () => {
    const { file } = addLinkedSource(project);
    utimesSync(file, new Date(), new Date(1_700_000_100_000));

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    expect((result.body as { sourceWarning?: unknown }).sourceWarning).toBe(
      LINKED_SOURCE_CHANGED_MESSAGE,
    );
  });

  it("reports the missing message when the linked file is gone", async () => {
    const { file } = addLinkedSource(project);
    unlinkSync(file);

    const result = await api.get({ root: project.root });

    expect(result.status).toBe(200);
    expect((result.body as { sourceWarning?: unknown }).sourceWarning).toBe(
      LINKED_SOURCE_MISSING_MESSAGE,
    );
  });
});

/** The linked file a test registers, as an absolute path. */
function addLinkedSource(project: TestProject): { file: string } {
  const bytes = "linked-media-bytes";
  const file = path.join(project.root, "linked.mp4");
  writeFileSync(file, bytes);
  const info = statSync(file);
  const db = project.open();
  try {
    db.addSource({
      contentHash: createHash("sha256").update(bytes).digest("hex"),
      path: file,
      mode: "external",
      sizeBytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      durationSeconds: 10,
      hasVideo: true,
      hasAudio: true,
    });
  } finally {
    db.close();
  }
  return { file };
}

describe("POST /api/sequence/ops", () => {
  it("drops client-sent punch-in asset facts and refuses until a heard clip exists", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const forged = {
        kind: "punchIn",
        targets: [{ itemId: clipIdOf(view), inSeconds: 0, outSeconds: 0.95 }],
        assetId: "any-asset",
        heardId: "heard-1",
        transcriptVersion: 1,
        heardSettingsHash: "hash",
        text: "forged words",
        cover: "auto",
        assetDurationSeconds: 1,
        words: [{ id: "g0", text: "forged", start: 0, end: 0.5 }],
        coverSourceSeconds: 0,
        providerAssetId: "provider-asset",
      } as unknown as Operation;

      const result = await api.post(opBody({ op: forged }));

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        code: "heard-expired",
        message: "The Hear expired. Make a new Hear.",
      });
      const after = await currentView();
      expect(after.revision).toBe(view.revision);
      expect(after.items.some((item) => item.kind === "generated")).toBe(false);
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("applies a cut and returns the new view", async () => {
    const view = await currentView();
    const result = await api.post(
      opBody({
        op: { kind: "cut", targets: [{ itemId: clipIdOf(view), inSeconds: 0, outSeconds: 0.95 }] },
      }),
    );

    expect(result.status).toBe(200);
    const next = result.body as SequenceView;
    expect(next.revision).toBe(1);
    expect("replayed" in next).toBe(false);
    expect(
      next.projection.filter((word) => word.state === "kept").map((word) => word.wordId),
    ).toEqual(["w2", "w3", "w4"]);
    expect(next.projection.find((word) => word.wordId === "w0")?.state).toBe("removed");
    expect(next.projection.find((word) => word.wordId === "w1")?.state).toBe("removed");
  });

  it("includes a null sourceWarning in a successful POST answer", async () => {
    const view = await currentView();
    const result = await api.post(
      opBody({
        op: { kind: "cut", targets: [{ itemId: clipIdOf(view), inSeconds: 0, outSeconds: 0.45 }] },
      }),
    );

    expect(result.status).toBe(200);
    expect((result.body as { sourceWarning?: unknown }).sourceWarning).toBeNull();
  });

  it("reports the D3 message in POST answers when the linked file changed", async () => {
    const { file } = addLinkedSource(project);
    const linked = await currentView();
    const linkedClip = linked.items[0];
    if (linked.sequenceId === null || linkedClip === undefined || linkedClip.kind !== "clip") {
      throw new Error("no linked sequence or clip");
    }
    utimesSync(file, new Date(), new Date(1_700_000_100_000));
    const opId = randomUUID();
    const op: Operation = {
      kind: "cut",
      targets: [{ itemId: linkedClip.id, inSeconds: 0, outSeconds: 0.45 }],
    };
    const body = opBody({
      opId,
      sequenceId: linked.sequenceId,
      expectedRevision: linked.revision,
      op,
    });

    const first = await api.post(body);
    expect(first.status).toBe(200);
    expect((first.body as { sourceWarning?: unknown }).sourceWarning).toBe(
      LINKED_SOURCE_CHANGED_MESSAGE,
    );

    const replayed = await api.post(body);
    expect(replayed.status).toBe(200);
    expect((replayed.body as { replayed?: unknown }).replayed).toBe(true);
    expect((replayed.body as { sourceWarning?: unknown }).sourceWarning).toBe(
      LINKED_SOURCE_CHANGED_MESSAGE,
    );
  });

  it("answers 409 with the current revision when expectedRevision is stale", async () => {
    const result = await api.post(opBody({ expectedRevision: 5 }));

    expect(result.status).toBe(409);
    expect(result.body).toEqual({ code: "stale-revision", revision: 0 });
  });

  it("refuses an invalid operation with 422", async () => {
    const result = await api.post(opBody({ op: { kind: "cut", targets: [] } }));

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "invalid-operation" });
    expect(typeof (result.body as { message?: unknown }).message).toBe("string");
  });

  it("refuses a carded swap when the card's take has no draft", async () => {
    const view = await currentView();
    const cutOpId = randomUUID();
    const cut = await api.post(
      opBody({
        opId: cutOpId,
        op: { kind: "cut", targets: [{ itemId: clipIdOf(view), inSeconds: 2, outSeconds: 3 }] },
      }),
    );
    expect(cut.status).toBe(200);
    const afterCut = cut.body as SequenceView;

    const db = project.open();
    try {
      db.addTake({
        id: "take-1",
        uploadPath: "assets/takes/take-1.webm",
        scriptJson: '[{"beatId":"b0","text":"alpha"}]',
        language: "en",
        recordedSeconds: 10,
      });
      db.recordKeepDecision({
        takeId: "take-1",
        scriptRevision: "rev-1",
        beatId: "b0",
        rangesFingerprint: "fp-1",
      });
    } finally {
      db.close();
    }

    const result = await api.post(
      opBody({
        expectedRevision: 1,
        op: {
          kind: "swap",
          restore: [{ itemId: `${cutOpId}:1`, inSeconds: 2, outSeconds: 3 }],
          cut: [{ itemId: `${cutOpId}:2`, inSeconds: 3, outSeconds: 5 }],
          card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
        },
      }),
    );

    expect(result.status).toBe(422);
    expect(typeof (result.body as { message?: unknown }).message).toBe("string");
    expect(afterCut.revision).toBe(1);
    const after = ProjectDb.open(project.root);
    try {
      expect(after.view().revision).toBe(1);
      expect(after.reviewDecisions("take-1")).toHaveLength(1);
    } finally {
      after.close();
    }
  });

  it("refuses a malformed swap body", async () => {
    const missingList = await api.post(opBody({ op: { kind: "swap", cut: [] } as unknown as Operation }));
    expect(missingList.status).toBe(422);
    expect(missingList.body).toMatchObject({ code: "invalid-operation" });

    const bothEmpty = await api.post(
      opBody({ op: { kind: "swap", restore: [], cut: [] } }),
    );
    expect(bothEmpty.status).toBe(422);
    expect(bothEmpty.body).toMatchObject({ code: "invalid-operation" });

    const badCard = await api.post(
      opBody({
        op: {
          kind: "swap",
          restore: [],
          cut: [{ itemId: "op-cut:2", inSeconds: 3, outSeconds: 5 }],
          card: { takeId: "take-1" },
        } as unknown as Operation,
      }),
    );
    expect(badCard.status).toBe(422);
    expect(badCard.body).toMatchObject({ code: "invalid-operation" });
  });

  it("refuses an undo with nothing to undo", async () => {
    const result = await api.post(opBody({ op: { kind: "undo" } }));

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "nothing-to-undo" });
  });

  it("replays a known opId without appending a new revision", async () => {
    const view = await currentView();
    const opId = randomUUID();
    const op: Operation = {
      kind: "cut",
      targets: [{ itemId: clipIdOf(view), inSeconds: 0, outSeconds: 0.45 }],
    };

    const first = await api.post(opBody({ opId, op }));
    expect(first.status).toBe(200);
    expect("replayed" in (first.body as SequenceView)).toBe(false);

    const second = await api.post(opBody({ opId, op }));
    expect(second.status).toBe(200);
    const secondView = second.body as SequenceView & { replayed?: true };
    expect(secondView.replayed).toBe(true);
    expect(secondView.revision).toBe(1);
  });

  it("names the cut after undo and redo", async () => {
    const view = await currentView();
    const cut = await api.post(
      opBody({
        op: { kind: "cut", targets: [{ itemId: clipIdOf(view), inSeconds: 0, outSeconds: 0.95 }] },
      }),
    );
    expect(cut.status).toBe(200);

    const undo = await api.post(opBody({ expectedRevision: 1, op: { kind: "undo" } }));
    expect(undo.status).toBe(200);
    const undoView = undo.body as SequenceView;
    expect(undoView.revision).toBe(2);
    expect(undoView.undo).toBeNull();
    expect(undoView.redo).toEqual({ label: 'cut "alpha beta"' });

    const redo = await api.post(opBody({ expectedRevision: 2, op: { kind: "redo" } }));
    expect(redo.status).toBe(200);
    const redoView = redo.body as SequenceView;
    expect(redoView.revision).toBe(3);
    expect(redoView.undo).toEqual({ label: 'cut "alpha beta"' });
    expect(redoView.redo).toBeNull();
  });

  it("refuses an operation on a project with no active source", async () => {
    const empty = makeTestProject();
    try {
      const result = await api.post({
        root: empty.root,
        opId: randomUUID(),
        sequenceId: "seq_none",
        expectedRevision: 0,
        op: { kind: "undo" },
      });

      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ code: "no-source" });
    } finally {
      empty.cleanup();
    }
  });

  it("answers 410 for an old project", async () => {
    const result = await api.post({
      root: oldProjectFolder(),
      opId: randomUUID(),
      sequenceId: "seq_old",
      expectedRevision: 0,
      op: { kind: "undo" },
    });

    expect(result.status).toBe(410);
    expect(result.body).toEqual({ code: "old-project", error: OLD_PROJECT_MESSAGE });
  });
});

describe("ops route", () => {
  function fakeRequest(method: string): IncomingMessage {
    const request = new EventEmitter() as IncomingMessage;
    request.method = method;
    request.url = "/api/sequence/ops";
    request.headers = { host: "127.0.0.1" };
    return request;
  }

  function fakeResponse(): ServerResponse & { statusCode?: number; body?: unknown } {
    const result: {
      statusCode?: number;
      body?: unknown;
      setHeader(): unknown;
      end(body?: string): void;
    } = {
      setHeader() {
        return result;
      },
      end(body?: string) {
        if (typeof body === "string") result.body = JSON.parse(body);
      },
    };
    return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
  }

  it("allows POST only", async () => {
    const res = fakeResponse();

    await opsHandler(fakeRequest("GET"), res);

    expect(res.statusCode).toBe(405);
  });

  it("answers 413 for a body above the limit", async () => {
    const request = fakeRequest("POST");
    request.headers = { host: "127.0.0.1", "content-length": String(SEQUENCE_BODY_LIMIT_BYTES + 1) };
    const res = fakeResponse();

    await opsHandler(request, res);

    expect(res.statusCode).toBe(413);
  });

  it("answers 413 for a pre-parsed body above the limit", async () => {
    const request = fakeRequest("POST");
    Object.assign(request, {
      body: {
        root: project.root,
        opId: randomUUID(),
        sequenceId: "sequence",
        expectedRevision: 0,
        op: { kind: "undo" },
        padding: "x".repeat(SEQUENCE_BODY_LIMIT_BYTES),
      },
    });
    const res = fakeResponse();

    await opsHandler(request, res);

    expect(res.statusCode).toBe(413);
  });

  it("applies one operation through the page handler", async () => {
    const view = await currentView();
    const request = fakeRequest("POST");
    (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
      yield Buffer.from(
        JSON.stringify({
          root: project.root,
          opId: randomUUID(),
          sequenceId: project.sequenceId,
          expectedRevision: 0,
          op: { kind: "cut", targets: [{ itemId: clipIdOf(view), inSeconds: 0, outSeconds: 0.45 }] },
        }),
      );
    };
    const res = fakeResponse();

    await opsHandler(request, res);

    expect(res.statusCode).toBe(200);
    expect((res.body as SequenceView).revision).toBe(1);
  });
});

/** Runs `run` with the view of a project that holds the given words. */
function withView(texts: readonly string[], run: (view: SequenceView, clipId: string) => void): void {
  const made = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: 10 },
    words: sampleWords(texts),
  });
  try {
    const db = made.open();
    try {
      const view = db.view();
      const item = view.items[0];
      if (item === undefined || item.kind !== "clip") throw new Error("no initial clip");
      run(view, item.id);
    } finally {
      db.close();
    }
  } finally {
    made.cleanup();
  }
}

describe("describeOperation", () => {
  it("labels a cut with the words in the target range", () => {
    withView(["alpha", "beta", "gamma"], (view, clipId) => {
      const label = describeOperation(view, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 0.95 }],
      });
      expect(label).toBe('cut "alpha beta"');
    });
  });

  it("labels a Thai cut without a space between Thai words", () => {
    withView(["สวัสดี", "ครับ"], (view, clipId) => {
      const label = describeOperation(view, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 0.95 }],
      });
      expect(label).toBe('cut "สวัสดีครับ"');
    });
  });

  it("keeps a space between Latin words and between mixed-script words", () => {
    withView(["alpha", "สวัสดี", "beta"], (view, clipId) => {
      const firstTwo = describeOperation(view, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 0.95 }],
      });
      expect(firstTwo).toBe('cut "alpha สวัสดี"');

      const secondAndThird = describeOperation(view, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0.5, outSeconds: 1.45 }],
      });
      expect(secondAndThird).toBe('cut "สวัสดี beta"');
    });
  });

  it("joins three Thai words without spaces", () => {
    withView(["สวัสดี", "ครับ", "ผม"], (view, clipId) => {
      const label = describeOperation(view, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 1.45 }],
      });
      expect(label).toBe('cut "สวัสดีครับผม"');
    });
  });

  it("shows three words and an ellipsis for a longer cut", () => {
    withView(WORDS, (view, clipId) => {
      const label = describeOperation(view, {
        kind: "cut",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 2.45 }],
      });
      expect(label).toBe('cut "alpha beta gamma …"');
    });
  });

  it("labels a swap and a cut from the card's beat, one-based", async () => {
    const view = await currentView();
    expect(
      describeOperation(view, {
        kind: "swap",
        restore: [],
        cut: [],
        card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" },
      }),
    ).toBe("Swap beat 3");
    expect(
      describeOperation(view, {
        kind: "cut",
        targets: [],
        card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
      }),
    ).toBe("Cut beat 1");
  });

  it("labels a move with the words in its targets", () => {
    withView(["alpha", "beta", "gamma"], (view, clipId) => {
      const label = describeOperation(view, {
        kind: "move",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 0.95 }],
        to: null,
      });
      expect(label).toBe('move "alpha beta"');
    });
  });

  it("labels a whole-target restore from the removed words", () => {
    const made = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(WORDS),
    });
    try {
      const db = made.open();
      try {
        const before = db.view();
        const clip = clipIdOf(before);
        const outcome = db.applyOperation(
          {
            opId: randomUUID(),
            sequenceId: made.sequenceId!,
            expectedRevision: 0,
            op: { kind: "cut", targets: [{ itemId: clip, inSeconds: 0, outSeconds: 0.95 }] },
          },
          null,
        );
        expect(outcome.status).toBe(200);
        const after = db.view();
        const removed = after.items.find((item) => item.kind === "removed");
        if (removed === undefined || removed.kind !== "removed") {
          throw new Error("no removed range");
        }

        const whole = describeOperation(after, {
          kind: "restore",
          targets: [{ itemId: removed.id }],
        });
        expect(whole).toBe('restore "alpha beta"');

        const part = describeOperation(after, {
          kind: "restore",
          targets: [{ itemId: removed.id, inSeconds: 0, outSeconds: 0.45 }],
        });
        expect(part).toBe('restore "alpha"');
      } finally {
        db.close();
      }
    } finally {
      made.cleanup();
    }
  });

  it("labels a multi-target restore from the removed words of every target", () => {
    const made = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(WORDS),
    });
    try {
      const db = made.open();
      try {
        const before = db.view();
        const clip = clipIdOf(before);
        const outcome = db.applyOperation(
          {
            opId: randomUUID(),
            sequenceId: made.sequenceId!,
            expectedRevision: 0,
            op: {
              kind: "cut",
              targets: [
                { itemId: clip, inSeconds: 0, outSeconds: 0.95 },
                { itemId: clip, inSeconds: 1.45, outSeconds: 2.45 },
              ],
            },
          },
          null,
        );
        expect(outcome.status).toBe(200);
        const after = db.view();
        const removed = after.items
          .filter((item): item is Removed => item.kind === "removed")
          .sort((a, b) => a.inSeconds - b.inSeconds);
        expect(removed).toHaveLength(2);

        const label = describeOperation(after, {
          kind: "restore",
          targets: removed.map((item) => ({ itemId: item.id })),
        });
        expect(label).toBe('restore "alpha beta delta …"');
      } finally {
        db.close();
      }
    } finally {
      made.cleanup();
    }
  });

  it("labels a gap insert with one decimal", () => {
    withView(["alpha"], (view) => {
      expect(describeOperation(view, { kind: "insertGap", at: null, seconds: 0.5 })).toBe(
        "insert 0.5 s of silence",
      );
      expect(describeOperation(view, { kind: "insertGap", at: null, seconds: 1 })).toBe(
        "insert 1.0 s of silence",
      );
    });
  });

  it("labels paragraph breaks", () => {
    withView(["alpha"], (view) => {
      expect(describeOperation(view, { kind: "setParagraphBreak", atSeconds: 0, on: true })).toBe(
        "split paragraph",
      );
      expect(describeOperation(view, { kind: "setParagraphBreak", atSeconds: 0, on: false })).toBe(
        "join paragraphs",
      );
    });
  });

  it("labels undo and redo with null", () => {
    withView(["alpha"], (view) => {
      expect(describeOperation(view, { kind: "undo" })).toBeNull();
      expect(describeOperation(view, { kind: "redo" })).toBeNull();
    });
  });

  it("labels a cut with no words in its targets as the verb alone", () => {
    withView(["alpha"], (view) => {
      expect(describeOperation(view, { kind: "cut", targets: [{ itemId: "gap_1" }] })).toBe("cut");
    });
  });
});

describe("describeOperation with a punch-in", () => {
  it("labels the corrected text", () => {
    withView(["alpha", "beta", "gamma"], (view, clipId) => {
      const label = describeOperation(view, {
        kind: "punchIn",
        targets: [{ itemId: clipId, inSeconds: 0, outSeconds: 0.95 }],
        assetId: "asset-sha",
        heardId: "heard-1",
        transcriptVersion: 1,
        heardSettingsHash: "hash",
        text: "fixed words here",
        cover: "auto",
      });
      expect(label).toBe('punch in "fixed words here"');
    });
  });
});


describe("POST /api/sequence/ops with a punch-in", () => {
  const PUNCH_TEXT = "fixed words";
  const SETTINGS_HASH = "settings-hash-for-tests";
  const OP_ID = "11111111-2222-4333-8444-555555555555";

  function targetOf(view: SequenceView): { itemId: string; inSeconds: number; outSeconds: number } {
    return { itemId: clipIdOf(view), inSeconds: 0, outSeconds: 1 };
  }

  function writeHearRow(
    root: string,
    overrides: {
      targets?: unknown;
      textHash?: string;
      settingsHash?: string;
      transcriptVersion?: number;
      revision?: number;
      expiresAt?: string;
      durationSeconds?: number;
    } = {},
  ): { heardId: string; assetId: string; matchedAssetId: string; providerAssetId: string } {
    const heardId = randomUUID();
    const assetBytes = Buffer.from(`matched audio for ${heardId}`);
    const assetId = createHash("sha256").update(assetBytes).digest("hex");
    const relative = `assets/speech/${assetId}.wav`;
    mkdirSync(path.join(root, "assets", "speech"), { recursive: true });
    const store = ProjectDb.open(root);
    let projectId = "";
    let sourceId = "";
    let sequenceId = "";
    try {
      projectId = store.project().id;
      const view = store.view();
      sourceId = view.sourceId!;
      sequenceId = view.sequenceId!;
    } finally {
      store.close();
    }
    writeFileSync(path.join(root, relative), assetBytes);
    const raw = openSpeechDatabase(root);
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1.2, 48000, 2, ?)`,
        )
        .run(assetId, relative, new Date().toISOString());
      raw
        .prepare(
          `INSERT INTO hear_records
             (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
              targets_json, card_json, text_hash, settings_hash, asset_id, provider_asset_id,
              duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          heardId,
          projectId,
          sourceId,
          sequenceId,
          overrides.transcriptVersion ?? 1,
          overrides.revision ?? 0,
          typeof overrides.targets === "string" ? overrides.targets : canonicalJson(overrides.targets ?? []),
          overrides.textHash ?? createHash("sha256").update(PUNCH_TEXT).digest("hex"),
          overrides.settingsHash ?? SETTINGS_HASH,
          assetId,
          `provider-${assetId}`,
          overrides.durationSeconds ?? 1.2,
          JSON.stringify([{ id: "heard:w1", text: "fixed", start: 0, end: 0.5 }]),
          0,
          new Date().toISOString(),
          overrides.expiresAt ?? new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        );
    } finally {
      raw.close();
    }
    // The client sends the matched asset the Hear job returned (spec D9).
    return { heardId, assetId, matchedAssetId: assetId, providerAssetId: `provider-${assetId}` };
  }

  function punchBody(
    view: SequenceView,
    target: { itemId: string; inSeconds: number; outSeconds: number },
    heardId: string | undefined,
    assetId: string,
    extraOp: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return opBody({
      opId: OP_ID,
      expectedRevision: view.revision,
      sequenceId: view.sequenceId ?? undefined,
      op: {
        kind: "punchIn",
        targets: [target],
        assetId,
        ...(heardId === undefined ? {} : { heardId }),
        transcriptVersion: 1,
        heardSettingsHash: SETTINGS_HASH,
        text: PUNCH_TEXT,
        cover: "auto",
        assetDurationSeconds: 999,
        words: [{ id: "forged", text: "forged", start: 0, end: 999 }],
        coverSourceSeconds: 999,
        providerAssetId: "forged-provider",
        ...extraOp,
      } as unknown as Operation,
    });
  }

  it("refuses an Insert that names the provider asset instead of the matched asset", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, providerAssetId } = writeHearRow(project.root, { targets: [target] });
      const response = await api.post(punchBody(view, target, heardId, providerAssetId));
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: "heard-mismatch" });
      expect((await currentView()).revision).toBe(view.revision);
    } finally {
      setJobRegistry(undefined);
    }
  });

  it.each(["changed bytes", "wrong provider", "symlinked file"] as const)(
    "refuses Insert with %s before creating a job",
    async (failure) => {
      const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
      setJobRegistry(memory);
      let outside = "";
      try {
        const view = await currentView();
        const target = targetOf(view);
        const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
        const file = path.join(project.root, "assets", "speech", `${assetId}.wav`);
        if (failure === "changed bytes") writeFileSync(file, "changed bytes");
        if (failure === "wrong provider") {
          const raw = openSpeechDatabase(project.root);
          try {
            raw.prepare("UPDATE speech_assets SET provider = 'minimax' WHERE asset_id = ?").run(assetId);
          } finally {
            raw.close();
          }
        }
        if (failure === "symlinked file") {
          outside = mkdtempSync(path.join(os.tmpdir(), "verbal-hear-asset-"));
          const outsideFile = path.join(outside, "asset.wav");
          writeFileSync(outsideFile, Buffer.from(`matched audio for ${heardId}`));
          unlinkSync(file);
          symlinkSync(outsideFile, file);
        }
        const response = await api.post(punchBody(view, target, heardId, assetId));
        expect(response).toEqual({
          status: 409,
          body: {
            code: "asset-missing",
            message: "The heard clip is missing. Make a new Hear.",
          },
        });
        expect(memory.list()).toHaveLength(0);
        expect((await currentView()).revision).toBe(view.revision);
      } finally {
        if (outside !== "") rmSync(outside, { recursive: true, force: true });
        setJobRegistry(undefined);
      }
    },
  );

  it("inserts the heard clip and ignores forged client values", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId, matchedAssetId } = writeHearRow(project.root, { targets: [target] });
      const response = await api.post(
        punchBody(view, target, heardId, assetId, {
          assetDurationSeconds: "not-a-duration",
          words: "not-an-array",
          coverSourceSeconds: { forged: true },
          providerAssetId: 42,
        }),
      );
      expect(response.status).toBe(200);
      if (response.status !== 200) throw new Error(JSON.stringify(response.body));
      const result = response.body as SequenceView;
      const generated = result.items.find((item) => item.kind === "generated");
      expect(generated).toEqual(
        expect.objectContaining({
          assetId: matchedAssetId,
          assetDurationSeconds: 1.2,
          coverSourceSeconds: 0,
          punchInId: OP_ID,
        }),
      );
      expect(
        result.projection.filter((word) => word.origin === "generated").map((word) => word.wordId),
      ).toEqual([`${OP_ID}:w1`]);
      expect(result.revision).toBe(1);
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("replays a successful Insert by opId before resolving its expired Hear", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const body = punchBody(view, target, heardId, assetId);
      const inserted = await api.post(body);
      expect(inserted.status).toBe(200);
      const replayed = await api.post(body);
      expect(replayed.status).toBe(200);
      expect(replayed.body).toMatchObject({ replayed: true, revision: 1 });
      expect((await currentView()).revision).toBe(1);
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("refuses a transcript change inside the decision transaction as heard-mismatch", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    const original = ProjectDb.prototype.applyOperation;
    let calls = 0;
    const spy = vi.spyOn(ProjectDb.prototype, "applyOperation").mockImplementation(function (
      this: ProjectDb,
      request,
      label,
      now,
      check,
    ) {
      calls += 1;
      if (calls === 2) {
        const concurrent = project.open();
        try {
          const sourceId = concurrent.view().sourceId!;
          concurrent.addTranscriptVersion(sourceId, {
            engine: "test",
            language: "en",
            words: sampleWords(WORDS),
          });
        } finally {
          concurrent.close();
        }
      }
      return original.call(this, request, label, now, check);
    });
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const response = await api.post(punchBody(view, target, heardId, assetId));
      expect(response).toEqual({
        status: 409,
        body: {
          code: "heard-mismatch",
          message: "The transcript changed since the Hear.",
        },
      });
      const persisted = project.open();
      try {
        expect(persisted.view().revision).toBe(0);
      } finally {
        persisted.close();
      }
    } finally {
      spy.mockRestore();
      setJobRegistry(undefined);
    }
  });

  it("reads settings from the decision transaction instead of the earlier Hear row", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    const original = ProjectDb.prototype.applyOperation;
    let calls = 0;
    const spy = vi.spyOn(ProjectDb.prototype, "applyOperation").mockImplementation(function (
      this: ProjectDb,
      request,
      label,
      now,
      check,
    ) {
      calls += 1;
      if (calls === 2) {
        const raw = openSpeechDatabase(project.root);
        try {
          raw
            .prepare("UPDATE hear_records SET settings_hash = ? WHERE heard_id = ?")
            .run("changed-settings-hash", (request.op as { heardId: string }).heardId);
        } finally {
          raw.close();
        }
      }
      return original.call(this, request, label, now, check);
    });
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const response = await api.post(punchBody(view, target, heardId, assetId));
      expect(response).toEqual({
        status: 409,
        body: {
          code: "heard-mismatch",
          message: "The Hear settings changed. Make a new Hear.",
        },
      });
      expect((await currentView()).revision).toBe(0);
    } finally {
      spy.mockRestore();
      setJobRegistry(undefined);
    }
  });

  it("refuses a duration that crosses the Insert limit before filling transaction facts", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    const original = ProjectDb.prototype.applyOperation;
    let calls = 0;
    const spy = vi.spyOn(ProjectDb.prototype, "applyOperation").mockImplementation(function (
      this: ProjectDb,
      request,
      label,
      now,
      check,
    ) {
      calls += 1;
      if (calls === 2) {
        const raw = openSpeechDatabase(project.root);
        try {
          raw
            .prepare("UPDATE hear_records SET duration_seconds = ? WHERE heard_id = ?")
            .run(10.1, (request.op as { heardId: string }).heardId);
        } finally {
          raw.close();
        }
      }
      return original.call(this, request, label, now, check);
    });
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const response = await api.post(punchBody(view, target, heardId, assetId));
      expect(response).toEqual({
        status: 422,
        body: {
          code: "limit-duration",
          message: "This clip is 10.1 s. Shorten the text to 10 s or less.",
        },
      });
      const persisted = project.open();
      try {
        expect(persisted.view().revision).toBe(0);
      } finally {
        persisted.close();
      }
      const raw = openSpeechDatabase(project.root);
      try {
        const row = raw.prepare("SELECT COUNT(*) AS count FROM operations").get() as { count: number };
        expect(row.count).toBe(0);
      } finally {
        raw.close();
      }
    } finally {
      spy.mockRestore();
      setJobRegistry(undefined);
    }
  });

  it("refuses changed targets, text and settings with heard-mismatch", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const changedTarget = { ...target, outSeconds: 2 };
      const mismatch = await api.post(punchBody(view, changedTarget, heardId, assetId));
      expect(mismatch).toEqual({
        status: 409,
        body: { code: "heard-mismatch", message: expect.stringContaining("targets") },
      });
      const wrongText = await api.post({
        ...punchBody(view, target, heardId, assetId),
        op: {
          ...(punchBody(view, target, heardId, assetId).op as Record<string, unknown>),
          text: "other words",
        },
      });
      expect(wrongText).toEqual({
        status: 409,
        body: { code: "heard-mismatch", message: expect.stringContaining("text") },
      });
      const wrongSettings = await api.post({
        ...punchBody(view, target, heardId, assetId),
        op: {
          ...(punchBody(view, target, heardId, assetId).op as Record<string, unknown>),
          heardSettingsHash: "other-hash",
        },
      });
      expect(wrongSettings).toEqual({
        status: 409,
        body: { code: "heard-mismatch", message: expect.stringContaining("settings") },
      });
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("refuses a retranscription and a changed revision", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const db = project.open();
      try {
        db.addTranscriptVersion(db.view().sourceId!, {
          engine: "test",
          language: "en",
          words: sampleWords(WORDS),
        });
      } finally {
        db.close();
      }
      const stale = await api.post(punchBody(view, target, heardId, assetId));
      expect(stale).toEqual({
        status: 409,
        body: { code: "heard-mismatch", message: expect.stringContaining("transcript") },
      });
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("refuses a changed revision and an expired row with heard-expired", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const { heardId, assetId } = writeHearRow(project.root, { targets: [target] });
      const db = project.open();
      try {
        const outcome = db.applyOperation(
          {
            opId: randomUUID(),
            sequenceId: view.sequenceId!,
            expectedRevision: 0,
            op: { kind: "cut", targets: [{ itemId: target.itemId, inSeconds: 2, outSeconds: 3 }] },
          },
          "cut",
        );
        expect(outcome.status).toBe(200);
      } finally {
        db.close();
      }
      const revised = await api.post(punchBody(view, target, heardId, assetId));
      expect(revised).toEqual({
        status: 409,
        body: { code: "heard-expired", message: expect.stringContaining("sequence") },
      });
      const view2 = await currentView();
      const target2 = targetOf(view2);
      const expired = writeHearRow(project.root, {
        targets: [target2],
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      const gone = await api.post(punchBody(view2, target2, expired.heardId, expired.assetId));
      expect(gone).toEqual({
        status: 409,
        body: { code: "heard-expired", message: expect.stringContaining("expired") },
      });
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("refuses without a row: running and failed jobs are not ready, otherwise expired", async () => {
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const view = await currentView();
      const target = targetOf(view);
      const running = await memory.create("speech");
      const busy = await api.post(punchBody(view, target, running.id, "any-asset"));
      expect(busy).toEqual({
        status: 409,
        body: { code: "heard-not-ready", message: expect.stringContaining("running") },
      });
      await memory.start(running.id);
      await memory.fail(running.id, "boom");
      const failed = await api.post(punchBody(view, target, running.id, "any-asset"));
      expect(failed).toEqual({
        status: 409,
        body: { code: "heard-not-ready", message: expect.stringContaining("failed") },
      });
      const missing = await api.post(punchBody(view, target, randomUUID(), "any-asset"));
      expect(missing).toEqual({
        status: 409,
        body: { code: "heard-expired", message: expect.stringContaining("expired") },
      });
      const noHeard = await api.post(punchBody(view, target, undefined, "any-asset"));
      expect(noHeard).toEqual({ status: 422, body: expect.objectContaining({ code: "invalid-operation" }) });
    } finally {
      setJobRegistry(undefined);
    }
  });
});


describe("POST /api/sequence/ops with a card fix", () => {
  const PUNCH_TEXT = "fixed words";
  const SETTINGS_HASH = "settings-hash-for-tests";
  const OP_ID = "11111111-2222-4333-8444-555555555555";

  type SeededTake = {
    project: TestProject;
    takeId: string;
    scriptRevision: string;
  };

  function seedTake(script: string, takes: { beatId: string; words: string[] }[]): SeededTake {
    const beats = [{ id: "b0", index: 0, text: script, wordCount: script.split(" ").length }];
    const words = takes.flatMap((take, index) =>
      take.words.map((text, position) => ({
        id: `w${index * 10 + position}`,
        text,
        start: index * 10 + position * 0.5,
        end: index * 10 + position * 0.5 + 0.4,
      })),
    );
    const project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: takes.length * 10 },
      words,
      language: "en",
    });
    const takeId = "take-1";
    const db = project.open();
    try {
      db.recordTakeUpload({
        take: {
          id: takeId,
          uploadPath: "takes/take-1.webm",
          scriptJson: JSON.stringify([{ beatId: "b0", text: script }]),
          language: "en",
          recordedSeconds: takes.length * 10,
        },
        markers: takes.map((take, index) => ({
          seq: index,
          kind: (index === 0 ? "start" : "retry") as "start" | "retry",
          beatId: take.beatId,
          attempt: index + 1,
          recordedSeconds: index * 10,
        })),
      });
      db.completeStep(takeId, { step: "normalized", normalizedPath: "takes/take-1.mp4" });
      db.completeStep(takeId, { step: "registered", sourceId: project.sourceId! });
      db.completeStep(takeId, { step: "transcribed", transcriptVersion: 1 });
      const stored = db.markers(takeId);
      const mapped = mapMarkerTimes(
        stored.map((marker) => ({
          kind: marker.kind,
          beatId: marker.beatId,
          attempt: marker.attempt,
          recordedSeconds: marker.recordedSeconds,
        })),
        takes.length * 10,
        takes.length * 10,
      );
      const checked = attemptIntervals(mapped, takes.length * 10);
      if (!checked.ok) throw new Error(checked.reason);
      const base = { beats, words, sourceSeconds: takes.length * 10, language: "en" as const };
      const input = checked.unmarked
        ? { ...base, unmarked: true as const }
        : {
            ...base,
            intervals: checked.intervals.map((interval, index) => ({
              beatId: mapped[index]!.beatId,
              attempt: mapped[index]!.attempt,
              start: interval.start,
              end: interval.end,
            })),
          };
      const plan = planDraft(input);
      const applied = db.applyDraft({
        takeId,
        sequenceId: project.sequenceId!,
        expectedRevision: 0,
        transcriptVersion: 1,
        steps: [attemptCutStep(takeId, plan.attemptRanges), pauseCutStep(takeId, plan.pauseRanges)],
      });
      if (applied.status !== 200) throw new Error("draft refused");
      const take = db.take(takeId)!;
      return { project, takeId, scriptRevision: take.scriptRevision };
    } finally {
      db.close();
    }
  }

  function writeMatchedHear(
    root: string,
    input: {
      targets: unknown;
      revision?: number;
      textHash?: string;
      card?: { takeId: string; scriptRevision: string; beatId: string } | null;
    },
  ): { heardId: string; assetId: string; providerAssetId: string; settingsHash: string } {
    const heardId = randomUUID();
    const assetBytes = Buffer.from(`matched audio for ${heardId}`);
    const assetId = createHash("sha256").update(assetBytes).digest("hex");
    const relative = `assets/speech/${assetId}.wav`;
    mkdirSync(path.join(root, "assets", "speech"), { recursive: true });
    const db = ProjectDb.open(root);
    let projectId = "";
    let sourceId = "";
    let sequenceId = "";
    let revision = 0;
    try {
      projectId = db.project().id;
      const view = db.view();
      sourceId = view.sourceId!;
      sequenceId = view.sequenceId!;
      revision = view.revision;
    } finally {
      db.close();
    }
    writeFileSync(path.join(root, relative), assetBytes);
    const raw = openSpeechDatabase(root);
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1.2, 48000, 2, ?)`,
        )
        .run(assetId, relative, new Date().toISOString());
      raw
        .prepare(
          `INSERT INTO hear_records
             (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
              targets_json, card_json, text_hash, settings_hash, asset_id, provider_asset_id,
              duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          heardId,
          projectId,
          sourceId,
          sequenceId,
          1,
          input.revision ?? revision,
          typeof input.targets === "string" ? input.targets : canonicalJson(input.targets),
          input.card === undefined || input.card === null ? null : canonicalJson(input.card),
          input.textHash ?? createHash("sha256").update(PUNCH_TEXT).digest("hex"),
          SETTINGS_HASH,
          assetId,
          `provider-${assetId}`,
          1.2,
          JSON.stringify([{ id: "heard:w1", text: PUNCH_TEXT, start: 0, end: 0.5 }]),
          0,
          new Date().toISOString(),
          new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        );
    } finally {
      raw.close();
    }
    return { heardId, assetId, providerAssetId: `provider-${assetId}`, settingsHash: SETTINGS_HASH };
  }

  function punchBody(
    root: string,
    view: SequenceView,
    target: { itemId: string; inSeconds: number; outSeconds: number },
    hear: { heardId: string; assetId: string },
    card: { takeId: string; scriptRevision: string; beatId: string },
  ): Record<string, unknown> {
    return opBody({
      root,
      opId: OP_ID,
      expectedRevision: view.revision,
      sequenceId: view.sequenceId ?? undefined,
      op: {
        kind: "punchIn",
        targets: [target],
        assetId: hear.assetId,
        heardId: hear.heardId,
        transcriptVersion: 1,
        heardSettingsHash: SETTINGS_HASH,
        text: PUNCH_TEXT,
        cover: "auto",
        card,
      } as unknown as Operation,
    });
  }

  it("closes the card on Insert and deletes its Keep in the same transaction", async () => {
    const { project, takeId, scriptRevision } = seedTake("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const cardsApi = createReviewCardsApi();
      const listed = await cardsApi.list({ root: project.root, takeId });
      expect(listed.status).toBe(200);
      const card = (listed.body as { cards: { id: { beatId: string } }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      );
      expect(card).not.toBeUndefined();
      const db = project.open();
      const view = db.view();
      db.close();
      const kept = await cardsApi.keep({
        root: project.root,
        takeId,
        scriptRevision,
        beatId: "b0",
        sequenceId: view.sequenceId,
        expectedRevision: view.revision,
      });
      expect(kept.status).toBe(200);
      const cutter = project.open();
      const cutterView = cutter.view();
      const cutClip = cutterView.items.find(
        (item) => item.kind === "clip" && item.inSeconds <= 0 && item.outSeconds >= 0.4,
      );
      if (cutClip === undefined || cutClip.kind !== "clip") throw new Error("no clip to cut");
      const stale = cutter.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: cutterView.sequenceId!,
          expectedRevision: cutterView.revision,
          op: {
            kind: "cut",
            targets: [{ itemId: cutClip.id, inSeconds: 0, outSeconds: 0.4 }],
          },
        },
        "cut",
      );
      expect(stale.status).toBe(200);
      cutter.close();
      const reopened = project.open();
      const current = reopened.view();
      const clip = current.items.find((item) => item.kind === "clip" && item.inSeconds <= 0.5)!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const target = { itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 };
      reopened.close();
      const hear = writeMatchedHear(project.root, { targets: [target], card: { takeId, scriptRevision, beatId: "b0" } });
      const response = await api.post(punchBody(project.root, current, target, hear, { takeId, scriptRevision, beatId: "b0" }));
      expect(response.status).toBe(200);
      const check = project.open();
      try {
        expect(check.reviewDecisions(takeId)).toEqual([]);
        const after = await cardsApi.list({ root: project.root, takeId });
        const closed = (after.body as { cards: { id: { beatId: string }; open: boolean; closedBy: string; fix: { kind: string } }[] }).cards.find(
          (entry) => entry.id.beatId === "b0",
        )!;
        expect(closed.open).toBe(false);
        expect(closed.closedBy).toBe("punchIn");
        expect(closed.fix.kind).toBe("off");
      } finally {
        check.close();
      }
      project.cleanup();
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("reopens on Undo and closes again on Redo", async () => {
    const { project, takeId, scriptRevision } = seedTake("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const cardsApi = createReviewCardsApi();
      const db = project.open();
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const target = { itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 };
      db.close();
      const hear = writeMatchedHear(project.root, { targets: [target], card: { takeId, scriptRevision, beatId: "b0" } });
      const inserted = await api.post(punchBody(project.root, view, target, hear, { takeId, scriptRevision, beatId: "b0" }));
      expect(inserted.status).toBe(200);
      const locked = await cardsApi.list({ root: project.root, takeId });
      const shut = (locked.body as { cards: { id: { beatId: string }; open: boolean; closedBy: string; fix: { kind: string } }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      )!;
      expect(shut.open).toBe(false);
      expect(shut.closedBy).toBe("punchIn");
      expect(shut.fix.kind).toBe("off");
      const undone = await api.post(
        opBody({ root: project.root, expectedRevision: view.revision + 1, sequenceId: view.sequenceId ?? undefined, op: { kind: "undo" } }),
      );
      expect(undone.status).toBe(200);
      const reopened = await cardsApi.list({ root: project.root, takeId });
      const open = (reopened.body as { cards: { id: { beatId: string }; open: boolean; fix: { kind: string } }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      )!;
      expect(open.open).toBe(true);
      expect(open.fix.kind).toBe("ready");
      const redone = await api.post(
        opBody({ root: project.root, opId: randomUUID(), expectedRevision: view.revision + 2, sequenceId: view.sequenceId ?? undefined, op: { kind: "redo" } }),
      );
      expect(redone.status).toBe(200);
      const reclosed = await cardsApi.list({ root: project.root, takeId });
      const closed = (reclosed.body as { cards: { id: { beatId: string }; open: boolean }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      )!;
      expect(closed.open).toBe(false);
      project.cleanup();
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("keeps the fix absent after an effective Swap", async () => {
    const { project, takeId } = seedTake("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
      { beatId: "b0", words: ["Call", "2001", "now"] },
    ]);
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const cardsApi = createReviewCardsApi();
      const listed = await cardsApi.list({ root: project.root, takeId });
      const card = (listed.body as { cards: { id: { beatId: string; scriptRevision: string; takeId: string }; options: { swap: { attemptIndex: number; restore: unknown[]; cut: unknown[] }[] } }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      )!;
      const option = card.options.swap[0]!;
      const swapDb = project.open();
      const swapView = swapDb.view();
      const swapSequenceId = swapView.sequenceId ?? undefined;
      const swapRevision = swapView.revision;
      swapDb.close();
      const swapped = await api.post(
        opBody({
          root: project.root,
          sequenceId: swapSequenceId,
          expectedRevision: swapRevision,
          op: {
            kind: "swap",
            restore: option.restore,
            cut: option.cut,
            card: { ...card.id, attemptIndex: option.attemptIndex },
          } as unknown as Operation,
        }),
      );
      expect(swapped.status).toBe(200);
      const after = await cardsApi.list({ root: project.root, takeId });
      const closed = (after.body as { cards: { id: { beatId: string }; open: boolean; fix: { kind: string } }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      )!;
      expect(closed.open).toBe(false);
      expect(closed.fix.kind).toBe("off");
      const undoneSwap = await api.post(
        opBody({ root: project.root, sequenceId: swapSequenceId, expectedRevision: swapRevision + 1, op: { kind: "undo" } }),
      );
      expect(undoneSwap.status).toBe(200);
      const reopenedSwap = await cardsApi.list({ root: project.root, takeId });
      const openAgain = (reopenedSwap.body as { cards: { id: { beatId: string }; open: boolean }[] }).cards.find(
        (entry) => entry.id.beatId === "b0",
      )!;
      expect(openAgain.open).toBe(true);
      project.cleanup();
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("refuses a heard mismatch and a changed span for a card punch-in", async () => {
    const { project } = seedTake("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const db = project.open();
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const target = { itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 };
      const take = db.take("take-1")!;
      db.close();
      const missing = await api.post(
        punchBody(project.root, view, target, { heardId: randomUUID(), assetId: "x" }, { takeId: "take-1", scriptRevision: take.scriptRevision, beatId: "b0" }),
      );
      expect(missing).toEqual({
        status: 409,
        body: { code: "heard-expired", message: expect.stringContaining("expired") },
      });
      const hear = writeMatchedHear(project.root, { targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.4 }], card: { takeId: "take-1", scriptRevision: take.scriptRevision, beatId: "b0" } });
      const stale = await api.post(
        punchBody(project.root, view, { itemId: clip.id, inSeconds: 0, outSeconds: 0.4 }, hear, { takeId: "take-1", scriptRevision: take.scriptRevision, beatId: "b0" }),
      );
      expect(stale).toEqual({
        status: 409,
        body: { code: "card-changed", message: expect.stringContaining("span") },
      });
      project.cleanup();
    } finally {
      setJobRegistry(undefined);
    }
  });
});

describe("POST /api/sequence/ops with a card-less punch-in", () => {
  const CARDLESS_TEXT = "fixed words";
  const CARDLESS_SETTINGS = "settings-hash-for-tests";
  const CARDLESS_OP_ID = "22222222-3333-4444-8555-555555555555";

  function seedTake(script: string, words: string[]): { project: TestProject } {
    const project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: words.map((text, index) => ({ id: `w${index}`, text, start: index, end: index + 0.4 })),
    });
    return { project };
  }

  function writeHear(
    root: string,
    input: { targets: unknown; card: { takeId: string; scriptRevision: string; beatId: string } | null },
  ): { heardId: string; assetId: string } {
    const heardId = randomUUID();
    const assetBytes = Buffer.from(`matched audio for ${heardId}`);
    const assetId = createHash("sha256").update(assetBytes).digest("hex");
    const relative = `assets/speech/${assetId}.wav`;
    mkdirSync(path.join(root, "assets", "speech"), { recursive: true });
    writeFileSync(path.join(root, relative), assetBytes);
    const raw = openSpeechDatabase(root);
    try {
      const db = ProjectDb.open(root);
      let projectId = "";
      let sourceId = "";
      let sequenceId = "";
      let revision = 0;
      try {
        projectId = db.project().id;
        const view = db.view();
        sourceId = view.sourceId!;
        sequenceId = view.sequenceId!;
        revision = view.revision;
      } finally {
        db.close();
      }
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1.2, 48000, 2, ?)`,
        )
        .run(assetId, relative, new Date().toISOString());
      raw
        .prepare(
          `INSERT INTO hear_records
             (heard_id, project_id, source_id, sequence_id, transcript_version, revision,
              targets_json, card_json, text_hash, settings_hash, asset_id, provider_asset_id,
              duration_seconds, words_json, cover_source_seconds, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          heardId,
          projectId,
          sourceId,
          sequenceId,
          1,
          revision,
          canonicalJson(input.targets),
          input.card === null ? null : canonicalJson(input.card),
          createHash("sha256").update(CARDLESS_TEXT).digest("hex"),
          CARDLESS_SETTINGS,
          assetId,
          `provider-${assetId}`,
          1.2,
          JSON.stringify([{ id: "heard:w1", text: CARDLESS_TEXT, start: 0, end: 0.5 }]),
          0,
          new Date().toISOString(),
          new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        );
    } finally {
      raw.close();
    }
    return { heardId, assetId };
  }

  function punchBodyWithoutCard(
    root: string,
    view: SequenceView,
    target: { itemId: string; inSeconds: number; outSeconds: number },
    hear: { heardId: string; assetId: string },
  ): Record<string, unknown> {
    return opBody({
      root,
      opId: CARDLESS_OP_ID,
      expectedRevision: view.revision,
      sequenceId: view.sequenceId ?? undefined,
      op: {
        kind: "punchIn",
        targets: [target],
        assetId: hear.assetId,
        heardId: hear.heardId,
        transcriptVersion: 1,
        heardSettingsHash: CARDLESS_SETTINGS,
        text: CARDLESS_TEXT,
        cover: "auto",
      } as unknown as Operation,
    });
  }

  it("applies with no card and binds the null Hear record", async () => {
    const { project } = seedTake("Call 1999 now.", ["Call", "2000", "now"]);
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const db = project.open();
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const target = { itemId: clip.id, inSeconds: 0.1, outSeconds: 0.3 };
      db.close();
      const hear = writeHear(project.root, { targets: [target], card: null });

      const response = await api.post(punchBodyWithoutCard(project.root, view, target, hear));

      expect(response.status).toBe(200);
      const posted = (response.body as { items: { kind: string; id: string }[] }).items;
      expect(posted.some((item) => item.kind === "generated")).toBe(true);
      const stored = project.open();
      try {
        const generated = stored
          .view()
          .items.find((item) => item.kind === "generated");
        if (generated === undefined || generated.kind !== "generated") {
          throw new Error("no generated item");
        }
        expect(generated.text).toBe(CARDLESS_TEXT);
      } finally {
        stored.close();
      }
      const undone = await api.post(
        opBody({ root: project.root, expectedRevision: view.revision + 1, sequenceId: view.sequenceId ?? undefined, op: { kind: "undo" } }),
      );
      expect(undone.status).toBe(200);
      expect(
        ((undone.body as { items: { kind: string }[] }).items.some((item) => item.kind === "generated")),
      ).toBe(false);
      const redone = await api.post(
        opBody({ root: project.root, opId: randomUUID(), expectedRevision: view.revision + 2, sequenceId: view.sequenceId ?? undefined, op: { kind: "redo" } }),
      );
      expect(redone.status).toBe(200);
      expect(
        ((redone.body as { items: { kind: string }[] }).items.some((item) => item.kind === "generated")),
      ).toBe(true);
      project.cleanup();
    } finally {
      setJobRegistry(undefined);
    }
  });

  it("refuses when the Hear record named a card", async () => {
    const { project } = seedTake("Call 1999 now.", ["Call", "2000", "now"]);
    const memory = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    setJobRegistry(memory);
    try {
      const db = project.open();
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip");
      if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
      const target = { itemId: clip.id, inSeconds: 0.1, outSeconds: 0.3 };
      db.close();
      const hear = writeHear(project.root, {
        targets: [target],
        card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
      });

      const response = await api.post(punchBodyWithoutCard(project.root, view, target, hear));

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        code: "heard-mismatch",
        message: expect.stringContaining("card"),
      });
      project.cleanup();
    } finally {
      setJobRegistry(undefined);
    }
  });
});

describe("POST /api/sequence/ops with a cleanup cut (F2-F3)", () => {
  const FILLER_WORDS = ["so", "um", "today", "um", "end"];
  const P1 = { inSeconds: 0.45, outSeconds: 0.95 };
  const P2 = { inSeconds: 1.45, outSeconds: 1.95 };
  let cleanupProject: TestProject;

  beforeEach(() => {
    cleanupProject = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(FILLER_WORDS),
    });
  });

  afterEach(() => {
    cleanupProject.cleanup();
  });

  async function viewOf(): Promise<SequenceView> {
    const result = await api.get({ root: cleanupProject.root });
    if (result.status !== 200) throw new Error(`GET failed with status ${result.status}`);
    return result.body as SequenceView;
  }

  function cleanupBody(
    targets: unknown[],
    proposalIds: unknown[],
    overrides: Record<string, unknown> = {},
    cleanupOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      root: cleanupProject.root,
      opId: randomUUID(),
      sequenceId: cleanupProject.sequenceId,
      expectedRevision: 0,
      op: {
        kind: "cut",
        targets,
        cleanup: { transcriptVersion: 1, proposalIds, ...cleanupOverrides },
      },
      ...overrides,
    };
  }

  function withClip(target: { inSeconds: number; outSeconds: number }, view: SequenceView) {
    const clip = view.items[0];
    if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
    return { itemId: clip.id, ...target };
  }

  function removedIds(view: SequenceView): string[] {
    return [...new Set(view.projection.filter((word) => word.state === "removed").map((word) => word.wordId))];
  }

  it("applies the verified targets of two proposals as one cut", async () => {
    const view = await viewOf();

    const result = await api.post(
      cleanupBody([withClip(P1, view), withClip(P2, view)], ["p1", "p2"]),
    );

    expect(result.status).toBe(200);
    const next = result.body as SequenceView;
    expect(next.revision).toBe(1);
    expect(removedIds(next)).toEqual(["w1", "w3"]);
  });

  it("names the cleanup cut by its verified word count and first word time (F7)", async () => {
    const view = await viewOf();

    const result = await api.post(
      cleanupBody([withClip(P1, view), withClip(P2, view)], ["p1", "p2"]),
    );

    expect(result.status).toBe(200);
    const next = result.body as SequenceView;
    expect(next.history).toEqual([
      { seq: expect.any(Number), label: "Removed 2 Cleanup Words", atSeconds: 0.5, state: "current" },
    ]);
    const reloaded = await api.get({ root: cleanupProject.root });
    expect((reloaded.body as SequenceView).history).toEqual(next.history);
  });

  it("stores the verified cleanup word count with the cut", async () => {
    const view = await viewOf();

    const result = await api.post(
      cleanupBody([withClip(P1, view), withClip(P2, view)], ["p1", "p2"]),
    );

    expect(result.status).toBe(200);
    const handle = new DatabaseSync(path.join(cleanupProject.root, "project.db"));
    try {
      const row = handle.prepare("SELECT payload_json AS payload FROM operations").get() as {
        payload: string;
      };
      expect(JSON.parse(row.payload).inspector).toEqual({
        label: "Removed 2 Cleanup Words",
        atSeconds: 0.5,
        cleanupWordCount: 2,
      });
    } finally {
      handle.close();
    }
  });

  it("refuses an unknown proposal id with 422 and writes nothing", async () => {
    const view = await viewOf();

    const result = await api.post(cleanupBody([withClip(P1, view)], ["p9"]));

    expect(result.status).toBe(422);
    expect((await viewOf()).revision).toBe(0);
  });

  it("refuses targets that differ from the recomputed ones with 422", async () => {
    const view = await viewOf();

    const wider = await api.post(
      cleanupBody([withClip({ inSeconds: 0.4, outSeconds: 0.95 }, view)], ["p1"]),
    );
    const missing = await api.post(cleanupBody([withClip(P1, view)], ["p1", "p2"]));
    const extra = await api.post(cleanupBody([withClip(P1, view), withClip(P2, view)], ["p1"]));

    expect(wider.status).toBe(422);
    expect(missing.status).toBe(422);
    expect(extra.status).toBe(422);
    const after = await viewOf();
    expect(after.revision).toBe(0);
    expect(removedIds(after)).toEqual([]);
  });

  it("refuses a cleanup cut that carries a card or duplicate ids with 422", async () => {
    const view = await viewOf();
    const card = { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" };
    const withCard = cleanupBody([withClip(P1, view)], ["p1"]);
    (withCard.op as { card?: unknown }).card = card;

    const carded = await api.post(withCard);
    const duplicated = await api.post(cleanupBody([withClip(P1, view)], ["p1", "p1"]));
    const unversioned = await api.post(
      cleanupBody([withClip(P1, view)], ["p1"], {}, { transcriptVersion: 0 }),
    );

    expect(carded.status).toBe(422);
    expect(duplicated.status).toBe(422);
    expect(unversioned.status).toBe(422);
    expect((await viewOf()).revision).toBe(0);
  });

  it("answers 409 for a stale revision and nothing is written", async () => {
    const view = await viewOf();
    const plain = await api.post({
      root: cleanupProject.root,
      opId: randomUUID(),
      sequenceId: cleanupProject.sequenceId,
      expectedRevision: 0,
      op: { kind: "cut", targets: [withClip({ inSeconds: 1.95, outSeconds: 2.45 }, view)] },
    });
    expect(plain.status).toBe(200);

    const stale = await api.post(cleanupBody([withClip(P1, view)], ["p1"]));

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale-revision", revision: 1 });
  });

  it("answers 409 stale-transcript for a retranscription at the same revision", async () => {
    const view = await viewOf();
    const db = cleanupProject.open();
    try {
      db.addTranscriptVersion(cleanupProject.sourceId!, {
        engine: "test",
        language: "en",
        words: sampleWords(FILLER_WORDS),
      });
    } finally {
      db.close();
    }

    const result = await api.post(cleanupBody([withClip(P1, view)], ["p1"]));

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "stale-transcript" });
    expect((await viewOf()).revision).toBe(0);
  });

  it("replays an identical retry without a second write, even after a retranscription", async () => {
    const view = await viewOf();
    const body = cleanupBody([withClip(P1, view)], ["p1"]);

    const first = await api.post(body);
    expect(first.status).toBe(200);
    const db = cleanupProject.open();
    try {
      db.addTranscriptVersion(cleanupProject.sourceId!, {
        engine: "test",
        language: "en",
        words: sampleWords(FILLER_WORDS),
      });
    } finally {
      db.close();
    }

    const replay = await api.post(body);

    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replayed: true, revision: 1 });
    expect(removedIds(replay.body as SequenceView)).toEqual(["w1"]);
  });

  it("recomputes the detector on recorded occurrences and refuses a generated target", async () => {
    const view = await viewOf();
    const clip = view.items[0];
    if (clip === undefined || clip.kind !== "clip") throw new Error("no clip");
    const state = {
      sequenceId: cleanupProject.sequenceId,
      sourceId: cleanupProject.sourceId,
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
        { kind: "clip", id: "c1", inSeconds: 1.5, outSeconds: 10 },
      ],
    };
    const raw = new DatabaseSync(path.join(cleanupProject.root, "project.db"));
    try {
      raw
        .prepare("UPDATE sequences SET state_json = ? WHERE id = ?")
        .run(JSON.stringify(state), cleanupProject.sequenceId);
    } finally {
      raw.close();
    }

    const forged = await api.post(
      cleanupBody([{ itemId: "g1", inSeconds: 0.5, outSeconds: 0.9 }], ["p1"]),
    );
    expect(forged.status).toBe(422);

    const result = await api.post(
      cleanupBody([{ itemId: "c1", inSeconds: 1.5, outSeconds: 1.95 }], ["p2"]),
    );

    expect(result.status).toBe(200);
    const next = result.body as SequenceView;
    expect(removedIds(next)).toEqual(["w3"]);
    expect(next.items.some((item) => item.kind === "generated")).toBe(true);
    expect(next.projection.filter((word) => word.origin === "generated")).toHaveLength(2);
  });

  it("refuses a widened target that holds the midpoint of a word outside the proposal (FA1)", async () => {
    const project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(["so", "um", "today", "end"]),
    });
    try {
      const viewResult = await api.get({ root: project.root });
      expect(viewResult.status).toBe(200);
      const view = viewResult.body as SequenceView;

      const input = recordedCutInput(view.items, view.projection);
      const state = {
        sequenceId: view.sequenceId!,
        sourceId: view.sourceId!,
        sourceDurationSeconds: input.sourceDurationSeconds,
        items: view.items,
        paragraphBreaks: view.paragraphBreaks,
      };
      // "um" is recorded index 1 (w1), proposal p1.
      const fillerKey = input.recorded[1]!.key;
      const validTargets = resolveCut(state, input.recorded, input.words, [fillerKey]);
      expect(Array.isArray(validTargets)).toBe(true);
      if (!Array.isArray(validTargets)) return;

      // Widen to also hold the midpoint of "today" (w2, 1.0-1.4, midpoint 1.2).
      const widened = validTargets.map((target) =>
        "inSeconds" in target ? { ...target, outSeconds: 1.25 } : target,
      );

      const result = await api.post({
        root: project.root,
        opId: randomUUID(),
        sequenceId: project.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets: widened,
          cleanup: { transcriptVersion: 1, proposalIds: ["p1"] },
        },
      });

      expect(result.status).toBe(422);

      const afterResult = await api.get({ root: project.root });
      expect(afterResult.status).toBe(200);
      const after = afterResult.body as SequenceView;
      expect(after.revision).toBe(0);
      expect(after.projection.filter((word) => word.state === "removed")).toEqual([]);

      const handle = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        const row = handle.prepare("SELECT COUNT(*) AS n FROM operations").get() as { n: number };
        expect(row.n).toBe(0);
      } finally {
        handle.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("removes only the filler when the next word overlaps it in time (FA1)", async () => {
    const project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: [
        { id: "w0", text: "so", start: 0, end: 0.4 },
        { id: "w1", text: "um", start: 0.5, end: 0.9 },
        { id: "w2", text: "today", start: 0.7, end: 1.3 },
        { id: "w3", text: "end", start: 1.4, end: 1.8 },
      ],
    });
    try {
      const viewResult = await api.get({ root: project.root });
      expect(viewResult.status).toBe(200);
      const view = viewResult.body as SequenceView;

      const input = recordedCutInput(view.items, view.projection);
      const state = {
        sequenceId: view.sequenceId!,
        sourceId: view.sourceId!,
        sourceDurationSeconds: input.sourceDurationSeconds,
        items: view.items,
        paragraphBreaks: view.paragraphBreaks,
      };
      // "um" is recorded index 1 (w1), proposal p1.
      const fillerKey = input.recorded[1]!.key;
      const targets = resolveCut(state, input.recorded, input.words, [fillerKey]);
      expect(Array.isArray(targets)).toBe(true);
      if (!Array.isArray(targets)) return;

      const result = await api.post({
        root: project.root,
        opId: randomUUID(),
        sequenceId: project.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets,
          cleanup: { transcriptVersion: 1, proposalIds: ["p1"] },
        },
      });

      expect(result.status).toBe(200);
      const next = result.body as SequenceView;
      const removed = [...new Set(next.projection.filter((word) => word.state === "removed").map((word) => word.wordId))];
      expect(removed).toEqual(["w1"]);
      expect(next.history).toEqual([
        { seq: expect.any(Number), label: "Removed 1 Cleanup Word", atSeconds: 0.5, state: "current" },
      ]);

      const handle = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        const row = handle.prepare("SELECT payload_json AS payload FROM operations").get() as { payload: string };
        expect(JSON.parse(row.payload).inspector).toEqual({
          label: "Removed 1 Cleanup Word",
          atSeconds: 0.5,
          cleanupWordCount: 1,
        });
      } finally {
        handle.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("keeps the cleanup word count at 1 when the next word boundary is a floating-point midpoint (FA1)", async () => {
    // Precondition: the clamped boundary is 0.4, but the floating-point
    // midpoint of "today" is below 0.4.
    expect((0.1 + 0.7) / 2).toBe(0.39999999999999997);
    expect((0.1 + 0.7) / 2 < 0.4).toBe(true);

    const project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: [
        { id: "w0", text: "um", start: 0.1, end: 0.699998 },
        { id: "w1", text: "today", start: 0.1, end: 0.7 },
        { id: "w2", text: "end", start: 1.0, end: 1.4 },
      ],
    });
    try {
      const viewResult = await api.get({ root: project.root });
      expect(viewResult.status).toBe(200);
      const view = viewResult.body as SequenceView;

      const input = recordedCutInput(view.items, view.projection);
      const state = {
        sequenceId: view.sequenceId!,
        sourceId: view.sourceId!,
        sourceDurationSeconds: input.sourceDurationSeconds,
        items: view.items,
        paragraphBreaks: view.paragraphBreaks,
      };

      // The two words stay apart (no merge) and keep their order.
      const recordedIds = input.recorded.map((word) => word.wordId);
      expect(recordedIds).toEqual(["w0", "w1", "w2"]);

      // "um" is recorded index 0, proposal p1.
      const targets = resolveCut(state, input.recorded, input.words, [input.recorded[0]!.key]);
      expect(Array.isArray(targets)).toBe(true);
      if (!Array.isArray(targets)) return;
      expect(targets).toHaveLength(1);
      const target = targets[0]!;
      if (!("outSeconds" in target)) throw new Error("expected a clip target");
      expect(target.outSeconds).toBe(0.4);

      const result = await api.post({
        root: project.root,
        opId: randomUUID(),
        sequenceId: project.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets,
          cleanup: { transcriptVersion: 1, proposalIds: ["p1"] },
        },
      });

      expect(result.status).toBe(200);
      const next = result.body as SequenceView;
      const removed = [...new Set(next.projection.filter((word) => word.state === "removed").map((word) => word.wordId))];
      expect(removed).toEqual(["w0"]);
      const keptTexts = next.projection.filter((word) => word.state === "kept").map((word) => word.text);
      expect(keptTexts).toContain("today");
      expect(next.history).toEqual([
        { seq: expect.any(Number), label: "Removed 1 Cleanup Word", atSeconds: 0.1, state: "current" },
      ]);

      const handle = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        const row = handle.prepare("SELECT payload_json AS payload FROM operations").get() as { payload: string };
        expect(JSON.parse(row.payload).inspector).toEqual({
          label: "Removed 1 Cleanup Word",
          atSeconds: 0.1,
          cleanupWordCount: 1,
        });
      } finally {
        handle.close();
      }
    } finally {
      project.cleanup();
    }
  });

  it("keeps the cleanup word count at 1 for the mirror floating-point midpoint case (FA1)", async () => {
    // Mirror: the filler is the second word of the pair.
    expect((0.1 + 0.7) / 2).toBe(0.39999999999999997);
    expect((0.1 + 0.7) / 2 < 0.4).toBe(true);

    const project = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: [
        { id: "w0", text: "today", start: 0.1, end: 0.699998 },
        { id: "w1", text: "um", start: 0.1, end: 0.7 },
        { id: "w2", text: "end", start: 1.0, end: 1.4 },
      ],
    });
    try {
      const viewResult = await api.get({ root: project.root });
      expect(viewResult.status).toBe(200);
      const view = viewResult.body as SequenceView;

      const input = recordedCutInput(view.items, view.projection);
      const state = {
        sequenceId: view.sequenceId!,
        sourceId: view.sourceId!,
        sourceDurationSeconds: input.sourceDurationSeconds,
        items: view.items,
        paragraphBreaks: view.paragraphBreaks,
      };

      // The two words stay apart (no merge) and keep their order.
      const recordedIds = input.recorded.map((word) => word.wordId);
      expect(recordedIds).toEqual(["w0", "w1", "w2"]);

      // "um" is recorded index 1, proposal p1.
      const targets = resolveCut(state, input.recorded, input.words, [input.recorded[1]!.key]);
      expect(Array.isArray(targets)).toBe(true);
      if (!Array.isArray(targets)) return;
      expect(targets).toHaveLength(1);
      const target = targets[0]!;
      // The boundary between the pair is 0.4; the filler starts at that boundary.
      if (!("inSeconds" in target)) throw new Error("expected a clip target");
      expect(target.inSeconds).toBe(0.4);

      const result = await api.post({
        root: project.root,
        opId: randomUUID(),
        sequenceId: project.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "cut",
          targets,
          cleanup: { transcriptVersion: 1, proposalIds: ["p1"] },
        },
      });

      expect(result.status).toBe(200);
      const next = result.body as SequenceView;
      const removed = [...new Set(next.projection.filter((word) => word.state === "removed").map((word) => word.wordId))];
      expect(removed).toEqual(["w1"]);
      const keptTexts = next.projection.filter((word) => word.state === "kept").map((word) => word.text);
      expect(keptTexts).toContain("today");
      expect(next.history).toEqual([
        { seq: expect.any(Number), label: "Removed 1 Cleanup Word", atSeconds: 0.1, state: "current" },
      ]);

      const handle = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        const row = handle.prepare("SELECT payload_json AS payload FROM operations").get() as { payload: string };
        expect(JSON.parse(row.payload).inspector).toEqual({
          label: "Removed 1 Cleanup Word",
          atSeconds: 0.1,
          cleanupWordCount: 1,
        });
      } finally {
        handle.close();
      }
    } finally {
      project.cleanup();
    }
  });
});

describe("POST /api/sequence/ops history presentation (Phase 3, F7)", () => {
  // Words: alpha 0-0.4, beta 0.5-0.9, gamma 1-1.4, delta 1.5-1.9, epsilon 2-2.4.
  function clipHolding(view: SequenceView, from: number, to: number) {
    const clip = view.items.find((item) => item.kind === "clip" && item.inSeconds <= from && item.outSeconds >= to);
    if (clip === undefined) throw new Error("no clip holds the range");
    return clip;
  }

  async function send(op: unknown, expectedRevision: number, opId: string = randomUUID()) {
    return api.post(opBody({ op: op as Operation, expectedRevision, opId }));
  }

  async function historyOf(): Promise<SequenceView["history"]> {
    return (await currentView()).history;
  }

  it("labels a delete with the quoted words and the first word's source start", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0.5, 1.45);
    const result = await send({ kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0.45, outSeconds: 1.45 }] }, 0);

    expect(result.status).toBe(200);
    expect((result.body as SequenceView).history).toEqual([
      { seq: expect.any(Number), label: "Deleted “beta gamma”", atSeconds: 0.5, state: "current" },
    ]);
    expect(await historyOf()).toEqual((result.body as SequenceView).history);
  });

  it("stores the presentation with the edit and ignores client-sent presentation", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0, 0.45);
    const result = await send(
      {
        kind: "cut",
        targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.45 }],
        inspector: { label: "Forged", atSeconds: 99, cleanupWordCount: 7 },
      },
      0,
    );

    expect(result.status).toBe(200);
    expect((await historyOf())[0]).toMatchObject({ label: "Deleted “alpha”", atSeconds: 0 });
    const handle = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      const row = handle.prepare("SELECT payload_json AS payload, label FROM operations").get() as {
        payload: string;
        label: string | null;
      };
      expect(row.payload).not.toContain("Forged");
      expect(JSON.parse(row.payload).inspector).toMatchObject({ label: "Deleted “alpha”", atSeconds: 0 });
      // The existing Undo name stays as it was.
      expect(row.label).toBe('cut "alpha"');
    } finally {
      handle.close();
    }
    expect((await currentView()).undo).toEqual({ label: 'cut "alpha"' });
  });

  it("labels a restore with the restored words", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0.45, 0.95);
    const cut = await send({ kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0.45, outSeconds: 0.95 }] }, 0);
    const removed = (cut.body as SequenceView).items.find((item) => item.kind === "removed");
    if (removed === undefined) throw new Error("no removed range");

    const result = await send({ kind: "restore", targets: [{ itemId: removed.id }] }, 1);

    expect(result.status).toBe(200);
    expect((result.body as SequenceView).history[0]).toMatchObject({ label: "Restored “beta”", atSeconds: 0.5, state: "current" });
  });

  it("labels a move Later when the block goes to the end and Earlier when it goes up", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0, 2.45);
    const later = await send(
      { kind: "move", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.95 }], to: null },
      0,
    );
    expect(later.status).toBe(200);
    expect((later.body as SequenceView).history[0]).toMatchObject({ label: "Moved “alpha beta” Later", atSeconds: 0 });

    const fresh = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(WORDS),
    });
    try {
      const freshView = (await api.get({ root: fresh.root })).body as SequenceView;
      const freshClip = clipHolding(freshView, 0, 2.45);
      const earlier = await api.post({
        root: fresh.root,
        opId: randomUUID(),
        sequenceId: fresh.sequenceId,
        expectedRevision: 0,
        op: {
          kind: "move",
          targets: [{ itemId: freshClip.id, inSeconds: 1.45, outSeconds: 2.45 }],
          to: { itemId: freshClip.id, atSeconds: 0.45 },
        },
      });
      expect(earlier.status).toBe(200);
      expect((earlier.body as SequenceView).history[0]).toMatchObject({
        label: "Moved “delta epsilon” Earlier",
        atSeconds: 1.5,
      });
    } finally {
      fresh.cleanup();
    }
  });

  it("stores no direction and no direction word when a move keeps the display order", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 2, 2.4);
    // The last word moves to the end, where it already is: the display order stays.
    const result = await send(
      { kind: "move", targets: [{ itemId: clip.id, inSeconds: 2, outSeconds: 2.4 }], to: null },
      0,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const next = result.body as SequenceView;
    expect(next.projection.map((word) => word.text)).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
    ]);
    expect(next.history[0]!.label).toBe("Moved “epsilon”");
    expect(next.history[0]!.atSeconds).toBe(2);
    // The stored presentation keeps no direction, and an old row keeps its own label.
    const db = project.open();
    try {
      const log = db.sequenceHistory(project.sourceId!)!.log;
      expect(log.at(-1)!.inspector).toEqual({ label: "Moved “epsilon”", atSeconds: 2 });
    } finally {
      db.close();
    }
  });

  it("keeps Earlier and Later when a move changes the display order", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0, 0.45);
    const result = await send(
      { kind: "move", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.45 }], to: null },
      0,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect((result.body as SequenceView).history[0]!.label).toBe("Moved “alpha” Later");
  });

  describe("direction follows the display order (review blocker B2)", () => {
    /** Moves "alpha beta" to the end, so the display order is gamma delta epsilon, alpha beta. */
    async function reorder(): Promise<{ later: { id: string }; earlier: { id: string } }> {
      const view = await currentView();
      const clip = clipHolding(view, 0, 2.45);
      const first = await send(
        { kind: "move", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.95 }], to: null },
        0,
      );
      expect(first.status).toBe(200);
      const items = (first.body as SequenceView).items.filter((item) => item.kind === "clip");
      const head = items.find((item) => item.kind === "clip" && item.inSeconds === 0.95);
      const tail = items.find((item) => item.kind === "clip" && item.inSeconds === 0);
      if (head === undefined || tail === undefined) throw new Error("the reordered clips are missing");
      expect((first.body as SequenceView).projection.map((word) => word.text)).toEqual([
        "gamma",
        "delta",
        "epsilon",
        "alpha",
        "beta",
      ]);
      return { later: head, earlier: tail };
    }

    it("stores Earlier when a block moves up in the display although its source time is later", async () => {
      const { later: head, earlier: tail } = await reorder();

      const up = await send(
        { kind: "move", targets: [{ itemId: tail.id, inSeconds: 0, outSeconds: 0.95 }], to: { itemId: head.id } },
        1,
      );

      expect(up.status).toBe(200);
      expect((up.body as SequenceView).projection.map((word) => word.text)[0]).toBe("alpha");
      expect((up.body as SequenceView).history[0]).toMatchObject({ label: "Moved “alpha beta” Earlier" });
    });

    it("stores Later when a block moves down in the display although the destination source time is earlier", async () => {
      const { earlier: tail, later: head } = await reorder();

      const down = await send(
        { kind: "move", targets: [{ itemId: head.id, inSeconds: 0.95, outSeconds: 1.45 }], to: { itemId: tail.id } },
        1,
      );

      expect(down.status).toBe(200);
      expect((down.body as SequenceView).projection.map((word) => word.text)).toEqual([
        "delta",
        "epsilon",
        "gamma",
        "alpha",
        "beta",
      ]);
      expect((down.body as SequenceView).history[0]).toMatchObject({ label: "Moved “gamma” Later" });
    });
  });

  describe("a mid-clip destination decides the direction by its position (Review A round 2, F7)", () => {
    // The client sends { itemId, atSeconds } for every destination word inside a clip
    // (apps/web/hooks/use-sequence.ts moveTarget). Boundaries: beta 0.45, gamma 0.95, delta 1.45, epsilon 1.95.

    it("stores Later when beta moves down to before epsilon on an unedited transcript", async () => {
      const clip = clipHolding(await currentView(), 0, 2.45);

      const result = await send(
        {
          kind: "move",
          targets: [{ itemId: clip.id, inSeconds: 0.45, outSeconds: 0.95 }],
          to: { itemId: clip.id, atSeconds: 1.95 },
        },
        0,
      );

      expect(result.status).toBe(200);
      expect((result.body as SequenceView).projection.map((word) => word.text)).toEqual([
        "alpha",
        "gamma",
        "delta",
        "beta",
        "epsilon",
      ]);
      expect((result.body as SequenceView).history[0]).toMatchObject({ label: "Moved “beta” Later" });
    });

    it("stores Earlier when delta moves up to before gamma on an unedited transcript", async () => {
      const clip = clipHolding(await currentView(), 0, 2.45);

      const result = await send(
        {
          kind: "move",
          targets: [{ itemId: clip.id, inSeconds: 1.45, outSeconds: 1.95 }],
          to: { itemId: clip.id, atSeconds: 0.95 },
        },
        0,
      );

      expect(result.status).toBe(200);
      expect((result.body as SequenceView).projection.map((word) => word.text)).toEqual([
        "alpha",
        "beta",
        "delta",
        "gamma",
        "epsilon",
      ]);
      expect((result.body as SequenceView).history[0]).toMatchObject({ label: "Moved “delta” Earlier" });
    });

    it("stores Later for a mid-clip destination on a reordered sequence", async () => {
      // Moving epsilon to the front gives the display order: epsilon, alpha, beta, gamma, delta.
      const clip = clipHolding(await currentView(), 0, 2.45);
      const first = await send(
        {
          kind: "move",
          targets: [{ itemId: clip.id, inSeconds: 1.95, outSeconds: 2.45 }],
          to: { itemId: clip.id },
        },
        0,
      );
      expect(first.status).toBe(200);
      expect((first.body as SequenceView).projection.map((word) => word.text)).toEqual([
        "epsilon",
        "alpha",
        "beta",
        "gamma",
        "delta",
      ]);
      const main = (first.body as SequenceView).items.find((item) => item.kind === "clip" && item.inSeconds === 0);
      if (main === undefined) throw new Error("the main clip is missing");

      // Beta sits at display position 2; its destination, before delta, is inside the main clip.
      const down = await send(
        {
          kind: "move",
          targets: [{ itemId: main.id, inSeconds: 0.45, outSeconds: 0.95 }],
          to: { itemId: main.id, atSeconds: 1.45 },
        },
        1,
      );

      expect(down.status).toBe(200);
      expect((down.body as SequenceView).projection.map((word) => word.text)).toEqual([
        "epsilon",
        "alpha",
        "gamma",
        "beta",
        "delta",
      ]);
      expect((down.body as SequenceView).history[0]).toMatchObject({ label: "Moved “beta” Later" });
    });
  });

  describe("generated words never supply a source time (review blocker B3)", () => {
    /** alpha beta | generated "um" at asset time 3.0 | gamma delta | epsilon, written as stored state. */
    function forgeGenerated(): void {
      const state = {
        sequenceId: project.sequenceId,
        sourceId: project.sourceId,
        sourceDurationSeconds: 10,
        paragraphBreaks: [],
        items: [
          { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
          {
            kind: "generated",
            id: "g1",
            assetId: "a".repeat(64),
            assetDurationSeconds: 5,
            inSeconds: 0,
            outSeconds: 5,
            punchInId: "p-1",
            words: [{ id: "g1:w1", text: "um", start: 3, end: 3.4 }],
            text: "um",
            cover: "auto",
            coverSourceSeconds: 0.5,
          },
          { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 1.95 },
          { kind: "removed", id: "r1", inSeconds: 1.95, outSeconds: 2 },
          { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 10 },
        ],
      };
      const raw = new DatabaseSync(path.join(project.root, "project.db"));
      try {
        raw
          .prepare("UPDATE sequences SET state_json = ? WHERE id = ?")
          .run(JSON.stringify(state), project.sequenceId);
      } finally {
        raw.close();
      }
    }

    it("stores no time for a cut of generated words only", async () => {
      forgeGenerated();

      const result = await send({ kind: "cut", targets: [{ itemId: "g1", inSeconds: 3, outSeconds: 3.4 }] }, 0);

      expect(result.status).toBe(200);
      expect((result.body as SequenceView).history[0]).toMatchObject({ label: "Deleted “um”", atSeconds: null });
    });

    it("uses the first recorded word, not the generated word, for a mixed edit", async () => {
      forgeGenerated();

      const result = await send(
        {
          kind: "cut",
          targets: [
            { itemId: "g1", inSeconds: 3, outSeconds: 3.4 },
            { itemId: "c1", inSeconds: 0.95, outSeconds: 1.45 },
          ],
        },
        0,
      );

      expect(result.status).toBe(200);
      // The first affected word in the display is the generated "um"; the first recorded word is "gamma" at 1.0 s.
      expect((result.body as SequenceView).history[0]).toMatchObject({ atSeconds: 1 });
    });

    it("takes the direction of a generated clip move from the display positions, not its asset time", async () => {
      forgeGenerated();

      const down = await send({ kind: "move", targets: [{ itemId: "g1" }], to: { itemId: "c2" } }, 0);

      expect(down.status).toBe(200);
      expect((down.body as SequenceView).items.map((item) => item.id)).toEqual(["c0", "r1", "g1", "c2"]);
      const entry = (down.body as SequenceView).history[0];
      // c0 and c1 merge once g1 leaves. The generated clip moved down; its asset time 3.0 s must not decide Earlier or Later.
      expect(entry?.label).toMatch(/ Later$/);
      expect(entry?.atSeconds).toBeNull();
    });
  });

  it("labels a silence insert and a paragraph split with the edit point", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0, 2.45);
    const gap = await send({ kind: "insertGap", at: { itemId: clip.id, atSeconds: 0.95 }, seconds: 1 }, 0);
    expect(gap.status).toBe(200);
    expect((gap.body as SequenceView).history[0]).toMatchObject({ label: "Inserted 1.0 s Silence", atSeconds: 0.95 });

    const split = await send({ kind: "setParagraphBreak", atSeconds: 1.45, on: true }, 1);
    expect(split.status).toBe(200);
    expect((split.body as SequenceView).history.map((row) => [row.label, row.atSeconds, row.state])).toEqual([
      ["Split Paragraph", 1.45, "current"],
      ["Inserted 1.0 s Silence", 0.95, "past"],
    ]);
  });

  it("keeps the stored label and no time for an edit saved before presentation metadata", async () => {
    const db = project.open();
    try {
      const view = db.view();
      const clip = clipHolding(view, 0, 0.45);
      const outcome = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: project.sequenceId!,
          expectedRevision: 0,
          op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.45 }] },
        },
        'cut "old name"',
      );
      expect(outcome.status).toBe(200);
    } finally {
      db.close();
    }

    expect(await historyOf()).toEqual([
      { seq: expect.any(Number), label: 'cut "old name"', atSeconds: null, state: "current" },
    ]);
  });

  it("marks undone edits as redo entries and reports them after a reload", async () => {
    const view = await currentView();
    const clip = clipHolding(view, 0, 0.45);
    await send({ kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 0.45 }] }, 0);
    const undone = await send({ kind: "undo" }, 1);

    expect(undone.status).toBe(200);
    expect((undone.body as SequenceView).history.map((row) => [row.label, row.state])).toEqual([
      ["Deleted “alpha”", "redo"],
    ]);
    expect((await historyOf()).map((row) => row.state)).toEqual(["redo"]);
  });
});

describe("POST /api/sequence/ops jump (Phase 3, F6)", () => {
  // Planned: op `{kind: "jump", targetSeq}` in the normal envelope; one request, one final view.
  const HASH_A = "a".repeat(64);
  const HASH_B = "b".repeat(64);
  let parent: string;
  let root: string;
  let sequenceA: string;
  let sequenceB: string;
  let sourceInput: (hash: string) => Parameters<ProjectDb["addSource"]>[0];

  beforeEach(() => {
    parent = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-jump-"));
    extraFolders.push(parent);
    root = path.join(parent, "project");
    const db = ProjectDb.create(root, { name: "Jump" });
    try {
      sourceInput = (hash) => ({
        contentHash: hash,
        path: `assets/sources/${hash}.mp4`,
        mode: "copy",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 60,
        hasVideo: true,
        hasAudio: true,
      });
      const words = Array.from({ length: 30 }, (_, index) => ({
        id: `w${index}`,
        text: `word${index}`,
        start: index * 2,
        end: index * 2 + 1,
      }));
      const a = db.addSource(sourceInput(HASH_A));
      db.addTranscriptVersion(a.source.id, { engine: "test", language: "en", words });
      sequenceA = a.sequenceId;
      const b = db.addSource(sourceInput(HASH_B));
      db.addTranscriptVersion(b.source.id, { engine: "test", language: "en", words });
      sequenceB = b.sequenceId;
      db.addSource(sourceInput(HASH_A));
    } finally {
      db.close();
    }
  });

  async function view(): Promise<SequenceView> {
    const result = await api.get({ root });
    if (result.status !== 200) throw new Error(`GET failed with ${result.status}`);
    return result.body as SequenceView;
  }

  /** Deletes word `index` through the route. */
  async function deleteWord(index: number, sequenceId = sequenceA): Promise<SequenceView> {
    const current = await view();
    const clip = current.items.find(
      (item) => item.kind === "clip" && item.inSeconds <= index * 2 && item.outSeconds >= index * 2 + 1,
    );
    if (clip === undefined) throw new Error(`no clip holds word ${index}`);
    const result = await api.post({
      root,
      opId: randomUUID(),
      sequenceId,
      expectedRevision: current.revision,
      op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: index * 2, outSeconds: index * 2 + 1 }] },
    });
    if (result.status !== 200) throw new Error(`cut failed: ${JSON.stringify(result.body)}`);
    return result.body as SequenceView;
  }

  function jump(targetSeq: unknown, expectedRevision: number, opId: string = randomUUID(), sequenceId = sequenceA) {
    return api.post({ root, opId, sequenceId, expectedRevision, op: { kind: "jump", targetSeq } });
  }

  function operationRows(): { seq: number; kind: string; opId: string }[] {
    const handle = new DatabaseSync(path.join(root, "project.db"));
    try {
      return handle.prepare("SELECT seq, kind, op_id AS opId FROM operations ORDER BY seq").all() as {
        seq: number;
        kind: string;
        opId: string;
      }[];
    } finally {
      handle.close();
    }
  }

  it("jumps to an entry in one request and returns the one final view", async () => {
    await deleteWord(0);
    await deleteWord(1);
    await deleteWord(2);
    const before = await view();
    expect(before.history.map((row) => row.label)).toEqual([
      "Deleted “word2”",
      "Deleted “word1”",
      "Deleted “word0”",
    ]);
    const target = before.history[2]!;

    const result = await jump(target.seq, before.revision);

    expect(result.status).toBe(200);
    const after = result.body as SequenceView;
    expect(after.revision).toBe(before.revision + 2);
    expect(after.history.map((row) => [row.label, row.state])).toEqual([
      ["Deleted “word2”", "redo"],
      ["Deleted “word1”", "redo"],
      ["Deleted “word0”", "current"],
    ]);
    expect(after.projection.filter((word) => word.state === "removed").map((word) => word.wordId)).toEqual(["w0"]);
    expect(operationRows().map((row) => row.kind)).toEqual(["cut", "cut", "cut", "undo", "undo"]);
  });

  it("jumps forward to a redo entry and leaves single-step Undo and Redo working", async () => {
    await deleteWord(0);
    await deleteWord(1);
    const before = await view();
    const [newest, oldest] = before.history;
    expect((await jump(oldest!.seq, before.revision)).status).toBe(200);

    const mid = await view();
    const forward = await jump(newest!.seq, mid.revision);
    expect(forward.status).toBe(200);
    const done = forward.body as SequenceView;
    expect(done.history.map((row) => row.state)).toEqual(["current", "past"]);

    const undo = await api.post({
      root,
      opId: randomUUID(),
      sequenceId: sequenceA,
      expectedRevision: done.revision,
      op: { kind: "undo" },
    });
    expect((undo.body as SequenceView).revision).toBe(done.revision + 1);
    expect((undo.body as SequenceView).history.map((row) => row.state)).toEqual(["redo", "current"]);
  });

  it("replays the same request id without a second jump", async () => {
    await deleteWord(0);
    await deleteWord(1);
    const before = await view();
    const opId = randomUUID();

    const first = await jump(before.history[1]!.seq, before.revision, opId);
    const rowsAfterFirst = operationRows().length;
    const again = await jump(before.history[1]!.seq, before.revision, opId);

    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect((again.body as SequenceView & { replayed?: true }).replayed).toBe(true);
    expect((again.body as SequenceView).revision).toBe((first.body as SequenceView).revision);
    expect(operationRows()).toHaveLength(rowsAfterFirst);
  });

  it("answers 409 for a jump with a stale transcriptVersion and changes nothing", async () => {
    await deleteWord(0);
    await deleteWord(1);
    const before = await view();
    const rows = operationRows().length;
    const body = {
      root,
      sequenceId: sequenceA,
      expectedRevision: before.revision,
      op: { kind: "jump", targetSeq: before.history[1]!.seq },
    };

    const stale = await api.post({ ...body, opId: randomUUID(), transcriptVersion: 999 });

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: "stale-transcript",
      transcriptVersion: before.transcriptVersion,
    });
    expect(operationRows()).toHaveLength(rows);
    const current = await api.post({
      ...body,
      opId: randomUUID(),
      transcriptVersion: before.transcriptVersion,
    });
    expect(current.status).toBe(200);
  });

  it("answers 409 with the current revision for a stale jump and changes nothing", async () => {
    await deleteWord(0);
    await deleteWord(1);
    const before = await view();

    const result = await jump(before.history[1]!.seq, before.revision - 1);

    expect(result.status).toBe(409);
    expect(result.body).toEqual({ code: "stale-revision", revision: before.revision });
    expect(operationRows()).toHaveLength(2);
  });

  it("answers the unchanged view for the current entry and consumes no id", async () => {
    await deleteWord(0);
    const before = await view();
    const opId = randomUUID();

    const result = await jump(before.history[0]!.seq, before.revision, opId);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ revision: before.revision, history: before.history });
    expect(operationRows()).toHaveLength(1);
    expect(operationRows().some((row) => row.opId === opId)).toBe(false);
  });

  it.each([
    ["zero", 0],
    ["negative", -4],
    ["fractional", 1.5],
    ["a string", "3"],
    ["null", null],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ])("refuses a malformed target (%s) with 422", async (_name, target) => {
    await deleteWord(0);
    const before = await view();

    const result = await jump(target, before.revision);

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "invalid-operation" });
    expect(operationRows()).toHaveLength(1);
  });

  it("refuses unknown, undo-row, discarded, foreign and inactive-sequence targets with 422", async () => {
    await deleteWord(0);
    await deleteWord(1);
    await deleteWord(2);
    const first = await view();
    const discarded = first.history[0]!.seq;
    const undone = await api.post({
      root,
      opId: randomUUID(),
      sequenceId: sequenceA,
      expectedRevision: first.revision,
      op: { kind: "undo" },
    });
    expect(undone.status).toBe(200);
    await deleteWord(3);
    const now = await view();
    const undoSeq = operationRows().find((row) => row.kind === "undo")!.seq;

    // Another sequence's edit, made directly on the second source.
    const db = ProjectDb.open(root);
    let foreign: number;
    try {
      db.addSource(sourceInput(HASH_B));
      const other = db.view();
      const clip = other.items.find((item) => item.kind === "clip")!;
      expect(
        db.applyOperation(
          {
            opId: randomUUID(),
            sequenceId: sequenceB,
            expectedRevision: 0,
            op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: 0, outSeconds: 1 }] },
          },
          'cut "word0"',
        ).status,
      ).toBe(200);
      foreign = operationRows().at(-1)!.seq;
      db.addSource(sourceInput(HASH_A));
    } finally {
      db.close();
    }
    const rowCount = operationRows().length;
    const revision = (await view()).revision;

    for (const target of [9999, undoSeq, discarded, foreign]) {
      const result = await jump(target, revision);
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ code: "invalid-operation" });
    }
    const inactive = await jump(now.history[1]!.seq, 0, randomUUID(), sequenceB);
    expect(inactive.status).toBe(422);
    expect(operationRows()).toHaveLength(rowCount);
  });

  it("lists the newest 20 edits of one sequence when a second sequence interleaves", async () => {
    for (let index = 0; index < 10; index += 1) await deleteWord(index);
    const db = ProjectDb.open(root);
    try {
      db.addSource(sourceInput(HASH_B));
      for (let index = 0; index < 5; index += 1) {
        const other = db.view();
        const clip = other.items.find(
          (item) => item.kind === "clip" && item.inSeconds <= index * 2 && item.outSeconds >= index * 2 + 1,
        )!;
        expect(
          db.applyOperation(
            {
              opId: randomUUID(),
              sequenceId: sequenceB,
              expectedRevision: other.revision,
              op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: index * 2, outSeconds: index * 2 + 1 }] },
            },
            "cut",
          ).status,
        ).toBe(200);
      }
      db.addSource(sourceInput(HASH_A));
    } finally {
      db.close();
    }
    for (let index = 10; index < 21; index += 1) await deleteWord(index);

    const current = await view();
    expect(current.revision).toBe(21);
    expect(current.history).toHaveLength(20);
    expect(current.history[0]).toMatchObject({ label: "Deleted “word20”", state: "current" });
    expect(current.history[19]).toMatchObject({ label: "Deleted “word1”", state: "past" });
    const foreignSeqs = new Set(operationRows().filter((row) => row.seq > 10 && row.seq <= 15).map((row) => row.seq));
    expect(current.history.some((row) => foreignSeqs.has(row.seq))).toBe(false);

    const result = await jump(current.history[9]!.seq, current.revision);

    expect(result.status).toBe(200);
    const after = result.body as SequenceView;
    expect(after.revision).toBe(21 + 9);
    expect(after.history[9]).toMatchObject({ seq: current.history[9]!.seq, state: "current" });
    expect(after.history.slice(0, 9).every((row) => row.state === "redo")).toBe(true);
    expect(after.history).toHaveLength(20);
  });
});
