/**
 * Phase 3 adversarial round 2 (track ux_edit_inspector_20261122, spec F7):
 * the stored move direction after random edit histories.
 *
 * Each fixed seed runs a random sequence of cuts, restores, swaps, card swaps
 * (stored form), paragraph splits, silences, punch-ins (stored form), undo,
 * redo, jumps and moves. Every move is built like the client builds it:
 * `resolveMove` for the selection and a copy of `moveTarget`
 * (apps/web/hooks/use-sequence.ts) for the destination.
 *
 * The oracle does not copy the server rule. It takes the moved span of the
 * pre-edit display (the first selected entry to the last selected entry) and
 * counts the display entries outside that span that come before the first
 * selected word, before and after the move. Fewer is Earlier, more is Later.
 *
 * The tests also check that a refused move writes nothing, and that the
 * presentation step of ProjectDb.applyOperation cannot change the stored
 * state or the revision.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SequenceView } from "@verbal/core/project-db";
import {
  apply,
  boundaryBefore,
  gapPointAfterWord,
  normalizeWords,
  resolveCut,
  resolveMove,
  resolveRestoreKeys,
  type Operation,
  type Point,
  type ProjectedWord,
  type SequenceState,
  type SourceWord,
  type Target,
} from "@verbal/sequence";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject, type TestProject } from "./test-project";

const api = createSequenceApi();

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

/** The B1 words of round 1: beta starts before alpha ends. */
const OVERLAP: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0, end: 1 },
  { id: "w1", text: "beta", start: 0.3, end: 1.4 },
  { id: "w2", text: "gamma", start: 1.5, end: 1.9 },
  { id: "w3", text: "delta", start: 2, end: 2.4 },
  { id: "w4", text: "epsilon", start: 2.5, end: 2.9 },
  { id: "w5", text: "zeta", start: 2.7, end: 3.6 },
  { id: "w6", text: "eta", start: 3.7, end: 4.1 },
];

/** Zero-length words between normal words. */
const ZERO_LENGTH: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0, end: 0.4 },
  { id: "w1", text: "beta", start: 0.5, end: 0.5 },
  { id: "w2", text: "gamma", start: 0.7, end: 0.7 },
  { id: "w3", text: "delta", start: 1, end: 1 },
  { id: "w4", text: "epsilon", start: 1.5, end: 1.9 },
  { id: "w5", text: "zeta", start: 2, end: 2 },
  { id: "w6", text: "eta", start: 2.5, end: 2.9 },
];

/** Pairs of words with the same start. */
const EQUAL_STARTS: SourceWord[] = [
  { id: "w0", text: "alpha", start: 0, end: 0.4 },
  { id: "w1", text: "beta", start: 0, end: 0.6 },
  { id: "w2", text: "gamma", start: 0.5, end: 0.9 },
  { id: "w3", text: "delta", start: 0.5, end: 1.1 },
  { id: "w4", text: "epsilon", start: 1.5, end: 1.9 },
  { id: "w5", text: "zeta", start: 2, end: 2.3 },
  { id: "w6", text: "eta", start: 2, end: 2.6 },
];

/** Random words with overlaps, zero lengths and equal starts. */
function randomWords(seed: number, count: number): SourceWord[] {
  const random = seeded(seed);
  const words: SourceWord[] = [];
  let start = 0;
  for (let index = 0; index < count; index += 1) {
    const shape = random();
    const length = shape < 0.15 ? 0 : shape < 0.3 ? 0.9 + random() : 0.2 + random() * 0.3;
    words.push({
      id: `w${index}`,
      text: `word${index}`,
      start: Number(start.toFixed(6)),
      end: Number((start + length).toFixed(6)),
    });
    const step = random();
    start += step < 0.12 ? 0 : step < 0.3 ? 0.15 : 0.35 + random() * 0.4;
  }
  return words;
}

type Fixture = { name: string; words: SourceWord[] };

const FIXTURES: Fixture[] = [
  { name: "overlapping words", words: OVERLAP },
  { name: "zero-length words", words: ZERO_LENGTH },
  { name: "equal starts", words: EQUAL_STARTS },
  { name: "random overlapping words", words: randomWords(5150, 18) },
  { name: "random dense words", words: randomWords(90210, 30) },
];

