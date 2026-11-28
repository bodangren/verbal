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
/** The kept word ids: a word is kept when any occurrence is kept. */
const keptSet = (state: SequenceState, words: readonly SourceWord[]) => {
  const kept = new Set<string>();
  for (const entry of project(state, words)) {
    if (entry.state === "kept") kept.add(entry.wordId);
  }
  return kept;
};

function applied(state: SequenceState, op: Parameters<typeof apply>[1]): SequenceState {
  const result = apply(state, op, opId());
  if (!result.ok) throw new Error(`Unexpected refusal: ${result.message}`);
  return result.state;
}

function equalSets(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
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
    const beforeKept = keptSet(before, words);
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
    const restoreKeys = projected
      .filter((entry) => entry.state === "removed" && cutIds.has(entry.wordId))
      .map((entry) => entry.key);
    expect(restoreKeys.length).toBeGreaterThan(0);
    const restore = resolveRestoreKeys(state, projected, words, restoreKeys);
    expect("targets" in restore).toBe(true);
    if (!("targets" in restore)) continue;
    state = applied(state, { kind: "restore", targets: restore.targets });
    const after = keptSet(state, words);
    const expected = new Set(beforeKept);
    for (const id of cutIds) expected.add(id);
    if (!equalSets(after, expected)) {
      violations.push(`iteration ${run}, cut ${[...cutIds].join(",")}: kept-state round trip changed another word`);
    }
    if (!moved && JSON.stringify(compileSequence(state)) !== JSON.stringify(compileSequence(before))) {
      violations.push(`iteration ${run}: compiled timeline did not round-trip`);
    }
    iterations += 1;
  }
  expect(iterations).toBeGreaterThanOrEqual(300);
  expect(violations).toEqual([]);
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
        const removedKeys = project(cut, words)
          .filter((entry) => entry.state === "removed")
          .map((entry) => entry.key);
        expect(removedKeys).toHaveLength(all.length);
        const restore = resolveRestoreKeys(cut, project(cut, words), words, removedKeys);
        expect("targets" in restore).toBe(true);
        if ("targets" in restore) expect(keptSet(applied(cut, { kind: "restore", targets: restore.targets }), words)).toEqual(keptSet(initial, words));
      }
    }
    const thai = createSequence("seq-thai-edges", "src-thai-edges", THAI_DURATION_SECONDS);
    for (const id of ["w0", "w29"]) {
      const key = `${id}@${thai.items[0]!.id}`;
      const targets = resolveCut(thai, project(thai, THAI_WORDS), THAI_WORDS, [key]);
      expect(Array.isArray(targets)).toBe(true);
      if (Array.isArray(targets)) {
        const cut = applied(thai, { kind: "cut", targets });
        const removedKey = project(cut, THAI_WORDS).find((entry) => entry.wordId === id && entry.state === "removed")!.key;
        const restore = resolveRestoreKeys(cut, project(cut, THAI_WORDS), THAI_WORDS, [removedKey]);
        expect("targets" in restore).toBe(true);
      }
    }
    expect(THAI_WORDS.slice(4, 7).length).toBe(3);
  });

  it("restores the [2,3],[0,2] order through a cut and a restore (S2-17)", () => {
    const before: SequenceState = {
      sequenceId: "s17",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 2, outSeconds: 3 },
        { kind: "clip", id: "b", inSeconds: 0, outSeconds: 2 },
      ],
      paragraphBreaks: [],
    };
    const timeline = compileSequence(before);
    const cut = applied(before, { kind: "cut", targets: [{ itemId: "a", inSeconds: 2, outSeconds: 3 }] });
    const restored = applied(cut, { kind: "restore", targets: [{ itemId: cut.items[0]!.id }] });
    expect(restored).toEqual(before);
    expect(compileSequence(restored)).toEqual(timeline);
  });

  it("restores one occurrence of a repeated range and keeps the other (S2-18)", () => {
    const words: SourceWord[] = [
      { id: "x", text: "one", start: 2.1, end: 2.3 },
      { id: "y", text: "two", start: 3.1, end: 3.3 },
    ];
    const before: SequenceState = {
      sequenceId: "s18",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "clip", id: "a", inSeconds: 2, outSeconds: 4 },
        { kind: "clip", id: "b", inSeconds: 2, outSeconds: 4 },
      ],
      paragraphBreaks: [],
    };
    const timeline = compileSequence(before);
    const targets = resolveCut(before, project(before, words), words, ["x@a"]);
    expect(Array.isArray(targets)).toBe(true);
    if (!Array.isArray(targets)) return;
    const cut = applied(before, { kind: "cut", targets });
    expect(project(cut, words).find((entry) => entry.key === "x@b")?.state).toBe("kept");
    const removedKey = project(cut, words).find((entry) => entry.wordId === "x" && entry.state === "removed")!.key;
    const restore = resolveRestoreKeys(cut, project(cut, words), words, [removedKey]);
    expect("targets" in restore).toBe(true);
    if (!("targets" in restore)) return;
    const restored = applied(cut, { kind: "restore", targets: restore.targets });
    expect(restored).toEqual(before);
    expect(compileSequence(restored)).toEqual(timeline);
  });
});
