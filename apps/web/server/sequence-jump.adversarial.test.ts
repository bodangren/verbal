/**
 * Phase 3 adversarial tests (track ux_edit_inspector_20261122): the history
 * jump (spec F6) and the durable move direction (spec F7), against the real
 * sequence route handlers and a real ProjectDb on temporary SQLite.
 *
 * The random tests use fixed seeds, so a failure always reproduces.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import type { Point, ProjectedWord, Target } from "@verbal/sequence";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const api = createSequenceApi();
const WORD_COUNT = 60;
const WORDS = Array.from({ length: WORD_COUNT }, (_, index) => `word${index}`);

let project: TestProject;

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
  project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: 40 },
    words: sampleWords(WORDS),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  project.cleanup();
});

/** A small seeded generator (mulberry32). */
function seeded(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(value ^ (value >>> 15), 1 | value);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!;
}

type Row = {
  seq: number;
  revision: number;
  kind: string;
  opId: string;
  label: string | null;
  payload: string;
  state: string;
};

function rows(root: string = project.root): Row[] {
  const handle = new DatabaseSync(path.join(root, "project.db"));
  try {
    return handle
      .prepare(
        "SELECT seq, revision, kind, op_id AS opId, label, payload_json AS payload, state_json AS state FROM operations ORDER BY seq",
      )
      .all() as Row[];
  } finally {
    handle.close();
  }
}

function storedSequence(root: string = project.root): { revision: number; state: string } {
  const handle = new DatabaseSync(path.join(root, "project.db"));
  try {
    return handle
      .prepare("SELECT revision, state_json AS state FROM sequences WHERE id = ?")
      .get(project.sequenceId) as { revision: number; state: string };
  } finally {
    handle.close();
  }
}

async function view(): Promise<SequenceView> {
  const result = await api.get({ root: project.root });
  if (result.status !== 200) throw new Error(`GET failed with ${result.status}`);
  return result.body as SequenceView;
}

function post(op: unknown, expectedRevision: number, opId: string = randomUUID()) {
  return api.post({ root: project.root, opId, sequenceId: project.sequenceId, expectedRevision, op });
}

function jump(targetSeq: unknown, expectedRevision: number, opId: string = randomUUID()) {
  return post({ kind: "jump", targetSeq }, expectedRevision, opId);
}

/** A cut target that holds exactly one kept recorded word. */
function wordTarget(current: SequenceView, word: ProjectedWord): Target {
  const item = current.items.find((candidate) => candidate.id === word.itemId);
  if (item === undefined || item.kind !== "clip") throw new Error("the word has no clip");
  return {
    itemId: item.id,
    inSeconds: Math.max(item.inSeconds, Number((word.start - 0.05).toFixed(6))),
    outSeconds: Math.min(item.outSeconds, Number((word.end + 0.05).toFixed(6))),
  };
}

/** Cuts the kept recorded word at `index` in the display. */
async function cutAt(index: number): Promise<SequenceView> {
  const current = await view();
  const kept = current.projection.filter((word) => word.state === "kept" && word.origin === "source");
  const word = kept[index % kept.length]!;
  const result = await post({ kind: "cut", targets: [wordTarget(current, word)] }, current.revision);
  if (result.status !== 200) throw new Error(`cut failed: ${JSON.stringify(result.body)}`);
  return result.body as SequenceView;
}