type Row = { seq: number; revision: number; kind: string; opId: string; payload: string; state: string };

type Harness = {
  project: TestProject;
  duration: number;
  words: SourceWord[];
  view(): Promise<SequenceView>;
  post(op: unknown, expectedRevision: number, opId?: string): Promise<{ status: number; body: unknown }>;
  rows(): Row[];
  stored(): { revision: number; state: string };
  state(): SequenceState;
  knownOpId(opId: string): boolean;
};

let open: TestProject | null = null;

beforeEach(() => {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
});

afterEach(() => {
  vi.unstubAllEnvs();
  open?.cleanup();
  open = null;
});

function harness(raw: readonly SourceWord[]): Harness {
  const words = normalizeWords(raw);
  const duration = Math.ceil(Math.max(...words.map((word) => word.end)) + 1);
  const project = makeTestProject({ media: { fileName: "clip.mp4", durationSeconds: duration }, words });
  open = project;
  const query = <T>(sql: string, ...args: (string | number)[]): T[] => {
    const handle = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      return handle.prepare(sql).all(...args) as T[];
    } finally {
      handle.close();
    }
  };
  const stored = () =>
    query<{ revision: number; state: string }>(
      "SELECT revision, state_json AS state FROM sequences WHERE id = ?",
      project.sequenceId!,
    )[0]!;
  return {
    project,
    duration,
    words,
    async view() {
      const result = await api.get({ root: project.root });
      if (result.status !== 200) throw new Error(`GET failed with ${result.status}`);
      return result.body as SequenceView;
    },
    post(op, expectedRevision, opId = randomUUID()) {
      return api.post({ root: project.root, opId, sequenceId: project.sequenceId, expectedRevision, op });
    },
    rows: () =>
      query<Row>(
        "SELECT seq, revision, kind, op_id AS opId, payload_json AS payload, state_json AS state FROM operations ORDER BY seq",
      ),
    stored,
    state: () => JSON.parse(stored().state) as SequenceState,
    knownOpId: (opId) => query("SELECT 1 FROM operations WHERE op_id = ?", opId).length > 0,
  };
}

/**
 * The destination the client sends for a drop before `entry` (null: the
 * end). A copy of moveTarget in apps/web/hooks/use-sequence.ts.
 */
function clientDestination(
  state: SequenceState,
  entry: ProjectedWord | null,
  words: readonly SourceWord[],
): Point | undefined {
  if (entry === null) return null;
  if (entry.itemId === null) return undefined;
  const item = state.items.find((candidate) => candidate.id === entry.itemId);
  if (item === undefined) return undefined;
  if (entry.state === "kept" && item.kind === "clip") {
    const sourceIndex = words.findIndex((word) => word.id === entry.wordId);
    if (sourceIndex < 0) return undefined;
    const at = boundaryBefore(words, sourceIndex, state.sourceDurationSeconds);
    return Math.round(at * 1_000_000) > Math.round(item.inSeconds * 1_000_000)
      ? { itemId: item.id, atSeconds: at }
      : { itemId: item.id };
  }
  return { itemId: item.id };
}

const identity = (word: ProjectedWord): string => `${word.wordId}|${word.state}`;

/**
 * The independent oracle: the entries outside the moved span that come
 * before the first selected word, before and after the move.
 */
function oracle(
  before: SequenceView,
  after: SequenceView,
  run: readonly ProjectedWord[],
): "earlier" | "later" | null {
  const selected = new Set(run.map((word) => word.key));
  const indexes = before.projection.flatMap((word, index) => (selected.has(word.key) ? [index] : []));
  const low = Math.min(...indexes);
  const high = Math.max(...indexes);
  const span = new Set(before.projection.slice(low, high + 1).map(identity));
  const first = before.projection[low]!;
  const next = after.projection.findIndex((word) => word.wordId === first.wordId && word.state === "kept");
  if (next < 0) throw new Error(`the moved word ${first.text} is gone after the move`);
  const outside = after.projection.slice(0, next).filter((word) => !span.has(identity(word))).length;
  if (outside === low) return null;
  return outside < low ? "earlier" : "later";
}

