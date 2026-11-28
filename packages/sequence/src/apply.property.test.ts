import { describe, expect, it } from "vitest";
import { apply, createSequence, sequenceDuration } from "./apply";
import { EPSILON, roundSeconds } from "./time";
import type { Clip, EditOperation, Point, SequenceItem, SequenceState, Target } from "./types";

const SOURCE = 120;

/** Seeded pseudo-random generator (mulberry32). The same seed gives the same values. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Freezes a value and everything in it, so any write throws. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

const isClip = (item: SequenceItem): item is Clip => item.kind === "clip";
const pick = <T>(random: () => number, values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
const between = (random: () => number, low: number, high: number) => roundSeconds(low + (high - low) * random());

/** A point at a random item, or at the end. Clips may take a time inside them. */
function randomPoint(items: SequenceItem[], random: () => number, excluded: ReadonlySet<string>): Point {
  const candidates = items.filter(item => !excluded.has(item.id));
  const roll = random();
  if (roll < 0.25 || candidates.length === 0) return null;
  const item = pick(random, candidates);
  if (roll < 0.8 || item.kind === "gap") return { itemId: item.id };
  return { itemId: item.id, atSeconds: between(random, item.inSeconds + 0.01, item.outSeconds - 0.01) };
}

/** One random edit. Most picks refuse; the caller skips the refusals. */
function randomOperation(state: SequenceState, random: () => number): EditOperation {
  const items = state.items;
  const clips = items.filter(isClip);
  const roll = random();
  if (roll < 0.2 && clips.length > 0) {
    const clip = pick(random, clips);
    const from = between(random, clip.inSeconds, clip.outSeconds - 0.02);
    const to = between(random, from + 0.01, clip.outSeconds);
    return { kind: "cut", targets: [{ itemId: clip.id, inSeconds: from, outSeconds: to }] };
  }
  if (roll < 0.3 && items.length > 0) {
    const item = pick(random, items);
    const target: Target = item.kind === "gap" ? { itemId: item.id } : { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds };
    return { kind: "cut", targets: [target] };
  }
  if (roll < 0.5 && items.length > 0) {
    const start = Math.floor(random() * items.length);
    const count = 1 + Math.floor(random() * Math.min(3, items.length - start));
    const selected = items.slice(start, start + count);
    const targets: Target[] = selected.map(item =>
      item.kind === "gap" ? { itemId: item.id } : { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds },
    );
    const first = selected[0];
    const last = selected[selected.length - 1];
    if (first?.kind === "clip" && random() < 0.3) {
      targets[0] = { itemId: first.id, inSeconds: between(random, first.inSeconds + 0.01, first.outSeconds - 0.01), outSeconds: first.outSeconds };
    }
    if (last?.kind === "clip" && random() < 0.3) {
      targets[targets.length - 1] = { itemId: last.id, inSeconds: last.inSeconds, outSeconds: between(random, last.inSeconds + 0.01, last.outSeconds - 0.01) };
    }
    return { kind: "move", targets, to: randomPoint(items, random, new Set(selected.map(item => item.id))) };
  }
  if (roll < 0.6) {
    return { kind: "insertGap", at: randomPoint(items, random, new Set()), seconds: between(random, 0.5, 5) };
  }
  if (roll < 0.7) {
    return { kind: "setParagraphBreak", atSeconds: between(random, 0, SOURCE), on: random() < 0.6 };
  }
  const from = between(random, 0, SOURCE);
  return { kind: "restore", ranges: [{ inSeconds: from, outSeconds: between(random, from + 0.01, SOURCE) }] };
}

/** Fails when a state breaks the clip, duration, id or paragraph rules. */
function expectValid(state: SequenceState): void {
  const ids = new Set<string>();
  let total = 0;
  for (const item of state.items) {
    expect(ids.has(item.id)).toBe(false);
    ids.add(item.id);
    if (item.kind === "clip") {
      expect(item.outSeconds).toBeGreaterThan(item.inSeconds);
      expect(item.inSeconds).toBeGreaterThanOrEqual(0);
      expect(item.outSeconds).toBeLessThanOrEqual(SOURCE);
      total += item.outSeconds - item.inSeconds;
    } else {
      expect(item.seconds).toBeGreaterThan(0);
      total += item.seconds;
    }
  }
  expect(Math.abs(sequenceDuration(state) - total)).toBeLessThan(1 / 30);
  const breaks = state.paragraphBreaks;
  expect(breaks).toEqual([...new Set(breaks)].sort((a, b) => a - b));
  for (const time of breaks) expect(time >= 0 && time <= SOURCE).toBe(true);
}

