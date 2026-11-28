import { describe, expect, it } from "vitest";
import { apply, createSequence, sequenceDuration } from "./apply";
import { compiledDuration, compileSequence, frameBoundaries } from "./compile";
import { roundSeconds } from "./time";
import type { Clip, EditOperation, Point, Removed, SequenceItem, SequenceState, Target } from "./types";

const SOURCE_SECONDS = 300;
const OPS_SOURCE_SECONDS = 120;

/** Deterministic generator; the run repeats on every machine. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds a valid state: clips stay inside the source, gaps last 0.01 to 5 s. */
function randomState(rand: () => number, tag: string): SequenceState {
  const count = 1 + Math.floor(rand() * 20);
  const items: SequenceItem[] = [];
  for (let i = 0; i < count; i += 1) {
    if (rand() < 0.3) {
      items.push({ kind: "gap", id: `${tag}:g${i}`, seconds: roundSeconds(0.01 + rand() * 4.99) });
    } else {
      const inSeconds = roundSeconds(rand() * (SOURCE_SECONDS - 0.01));
      const outSeconds = roundSeconds(Math.min(inSeconds + roundSeconds(0.001 + rand() * 5), SOURCE_SECONDS));
      items.push({ kind: "clip", id: `${tag}:c${i}`, inSeconds, outSeconds });
    }
  }
  return { sequenceId: tag, sourceId: "src", sourceDurationSeconds: SOURCE_SECONDS, items, paragraphBreaks: [] };
}

function stateTotal(state: SequenceState): number {
  return state.items.reduce(
    (sum, item) => sum + (item.kind === "clip" ? item.outSeconds - item.inSeconds : item.kind === "gap" ? item.seconds : 0),
    0,
  );
}

describe("compile properties", () => {
  it("keeps the compiled duration within one frame over 1,000 random states", () => {
    const rand = mulberry32(20261128);
    for (let n = 0; n < 1000; n += 1) {
      const current = randomState(rand, `s${n}`);
      const compiled = compileSequence(current);
      expect(Math.abs(compiledDuration(compiled) - stateTotal(current))).toBeLessThan(1 / 30);
    }
  });

  it.each([30, 25])("keeps the frame error below one frame at %i fps over 1,000 random states", (fps) => {
    const rand = mulberry32(20261128 + fps);
    for (let n = 0; n < 1000; n += 1) {
      const current = randomState(rand, `s${n}`);
      const compiled = compileSequence(current);
      const duration = compiledDuration(compiled);
      const bounds = frameBoundaries(compiled, fps);
      const totalFrames = bounds.reduce((sum, bound) => sum + (bound.endFrame - bound.startFrame), 0);
      expect(Math.abs(totalFrames - duration * fps)).toBeLessThan(1);
    }
  });

  it("matches the sequence duration within one frame over 1,000 seeded operation lists", () => {
    const rand = mulberry32(4451);
    let accepted = 0;
    for (let run = 0; run < 1000; run += 1) {
      let current = createSequence(`o${run}`, "src", OPS_SOURCE_SECONDS);
      const steps = 5 + Math.floor(rand() * 11);
      for (let n = 0; n < steps; n += 1) {
        const op = randomEdit(current, rand);
        if (op === undefined) {
          continue;
        }
        const result = apply(current, op, `o${run}:op${n}`);
        if (!result.ok) {
          continue;
        }
        current = result.state;
        accepted += 1;
      }
      const compiled = compileSequence(current);
      const duration = compiledDuration(compiled);
      expect(Math.abs(duration - sequenceDuration(current))).toBeLessThan(1 / 30);
      const bounds = frameBoundaries(compiled, 30);
      const totalFrames = bounds.reduce((sum, bound) => sum + (bound.endFrame - bound.startFrame), 0);
      expect(Math.abs(totalFrames - duration * 30)).toBeLessThan(1);
    }
    expect(accepted).toBeGreaterThan(5000);
  });
});

/** One random cut, restore, move or gap insert. Refused picks return undefined. */
function randomEdit(state: SequenceState, rand: () => number): EditOperation | undefined {
  const items = state.items;
  const clips = items.filter((item): item is Clip => item.kind === "clip");
  const removeds = items.filter((item): item is Removed => item.kind === "removed");
  const roll = rand();
  if (roll < 0.35 && clips.length > 0) {
    const clip = clips[Math.floor(rand() * clips.length)]!;
    if (clip.outSeconds - clip.inSeconds < 0.05) {
      return undefined;
    }
    const from = roundSeconds(clip.inSeconds + rand() * (clip.outSeconds - 0.02 - clip.inSeconds));
    const to = roundSeconds(from + 0.01 + rand() * (clip.outSeconds - from - 0.01));
    return { kind: "cut", targets: [{ itemId: clip.id, inSeconds: from, outSeconds: to }] };
  }
  if (roll < 0.5 && removeds.length > 0) {
    const gone = removeds[Math.floor(rand() * removeds.length)]!;
    if (rand() < 0.5 || gone.outSeconds - gone.inSeconds < 0.05) {
      return { kind: "restore", targets: [{ itemId: gone.id }] };
    }
    const from = roundSeconds(gone.inSeconds + rand() * (gone.outSeconds - 0.02 - gone.inSeconds));
    const to = roundSeconds(from + 0.01 + rand() * (gone.outSeconds - from - 0.01));
    return { kind: "restore", targets: [{ itemId: gone.id, inSeconds: from, outSeconds: to }] };
  }
  if (roll < 0.7 && items.length > 0) {
    const start = Math.floor(rand() * items.length);
    const count = 1 + Math.floor(rand() * Math.min(3, items.length - start));
    const selected = items.slice(start, start + count);
    const ids = new Set(selected.map((item) => item.id));
    const targets: Target[] = selected.map((item) =>
      item.kind === "gap"
        ? { itemId: item.id }
        : { itemId: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds },
    );
    const rest = items.filter((item) => !ids.has(item.id));
    const to: Point = rest.length > 0 && rand() < 0.7 ? { itemId: rest[Math.floor(rand() * rest.length)]!.id } : null;
    return { kind: "move", targets, to };
  }
  if (roll < 0.75 && items.length > 0) {
    const at: Point = rand() < 0.7 ? { itemId: items[Math.floor(rand() * items.length)]!.id } : null;
    return { kind: "insertGap", at, seconds: roundSeconds(0.5 + rand() * 4.5) };
  }
  if (roll < 0.75) {
    return { kind: "insertGap", at: null, seconds: roundSeconds(0.5 + rand() * 4.5) };
  }
  return undefined;
}