describe("jump request identity and races (spec F6)", () => {
  it("replays the same id with a different target and changes nothing", async () => {
    for (let index = 0; index < 4; index += 1) await cutAt(0);
    const before = await view();
    const opId = randomUUID();
    const first = await jump(before.history[3]!.seq, before.revision, opId);
    expect(first.status).toBe(200);
    const afterFirst = rows();
    const stateAfterFirst = storedSequence();

    const other = await jump(before.history[1]!.seq, (first.body as SequenceView).revision, opId);

    expect(other.status).toBe(200);
    expect((other.body as { replayed?: boolean }).replayed).toBe(true);
    expect(rows()).toEqual(afterFirst);
    expect(storedSequence()).toEqual(stateAfterFirst);
  });

  it("replays a jump whose id names an existing edit and adds no row", async () => {
    await cutAt(0);
    await cutAt(0);
    const editId = rows()[0]!.opId;
    const before = await view();

    const result = await jump(before.history[1]!.seq, before.revision, editId);

    expect(result.status).toBe(200);
    expect((result.body as { replayed?: boolean }).replayed).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(storedSequence().revision).toBe(before.revision);
  });

  it("lets a current-target id be used later for a real jump", async () => {
    await cutAt(0);
    await cutAt(0);
    const before = await view();
    const opId = randomUUID();

    const noop = await jump(before.history[0]!.seq, before.revision, opId);
    expect(noop.status).toBe(200);
    expect((noop.body as { replayed?: boolean }).replayed).toBeUndefined();
    expect(rows()).toHaveLength(2);

    const real = await jump(before.history[1]!.seq, before.revision, opId);
    expect(real.status).toBe(200);
    expect((real.body as { replayed?: boolean }).replayed).toBeUndefined();
    expect(rows().map((row) => row.kind)).toEqual(["cut", "cut", "undo"]);
    expect(rows().at(-1)!.opId).toBe(opId);
  });

  it("applies exactly one of two concurrent jumps from one revision", async () => {
    for (let index = 0; index < 5; index += 1) await cutAt(0);
    const before = await view();

    const results = await Promise.all([
      jump(before.history[4]!.seq, before.revision),
      jump(before.history[2]!.seq, before.revision),
    ]);

    const statuses = results.map((result) => result.status).sort();
    expect(statuses).toEqual([200, 409]);
    const winner = results.find((result) => result.status === 200)!.body as SequenceView;
    const steps = winner.revision - before.revision;
    expect([2, 4]).toContain(steps);
    expect(rows()).toHaveLength(5 + steps);
    expect(storedSequence().revision).toBe(winner.revision);
    expect(results.find((result) => result.status === 409)!.body).toMatchObject({ code: "stale-revision" });
  });

  it("applies exactly one of a jump and an edit that race from one revision", async () => {
    for (let index = 0; index < 3; index += 1) await cutAt(0);
    const before = await view();
    const kept = before.projection.filter((word) => word.state === "kept");

    const results = await Promise.all([
      post({ kind: "cut", targets: [wordTarget(before, kept[5]!)] }, before.revision),
      jump(before.history[2]!.seq, before.revision),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const after = rows();
    const added = after.slice(3).map((row) => row.kind);
    expect(added.length === 1 ? added : [...new Set(added)]).toEqual(
      results[0]!.status === 200 ? ["cut"] : ["undo"],
    );
    if (results[1]!.status === 200) expect(after).toHaveLength(5);
  });
});

describe("jump malformed bodies (spec F6)", () => {
  it.each([
    ["a huge number", 1e308],
    ["the largest safe integer that names no edit", Number.MAX_SAFE_INTEGER],
    ["an array", [1]],
    ["an object", { seq: 1 }],
    ["a boolean", true],
    ["a missing target", undefined],
  ])("refuses %s with 422 and changes nothing", async (_name, target) => {
    await cutAt(0);
    await cutAt(0);
    const before = rows();

    const result = await jump(target, 2);

    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "invalid-operation" });
    expect(rows()).toEqual(before);
  });

  it("refuses a fractional expected revision for a jump with 422", async () => {
    await cutAt(0);
    await cutAt(0);
    const current = await view();

    const result = await jump(current.history[1]!.seq, 1.5);

    expect(result.status).toBe(422);
    expect(rows()).toHaveLength(2);
  });

  it("ignores client label and presentation fields on a jump and on an undo", async () => {
    await cutAt(0);
    await cutAt(0);
    const current = await view();

    const jumped = await post(
      { kind: "jump", targetSeq: current.history[1]!.seq, label: "Forged", inspector: { label: "Forged", atSeconds: 9 } },
      current.revision,
    );
    expect(jumped.status).toBe(200);
    const undone = await post(
      { kind: "undo", label: "Forged", inspector: { label: "Forged", atSeconds: 9 } },
      (jumped.body as SequenceView).revision,
    );
    expect(undone.status).toBe(200);

    const written = rows().slice(2);
    expect(written.map((row) => [row.kind, row.label, JSON.parse(row.payload)])).toEqual([
      ["undo", null, { kind: "undo" }],
      ["undo", null, { kind: "undo" }],
    ]);
    expect(JSON.stringify((undone.body as SequenceView).history)).not.toContain("Forged");
  });
});

describe("jump rollback on a middle step (spec F6)", () => {
  it("leaves every row and the sequence unchanged when the second step's snapshot is bad", async () => {
    for (let index = 0; index < 4; index += 1) await cutAt(0);
    const before = await view();
    const allRows = rows();
    // Jump to e1: undo e4 reads e3, undo e3 reads e2 (bad), undo e2 reads e1.
    const bad = { ...JSON.parse(allRows[1]!.state), items: [{ kind: "clip", id: "x", inSeconds: 5, outSeconds: 1 }] };
    const handle = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      handle.prepare("UPDATE operations SET state_json = ? WHERE seq = ?").run(JSON.stringify(bad), allRows[1]!.seq);
    } finally {
      handle.close();
    }
    const rowsBefore = rows();
    const sequenceBefore = storedSequence();
    const opId = randomUUID();

    let status: number | "threw";
    try {
      status = (await jump(before.history[3]!.seq, before.revision, opId)).status;
    } catch {
      status = "threw";
    }

    expect(status).not.toBe(200);
    expect(rows()).toEqual(rowsBefore);
    expect(storedSequence()).toEqual(sequenceBefore);
    expect(rows().some((row) => row.opId === opId)).toBe(false);
  });
});

