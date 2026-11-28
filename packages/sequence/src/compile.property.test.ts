import { describe, expect, it } from "vitest";
import { compiledDuration, compileSequence, frameBoundaries } from "./compile";
import { roundSeconds } from "./time";
import type { SequenceItem, SequenceState } from "./types";

const SOURCE_SECONDS = 300;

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
    (sum, item) => sum + (item.kind === "clip" ? item.outSeconds - item.inSeconds : item.seconds),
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
});
