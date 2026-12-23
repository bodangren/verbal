// Adversarial tests for the server half of the cleanup cut (spec F2-F3) on
// real temporary SQLite projects:
// "Return {sequenceId, revision, transcriptVersion, proposals, audioFixes}
// from one database view." "In the write transaction, check replay first,
// then the active sequence, revision and transcript version. Return 409 for a
// stale revision or transcript. Recompute the proposals and source targets
// with the shared detector and resolveCut. Reject unknown ids or differing
// targets with 422. Write nothing on refusal."
//
// Each accepted cut here is built the way the editor builds it: the GET
// proposals mapped through recordedCutInput and resolveCut over the GET view.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import type { CleanupProposal } from "@verbal/cleanup";
import { recordedCutInput, resolveCut, type SequenceItem, type Target } from "@verbal/sequence";
import { createCleanupApi } from "./cleanup-api";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const sequenceApi = createSequenceApi();
const cleanupApi = createCleanupApi();
const TEXTS = ["so", "um", "today", "um", "end"];

let project: TestProject;

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
  project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: 10 },
    words: sampleWords(TEXTS),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  project.cleanup();
});

async function viewOf(): Promise<SequenceView> {
  const result = await sequenceApi.get({ root: project.root });
  if (result.status !== 200) throw new Error(`GET failed with status ${result.status}`);
  return result.body as SequenceView;
}

function operationCount(): number {
  const raw = new DatabaseSync(path.join(project.root, "project.db"));
  try {
    const row = raw.prepare("SELECT COUNT(*) AS n FROM operations").get() as { n: number };
    return Number(row.n);
  } finally {
    raw.close();
  }
}

function setItems(items: SequenceItem[]): void {
  const raw = new DatabaseSync(path.join(project.root, "project.db"));
  try {
    const state = {
      sequenceId: project.sequenceId,
      sourceId: project.sourceId,
      sourceDurationSeconds: 10,
      paragraphBreaks: [],
      items,
    };
    raw
      .prepare("UPDATE sequences SET state_json = ? WHERE id = ?")
      .run(JSON.stringify(state), project.sequenceId);
  } finally {
    raw.close();
  }
}

function retranscribe(): void {
  const db = project.open();
  try {
    db.addTranscriptVersion(project.sourceId!, {
      engine: "test",
      language: "en",
      words: sampleWords(TEXTS),
    });
  } finally {
    db.close();
  }
}

/** The editor's calculation: GET proposals mapped through the GET view. */
function editorTargets(view: SequenceView, proposals: CleanupProposal[], ids: string[]): Target[] {
  const input = recordedCutInput(view.items, view.projection);
  const keys: string[] = [];
  for (const id of ids) {
    const proposal = proposals.find((entry) => entry.id === id);
    if (proposal === undefined) throw new Error(`no proposal ${id}`);
    for (let index = proposal.fromIndex; index <= proposal.toIndex; index += 1) {
      const entry = input.recorded[index];
      if (entry !== undefined && entry.state === "kept") keys.push(entry.key);
    }
  }
  const targets = resolveCut(
    {
      sequenceId: view.sequenceId ?? "",
      sourceId: view.sourceId ?? "",
      sourceDurationSeconds: input.sourceDurationSeconds,
      items: view.items,
      paragraphBreaks: view.paragraphBreaks,
    },
    input.recorded,
    input.words,
    keys,
  );
  if (!Array.isArray(targets)) throw new Error(targets.message);
  return targets;
}

function cutBody(
  targets: unknown[],
  proposalIds: unknown[],
  overrides: Record<string, unknown> = {},
  cleanup: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    root: project.root,
    opId: randomUUID(),
    sequenceId: project.sequenceId,
    expectedRevision: 0,
    op: { kind: "cut", targets, cleanup: { transcriptVersion: 1, proposalIds, ...cleanup } },
    ...overrides,
  };
}

function removedSourceIds(view: SequenceView): string[] {
  return [
    ...new Set(
      view.projection
        .filter((word) => word.state === "removed" && word.origin !== "generated")
        .map((word) => word.wordId),
    ),
  ].sort();
}