/** Every kept word shows once, and the moved span stays whole and in order. */
function checkInvariants(before: SequenceView, after: SequenceView, run: readonly ProjectedWord[], row: string): void {
  for (const projection of [before.projection, after.projection]) {
    const kept = projection.filter((word) => word.state === "kept").map((word) => word.wordId);
    expect(new Set(kept).size, `${row}: a kept word shows twice`).toBe(kept.length);
  }
  const selected = new Set(run.map((word) => word.wordId));
  const beforeKept = before.projection.filter((word) => word.state === "kept").map((word) => word.wordId);
  const afterKept = after.projection.filter((word) => word.state === "kept").map((word) => word.wordId);
  expect([...afterKept].sort(), `${row}: the kept words changed`).toEqual([...beforeKept].sort());
  const block = afterKept.filter((id) => selected.has(id));
  const start = afterKept.indexOf(block[0]!);
  expect(afterKept.slice(start, start + block.length), `${row}: the moved words split`).toEqual(block);
  expect(block, `${row}: the moved words changed order`).toEqual(beforeKept.filter((id) => selected.has(id)));
}

type Counters = {
  checked: number;
  earlier: number;
  later: number;
  unchanged: number;
  refused: number;
  afterJump: number;
  afterUndo: number;
  afterRedo: number;
  generatedMovers: number;
  midClip: number;
  failures: string[];
};

/** One random move, built like the client, checked against the oracle and the store. */
async function checkedMove(h: Harness, random: () => number, previous: string, counters: Counters): Promise<void> {
  const before = await h.view();
  const state = h.state();
  const kept = before.projection.filter((word) => word.state === "kept");
  if (kept.length < 2) return;
  const length = 1 + Math.floor(random() * 3);
  const start = Math.floor(random() * kept.length);
  const run = kept.slice(start, start + length);
  const targets = resolveMove(state, before.projection, h.words, run.map((word) => word.key));
  if (!Array.isArray(targets) || targets.length === 0) return;
  const entry = random() < 0.12 ? null : pick(random, before.projection);
  const to = clientDestination(state, entry, h.words);
  if (to === undefined) return;
  const row = `after ${previous}: move [${run.map((word) => word.text).join(" ")}] before ${
    entry === null ? "the end" : entry.text
  } ${JSON.stringify(to)} at revision ${before.revision}`;

  const rowsBefore = h.rows();
  const storedBefore = h.stored();
  const opId = randomUUID();
  const result = await h.post({ kind: "move", targets, to }, before.revision, opId);
  if (result.status !== 200) {
    expect(result.status, `${row}: ${JSON.stringify(result.body)}`).toBe(422);
    expect(h.rows(), `${row}: a refused move wrote a row`).toEqual(rowsBefore);
    expect(h.stored(), `${row}: a refused move changed the sequence`).toEqual(storedBefore);
    expect(h.knownOpId(opId), `${row}: a refused move used its id`).toBe(false);
    counters.refused += 1;
    return;
  }

  const after = result.body as SequenceView;
  const added = h.rows().slice(rowsBefore.length);
  expect(added.map((added) => added.kind), row).toEqual(["move"]);
  expect(after.revision, row).toBe(before.revision + 1);
  const expectedState = apply(state, { kind: "move", targets, to }, opId);
  expect(expectedState.ok, row).toBe(true);
  if (expectedState.ok) expect(JSON.parse(h.stored().state), row).toEqual(expectedState.state);
  checkInvariants(before, after, run, row);

  const inspector = (JSON.parse(added[0]!.payload) as { inspector?: { direction?: string; label?: string } }).inspector;
  const label = after.history[0]?.label ?? "";
  const expected = oracle(before, after, run);
  if (expected === null) {
    // No display change: the presentation keeps no direction and the label has no direction word.
    expect(label, row).toMatch(/^Moved “.*”$/);
    expect(inspector?.label, row).toBe(label);
    expect(inspector?.direction, row).toBeUndefined();
  } else {
    expect(label, row).toMatch(/^Moved “.*” (Earlier|Later)$/);
    expect(inspector?.label, row).toBe(label);
    expect(label.endsWith(inspector?.direction === "earlier" ? " Earlier" : " Later"), row).toBe(true);
  }

  if (expected === null) {
    counters.unchanged += 1;
  } else {
    counters.checked += 1;
    if (expected === "earlier") counters.earlier += 1;
    else counters.later += 1;
    if (previous === "jump") counters.afterJump += 1;
    if (previous === "undo") counters.afterUndo += 1;
    if (previous === "redo") counters.afterRedo += 1;
    if (run.some((word) => word.origin === "generated")) counters.generatedMovers += 1;
    if (to !== null && "atSeconds" in to) counters.midClip += 1;
    if (inspector?.direction !== expected) {
      counters.failures.push(`${row} | display ${expected}, stored ${inspector?.direction} "${label}"`);
    }
  }
}