describe("hidden cursor and branch replacement (spec F6)", () => {
  it("shows no current row when the cursor precedes the 20 visible rows, then jumps into them", async () => {
    for (let index = 0; index < 25; index += 1) await cutAt(0);
    for (let index = 0; index < 22; index += 1) {
      const current = await view();
      expect((await post({ kind: "undo" }, current.revision)).status).toBe(200);
    }
    const hidden = await view();
    expect(hidden.history).toHaveLength(20);
    expect(hidden.history.every((row) => row.state === "redo")).toBe(true);
    const edits = rows().filter((row) => row.kind === "cut");
    expect(hidden.history.map((row) => row.seq)).toEqual(edits.slice(5).map((row) => row.seq).reverse());

    const oldest = hidden.history[19]!;
    const result = await jump(oldest.seq, hidden.revision);

    expect(result.status).toBe(200);
    const after = result.body as SequenceView;
    expect(after.revision).toBe(hidden.revision + 3);
    expect(after.history[19]).toMatchObject({ seq: oldest.seq, state: "current" });
    expect(JSON.parse(storedSequence().state)).toEqual(JSON.parse(edits[5]!.state));
    // An edit below the window (edit 3, applied) cannot be a target.
    expect((await jump(edits[2]!.seq, after.revision)).status).toBe(422);
  }, 60_000);

  it("drops the redo branch after a jump and a new edit, and refuses the dropped rows", async () => {
    for (let index = 0; index < 5; index += 1) await cutAt(0);
    const before = await view();
    const jumpId = randomUUID();
    const back = await jump(before.history[3]!.seq, before.revision, jumpId);
    expect(back.status).toBe(200);
    const fresh = await cutAt(10);

    expect(fresh.history.map((row) => row.state)).toEqual(["current", "past", "past"]);
    expect(fresh.history.slice(1).map((row) => row.seq)).toEqual(before.history.slice(3).map((row) => row.seq));
    const rowCount = rows().length;
    for (const dropped of before.history.slice(0, 3)) {
      const result = await jump(dropped.seq, fresh.revision);
      expect(result.status).toBe(422);
    }
    const replay = await jump(before.history[4]!.seq, fresh.revision, jumpId);
    expect((replay.body as { replayed?: boolean }).replayed).toBe(true);
    expect(rows()).toHaveLength(rowCount);
  });
});

describe("random edit, undo, redo and jump runs keep the jump contract (fixed seeds)", () => {
  // Model: `effective` is the applied branch, `redo` the undone stack (top last).
  // After every action, the stored state is the snapshot of the top applied edit.
  it.each([20261221, 7, 4242])("seed %i", async (seed) => {
    const random = seeded(seed);
    const initial = storedSequence().state;
    const snapshot = new Map<number, string>();
    const effective: number[] = [];
    const redo: number[] = [];
    let jumps = 0;

    for (let step = 0; step < 70; step += 1) {
      const current = await view();
      const roll = random();
      const rowCount = rows().length;
      if (roll < 0.4) {
        const kept = current.projection.filter((word) => word.state === "kept" && word.origin === "source");
        if (kept.length > 0) {
          const result = await post({ kind: "cut", targets: [wordTarget(current, pick(random, kept))] }, current.revision);
          expect(result.status).toBe(200);
          const row = rows().at(-1)!;
          snapshot.set(row.seq, row.state);
          effective.push(row.seq);
          redo.length = 0;
        }
      } else if (roll < 0.5 && effective.length > 0) {
        expect((await post({ kind: "undo" }, current.revision)).status).toBe(200);
        redo.push(effective.pop()!);
      } else if (roll < 0.55 && redo.length > 0) {
        expect((await post({ kind: "redo" }, current.revision)).status).toBe(200);
        effective.push(redo.pop()!);
      } else if (current.history.length > 0) {
        const target = pick(random, current.history);
        const opId = randomUUID();
        const result = await jump(target.seq, current.revision, opId);
        expect(result.status).toBe(200);
        const branch = [...effective, ...redo.slice().reverse()];
        const desired = branch.indexOf(target.seq) + 1;
        const steps = Math.abs(desired - effective.length);
        const added = rows().slice(rowCount);
        expect(added).toHaveLength(steps);
        expect((result.body as SequenceView).revision).toBe(current.revision + steps);
        if (target.state === "current") {
          expect(steps).toBe(0);
        } else {
          jumps += 1;
          const kind = desired < effective.length ? "undo" : "redo";
          expect(added.every((row) => row.kind === kind && row.label === null)).toBe(true);
          expect(added.map((row) => row.opId === opId)).toEqual(added.map((_, index) => index === steps - 1));
          expect(added.map((row) => row.revision)).toEqual(added.map((_, index) => current.revision + index + 1));
        }
        while (effective.length > desired) redo.push(effective.pop()!);
        while (effective.length < desired) effective.push(redo.pop()!);
        // A replay with the same id adds nothing.
        const replay = await jump(target.seq, current.revision, opId);
        if (steps > 0) expect((replay.body as { replayed?: boolean }).replayed).toBe(true);
        expect(rows()).toHaveLength(rowCount + steps);
      }

      const after = await view();
      const branch = [...effective, ...redo.slice().reverse()];
      const visible = branch.slice(Math.max(0, branch.length - 20));
      const offset = branch.length - visible.length;
      expect(after.history.map((row) => row.seq)).toEqual(visible.slice().reverse());
      expect(after.history.map((row) => row.state)).toEqual(
        visible
          .map((_, index) => {
            const position = index + offset;
            if (position === effective.length - 1) return "current";
            return position >= effective.length ? "redo" : "past";
          })
          .reverse(),
      );
      const top = effective.at(-1);
      expect(JSON.parse(storedSequence().state)).toEqual(JSON.parse(top === undefined ? initial : snapshot.get(top)!));
    }
    expect(jumps).toBeGreaterThan(5);
  }, 120_000);
});

