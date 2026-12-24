import { describe, expect, it } from "vitest";
import { StoryboardError } from "@verbal/storyboard";
import {
  compileSequence,
  compiledDuration,
  createSequence,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { frameRoundItems, frameRoundTimeline } from "./export-job";
import { computeSceneSlices } from "./talk-ranges";

const WORDS: SourceWord[] = [
  { id: "w0", text: "one", start: 0.1, end: 0.9 },
  { id: "w1", text: "two", start: 1.1, end: 1.9 },
  { id: "w2", text: "three", start: 2.1, end: 2.9 },
];

/** A state with the given items and a source long enough for them. */
function stateWith(items: SequenceItem[], sourceDurationSeconds = 3): SequenceState {
  return {
    sequenceId: "seq_test",
    sourceId: "src_test",
    sourceDurationSeconds,
    items,
    paragraphBreaks: [],
  };
}

function initial(durationSeconds = 3): SequenceState {
  return createSequence("seq_test", "src_test", durationSeconds);
}

const ONE_CLIP: SequenceItem[] = [{ kind: "clip", id: "c0", inSeconds: 0, outSeconds: 3 }];

function scenes(
  state: SequenceState,
  anchors: { id: string; startWordId: string; endWordId?: string }[],
  words: readonly SourceWord[] = WORDS,
  fps?: number,
) {
  return computeSceneSlices({ state, words, scenes: anchors, fps });
}

/** Merges touching video fragments back into the ranges they came from. */
function mergedVideos(items: readonly { kind: string; startSeconds?: number; endSeconds?: number }[]) {
  const ranges: { startSeconds: number; endSeconds: number }[] = [];
  for (const item of items) {
    if (item.kind !== "video" || item.startSeconds === undefined || item.endSeconds === undefined) {
      continue;
    }
    const last = ranges[ranges.length - 1];
    if (last !== undefined && Math.abs(last.endSeconds - item.startSeconds) < 1e-9) {
      last.endSeconds = item.endSeconds;
      continue;
    }
    ranges.push({ startSeconds: item.startSeconds, endSeconds: item.endSeconds });
  }
  return ranges;
}

function expectRangesClose(
  actual: readonly { startSeconds: number; endSeconds: number }[],
  expected: readonly { startSeconds: number; endSeconds: number }[],
): void {
  expect(actual.length).toBe(expected.length);
  actual.forEach((range, index) => {
    expect(range.startSeconds).toBeCloseTo(expected[index]?.startSeconds ?? NaN, 9);
    expect(range.endSeconds).toBeCloseTo(expected[index]?.endSeconds ?? NaN, 9);
  });
}

function totalSeconds(items: readonly { kind: string; startSeconds?: number; endSeconds?: number; durationSeconds?: number }[]): number {
  return items.reduce(
    (sum, item) => sum + (item.kind === "video" ? (item.endSeconds ?? 0) - (item.startSeconds ?? 0) : (item.durationSeconds ?? 0)),
    0,
  );
}

describe("computeSceneSlices", () => {
  it("returns the whole compiled timeline in one scene", () => {
    const state = initial(3);

    expect(scenes(state, [{ id: "a", startWordId: "w0", endWordId: "w2" }])).toEqual([
      { id: "a", startUs: 0, items: [{ kind: "video", startSeconds: 0, endSeconds: 3 }] },
    ]);
  });

  it("splits a clip divided by a paragraph break without duplicating it", () => {
    const state = { ...stateWith(ONE_CLIP), paragraphBreaks: [1] };

    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w2" },
    ]);

    expect(split).toEqual([
      { id: "a", startUs: 0, items: [{ kind: "video", startSeconds: 0, endSeconds: 1.1 }] },
      { id: "b", startUs: 1_100_000, items: [{ kind: "video", startSeconds: 1.1, endSeconds: 3 }] },
    ]);
    expect(totalSeconds(split.flatMap((scene) => scene.items))).toBeCloseTo(
      compiledDuration(compileSequence(state)),
      9,
    );
  });

  it("keeps a leading gap in the first scene", () => {
    const state = stateWith([
      { kind: "gap", id: "g0", seconds: 0.5 },
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 3 },
    ]);

    const split = scenes(state, [
      { id: "a", startWordId: "w1", endWordId: "w1" },
      { id: "b", startWordId: "w2", endWordId: "w2" },
    ]);

    expect(split[0]?.items).toEqual([
      { kind: "silence", durationSeconds: 0.5 },
      { kind: "video", startSeconds: 0, endSeconds: 2.1 },
    ]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 2.1, endSeconds: 3 }]);
  });

  it("starts the first frame slice at zero across a leading gap", () => {
    const state = stateWith([
      { kind: "gap", id: "g0", seconds: 0.5 },
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 3 },
    ]);

    const split = scenes(
      state,
      [
        { id: "a", startWordId: "w1", endWordId: "w1" },
        { id: "b", startWordId: "w2", endWordId: "w2" },
      ],
      WORDS,
      30,
    );

    expect(split[0]?.startUs).toBe(0);
    expect(split[0]?.items[0]).toEqual({ kind: "silence", durationSeconds: 0.5 });
    expect(split[1]?.startUs).toBeGreaterThan(0);
  });

  it("starts the first frame slice at zero when words play before its anchor", () => {
    const state = stateWith(ONE_CLIP);

    const split = scenes(
      state,
      [
        { id: "a", startWordId: "w1", endWordId: "w1" },
        { id: "b", startWordId: "w2", endWordId: "w2" },
      ],
      WORDS,
      30,
    );

    expect(split[0]?.startUs).toBe(0);
    expect(split[0]?.items[0]).toEqual({ kind: "video", startSeconds: 0, endSeconds: 2.1 });
  });

  it("keeps a clip without anchor words with the scene before it", () => {
    const words: SourceWord[] = [
      { id: "w0", text: "one", start: 0.1, end: 0.9 },
      { id: "w2", text: "three", start: 2.1, end: 2.9 },
    ];
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "removed", id: "r1", inSeconds: 1, outSeconds: 1.5 },
      { kind: "clip", id: "c1", inSeconds: 1.5, outSeconds: 2.5 },
      { kind: "clip", id: "c2", inSeconds: 2.5, outSeconds: 3 },
    ]);

    const split = scenes(
      state,
      [
        { id: "a", startWordId: "w0", endWordId: "w0" },
        { id: "b", startWordId: "w2", endWordId: "w2" },
      ],
      words,
    );

    expect(split[0]?.items).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "video", startSeconds: 1.5, endSeconds: 2.5 },
    ]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 2.5, endSeconds: 3 }]);
  });

  it("splits in sequence order, not source order, after a move", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 3 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 2 },
    ]);

    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w1" },
    ]);

    expect(split[0]?.items).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "video", startSeconds: 2, endSeconds: 3 },
      { kind: "video", startSeconds: 1, endSeconds: 1.1 },
    ]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 1.1, endSeconds: 2 }]);
  });

  it("splits a gap that falls inside a scene boundary", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "gap", id: "g1", seconds: 1 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 3 },
    ]);

    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w1" },
    ]);

    expect(split[0]?.items).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 1 },
      { kind: "silence", durationSeconds: 1 },
      { kind: "video", startSeconds: 1, endSeconds: 1.1 },
    ]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 1.1, endSeconds: 3 }]);
  });

  it("splits a Thai transcript the same way", () => {
    const words: SourceWord[] = [
      { id: "w0", text: "สวัสดี", start: 0.1, end: 0.9 },
      { id: "w1", text: "ครับ", start: 1.1, end: 1.9 },
    ];
    const state = stateWith(ONE_CLIP);

    const split = scenes(
      state,
      [
        { id: "a", startWordId: "w0", endWordId: "w0" },
        { id: "b", startWordId: "w1", endWordId: "w1" },
      ],
      words,
    );

    expect(split[0]?.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 1.1 }]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 1.1, endSeconds: 3 }]);
  });

  it("starts a scene at the position of a removed anchor word", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "removed", id: "r1", inSeconds: 1, outSeconds: 2 },
      { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 3 },
    ]);

    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w2" },
    ]);

    expect(split[0]?.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 1 }]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 2, endSeconds: 3 }]);
  });

  it("covers the timeline once, in order, across scenes", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.7 },
      { kind: "removed", id: "r1", inSeconds: 0.7, outSeconds: 1.4 },
      { kind: "clip", id: "c2", inSeconds: 1.4, outSeconds: 2.1 },
      { kind: "gap", id: "g3", seconds: 0.4 },
      { kind: "clip", id: "c4", inSeconds: 2.1, outSeconds: 3 },
    ]);
    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w2" },
    ]);

    const items = split.flatMap((scene) => scene.items);
    expect(totalSeconds(items)).toBeCloseTo(compiledDuration(compileSequence(state)), 9);
    expectRangesClose(mergedVideos(items), mergedVideos(compileSequence(state)));
  });

  it("equals the plain export items of the same revision at the same fps", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.7 },
      { kind: "removed", id: "r1", inSeconds: 0.7, outSeconds: 1.4 },
      { kind: "clip", id: "c2", inSeconds: 1.4, outSeconds: 2.1 },
      { kind: "gap", id: "g3", seconds: 0.4 },
      { kind: "clip", id: "c4", inSeconds: 2.1, outSeconds: 3 },
    ]);
    const plain = frameRoundItems(compileSequence(state), 30);

    const split = scenes(state, [{ id: "a", startWordId: "w0", endWordId: "w2" }], WORDS, 30);

    expect(split[0]?.items).toEqual(plain);
  });

  it("rounds the whole timeline once, not once per scene", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.51 },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 1.51 },
      { kind: "clip", id: "c2", inSeconds: 2, outSeconds: 2.51 },
    ]);
    const fps = 30;
    const plainFrames = frameRoundItems(compileSequence(state), fps);

    const split = scenes(
      state,
      [
        { id: "a", startWordId: "w0", endWordId: "w0" },
        { id: "b", startWordId: "w1", endWordId: "w1" },
        { id: "c", startWordId: "w2", endWordId: "w2" },
      ],
      WORDS,
      fps,
    );

    const items = split.flatMap((scene) => scene.items);
    expectRangesClose(mergedVideos(items), mergedVideos(plainFrames));
    expect(totalSeconds(items)).toBeCloseTo(totalSeconds(plainFrames), 9);
  });

  it("uses export frame boundaries for the preview, not a microsecond split", () => {
    const state = stateWith([
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 0.51 },
      { kind: "clip", id: "c1", inSeconds: 0.51, outSeconds: 1.01 },
      { kind: "clip", id: "c2", inSeconds: 1.01, outSeconds: 2.51 },
    ]);
    const anchors = [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w2" },
    ];
    const frameRate = 24;

    const preview = scenes(state, anchors, WORDS, frameRate);
    const withoutFps = scenes(state, anchors, WORDS);
    const exportFrames = frameRoundTimeline(compileSequence(state), frameRate).reduce(
      (sum, entry) => sum + (entry.endFrame - entry.startFrame),
      0,
    );
    const previewFrames = preview.reduce(
      (sum, slice) => sum + Math.round(totalSeconds(slice.items) * frameRate),
      0,
    );

    expect(previewFrames).toBe(exportFrames);
    expect(totalSeconds(preview[0]?.items ?? [])).not.toBeCloseTo(
      totalSeconds(withoutFps[0]?.items ?? []),
      6,
    );
  });

  it("splits at exact microseconds when no fps is given", () => {
    const state = stateWith(ONE_CLIP);

    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w1", endWordId: "w1" },
    ]);

    expect(split[0]?.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 1.1 }]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 1.1, endSeconds: 3 }]);
  });

  it("returns no scenes when the storyboard has no talk scene", () => {
    expect(scenes(initial(3), [])).toEqual([]);
  });

  it("orders scenes by their sequence start, not by document order", () => {
    const state = stateWith(ONE_CLIP);

    const split = scenes(state, [
      { id: "late", startWordId: "w1" },
      { id: "early", startWordId: "w0" },
    ]);

    expect(split.map((scene) => scene.id)).toEqual(["early", "late"]);
    expect(split[0]?.items).toEqual([{ kind: "video", startSeconds: 0, endSeconds: 1.1 }]);
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 1.1, endSeconds: 3 }]);
  });

  it("places a scene by its start anchor even when its end anchor precedes it", () => {
    const state = stateWith(ONE_CLIP);

    const split = scenes(state, [
      { id: "a", startWordId: "w0", endWordId: "w0" },
      { id: "b", startWordId: "w2", endWordId: "w0" },
    ]);

    expect(split[1]?.id).toBe("b");
    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 2.1, endSeconds: 3 }]);
  });

  it("falls back to the end anchor when the start word left the view", () => {
    const state = stateWith(ONE_CLIP);

    const split = scenes(state, [
      { id: "a", startWordId: "w0" },
      { id: "b", startWordId: "w9", endWordId: "w1" },
    ]);

    expect(split[1]?.items).toEqual([{ kind: "video", startSeconds: 1.1, endSeconds: 3 }]);
  });

  it("refuses an unknown anchor", () => {
    expect(() => scenes(initial(3), [{ id: "a", startWordId: "w9", endWordId: "w8" }])).toThrow(
      StoryboardError,
    );
    expect(() => scenes(initial(3), [{ id: "a", startWordId: "w9", endWordId: "w8" }])).toThrow(
      /unknown anchor/,
    );
  });
});