let punchCount = 0;

/** A punch-in in its stored form (the Hear facts filled), written through ProjectDb. */
function storedPunchIn(h: Harness, view: SequenceView, state: SequenceState, word: ProjectedWord, random: () => number): boolean {
  const targets = resolveCut(state, view.projection, h.words, [word.key]);
  if (!Array.isArray(targets) || targets.length === 0) return false;
  punchCount += 1;
  const shape = random();
  const generated: SourceWord[] =
    shape < 0.33
      ? [{ id: "h1", text: `gen${punchCount}`, start: 0, end: 0.4 }]
      : shape < 0.66
        ? [
            { id: "h1", text: `gen${punchCount}a`, start: 0, end: 0.6 },
            { id: "h2", text: `gen${punchCount}b`, start: 0.2, end: 0.2 },
          ]
        : [
            { id: "h1", text: `gen${punchCount}a`, start: 0.1, end: 0.5 },
            { id: "h2", text: `gen${punchCount}b`, start: 0.1, end: 0.9 },
          ];
  const db = h.project.open();
  try {
    const outcome = db.applyOperation(
      {
        opId: randomUUID(),
        sequenceId: h.project.sequenceId!,
        expectedRevision: view.revision,
        op: {
          kind: "punchIn",
          targets,
          assetId: "a".repeat(64),
          heardId: randomUUID(),
          transcriptVersion: 1,
          heardSettingsHash: "settings",
          text: generated.map((entry) => entry.text).join(" "),
          cover: "auto",
          assetDurationSeconds: 1,
          words: generated,
          coverSourceSeconds: word.start,
          providerAssetId: "provider-asset",
        } as Operation,
      },
      "punch in",
    );
    return outcome.status === 200;
  } finally {
    db.close();
  }
}

