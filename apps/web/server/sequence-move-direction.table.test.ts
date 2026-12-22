/**
 * The move direction label over every destination position (track
 * ux_edit_inspector_20261122, Phase 3, remediation round 3, spec F7).
 *
 * The rule (spec.md "Durable presentation"): a stored move is Earlier when the
 * first moved word sits at a LOWER display position after the move than before
 * it, and Later when it sits at a HIGHER one. The oracle below reads the real
 * projection before and after the move through the real sequence-api handlers.
 * It copies no position formula, so one rule must hold for every destination:
 * block start, end, mid clip, overlapping words, zero-length words, equal
 * starts, reordered sequences, other clips, generated clips and multi-word
 * blocks.
 *
 * Every destination comes from `clientDestination`, a copy of the rule of
 * `moveTarget` in apps/web/hooks/use-sequence.ts (lines 480-503). Every mover
 * comes from the client's own `resolveMove` of @verbal/sequence. Each
 * fixture runs its whole mover x destination table.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import {
  boundaryBefore,
  gapPointAfterWord,
  normalizeWords,
  resolveCut,
  resolveMove,
  type Operation,
  type Point,
  type ProjectedWord,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const api = createSequenceApi();
const DURATION = 10;
const PLAIN = sampleWords(["alpha", "beta", "gamma", "delta", "epsilon"]);
/** The B1 fixture of the Phase 3 adversarial gate: beta starts before alpha ends. */
const OVERLAP: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0, end: 1 },
  { id: "w1", text: "beta", start: 0.3, end: 1.4 },
  { id: "w2", text: "gamma", start: 1.5, end: 1.9 },
  { id: "w3", text: "delta", start: 2, end: 2.4 },
  { id: "w4", text: "epsilon", start: 2.5, end: 2.9 },
];
/** beta, gamma and delta have zero length (start == end); normalizeWords keeps them apart because their midpoints differ. */
const ZERO_LENGTH: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0, end: 0.4 },
  { id: "w1", text: "beta", start: 0.5, end: 0.5 },
  { id: "w2", text: "gamma", start: 0.7, end: 0.7 },
  { id: "w3", text: "delta", start: 1, end: 1 },
  { id: "w4", text: "epsilon", start: 1.5, end: 1.9 },
];
/** alpha and beta start together; gamma and delta start together. */
const EQUAL_STARTS: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0, end: 0.4 },
  { id: "w1", text: "beta", start: 0, end: 0.6 },
  { id: "w2", text: "gamma", start: 0.5, end: 0.9 },
  { id: "w3", text: "delta", start: 0.5, end: 1.1 },
  { id: "w4", text: "epsilon", start: 1.5, end: 1.9 },
];

type Context = {
  words: SourceWord[];
  view(): Promise<SequenceView>;
  run(op: Operation): Promise<SequenceView>;
  keyOf(view: SequenceView, text: string): string;
};

type Fixture = {
  name: string;
  words: SourceWord[];
  generated?: boolean;
  setup?: (context: Context) => Promise<void>;
  /**
   * The least number of accepted rows with a display change the table must reach. For the overlap
   * fixtures it is the reachable count: 12 movers x 6 destinations = 72 rows, minus the same-place drops
   * the API refuses with 422 "The move point is inside the targets." and the unchanged accepted rows.
   */
  minChecked: number;
};

/** alpha beta | generated "um" | gamma delta | epsilon, written as stored state (as sequence-api.test.ts does). */
function forgeGenerated(project: TestProject): void {
  const state = {
    sequenceId: project.sequenceId,
    sourceId: project.sourceId,
    sourceDurationSeconds: DURATION,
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
    raw.prepare("UPDATE sequences SET state_json = ? WHERE id = ?").run(JSON.stringify(state), project.sequenceId);
  } finally {
    raw.close();
  }
}

function stateOf(view: SequenceView): SequenceState {
  return {
    sequenceId: view.sequenceId ?? "",
    sourceId: view.sourceId ?? "",
    sourceDurationSeconds: DURATION,
    items: view.items,
    paragraphBreaks: view.paragraphBreaks,
  };
}