describe("computeSceneSlices with a generated item", () => {
  const generatedState = stateWith(
    [
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      {
        kind: "generated",
        id: "g",
        assetId: "asset-sha",
        assetDurationSeconds: 1,
        inSeconds: 0,
        outSeconds: 1,
        punchInId: "op-1",
        words: [{ id: "op-1:w1", text: "fixed", start: 0.1, end: 0.5 }],
        text: "fixed",
        cover: "auto",
        coverSourceSeconds: 0,
      },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 3 },
    ],
    3,
  );

  it("keeps the generated run whole and holds its cover across a scene edge", () => {
    const slices = computeSceneSlices({
      state: generatedState,
      words: WORDS,
      scenes: [
        { id: "s1", startWordId: "w0" },
        { id: "s2", startWordId: "op-1:w1" },
      ],
      fps: 30,
    });
    expect(slices).toHaveLength(2);
    const second = slices[1]!;
    const generated = second.items.filter((item) => item.kind === "generated");
    expect(generated).toHaveLength(1);
    expect(generated[0]).toEqual(expect.objectContaining({
      assetId: "asset-sha",
      cover: { kind: "text-card", text: "fixed" },
    }));
  });

  it("splits a generated piece at scene edges with coherent offsets", () => {
    const slices = computeSceneSlices({
      state: generatedState,
      words: WORDS,
      scenes: [
        { id: "s1", startWordId: "w0" },
        { id: "s2", startWordId: "op-1:w1" },
      ],
      fps: 30,
    });
    const pieces = slices.flatMap((slice) =>
      slice.items.filter((item) => item.kind === "generated"),
    );
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.kind).toBe("generated");
      if (piece.kind !== "generated") continue;
      expect(piece.visualOffsetSeconds).toBeCloseTo(piece.inSeconds, 9);
      expect(piece.coverDurationSeconds).toBe(1);
      expect(piece.cover).toEqual({ kind: "text-card", text: "fixed" });
    }
  });

  it("carries the original cover duration onto generated fragments retained by a cut", () => {
    const original = generatedState.items.find((item) => item.kind === "generated");
    if (original?.kind !== "generated") throw new Error("fixture has no generated item");
    const cutState = stateWith(
      [
        { kind: "clip", id: "before", inSeconds: 0, outSeconds: 1 },
        { ...original, id: "g-left", inSeconds: 0, outSeconds: 0.4, assetDurationSeconds: 2 },
        { ...original, id: "g-right", inSeconds: 1.2, outSeconds: 1.8, assetDurationSeconds: 2 },
        { kind: "clip", id: "after", inSeconds: 1, outSeconds: 3 },
      ],
      3,
    );
    const slices = computeSceneSlices({
      state: cutState,
      words: WORDS,
      scenes: [{ id: "one-scene", startWordId: "w0", endWordId: "w2" }],
      fps: 30,
    });
    const pieces = slices.flatMap((slice) =>
      slice.items.filter((item) => item.kind === "generated"),
    );
    expect(pieces).toHaveLength(2);
    expect(pieces.map((piece) => piece.coverDurationSeconds)).toEqual([2, 2]);
  });
});