/** A card swap in its stored form, written through ProjectDb (the card check is the route's job). */
function storedCardSwap(h: Harness, view: SequenceView, state: SequenceState, random: () => number): boolean {
  const kept = view.projection.filter((word) => word.state === "kept" && word.origin === "source");
  const removed = view.projection.filter((word) => word.state === "removed");
  if (kept.length < 2 || removed.length === 0) return false;
  const cut = resolveCut(state, view.projection, h.words, [pick(random, kept).key]);
  const restore = resolveRestoreKeys(state, view.projection, h.words, [pick(random, removed).key]);
  if (!Array.isArray(cut) || !("targets" in restore)) return false;
  const db = h.project.open();
  try {
    const outcome = db.applyOperation(
      {
        opId: randomUUID(),
        sequenceId: h.project.sequenceId!,
        expectedRevision: view.revision,
        op: { kind: "swap", cut, restore: restore.targets, card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" } },
      },
      "swap",
    );
    return outcome.status === 200;
  } finally {
    db.close();
  }
}

/** One random step that is not a checked move. Returns its kind, or null when nothing applied. */
async function randomEdit(h: Harness, random: () => number): Promise<string | null> {
  const view = await h.view();
  const state = h.state();
  const kept = view.projection.filter((word) => word.state === "kept" && word.origin === "source");
  const removed = view.projection.filter((word) => word.state === "removed");
  const roll = random();
  const ok = (result: { status: number }) => result.status === 200;
  if (roll < 0.16 && kept.length > 3) {
    const start = Math.floor(random() * kept.length);
    const cut = resolveCut(state, view.projection, h.words, kept.slice(start, start + 1 + Math.floor(random() * 2)).map((word) => word.key));
    if (!Array.isArray(cut)) return null;
    return ok(await h.post({ kind: "cut", targets: cut }, view.revision)) ? "cut" : null;
  }
  if (roll < 0.26 && removed.length > 0) {
    const restore = resolveRestoreKeys(state, view.projection, h.words, [pick(random, removed).key]);
    if (!("targets" in restore)) return null;
    return ok(await h.post({ kind: "restore", targets: restore.targets }, view.revision)) ? "restore" : null;
  }
  if (roll < 0.32 && removed.length > 0 && kept.length > 2) {
    const cut = resolveCut(state, view.projection, h.words, [pick(random, kept).key]);
    const restore = resolveRestoreKeys(state, view.projection, h.words, [pick(random, removed).key]);
    if (!Array.isArray(cut) || !("targets" in restore)) return null;
    return ok(await h.post({ kind: "swap", cut, restore: restore.targets }, view.revision)) ? "swap" : null;
  }
  if (roll < 0.36) return storedCardSwap(h, view, state, random) ? "card swap" : null;
  if (roll < 0.42 && kept.length > 0) {
    const word = pick(random, kept);
    return ok(await h.post({ kind: "setParagraphBreak", atSeconds: word.start, on: random() < 0.8 }, view.revision))
      ? "split"
      : null;
  }
  if (roll < 0.47 && kept.length > 0) {
    const point = gapPointAfterWord(state, view.projection, pick(random, kept).key);
    if (!point.ok) return null;
    return ok(await h.post({ kind: "insertGap", at: point.point, seconds: 0.5 }, view.revision)) ? "silence" : null;
  }
  if (roll < 0.6 && kept.length > 3) return storedPunchIn(h, view, state, pick(random, kept), random) ? "punch-in" : null;
  if (roll < 0.72) return view.undo !== null && ok(await h.post({ kind: "undo" }, view.revision)) ? "undo" : null;
  if (roll < 0.82) return view.redo !== null && ok(await h.post({ kind: "redo" }, view.revision)) ? "redo" : null;
  const targets = view.history.filter((entry) => entry.state !== "current");
  if (targets.length === 0) return null;
  const result = await h.post({ kind: "jump", targetSeq: pick(random, targets).seq }, view.revision);
  expect(result.status).toBe(200);
  return "jump";
}

/** Every visible move row in the history shows the label stored on its row. */
async function checkHistoryLabels(h: Harness): Promise<number> {
  const stored = new Map(
    h.rows()
      .filter((row) => row.kind === "move")
      .map((row) => [row.seq, (JSON.parse(row.payload) as { inspector?: { label?: string } }).inspector?.label]),
  );
  const view = await h.view();
  let seen = 0;
  for (const entry of view.history) {
    if (!stored.has(entry.seq)) continue;
    seen += 1;
    expect(entry.label, `history row ${entry.seq}`).toBe(stored.get(entry.seq));
  }
  return seen;
}

/** The sums over every seeded run, checked after the runs. */
const totals = { checked: 0, afterJump: 0, afterUndo: 0, afterRedo: 0, generatedMovers: 0, midClip: 0, refused: 0 };

describe("the stored move direction after random edit histories (spec F7, fixed seeds)", () => {
  // Each fixture gets its own seeds, so equal-sized fixtures do not replay one choice stream.
  const cases = FIXTURES.flatMap((fixture, index) =>
    [20261222, 14358, 777].map((seed) => ({ ...fixture, seed: seed + index * 1_009 })),
  );

  it.each(cases)("$name, seed $seed", async ({ words, seed }) => {
    const h = harness(words);
    const random = seeded(seed);
    const counters: Counters = {
      checked: 0,
      earlier: 0,
      later: 0,
      unchanged: 0,
      refused: 0,
      afterJump: 0,
      afterUndo: 0,
      afterRedo: 0,
      generatedMovers: 0,
      midClip: 0,
      failures: [],
    };
    let previous = "start";
    let historySeen = 0;
    for (let step = 0; step < 150; step += 1) {
      // After a jump, undo or redo, move next more often.
      const moveChance = previous === "jump" || previous === "undo" || previous === "redo" ? 0.7 : 0.35;
      if (random() < moveChance) {
        await checkedMove(h, random, previous, counters);
        previous = "move";
      } else {
        previous = (await randomEdit(h, random)) ?? previous;
      }
      if (step % 10 === 9) historySeen += await checkHistoryLabels(h);
    }
    const summary = JSON.stringify({ ...counters, failures: counters.failures.length, historySeen });
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += counters[key];
    expect(counters.failures, summary).toEqual([]);
    expect(counters.checked, summary).toBeGreaterThanOrEqual(25);
    expect(counters.earlier, summary).toBeGreaterThan(0);
    expect(counters.later, summary).toBeGreaterThan(0);
    expect(historySeen, summary).toBeGreaterThan(0);
  }, 240_000);

  // Runs after the seeded runs: the runs reached moves after a jump, an undo and a redo,
  // generated movers, mid-clip destinations and refused moves.
  it("the seeded runs reached every move context", () => {
    const summary = JSON.stringify(totals);
    expect(totals.checked, summary).toBeGreaterThanOrEqual(300);
    for (const key of ["afterJump", "afterUndo", "afterRedo", "generatedMovers", "midClip", "refused"] as const) {
      expect(totals[key], `${key} ${summary}`).toBeGreaterThanOrEqual(5);
    }
  });
});

describe("a refused move writes nothing", () => {
  it("a drop inside the selection and a stale revision leave the rows, the state and the id unused", async () => {
    const h = harness(OVERLAP);
    const view = await h.view();
    const state = h.state();
    const beta = view.projection.find((word) => word.text === "beta")!;
    const gamma = view.projection.find((word) => word.text === "gamma")!;
    const targets = resolveMove(state, view.projection, h.words, [beta.key, gamma.key]);
    if (!Array.isArray(targets)) throw new Error("beta gamma is not movable");
    const rowsBefore = h.rows();
    const storedBefore = h.stored();

    const inside = randomUUID();
    const refused = await h.post({ kind: "move", targets, to: clientDestination(state, gamma, h.words)! }, view.revision, inside);
    const stale = randomUUID();
    const staleResult = await h.post({ kind: "move", targets, to: null }, view.revision + 1, stale);

    expect(refused.status).toBe(422);
    expect(staleResult.status).toBe(409);
    expect(h.rows()).toEqual(rowsBefore);
    expect(h.stored()).toEqual(storedBefore);
    expect(h.knownOpId(inside)).toBe(false);
    expect(h.knownOpId(stale)).toBe(false);
    // The refused id stays usable for a real move.
    const real = await h.post({ kind: "move", targets, to: null }, view.revision, inside);
    expect(real.status).toBe(200);
    expect((real.body as { replayed?: boolean }).replayed).toBeUndefined();
    expect((real.body as SequenceView).history[0]!.label).toBe("Moved “beta gamma” Later");
  });

  it("a move of an unknown item is refused with 422 and writes nothing", async () => {
    const h = harness(OVERLAP);
    const view = await h.view();
    const rowsBefore = h.rows();
    const storedBefore = h.stored();
    for (const op of [
      { kind: "move", targets: [{ itemId: "missing" }], to: null },
      { kind: "move", targets: [{ itemId: view.items[0]!.id, inSeconds: 0, outSeconds: 1 }], to: { itemId: "missing" } },
      { kind: "move", targets: [{ itemId: view.items[0]!.id, inSeconds: 0, outSeconds: 1 }], to: { itemId: view.items[0]!.id, atSeconds: 0.5 } },
    ]) {
      const result = await h.post(op, view.revision);
      expect(result.status, JSON.stringify(op)).toBe(422);
    }
    expect(h.rows()).toEqual(rowsBefore);
    expect(h.stored()).toEqual(storedBefore);
  });
});

describe("the presentation step cannot change the stored state or the revision", () => {
  function moveRequest(view: SequenceView, state: SequenceState, words: SourceWord[], opId: string) {
    const gamma = view.projection.find((word) => word.text === "gamma")!;
    const targets = resolveMove(state, view.projection, words, [gamma.key]) as Target[];
    const to = clientDestination(state, view.projection.find((word) => word.text === "beta")!, words)!;
    return { opId, sequenceId: view.sequenceId!, expectedRevision: view.revision, op: { kind: "move", targets, to } as Operation };
  }

  it("gets the pre-edit state and a projection equal to the view, and its changes to them are not stored", async () => {
    const h = harness(OVERLAP);
    const view = await h.view();
    const state = h.state();
    const opId = randomUUID();
    const request = moveRequest(view, state, h.words, opId);
    const expected = apply(state, request.op as Extract<Operation, { kind: "move" }>, opId);
    if (!expected.ok) throw new Error("the move is refused");
    const db = h.project.open();
    let calls = 0;
    try {
      const outcome = db.applyOperation(request, "move", undefined, undefined, (seen, given, projectState) => {
        calls += 1;
        expect(seen.revision).toBe(view.revision);
        expect(given).toEqual(state);
        expect(projectState(given)).toEqual(seen.projection);
        // Hostile changes: none of them may reach the store.
        given.items.splice(0, given.items.length);
        given.paragraphBreaks.push(99);
        seen.items.reverse();
        seen.projection.length = 0;
        (seen as { revision: number }).revision = 1_000;
        expect(projectState({ ...given, items: [] }).filter((word) => word.state === "kept")).toEqual([]);
        return { label: "Moved “gamma” Earlier", atSeconds: 1.5, direction: "earlier" };
      });
      expect(outcome.status).toBe(200);
    } finally {
      db.close();
    }
    expect(calls).toBe(1);
    const stored = h.stored();
    expect(stored.revision).toBe(view.revision + 1);
    expect(JSON.parse(stored.state)).toEqual(expected.state);
    const last = h.rows().at(-1)!;
    expect(JSON.parse(last.state)).toEqual(expected.state);
    expect(last.revision).toBe(view.revision + 1);
    const after = await h.view();
    expect(after.projection.map((word) => word.text)).toEqual(["alpha", "gamma", "beta", "delta", "epsilon", "zeta", "eta"]);
  });

  it("a presentation that throws rolls back, keeps the id unused and leaves the database usable", async () => {
    const h = harness(OVERLAP);
    const view = await h.view();
    const state = h.state();
    const opId = randomUUID();
    const rowsBefore = h.rows();
    const storedBefore = h.stored();
    const db = h.project.open();
    try {
      expect(() =>
        db.applyOperation(moveRequest(view, state, h.words, opId), "move", undefined, undefined, () => {
          throw new Error("presentation failed");
        }),
      ).toThrow("presentation failed");
      expect(h.rows()).toEqual(rowsBefore);
      expect(h.stored()).toEqual(storedBefore);
      expect(h.knownOpId(opId)).toBe(false);
      // The same handle takes the same request again without a left-open transaction.
      const retry = db.applyOperation(moveRequest(view, state, h.words, opId), "move");
      expect(retry.status).toBe(200);
    } finally {
      db.close();
    }
    expect(h.stored().revision).toBe(view.revision + 1);
  });

  it("a refused operation runs the presentation and still writes nothing", async () => {
    const h = harness(OVERLAP);
    const view = await h.view();
    const state = h.state();
    const gamma = view.projection.find((word) => word.text === "gamma")!;
    const targets = resolveMove(state, view.projection, h.words, [gamma.key]) as Target[];
    const rowsBefore = h.rows();
    const storedBefore = h.stored();
    const db = h.project.open();
    try {
      const outcome = db.applyOperation(
        { opId: randomUUID(), sequenceId: view.sequenceId!, expectedRevision: view.revision, op: { kind: "move", targets, to: clientDestination(state, gamma, h.words)! } },
        "move",
        undefined,
        undefined,
        (_seen, given, projectState) => {
          projectState(given);
          return { label: "Moved “gamma” Later", atSeconds: 1.5, direction: "later" };
        },
      );
      expect(outcome.status).toBe(422);
    } finally {
      db.close();
    }
    expect(h.rows()).toEqual(rowsBefore);
    expect(h.stored()).toEqual(storedBefore);
  });
});