/** The source time that the clips hold, as sorted merged ranges. */
function coverage(state: SequenceState): Array<[number, number]> {
  const ranges = state.items
    .filter(isClip)
    .map(item => [item.inSeconds, item.outSeconds] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [from, to] of ranges) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1] + EPSILON) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/**
 * True when a gap next to a remaining piece, or another clip that touches the cut, may
 * change where restore puts the part. Then only the coverage must match.
 */
function restoreRisk(cutState: SequenceState, clip: Clip, from: number, to: number): boolean {
  const items = cutState.items;
  const pieces = items.flatMap((item, index) =>
    isClip(item) && item.inSeconds >= clip.inSeconds - EPSILON && item.outSeconds <= clip.outSeconds + EPSILON ? [index] : [],
  );
  if (pieces.some(index => items[index - 1]?.kind === "gap" || items[index + 1]?.kind === "gap")) return true;
  return items.some(
    (item, index) => isClip(item) && !pieces.includes(index) && (close(item.outSeconds, from) || close(item.inSeconds, to)),
  );
}

const close = (a: number, b: number) => Math.abs(a - b) <= EPSILON;

describe("sequence operation properties", () => {
  it("keeps clip bounds, unique ids and the duration over 1,000 seeded lists", () => {
    let accepted = 0;
    for (let run = 0; run < 1000; run++) {
      const random = mulberry32(run + 1);
      let state = createSequence(`s${run}`, "src", SOURCE);
      const length = 1 + Math.floor(random() * 15);
      for (let n = 0; n < length; n++) {
        const result = apply(deepFreeze(state), randomOperation(state, random), `p${run}-${n}`);
        if (!result.ok) continue;
        state = result.state;
        accepted += 1;
        expectValid(state);
      }
    }
    expect(accepted).toBeGreaterThan(3000);
  });

  it("restores a cut range over 1,000 seeded states, with or without a move between", () => {
    let checked = 0;
    let exact = 0;
    for (let run = 0; run < 1000; run++) {
      const random = mulberry32(10_000 + run);
      let state = createSequence(`r${run}`, "src", SOURCE);
      const steps = Math.floor(random() * 9);
      for (let n = 0; n < steps; n++) {
        const result = apply(deepFreeze(state), randomOperation(state, random), `b${run}-${n}`);
        if (result.ok) state = result.state;
      }
      const clips = state.items.filter(isClip);
      if (clips.length === 0) continue;
      const clip = pick(random, clips);
      if (clip.outSeconds - clip.inSeconds < 0.05) continue;
      const from = between(random, clip.inSeconds, clip.outSeconds - 0.02);
      const to = between(random, from + 0.01, clip.outSeconds);
      if (from <= clip.inSeconds + EPSILON && to >= clip.outSeconds - EPSILON) continue;

      const cut = apply(deepFreeze(state), cutOf(clip.id, from, to), "cut");
      if (!cut.ok) throw new Error(cut.message);
      let working = cut.state;
      const moved = random() < 0.5;
      if (moved) {
        const item = pick(random, working.items);
        const target: Target = item.kind === "gap" ? { itemId: item.id } : { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds };
        const others = working.items.filter(other => other.id !== item.id);
        const to: Point = others.length > 0 && random() < 0.7 ? { itemId: pick(random, others).id } : null;
        const move = apply(deepFreeze(working), { kind: "move", targets: [target], to }, "mv");
        if (!move.ok) throw new Error(move.message);
        working = move.state;
      }

      const restored = apply(deepFreeze(working), { kind: "restore", ranges: [{ inSeconds: from, outSeconds: to }] }, "rs");
      if (!restored.ok) throw new Error(restored.message);
      expectValid(restored.state);
      expect(coverage(restored.state)).toEqual(coverage(state));
      if (!moved && !restoreRisk(cut.state, clip, from, to)) {
        expect(restored.state.items).toEqual(state.items);
        exact += 1;
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(800);
    expect(exact).toBeGreaterThan(200);
  });
});

/** A cut of one clip range, as one operation. */
function cutOf(itemId: string, inSeconds: number, outSeconds: number): EditOperation {
  return { kind: "cut", targets: [{ itemId, inSeconds, outSeconds }] };
}