describe("computeSceneSlices with a generated cover", () => {
  const keepState = stateWith(
    [
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      {
        kind: "generated",
        id: "g",
        assetId: "asset-sha",
        assetDurationSeconds: 1,
        inSeconds: 0,
        outSeconds: 1,
        punchInId: "op-1",
        words: [{ id: "op-1:w1", text: "fixed", start: 0.1, end: 0.5 }],
        text: "fixed",
        cover: "keep-picture",
        coverSourceSeconds: 1,
      },
      { kind: "clip", id: "c1", inSeconds: 1, outSeconds: 3 },
    ],
    3,
  );
  const anchors = [
    { id: "s1", startWordId: "w0" },
    { id: "s2", startWordId: "op-1:w1" },
  ];

  it("resolves every piece from the scene at the item start", () => {
    const seen: { itemId: string; offset: number; sceneId: string | null }[] = [];
    const slices = computeSceneSlices({
      state: keepState,
      words: WORDS,
      scenes: anchors,
      fps: 30,
      resolveCover: (item, sceneId) => {
        seen.push({ itemId: item.itemId, offset: item.visualOffsetSeconds, sceneId });
        return { kind: "text-card", text: `scene-${sceneId ?? "none"}` };
      },
    });

    const pieces = slices.flatMap((slice) =>
      slice.items.filter((item) => item.kind === "generated"),
    );
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.kind).toBe("generated");
      if (piece.kind !== "generated") continue;
      expect(piece.cover).toEqual({ kind: "text-card", text: "scene-s1" });
    }
    expect(seen.length).toBe(pieces.length);
    expect(new Set(seen.map((entry) => entry.sceneId))).toEqual(new Set(["s1"]));
  });

  it("keeps keep-picture offsets coherent across a scene edge", () => {
    const slices = computeSceneSlices({
      state: keepState,
      words: WORDS,
      scenes: anchors,
      fps: 30,
      resolveCover: (item) => ({
        kind: "source-video",
        sourceSeconds: 1 + item.visualOffsetSeconds,
        mute: true,
        freezeLastFrame: true,
      }),
    });

    const pieces = slices.flatMap((slice) =>
      slice.items.filter((item) => item.kind === "generated"),
    );
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.kind).toBe("generated");
      if (piece.kind !== "generated") continue;
      expect(piece.cover).toEqual({
        kind: "source-video",
        sourceSeconds: 1 + piece.visualOffsetSeconds,
        mute: true,
        freezeLastFrame: true,
      });
    }
  });

  it("keeps the default text card without a cover resolver", () => {
    const slices = computeSceneSlices({ state: keepState, words: WORDS, scenes: anchors, fps: 30 });
    const pieces = slices.flatMap((slice) =>
      slice.items.filter((item) => item.kind === "generated"),
    );
    for (const piece of pieces) {
      expect(piece.kind).toBe("generated");
      if (piece.kind !== "generated") continue;
      expect(piece.cover).toEqual({ kind: "text-card", text: "fixed" });
    }
  });
});