function sortedByStart(words: readonly SourceWord[]): SourceWord[] {
  return [...words].sort((a, b) => a.start - b.start || a.end - b.end);
}

type DestinationKind = "block-start" | "mid-clip" | "end";

/**
 * The destination the client sends for a drop before `entry` (null: the end),
 * the rule of moveTarget in apps/web/hooks/use-sequence.ts lines 480-503:
 * a kept word of a clip gives { itemId, atSeconds: boundaryBefore } unless the
 * boundary is the clip start, then { itemId }; any other entry gives { itemId }.
 */
function clientDestination(
  view: SequenceView,
  entry: ProjectedWord | null,
  words: readonly SourceWord[],
): { to: Point; kind: DestinationKind } | null {
  if (entry === null) return { to: null, kind: "end" };
  if (entry.itemId === null) return null;
  const item = view.items.find((candidate) => candidate.id === entry.itemId);
  if (item === undefined) return null;
  if (entry.state === "kept" && item.kind === "clip") {
    const sorted = sortedByStart(words);
    const sourceIndex = sorted.findIndex((word) => word.id === entry.wordId);
    if (sourceIndex < 0) return null;
    const at = boundaryBefore(sorted, sourceIndex, DURATION);
    return Math.round(at * 1_000_000) > Math.round(item.inSeconds * 1_000_000)
      ? { to: { itemId: item.id, atSeconds: at }, kind: "mid-clip" }
      : { to: { itemId: item.id }, kind: "block-start" };
  }
  return { to: { itemId: item.id }, kind: "block-start" };
}

const FIXTURES: Fixture[] = [
  { name: "plain transcript", words: PLAIN, minChecked: 35 },
  { name: "overlapping words (B1)", words: OVERLAP, minChecked: 38 },
  { name: "zero-length words", words: ZERO_LENGTH, minChecked: 25 },
  { name: "adjacent equal starts", words: EQUAL_STARTS, minChecked: 25 },
  {
    name: "reordered sequence (alpha beta moved to the end)",
    words: PLAIN,
    minChecked: 35,
    setup: async (context) => {
      const view = await context.view();
      const targets = resolveMove(stateOf(view), view.projection, context.words, [
        context.keyOf(view, "alpha"),
        context.keyOf(view, "beta"),
      ]);
      if (!Array.isArray(targets)) throw new Error("setup: cannot move alpha beta");
      await context.run({ kind: "move", targets, to: null });
    },
  },
  {
    name: "reordered overlapping words (gamma moved first)",
    words: OVERLAP,
    minChecked: 38,
    setup: async (context) => {
      const view = await context.view();
      const targets = resolveMove(stateOf(view), view.projection, context.words, [context.keyOf(view, "gamma")]);
      if (!Array.isArray(targets)) throw new Error("setup: cannot move gamma");
      const destination = clientDestination(view, view.projection[0]!, context.words);
      await context.run({ kind: "move", targets, to: destination!.to });
    },
  },
  {
    name: "other clips (gamma cut, epsilon moved to the front)",
    words: PLAIN,
    minChecked: 25,
    setup: async (context) => {
      let view = await context.view();
      const cut = resolveCut(stateOf(view), view.projection, context.words, [context.keyOf(view, "gamma")]);
      if (!Array.isArray(cut)) throw new Error("setup: cannot cut gamma");
      view = await context.run({ kind: "cut", targets: cut });
      const targets = resolveMove(stateOf(view), view.projection, context.words, [context.keyOf(view, "epsilon")]);
      if (!Array.isArray(targets)) throw new Error("setup: cannot move epsilon");
      const destination = clientDestination(view, view.projection[0]!, context.words);
      await context.run({ kind: "move", targets, to: destination!.to });
    },
  },
  {
    name: "silence inside a block (gap after alpha)",
    words: PLAIN,
    minChecked: 30,
    setup: async (context) => {
      const view = await context.view();
      const point = gapPointAfterWord(stateOf(view), view.projection, context.keyOf(view, "alpha"));
      if (!point.ok) throw new Error("setup: cannot place a silence");
      await context.run({ kind: "insertGap", at: point.point, seconds: 1 });
    },
  },
  { name: "generated clip as mover and as destination", words: PLAIN, generated: true, minChecked: 20 },
];

