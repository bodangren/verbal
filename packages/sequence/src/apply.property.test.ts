import { describe, expect, it } from "vitest";
import { apply, createSequence, sequenceDuration } from "./apply";
import { EPSILON, roundSeconds } from "./time";
import type { Clip, EditOperation, Point, Removed, SequenceItem, SequenceState, Target } from "./types";

const SOURCE = 120;
const MICROSECONDS = 1_000_000;
const toMicro = (seconds: number): number => Math.round(seconds * MICROSECONDS);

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
    for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

const isClip = (item: SequenceItem): item is Clip => item.kind === "clip";
const isRemoved = (item: SequenceItem): item is Removed => item.kind === "removed";
const isRanged = (item: SequenceItem): item is Clip | Removed => item.kind === "clip" || item.kind === "removed";
const pick = <T>(random: () => number, values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
const between = (random: () => number, low: number, high: number) => roundSeconds(low + (high - low) * random());

/** A point at a random item, or at the end. Only clips take a time inside them. */
function randomPoint(items: SequenceItem[], random: () => number, excluded: ReadonlySet<string>): Point {
  const candidates = items.filter(item => !excluded.has(item.id));
  const roll = random();
  if (roll < 0.25 || candidates.length === 0) return null;
  const item = pick(random, candidates);
  if (item.kind !== "clip" || roll >= 0.8 || item.outSeconds - item.inSeconds < 0.03) return { itemId: item.id };
  return { itemId: item.id, atSeconds: between(random, item.inSeconds + 0.01, item.outSeconds - 0.01) };
}

/** One random edit. Most picks refuse; the caller skips the refusals. */
function randomOperation(state: SequenceState, random: () => number): EditOperation | undefined {
  const items = state.items;
  const clips = items.filter(isClip);
  const removeds = items.filter(isRemoved);
  const roll = random();
  if (roll < 0.2 && clips.length > 0) {
    const clip = pick(random, clips);
    if (clip.outSeconds - clip.inSeconds < 0.03) return undefined;
    if (random() < 0.2) {
      return { kind: "cut", targets: [{ itemId: clip.id, inSeconds: clip.inSeconds, outSeconds: clip.outSeconds }] };
    }
    const from = between(random, clip.inSeconds + 0.005, clip.outSeconds - 0.015);
    const to = between(random, from + 0.01, clip.outSeconds - 0.005);
    if (!(from < to)) return undefined;
    return { kind: "cut", targets: [{ itemId: clip.id, inSeconds: from, outSeconds: to }] };
  }
  if (roll < 0.3 && items.length > 0) {
    const item = pick(random, items);
    if (item.kind === "removed") return undefined;
    const target: Target = item.kind === "gap" ? { itemId: item.id } : { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds };
    return { kind: "cut", targets: [target] };
  }
  if (roll < 0.42 && removeds.length > 0) {
    const gone = pick(random, removeds);
    if (random() < 0.5 || gone.outSeconds - gone.inSeconds < 0.03) return { kind: "restore", targets: [{ itemId: gone.id }] };
    const from = between(random, gone.inSeconds + 0.005, gone.outSeconds - 0.015);
    const to = between(random, from + 0.01, gone.outSeconds - 0.005);
    if (!(from < to)) return { kind: "restore", targets: [{ itemId: gone.id }] };
    return { kind: "restore", targets: [{ itemId: gone.id, inSeconds: from, outSeconds: to }] };
  }
  if (roll < 0.6 && items.length > 0) {
    const start = Math.floor(random() * items.length);
    const count = 1 + Math.floor(random() * Math.min(3, items.length - start));
    const selected = items.slice(start, start + count);
    const targets: Target[] = selected.map(item => {
      if (item.kind === "gap") return { itemId: item.id };
      if (item.kind === "removed") {
        if (random() < 0.5 || item.outSeconds - item.inSeconds < 0.03) return { itemId: item.id };
        const from = between(random, item.inSeconds + 0.005, item.outSeconds - 0.015);
        const to = between(random, from + 0.01, item.outSeconds - 0.005);
        if (!(from < to)) return { itemId: item.id };
        return { itemId: item.id, inSeconds: from, outSeconds: to };
      }
      return { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds };
    });
    const first = selected[0];
    const last = selected[selected.length - 1];
    if (first?.kind === "clip" && random() < 0.3 && first.outSeconds - first.inSeconds > 0.03) {
      targets[0] = { itemId: first.id, inSeconds: between(random, first.inSeconds + 0.01, first.outSeconds - 0.01), outSeconds: first.outSeconds };
    }
    if (last?.kind === "clip" && last !== first && random() < 0.3 && last.outSeconds - last.inSeconds > 0.03) {
      targets[targets.length - 1] = { itemId: last.id, inSeconds: last.inSeconds, outSeconds: between(random, last.inSeconds + 0.01, last.outSeconds - 0.01) };
    }
    return { kind: "move", targets, to: randomPoint(items, random, new Set(selected.map(item => item.id))) };
  }
  if (roll < 0.7) {
    return { kind: "insertGap", at: randomPoint(items, random, new Set()), seconds: between(random, 0.5, 5) };
  }
  if (roll < 0.8) {
    return { kind: "setParagraphBreak", atSeconds: between(random, 0, SOURCE), on: random() < 0.6 };
  }
  return undefined;
}

/** Fails when a state breaks the clip, duration, id or paragraph rules. */
function expectValid(state: SequenceState): void {
  const ids = new Set<string>();
  let total = 0;
  for (const item of state.items) {
    expect(ids.has(item.id)).toBe(false);
    ids.add(item.id);
    if (item.kind === "clip" || item.kind === "removed") {
      expect(item.outSeconds).toBeGreaterThan(item.inSeconds);
      expect(item.inSeconds).toBeGreaterThanOrEqual(0);
      expect(item.outSeconds).toBeLessThanOrEqual(SOURCE);
      if (item.kind === "clip") total += item.outSeconds - item.inSeconds;
    } else if (item.kind === "gap") {
      expect(item.seconds).toBeGreaterThan(0);
      total += item.seconds;
    }
  }
  expect(Math.abs(sequenceDuration(state) - total)).toBeLessThan(1 / 30);
  const breaks = state.paragraphBreaks;
  expect(breaks).toEqual([...new Set(breaks)].sort((a, b) => a - b));
  for (const time of breaks) expect(time >= 0 && time <= SOURCE).toBe(true);
}

/** Fails unless clips and removed ranges chain exactly once over the source (spec D4a). */
function expectCoverage(state: SequenceState): void {
  const spans = state.items.flatMap((item) =>
    isRanged(item) ? [[toMicro(item.inSeconds), toMicro(item.outSeconds)] as [number, number]] : [],
  );
  spans.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [from, to] of spans) {
    expect(from).toBe(cursor);
    expect(to).toBeGreaterThan(from);
    cursor = to;
  }
  expect(cursor).toBe(SOURCE * MICROSECONDS);
}

