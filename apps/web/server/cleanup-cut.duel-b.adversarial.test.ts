// Duel B adversarial tests for the server half of the cleanup cut (spec F3) on
// real temporary SQLite projects:
// "In the write transaction, check replay first, then the active sequence,
// revision and transcript version. ... Write nothing on refusal." A refusal
// that writes nothing must also leave its request id unused, so a corrected
// request with the same id still applies once. A cut that follows Undo is an
// ordinary new edit of the effective view.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import type { CleanupProposal } from "@verbal/cleanup";
import { recordedCutInput, resolveCut, type Target } from "@verbal/sequence";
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

function operationRows(): { kind: string; op_id: string }[] {
  const raw = new DatabaseSync(path.join(project.root, "project.db"));
  try {
    return raw.prepare("SELECT op_id, kind FROM operations ORDER BY seq").all() as {
      kind: string;
      op_id: string;
    }[];
  } finally {
    raw.close();
  }
}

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
): Record<string, unknown> {
  return {
    root: project.root,
    opId: randomUUID(),
    sequenceId: project.sequenceId,
    expectedRevision: 0,
    op: { kind: "cut", targets, cleanup: { transcriptVersion: 1, proposalIds } },
    ...overrides,
  };
}

function removedIds(view: SequenceView): string[] {
  return [
    ...new Set(
      view.projection
        .filter((word) => word.state === "removed" && word.origin !== "generated")
        .map((word) => word.wordId),
    ),
  ].sort();
}

describe("a refused cleanup cut leaves its request id unused", () => {
  it("applies the corrected request with the same id once, and not as a replay", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const good = editorTargets(view, proposals, ["p1"]);
    const opId = randomUUID();

    const forged = await sequenceApi.post(cutBody(good, ["p2"], { opId }));
    expect(forged.status).toBe(422);
    expect(operationRows()).toHaveLength(0);

    const corrected = await sequenceApi.post(cutBody(good, ["p1"], { opId }));

    expect(corrected.status).toBe(200);
    expect((corrected.body as { replayed?: boolean }).replayed).not.toBe(true);
    expect(removedIds(corrected.body as SequenceView)).toEqual(["w1"]);
    expect(operationRows()).toHaveLength(1);
  });

  it("applies the corrected request after a stale revision with the same id", async () => {
    const view = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const good = editorTargets(view, proposals, ["p1"]);
    const opId = randomUUID();

    const stale = await sequenceApi.post(cutBody(good, ["p1"], { opId, expectedRevision: 7 }));
    expect(stale.status).toBe(409);
    expect(operationRows()).toHaveLength(0);

    const corrected = await sequenceApi.post(cutBody(good, ["p1"], { opId }));
    expect(corrected.status).toBe(200);
    expect((corrected.body as { replayed?: boolean }).replayed).not.toBe(true);
    expect(operationRows()).toHaveLength(1);
  });
});

describe("a cleanup cut after Undo is an ordinary new edit", () => {
  it("cuts the same filler again and discards the redo branch", async () => {
    const first = await viewOf();
    const { proposals } = await cleanupApi.proposals(project.root);
    const cut = await sequenceApi.post(cutBody(editorTargets(first, proposals, ["p1"]), ["p1"]));
    expect(cut.status).toBe(200);

    const undone = await sequenceApi.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: project.sequenceId,
      expectedRevision: 1,
      op: { kind: "undo" },
    });
    expect(undone.status).toBe(200);
    const afterUndo = undone.body as SequenceView;
    expect(removedIds(afterUndo)).toEqual([]);
    expect(afterUndo.redo).not.toBeNull();

    const again = await cleanupApi.proposals(project.root);
    expect(again.revision).toBe(afterUndo.revision);
    const second = await sequenceApi.post(
      cutBody(editorTargets(afterUndo, again.proposals, ["p1", "p2"]), ["p1", "p2"], {
        expectedRevision: afterUndo.revision,
      }),
    );

    expect(second.status).toBe(200);
    expect(removedIds(second.body as SequenceView)).toEqual(["w1", "w3"]);
    expect((second.body as SequenceView).redo).toBeNull();
    expect(operationRows().map((row) => row.kind)).toEqual(["cut", "undo", "cut"]);
  });
});

describe("a cleanup cut proves its words against the project it names", () => {
  it("refuses ids from a transcript with other words, even at the same sequence tuple", async () => {
    // A second project with the same media shape but other words: ids exist on
    // both sides, the targets the user reviewed in the first do not fit the second.
    const other = makeTestProject({
      media: { fileName: "clip.mp4", durationSeconds: 10 },
      words: sampleWords(["well", "so", "um", "yes", "um", "fine"]),
    });
    try {
      const view = await viewOf();
      const { proposals } = await cleanupApi.proposals(project.root);
      const targets = editorTargets(view, proposals, ["p1"]);

      const result = await sequenceApi.post({
        root: other.root,
        opId: randomUUID(),
        sequenceId: other.sequenceId,
        expectedRevision: 0,
        op: { kind: "cut", targets, cleanup: { transcriptVersion: 1, proposalIds: ["p1"] } },
      });

      // The reviewed targets (word 1 at 0.5 s) name "so" in the other project.
      expect(result.status).toBe(422);
      const raw = new DatabaseSync(path.join(other.root, "project.db"));
      try {
        const row = raw.prepare("SELECT COUNT(*) AS n FROM operations").get() as { n: number };
        expect(Number(row.n)).toBe(0);
      } finally {
        raw.close();
      }
    } finally {
      other.cleanup();
    }
  });
});