let project: TestProject | null = null;
/** The destination form and expected direction of every accepted row of every fixture. */
const coverage = new Set<string>();
beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
});
afterEach(() => {
  vi.unstubAllEnvs();
  project?.cleanup();
  project = null;
});

function open(fixture: Fixture): Context {
  const made = makeTestProject({ media: { fileName: "clip.mp4", durationSeconds: DURATION }, words: fixture.words });
  project = made;
  if (fixture.generated === true) forgeGenerated(made);
  const view = async (): Promise<SequenceView> => {
    const result = await api.get({ root: made.root });
    if (result.status !== 200) throw new Error(`GET failed with status ${result.status}`);
    return result.body as SequenceView;
  };
  const run = async (op: Operation): Promise<SequenceView> => {
    const result = await post(await view(), op);
    if (result.status !== 200) throw new Error(`setup op ${op.kind} failed: ${JSON.stringify(result.body)}`);
    return result.body as SequenceView;
  };
  const keyOf = (current: SequenceView, text: string): string => {
    const entry = current.projection.find((word) => word.text === text && word.state === "kept");
    if (entry === undefined) throw new Error(`no kept word ${text}`);
    return entry.key;
  };
  // The client holds the server's normalized words (moveTarget and resolveMove take `snap.words`).
  return { words: normalizeWords(fixture.words), view, run, keyOf };
}

async function post(current: SequenceView, op: Operation): Promise<{ status: number; body: unknown }> {
  return api.post({
    root: project!.root,
    opId: randomUUID(),
    sequenceId: project!.sequenceId,
    expectedRevision: current.revision,
    op,
  });
}

/** The runs of 1 to 3 consecutive kept words of the display: single words, pairs and triples. */
function movers(view: SequenceView): ProjectedWord[][] {
  const kept = view.projection.filter((word) => word.state === "kept");
  const runs: ProjectedWord[][] = [];
  for (const length of [1, 2, 3]) {
    for (let start = 0; start + length <= kept.length; start += 1) runs.push(kept.slice(start, start + length));
  }
  return runs;
}

function positionOf(view: SequenceView, entry: ProjectedWord): number {
  return view.projection.findIndex((word) => word.key === entry.key);
}

function describeWords(view: SequenceView, entries: readonly ProjectedWord[]): string {
  return entries.map((entry) => `${entry.text}@${positionOf(view, entry)}`).join(" ");
}

/**
 * Earlier or Later by the real display order: the first moved word's position
 * after the move against before it. Null when that position did not change.
 */
function oracle(before: SequenceView, after: SequenceView, moved: readonly ProjectedWord[]): "Earlier" | "Later" | null {
  const keys = new Set(moved.map((word) => word.key));
  const first = before.projection.findIndex((word) => keys.has(word.key));
  const firstWord = before.projection[first]!;
  const next = after.projection.findIndex((word) => word.wordId === firstWord.wordId && word.state === "kept");
  if (next < 0) throw new Error(`the moved word ${firstWord.text} is gone after the move`);
  if (next === first) return null;
  return next < first ? "Earlier" : "Later";
}

