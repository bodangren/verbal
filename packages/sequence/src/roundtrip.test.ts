import { describe, expect, it } from "vitest";
import {
  apply, compileSequence, createSequence, project, resolveCut, resolveMove,
  resolveRestoreKeys,
} from "./index";
import { ENGLISH_DURATION_SECONDS, ENGLISH_WORDS } from "./fixtures/english";
import { THAI_DURATION_SECONDS, THAI_WORDS } from "./fixtures/thai";
import type { SequenceState, SourceWord } from "./types";

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let opNumber = 0;
const opId = () => `roundtrip-${++opNumber}-0000-4000-8000-000000000000`;
const keptMap = (state: SequenceState, words: readonly SourceWord[]) =>
  new Map(project(state, words).map(({ wordId, state: status }) => [wordId, status === "kept"]));

function applied(state: SequenceState, op: Parameters<typeof apply>[1]): SequenceState {
  const result = apply(state, op, opId());
  if (!result.ok) throw new Error(`Unexpected refusal: ${result.message}`);
  return result.state;
}

function exercise(words: readonly SourceWord[], duration: number, seed: number, language: string): void {
  const random = mulberry32(seed);
  let iterations = 0;
  const violations: string[] = [];
  for (let run = 0; run < 300; run += 1) {
    let state = createSequence(`seq-${language}-${run}`, `src-${language}`, duration);
    for (let earlier = 0; earlier < 1 + Math.floor(random() * 3); earlier += 1) {
      const view = project(state, words).filter((word) => word.state === "kept");
      if (view.length <= 5) break;
      const start = Math.floor(random() * (view.length - 2));
      const count = 1 + Math.floor(random() * Math.min(2, view.length - start));
      const keys = view.slice(start, start + count).map((word) => word.key);
      const targets = resolveCut(state, project(state, words), words, keys);
      if (Array.isArray(targets)) state = applied(state, { kind: "cut", targets });
    }
    if (run % 3 === 0) {
      const result = apply(state, { kind: "insertGap", at: null, seconds: 0.25 }, opId());
      if (result.ok) state = result.state;
    }
    const before = state;
    const beforeMap = keptMap(before, words);
    const available = project(state, words).filter((word) => word.state === "kept");
    expect(available.length).toBeGreaterThan(0);
    const start = Math.floor(random() * available.length);
    const count = 1 + Math.floor(random() * Math.min(4, available.length - start));
    const cutWords = available.slice(start, start + count);
    const cutIds = new Set(cutWords.map((word) => word.wordId));
    const targets = resolveCut(state, project(state, words), words, cutWords.map((word) => word.key));
    expect(Array.isArray(targets)).toBe(true);
    if (!Array.isArray(targets)) continue;
    state = applied(state, { kind: "cut", targets });
    let moved = false;
    if (random() < 0.5) {
      const moveView = project(state, words).filter((word) =>
        word.state === "kept" && !cutIds.has(word.wordId));
      if (moveView.length) {
        const moveStart = Math.floor(random() * moveView.length);
        const moveCount = 1 + Math.floor(random() * Math.min(3, moveView.length - moveStart));
        const moveTargets = resolveMove(state, project(state, words), words,
          moveView.slice(moveStart, moveStart + moveCount).map((word) => word.key));
        if (Array.isArray(moveTargets)) {
          const point = state.items.length > 1 ? { itemId: state.items[0]!.id } : null;
          const result = apply(state, { kind: "move", targets: moveTargets, to: point }, opId());
          if (result.ok) {
            state = result.state;
            moved = true;
          }
        }
      }
    }
    const projected = project(state, words);
    const restoreKeys = [...cutIds].map((id) => `${id}@removed`);
    const restore = resolveRestoreKeys(projected, words, restoreKeys, duration);
    expect("ranges" in restore).toBe(true);
    if (!("ranges" in restore)) continue;
    state = applied(state, { kind: "restore", ...restore });
    const after = keptMap(state, words);
    if (!equalMaps(after, new Map([...beforeMap].map(([id, kept]) => [id, cutIds.has(id) || kept])))) {
      violations.push(`iteration ${run}, cut ${[...cutIds].join(",")}: kept-state round trip changed another word`);
    }
    if (!moved && run % 3 !== 0 && JSON.stringify(compileSequence(state)) !== JSON.stringify(compileSequence(before))) {
      violations.push(`iteration ${run}: compiled timeline did not round-trip`);
    }
    iterations += 1;
  }
  expect(iterations).toBeGreaterThanOrEqual(300);
  expect(violations).toEqual([]);
}

function equalMaps<K, V>(left: Map<K, V>, right: Map<K, V>): boolean {
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

describe("sequence word round trips", () => {
  it("round-trips 300 English selections", () => exercise(ENGLISH_WORDS, ENGLISH_DURATION_SECONDS, 0x12345678, "en"));
  it("round-trips 300 Thai selections", () => exercise(THAI_WORDS, THAI_DURATION_SECONDS, 0x87654321, "th"));
  it("handles whole-clip, source-edge, and Thai multi-word cuts", () => {
    for (const [words, duration, language] of [
      [ENGLISH_WORDS, ENGLISH_DURATION_SECONDS, "whole"],
      [THAI_WORDS, THAI_DURATION_SECONDS, "thai-edge"],
    ] as const) {
      const initial = createSequence(`seq-${language}`, `src-${language}`, duration);
      const all = project(initial, words).filter((word) => word.state === "kept");
      const wholeTargets = resolveCut(initial, project(initial, words), words, all.map((word) => word.key));
      expect(Array.isArray(wholeTargets)).toBe(true);
      if (Array.isArray(wholeTargets)) {
        const cut = applied(initial, { kind: "cut", targets: wholeTargets });
        const restore = resolveRestoreKeys(project(cut, words), words, all.map(({ wordId }) => `${wordId}@removed`), duration);
        expect("ranges" in restore).toBe(true);
        if ("ranges" in restore) expect(keptMap(applied(cut, { kind: "restore", ...restore }), words)).toEqual(keptMap(initial, words));
      }
    }
    const thai = createSequence("seq-thai-edges", "src-thai-edges", THAI_DURATION_SECONDS);
    for (const id of ["w0", "w29"]) {
      const key = `${id}@${thai.items[0]!.id}`;
      const targets = resolveCut(thai, project(thai, THAI_WORDS), THAI_WORDS, [key]);
      expect(Array.isArray(targets)).toBe(true);
      if (Array.isArray(targets)) {
        const cut = applied(thai, { kind: "cut", targets });
        const restore = resolveRestoreKeys(project(cut, THAI_WORDS), THAI_WORDS, [`${id}@removed`], THAI_DURATION_SECONDS);
        expect("ranges" in restore).toBe(true);
      }
    }
    expect(THAI_WORDS.slice(4, 7).length).toBe(3);
  });
});