const close = (a: number, b: number) => Math.abs(a - b) <= EPSILON;

describe("sequence operation properties", () => {
  it("keeps clip bounds, unique ids, the coverage and the duration over 1,000 seeded lists", () => {
    let accepted = 0;
    for (let run = 0; run < 1000; run++) {
      const random = mulberry32(run + 1);
      let state = createSequence(`s${run}`, "src", SOURCE);
      const length = 1 + Math.floor(random() * 15);
      for (let n = 0; n < length; n++) {
        const op = randomOperation(state, random);
        if (op === undefined) continue;
        const result = apply(deepFreeze(state), op, `p${run}-${n}`);
        if (!result.ok) continue;
        state = result.state;
        accepted += 1;
        expectValid(state);
        expectCoverage(state);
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
      const steps = Math.floor(random() * 6);
      for (let n = 0; n < steps; n++) {
        const op = randomOperation(state, random);
        if (op === undefined) continue;
        const result = apply(deepFreeze(state), op, `b${run}-${n}`);
        if (result.ok) state = result.state;
      }
      const clips = state.items.filter(isClip);
      if (clips.length === 0) continue;
      const clip = pick(random, clips);
      if (clip.outSeconds - clip.inSeconds < 0.05) continue;
      const from = between(random, clip.inSeconds + 0.005, clip.outSeconds - 0.02);
      const to = between(random, from + 0.015, clip.outSeconds - 0.005);
      if (!(from < to)) continue;

      const cut = apply(deepFreeze(state), cutOf(clip.id, from, to), "cut");
      if (!cut.ok) throw new Error(cut.message);
      const removedId = cut.state.items.find(
        (item) => item.kind === "removed" && close(item.inSeconds, from) && close(item.outSeconds, to),
      )?.id;
      if (removedId === undefined) throw new Error("the cut left no removed range");
      let working = cut.state;
      const moved = random() < 0.5;
      if (moved) {
        const item = pick(random, working.items);
        const target: Target = item.kind === "clip"
          ? { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds }
          : { itemId: item.id };
        const others = working.items.filter(other => other.id !== item.id);
        const to: Point = others.length > 0 && random() < 0.7 ? { itemId: pick(random, others).id } : null;
        const move = apply(deepFreeze(working), { kind: "move", targets: [target], to }, "mv");
        if (!move.ok) throw new Error(move.message);
        working = move.state;
      }

      const restored = apply(deepFreeze(working), { kind: "restore", targets: [{ itemId: removedId }] }, "rs");
      if (!restored.ok) throw new Error(restored.message);
      expectValid(restored.state);
      expectCoverage(restored.state);
      const abuts = state.items.some(
        (item) =>
          item.kind === "clip" &&
          item.id !== clip.id &&
          (close(item.outSeconds, clip.inSeconds) || close(item.inSeconds, clip.outSeconds)),
      );
      if (!moved && !abuts) {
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