describe("computeSceneSlices with a replaced removed range", () => {
  const WORDS: SourceWord[] = [
    { id: "we", text: "early", start: 0, end: 0.1 },
    { id: "wa", text: "gone", start: 1.1, end: 1.9 },
    { id: "wb", text: "fixed", start: 3.1, end: 3.4 },
    { id: "wc", text: "later", start: 4.1, end: 4.4 },
  ];
  const punched = stateWith(
    [
      { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
      { kind: "removed", id: "rcut", inSeconds: 1, outSeconds: 2 },
      { kind: "clip", id: "c1", inSeconds: 2, outSeconds: 3 },
      {
        kind: "generated",
        id: "g",
        assetId: "asset-sha",
        assetDurationSeconds: 2,
        inSeconds: 0,
        outSeconds: 2,
        punchInId: "op-1",
        words: [{ id: "op-1:w1", text: "fixed", start: 0.1, end: 0.5 }],
        text: "fixed",
        cover: "auto",
        coverSourceSeconds: 0,
      },
      { kind: "removed", id: "rpunch", inSeconds: 3, outSeconds: 3.5, punchInId: "op-1" },
      { kind: "clip", id: "c2a", inSeconds: 3.5, outSeconds: 4 },
      { kind: "removed", id: "rcut2", inSeconds: 4, outSeconds: 4.5 },
      { kind: "clip", id: "c2b", inSeconds: 4.5, outSeconds: 5 },
    ],
    5,
  );

  function secondStartOf(startWordId: string): number {
    const slices = computeSceneSlices({
      state: punched,
      words: WORDS,
      scenes: [
        { id: "s1", startWordId: "we" },
        { id: "s2", startWordId: startWordId },
      ],
    });
    expect(slices).toHaveLength(2);
    return slices[1]!.startUs;
  }

  it("places a scene anchored on a removed word before the generated item", () => {
    // The cut range sits at 1 s of sequence time; the later punch changes nothing.
    expect(secondStartOf("wa")).toBe(1_000_000);
  });

  it("places a scene anchored on a removed word after the generated item", () => {
    // c0 (1 s) + c1 (1 s) + generated (2 s) + c2a (0.5 s) play before the cut range.
    expect(secondStartOf("wc")).toBe(4_500_000);
  });

  it("places a scene anchored on a removed word inside the replaced span", () => {
    // The removed span plays nothing; its replacement starts at 2 s.
    expect(secondStartOf("wb")).toBe(2_000_000);
  });

  it("positions a removed word inside the replaced span at the replacement", async () => {
    const { wordPositions } = await import("./talk-ranges");
    const { project: projectView } = await import("@verbal/sequence");
    const positions = wordPositions(punched, projectView(punched, WORDS));
    const replaced = positions.find((position) => position.entry.wordId === "wb");
    expect(replaced?.positionUs).toBe(2_000_000);
  });
});

describe("output positions after edits", () => {
  const WORDS: SourceWord[] = [
    { id: "w0", text: "one", start: 0.1, end: 0.4 },
    { id: "w1", text: "two", start: 1.1, end: 1.4 },
    { id: "w2", text: "three", start: 4.1, end: 4.4 },
  ];
  const generated = {
    kind: "generated" as const,
    id: "g",
    assetId: "asset-sha",
    assetDurationSeconds: 1,
    inSeconds: 0.45,
    outSeconds: 1,
    punchInId: "p",
    words: [
      { id: "p:w1", text: "say", start: 0.1, end: 0.4 },
      { id: "p:w2", text: "this", start: 0.5, end: 0.8 },
    ],
    text: "say this",
    cover: "auto" as const,
    coverSourceSeconds: 1,
  };

  it("keeps a generated fragment and a gap after a reordered clip without words", async () => {
    const { wordPositions } = await import("./talk-ranges");
    const { project: projectView, toTranscriptDocument } = await import("@verbal/sequence");
    // "three" moved to the front. A clip without words and a gap follow "one".
    const state = stateWith(
      [
        { kind: "clip", id: "late", inSeconds: 4, outSeconds: 5 },
        { kind: "clip", id: "first", inSeconds: 0, outSeconds: 1 },
        { kind: "clip", id: "silent", inSeconds: 8, outSeconds: 9 },
        { kind: "gap", id: "gap", seconds: 0.5 },
        generated,
        { kind: "clip", id: "second", inSeconds: 1, outSeconds: 2 },
      ],
      10,
    );
    const view = projectView(state, WORDS);

    expect(view.map((word) => word.key)).toEqual(["w2@late", "w0@first", "p:w2@g", "w1@second"]);
    expect(wordPositions(state, view).map((word) => word.positionUs)).toEqual([
      100_000, 1_100_000, 3_550_000, 4_150_000,
    ]);
    expect(toTranscriptDocument(state, view).document.silences).toEqual([
      { afterWordId: "w0", seconds: 0.5 },
    ]);
  });

  it("anchors a replaced word at its replacement after a move of another word", async () => {
    const { wordPositions } = await import("./talk-ranges");
    const { apply, project: projectView } = await import("@verbal/sequence");
    const moved = apply(
      stateWith(
        [
          { kind: "clip", id: "c0", inSeconds: 0, outSeconds: 1 },
          { ...generated, inSeconds: 0 },
          { kind: "removed", id: "r", inSeconds: 1, outSeconds: 2, punchInId: "p" },
          { kind: "clip", id: "c1", inSeconds: 2, outSeconds: 5 },
        ],
        5,
      ),
      { kind: "move", targets: [{ itemId: "c1", inSeconds: 4, outSeconds: 4.5 }], to: { itemId: "c0" } },
      "op",
    );
    if (!moved.ok) throw new Error(moved.message);

    const view = projectView(moved.state, WORDS);
    const positions = wordPositions(moved.state, view);

    // 0.5 s of the moved word and 1 s of the first clip play before the replacement.
    expect(positions.find((word) => word.entry.wordId === "w1")?.positionUs).toBe(1_500_000);
  });
});