const LONG_GENERATED = {
  kind: "generated",
  id: "g1",
  assetId: "a".repeat(64),
  assetDurationSeconds: 30,
  inSeconds: 0,
  outSeconds: 30,
  punchInId: "pi-1",
  words: [
    // Asset-local times that overlap the recorded "um" words, plus a late one.
    { id: "g1:w1", text: "um", start: 0.5, end: 0.9 },
    { id: "g1:w2", text: "today", start: 1, end: 1.4 },
    { id: "g1:w3", text: "um", start: 20, end: 20.4 },
  ],
  text: "um today um",
  cover: "auto",
  coverSourceSeconds: 0.5,
} as unknown as SequenceItem;

describe("GET /api/cleanup binding (F3)", () => {
  it("answers the tuple of the sequence view it detected from", async () => {
    const view = await viewOf();
    const cleanup = await cleanupApi.proposals(project.root);

    expect({
      sequenceId: cleanup.sequenceId,
      revision: cleanup.revision,
      transcriptVersion: cleanup.transcriptVersion,
    }).toEqual({
      sequenceId: view.sequenceId,
      revision: view.revision,
      transcriptVersion: view.transcriptVersion,
    });
    expect(cleanup.proposals.map((proposal) => [proposal.fromIndex, proposal.category])).toEqual([
      [1, "filler"],
      [3, "filler"],
    ]);
  });

  it("names the new transcript version at the same revision after a retranscription", async () => {
    retranscribe();
    const cleanup = await cleanupApi.proposals(project.root);
    const view = await viewOf();

    expect(cleanup.revision).toBe(0);
    expect(cleanup.transcriptVersion).toBe(2);
    expect(view.transcriptVersion).toBe(2);
  });

  it("detects on recorded words only, past a long generated clip", async () => {
    setItems([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
      LONG_GENERATED,
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
    ]);
    const cleanup = await cleanupApi.proposals(project.root);

    // Recorded order: so um today um end. The generated "um" words are not proposed.
    expect(cleanup.proposals.map((proposal) => proposal.fromIndex)).toEqual([1, 3]);
  });
});

describe("POST a cleanup cut built like the editor (F2-F3)", () => {
  it("accepts the editor's targets past a long generated clip and keeps the generated words", async () => {
    setItems([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
      LONG_GENERATED,
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
    ]);
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const ids = proposals.map((proposal) => proposal.id);

    const result = await sequenceApi.post(cutBody(editorTargets(view, proposals, ids), ids));

    expect(result.status).toBe(200);
    const next = result.body as SequenceView;
    expect(removedSourceIds(next)).toEqual(["w1", "w3"]);
    expect(next.projection.filter((word) => word.origin === "generated").map((word) => word.state)).toEqual([
      "kept",
      "kept",
      "kept",
    ]);
  });

  it("accepts the editor's targets when the clips play out of source order", async () => {
    // Display order: today um end | so um.
    setItems([
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
    ]);
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    expect(proposals.map((proposal) => proposal.fromIndex)).toEqual([1, 4]);

    const ids = proposals.map((proposal) => proposal.id);
    const result = await sequenceApi.post(cutBody(editorTargets(view, proposals, ids), ids));

    expect(result.status).toBe(200);
    expect(removedSourceIds(result.body as SequenceView)).toEqual(["w1", "w3"]);
  });

  it("accepts the proposal ids in any order for the same targets", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const targets = editorTargets(view, proposals, ["p1", "p2"]);

    const result = await sequenceApi.post(cutBody(targets, ["p2", "p1"]));

    expect(result.status).toBe(200);
    expect(removedSourceIds(result.body as SequenceView)).toEqual(["w1", "w3"]);
  });
});