describe("the stored move direction matches the display change (spec F7, fixed seeds)", () => {
  /** The client destination before one kept recorded word: the gap boundary, as moveTarget sends. */
  function pointBefore(current: SequenceView, word: ProjectedWord): Point {
    const item = current.items.find((candidate) => candidate.id === word.itemId);
    if (item === undefined || item.kind !== "clip") throw new Error("the word has no clip");
    const at = Number((word.start - 0.05).toFixed(6));
    return at > item.inSeconds ? { itemId: item.id, atSeconds: at } : { itemId: item.id };
  }

  it.each([20261221, 99, 31337])("seed %i: Earlier when the first moved word goes up, Later when it goes down", async (seed) => {
    const random = seeded(seed);
    let checked = 0;
    for (let step = 0; step < 40; step += 1) {
      const current = await view();
      const kept = current.projection.filter((word) => word.state === "kept" && word.origin === "source");
      // A run of 1-3 kept words inside one clip.
      const startIndex = Math.floor(random() * kept.length);
      const first = kept[startIndex]!;
      const run = [first];
      const length = 1 + Math.floor(random() * 3);
      for (let next = startIndex + 1; next < kept.length && run.length < length; next += 1) {
        if (kept[next]!.itemId !== first.itemId) break;
        run.push(kept[next]!);
      }
      const item = current.items.find((candidate) => candidate.id === first.itemId)!;
      if (item.kind !== "clip") continue;
      const last = run.at(-1)!;
      const target: Target = {
        itemId: item.id,
        inSeconds: Math.max(item.inSeconds, Number((first.start - 0.05).toFixed(6))),
        outSeconds: Math.min(item.outSeconds, Number((last.end + 0.05).toFixed(6))),
      };
      const runKeys = new Set(run.map((word) => word.key));
      const outside = kept.filter((word) => !runKeys.has(word.key));
      const to: Point = random() < 0.15 || outside.length === 0 ? null : pointBefore(current, pick(random, outside));

      const result = await post({ kind: "move", targets: [target], to }, current.revision);
      if (result.status !== 200) continue;
      const after = result.body as SequenceView;
      if (after.revision === current.revision) continue;
      const before = current.projection.findIndex((word) => word.wordId === first.wordId);
      const moved = after.projection.findIndex((word) => word.wordId === first.wordId);
      if (moved === before) continue;
      const label = after.history[0]!.label;
      expect(label, JSON.stringify({ step, target, to, before, moved })).toMatch(moved < before ? / Earlier$/ : / Later$/);
      expect(label.startsWith("Moved “")).toBe(true);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(20);
  }, 60_000);
});

describe("generated-only presentation (spec F7)", () => {
  it("stores a null time for a silence that a move made first in the display", async () => {
    const current = await view();
    const clip = current.items[0]!;
    const gap = await post({ kind: "insertGap", at: { itemId: clip.id, atSeconds: 1.95 }, seconds: 1 }, current.revision);
    expect(gap.status).toBe(200);
    const gapView = gap.body as SequenceView;
    const gapItem = gapView.items.find((item) => item.kind !== "clip" && item.kind !== "removed");
    expect(gapItem).toBeDefined();
    const moved = await post({ kind: "move", targets: [{ itemId: gapItem!.id }], to: { itemId: gapView.items[0]!.id } }, gapView.revision);
    expect(moved.status).toBe(200);
    const entry = (moved.body as SequenceView).history[0]!;
    expect(entry.label.startsWith("Moved “")).toBe(false);
    expect(entry.atSeconds).toBeNull();
  });
});