describe("the stored move direction equals the display change for every destination (spec F7)", () => {
  it.each(FIXTURES)("$name: every mover x every destination", async (fixture) => {
    const context = open(fixture);
    await fixture.setup?.(context);
    const base = await context.view();
    const failures: string[] = [];
    let checked = 0;
    let refused = 0;
    let unchanged = 0;

    for (const run of movers(base)) {
      for (const entry of [...base.projection, null]) {
        const before = await context.view();
        const destination = clientDestination(before, entry, context.words);
        if (destination === null) continue;
        const targets = resolveMove(
          stateOf(before),
          before.projection,
          context.words,
          run.map((word) => word.key),
        );
        if (!Array.isArray(targets) || targets.length === 0) {
          refused += 1;
          continue;
        }
        const row = `move [${describeWords(before, run)}] to ${
          entry === null ? "the end" : `before ${entry.text}@${positionOf(before, entry)}`
        } ${JSON.stringify(destination.to)}`;
        const result = await post(before, { kind: "move", targets, to: destination.to });
        if (result.status !== 200) {
          refused += 1;
          continue;
        }
        const after = result.body as SequenceView;
        const expected = oracle(before, after, run);
        const label = after.history[0]?.label ?? "";
        if (expected === null) {
          // The same place: the API accepts it. The spec names no direction for it, so the row only needs a move label.
          unchanged += 1;
          if (!label.startsWith("Moved “")) failures.push(`${row} | no display change, label is "${label}"`);
        } else {
          checked += 1;
          coverage.add(`${destination.kind}:${expected}`);
          const actual = / Earlier$/.test(label) ? "Earlier" : / Later$/.test(label) ? "Later" : "none";
          if (actual !== expected) {
            failures.push(`${row} | expected ${expected}, actual "${label}"`);
          }
        }
        // Back to the starting state: undo, or the forged state again (its first edit has no stored snapshot).
        if (fixture.generated === true) forgeGenerated(project!);
        else {
          const undone = await post(after, { kind: "undo" });
          if (undone.status !== 200) throw new Error(`undo failed after ${row}`);
        }
        expect(
          (await context.view()).projection.map((word) => word.key),
          `the starting state returns after ${row}`,
        ).toEqual(before.projection.map((word) => word.key));
      }
    }

    // Every failing row, with its expected and actual label.
    const counts = `rows with a display change ${checked}, unchanged ${unchanged}, refused ${refused}`;
    expect(failures, counts).toEqual([]);
    expect(checked, counts).toBeGreaterThanOrEqual(
      fixture.minChecked,
    );
  }, 180_000);

  it("B1 repro row: gamma dropped before the overlapping beta stores Earlier", async () => {
    const context = open(FIXTURES[1]!);
    const before = await context.view();
    const gamma = before.projection.find((word) => word.text === "gamma")!;
    const beta = before.projection.find((word) => word.text === "beta")!;
    const destination = clientDestination(before, beta, context.words)!;
    expect(destination.kind).toBe("mid-clip");
    const targets = resolveMove(stateOf(before), before.projection, context.words, [gamma.key]);
    if (!Array.isArray(targets)) throw new Error("gamma is not movable");

    const result = await post(before, { kind: "move", targets, to: destination.to });

    expect(result.status).toBe(200);
    const after = result.body as SequenceView;
    expect(after.projection.map((word) => word.text)).toEqual(["alpha", "gamma", "beta", "delta", "epsilon"]);
    expect(after.history[0]!.label).toBe("Moved “gamma” Earlier");
  });

  it("a move to the same place moves no word and is accepted or refused with 422", async () => {
    const context = open(FIXTURES[0]!);
    const before = await context.view();
    const beta = before.projection.find((word) => word.text === "beta")!;
    const gamma = before.projection.find((word) => word.text === "gamma")!;
    const targets = resolveMove(stateOf(before), before.projection, context.words, [beta.key]);
    if (!Array.isArray(targets)) throw new Error("beta is not movable");
    // Dropping beta before itself and before gamma both keep the display order.
    for (const entry of [beta, gamma]) {
      const current = await context.view();
      const destination = clientDestination(current, entry, context.words)!;
      const result = await post(current, { kind: "move", targets, to: destination.to });
      if (result.status !== 200) {
        expect(result.status).toBe(422);
        continue;
      }
      const after = result.body as SequenceView;
      expect(after.projection.map((word) => word.text)).toEqual(before.projection.map((word) => word.text));
      expect(after.history[0]?.label ?? "").toMatch(/^Moved “beta”/);
      await post(after, { kind: "undo" });
    }
  });

  // Runs after the whole table: every destination form was dropped upward and downward (the end only downward).
  it("the table reached each destination form in each possible direction", () => {
    expect([...coverage].sort()).toEqual(
      ["block-start:Earlier", "block-start:Later", "end:Later", "mid-clip:Earlier", "mid-clip:Later"].sort(),
    );
  });
});