describe("POST a forged cleanup cut writes nothing (F3)", () => {
  async function refused(body: Record<string, unknown>) {
    const before = operationCount();
    const result = await sequenceApi.post(body);
    const after = await viewOf();
    return { result, wrote: operationCount() - before, revision: after.revision, removed: removedSourceIds(after) };
  }

  it("refuses targets moved by a microsecond with 422", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const [first] = editorTargets(view, proposals, ["p1"]);
    const nudged = { ...first!, outSeconds: (first as { outSeconds: number }).outSeconds + 0.000001 };

    const outcome = await refused(cutBody([nudged], ["p1"]));

    expect(outcome.result.status).toBe(422);
    expect(outcome.wrote).toBe(0);
    expect(outcome.removed).toEqual([]);
  });

  it("refuses the targets of one proposal sent under the id of another", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);

    const outcome = await refused(cutBody(editorTargets(view, proposals, ["p1"]), ["p2"]));

    expect(outcome.result.status).toBe(422);
    expect(outcome.wrote).toBe(0);
  });

  it("refuses a target on a generated clip even with a real proposal id", async () => {
    setItems([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.95 },
      LONG_GENERATED,
      { kind: "clip", id: "c1", inSeconds: 0.95, outSeconds: 10 },
    ]);
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const real = editorTargets(view, proposals, ["p1"]);

    const outcome = await refused(
      cutBody([...real, { itemId: "g1", inSeconds: 0.5, outSeconds: 0.9 }], ["p1"]),
    );

    expect(outcome.result.status).toBe(422);
    expect(outcome.wrote).toBe(0);
  });

  it("refuses a proposal id that names a word already removed", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const first = await sequenceApi.post(cutBody(editorTargets(view, proposals, ["p1"]), ["p1"]));
    expect(first.status).toBe(200);

    // At revision 1 the ids are detected again; the old p1 targets no longer match.
    const outcome = await refused(
      cutBody(editorTargets(view, proposals, ["p1"]), ["p1"], { expectedRevision: 1 }),
    );

    expect(outcome.result.status).toBe(422);
    expect(outcome.wrote).toBe(0);
    expect(outcome.removed).toEqual(["w1"]);
  });

  it("refuses another sequence id with 422 and a forged newer transcript with 409", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const targets = editorTargets(view, proposals, ["p1"]);

    const foreign = await refused(cutBody(targets, ["p1"], { sequenceId: "seq-foreign" }));
    const ahead = await refused(cutBody(targets, ["p1"], {}, { transcriptVersion: 2 }));

    expect(foreign.result.status).toBe(422);
    expect(foreign.wrote).toBe(0);
    expect(ahead.result.status).toBe(409);
    expect(ahead.result.body).toMatchObject({ code: "stale-transcript" });
    expect(ahead.wrote).toBe(0);
  });

  it.each([
    ["an empty id", [""]],
    ["a blank id", ["  "]],
    ["a number id", [1]],
    ["no ids", []],
  ])("refuses %s with 422", async (_name, ids) => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);

    const outcome = await refused(cutBody(editorTargets(view, proposals, ["p1"]), ids));

    expect(outcome.result.status).toBe(422);
    expect(outcome.wrote).toBe(0);
  });

  it.each([
    ["a fractional version", { transcriptVersion: 1.5 }],
    ["a string version", { transcriptVersion: "1" }],
    ["a missing version", { transcriptVersion: undefined }],
  ])("refuses %s with 422", async (_name, cleanup) => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);

    const outcome = await refused(cutBody(editorTargets(view, proposals, ["p1"]), ["p1"], {}, cleanup));

    expect(outcome.result.status).toBe(422);
    expect(outcome.wrote).toBe(0);
  });
});

describe("POST replay and races (F3)", () => {
  it("writes once for three identical retries, sent together", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const body = cutBody(editorTargets(view, proposals, ["p1"]), ["p1"]);
    const before = operationCount();

    const results = await Promise.all([
      sequenceApi.post(body),
      sequenceApi.post(body),
      sequenceApi.post(body),
    ]);

    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(operationCount() - before).toBe(1);
    expect(results.filter((result) => (result.body as { replayed?: boolean }).replayed === true)).toHaveLength(2);
    expect((await viewOf()).revision).toBe(1);
  });

  it("replays after a later edit without a second write", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const body = cutBody(editorTargets(view, proposals, ["p1"]), ["p1"]);
    expect((await sequenceApi.post(body)).status).toBe(200);

    const second = await cleanupApi.proposals(project.root);
    const afterFirst = await viewOf();
    const other = await sequenceApi.post(
      cutBody(editorTargets(afterFirst, second.proposals, ["p1"]), ["p1"], { expectedRevision: 1 }),
    );
    expect(other.status).toBe(200);
    const before = operationCount();

    const replay = await sequenceApi.post(body);

    expect(replay.status).toBe(200);
    expect(operationCount()).toBe(before);
    expect((await viewOf()).revision).toBe(2);
    expect(removedSourceIds(await viewOf())).toEqual(["w1", "w3"]);
  });

  it("accepts one of two different cuts sent for the same revision", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const before = operationCount();

    const results = await Promise.all([
      sequenceApi.post(cutBody(editorTargets(view, proposals, ["p1"]), ["p1"])),
      sequenceApi.post(cutBody(editorTargets(view, proposals, ["p2"]), ["p2"])),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(operationCount() - before).toBe(1);
  });
});
