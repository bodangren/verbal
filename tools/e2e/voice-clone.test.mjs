import { describe, expect, it } from "vitest";
import {
  assertSameSequence,
  assertSameWords,
  cachedRerunCheck,
  checkVerify,
  expectedPlainFrames,
  generatedCoverCheck,
  previewCardCheck,
  previewProvenanceCheck,
  sequenceSnapshot,
  uncachedCount,
  wordsEqual,
} from "./voice-clone.mjs";
const previewPlan = {
  steps: [
    { kind: "preview-card", id: "preview", label: "PREVIEW — synthetic voice", startSeconds: 0, endSeconds: 2, startFrame: 0, endFrame: 60 },
    { kind: "brand", id: "title", startSeconds: 2, endSeconds: 5, startFrame: 60, endFrame: 150 },
    { kind: "scene", id: "s0", startSeconds: 5, endSeconds: 8.5, startFrame: 150, endFrame: 255 },
    { kind: "brand", id: "outro", startSeconds: 8.5, endSeconds: 11.5, startFrame: 255, endFrame: 345 },
  ],
  totalFrames: 345,
  fps: 30,
};

describe("previewCardCheck", () => {
  it("accepts one leading 2.0 s PREVIEW card and reports the frame plan", () => {
    expect(previewCardCheck("voice en", previewPlan)).toEqual({ totalFrames: 345, fps: 30 });
  });

  it("refuses a missing PREVIEW card", () => {    expect(() =>
      previewCardCheck("voice en", { ...previewPlan, steps: previewPlan.steps.slice(1) }),
    ).toThrow(/exactly one PREVIEW card/);
  });

  it("refuses a PREVIEW card that is not first", () => {
    const [card, ...rest] = previewPlan.steps;
    expect(() =>
      previewCardCheck("voice en", { ...previewPlan, steps: [...rest, card] }),
    ).toThrow(/first/);
  });

  it("refuses a PREVIEW card that is not 2.0 s", () => {
    const [card, ...rest] = previewPlan.steps;
    const long = { ...card, endSeconds: card.startSeconds + 3 };
    expect(() => previewCardCheck("voice en", { ...previewPlan, steps: [long, ...rest] })).toThrow(
      /2\.0 s/,
    );
  });

  it("refuses a second PREVIEW card", () => {
    const [card, ...rest] = previewPlan.steps;
    const extra = { ...card, id: "preview-2" };
    expect(() =>
      previewCardCheck("voice en", { ...previewPlan, steps: [card, extra, ...rest] }),
    ).toThrow(/exactly one PREVIEW card/);
  });
});

describe("previewProvenanceCheck", () => {
  it("accepts the walkthrough export shape", () => {
    expect(
      previewProvenanceCheck("voice en", { preview: true, previewLabel: "PREVIEW — synthetic voice" }),
    ).toBe("PREVIEW — synthetic voice");
  });

  it("accepts the storyboard nested-preview shape", () => {
    expect(previewProvenanceCheck("voice en", { preview: { label: "PREVIEW — synthetic voice" } })).toBe(
      "PREVIEW — synthetic voice",
    );
  });

  it("refuses a manifest without a preview", () => {
    expect(() => previewProvenanceCheck("voice en", { preview: false })).toThrow(/no preview/i);
  });
});

describe("generatedCoverCheck", () => {
  const view = {
    items: [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
      {
        kind: "generated",
        id: "op:1",
        assetId: "sha",
        inSeconds: 0,
        outSeconds: 0.5,
        cover: "auto",
        text: "hello again",
      },
      { kind: "removed", id: "r", inSeconds: 1, outSeconds: 2 },
    ],
  };
  const emptyBoard = { document: { scenes: [] } };

  it("accepts one generated item with the automatic cover and no scenes", () => {
    expect(generatedCoverCheck("punch-in en", view, emptyBoard, "hello again")).toBe(
      "text-card:hello again",
    );
  });

  it("refuses zero or two generated items", () => {
    expect(() =>
      generatedCoverCheck("punch-in en", { items: [] }, emptyBoard, "hello again"),
    ).toThrow(/exactly one generated item/);
    expect(() =>
      generatedCoverCheck(
        "punch-in en",
        { items: [view.items[1], { ...view.items[1], id: "op:2" }] },
        emptyBoard,
        "hello again",
      ),
    ).toThrow(/exactly one generated item/);
  });

  it("refuses a non-automatic cover choice", () => {
    const keep = { ...view, items: view.items.map((item) => ({ ...item })) };
    keep.items[1].cover = "keep-picture";
    expect(() => generatedCoverCheck("punch-in en", keep, emptyBoard, "hello again")).toThrow(
      /automatic cover/,
    );
  });

  it("refuses a slide or asset scene that would change the D12 cover", () => {
    const slide = { id: "s0", visual: "slide" };
    expect(() =>
      generatedCoverCheck("punch-in en", view, { document: { scenes: [slide] } }, "hello again"),
    ).toThrow(/slide or asset scene/);
    const asset = { id: "s0", visual: "generated-image", assetId: "a1" };
    expect(() =>
      generatedCoverCheck("punch-in en", view, { document: { scenes: [asset] } }, "hello again"),
    ).toThrow(/slide or asset scene/);
  });

  it("accepts a talk scene and a disabled slide scene (both fall to the text card)", () => {
    const talk = { id: "rec", visual: "talk" };
    expect(
      generatedCoverCheck("punch-in en", view, { document: { scenes: [talk] } }, "hello again"),
    ).toBe("text-card:hello again");
    const disabledSlide = { id: "s0", visual: "slide", disabled: true };
    expect(
      generatedCoverCheck("punch-in en", view, { document: { scenes: [disabledSlide] } }, "hello again"),
    ).toBe("text-card:hello again");
  });
});

describe("wordsEqual", () => {
  it("compares ids and texts in order", () => {
    const words = [
      { id: "w0", text: "hello" },
      { id: "w1", text: "world" },
    ];
    expect(wordsEqual(words, structuredClone(words))).toBe(true);
    expect(wordsEqual(words, [{ id: "w0", text: "hello" }])).toBe(false);
    expect(wordsEqual(words, [{ id: "w0", text: "hello" }, { id: "w1", text: "WORLD" }])).toBe(false);
    expect(wordsEqual(words, [{ id: "w1", text: "world" }, { id: "w0", text: "hello" }])).toBe(false);
  });
});

describe("cachedRerunCheck", () => {
  it("accepts an all-cached quote with no quote to confirm", () => {
    const quote = {
      state: "all-cached",
      quoteId: null,
      parts: [
        { cached: true, priceCents: 0 },
        { cached: true, priceCents: 0 },
      ],
    };
    expect(cachedRerunCheck("voice en", quote)).toBe(2);
  });

  it("refuses a quote that still misses parts", () => {
    expect(() =>
      cachedRerunCheck("voice en", {
        state: "quoted",
        quoteId: "q1",
        parts: [{ cached: true, priceCents: 0 }, { cached: false, priceCents: 60 }],
      }),
    ).toThrow(/all-cached/);
  });

  it("refuses a cached quote that still offers a confirm", () => {
    expect(() =>
      cachedRerunCheck("voice en", { state: "all-cached", quoteId: "q1", parts: [{ cached: true }] }),
    ).toThrow(/no quote to confirm/);
  });
});

describe("expectedPlainFrames", () => {
  it("rounds the microsecond-exact duration like frameBoundaries", () => {
    const items = [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1.2 },
      { kind: "generated", id: "g", inSeconds: 0, outSeconds: 0.5 },
      { kind: "removed", id: "r", inSeconds: 1.2, outSeconds: 1.5 },
      { kind: "gap", id: "p", seconds: 0.25 },
    ];
    expect(expectedPlainFrames(items, 30)).toBe(59);
    expect(expectedPlainFrames([], 30)).toBe(0);
  });

  it("refuses a non-finite fps", () => {
    expect(() => expectedPlainFrames([], 0)).toThrow(/fps/);
  });
});

describe("uncachedCount", () => {
  it("counts uncached parts", () => {
    expect(uncachedCount({ parts: [{ cached: true }, { cached: false }] })).toBe(1);
    expect(uncachedCount({})).toBe(0);
  });
});

describe("sequenceSnapshot", () => {
  const view = {
    items: [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
      { kind: "generated", id: "op:1", text: "hello again" },
    ],
    projection: [
      { key: "w0@a", wordId: "w0", text: "hello" },
      { key: "op:1:w1@op:1", wordId: "op:1:w1", text: "again" },
    ],
  };

  it("keeps items whole and reduces words to key and text", () => {
    expect(sequenceSnapshot(view)).toEqual({
      items: view.items,
      words: [
        ["w0@a", "hello"],
        ["op:1:w1@op:1", "again"],
      ],
    });
  });

  it("accepts an identical undo round-trip and refuses a changed one", () => {
    expect(() =>
      assertSameSequence("punch-in en", structuredClone(view), structuredClone(view), "Undo"),
    ).not.toThrow();
    const changed = structuredClone(view);
    changed.items.push({ kind: "removed", id: "r", inSeconds: 1, outSeconds: 2 });
    expect(() => assertSameSequence("punch-in en", changed, view, "Undo")).toThrow(/Undo/);
    const reordered = structuredClone(view);
    reordered.projection = [...reordered.projection].reverse();
    expect(() => assertSameSequence("punch-in en", reordered, view, "Redo")).toThrow(/Redo/);
  });

  it("accepts identical word lists and refuses changed ones", () => {
    const words = [
      { id: "w0", text: "hello" },
      { id: "w1", text: "again" },
    ];
    expect(() => assertSameWords("punch-in en", words, structuredClone(words), "Undo")).not.toThrow();
    expect(() => assertSameWords("punch-in en", words.slice(1), words, "Undo")).toThrow(/Undo/);
  });
});

function verifyReport(overrides = {}) {
  return {
    exitCode: 0,
    report: {
      status: "pass",
      frames: { actual: 345, expected: 345, ok: true },
      video: { codec: "h264" },
      audio: { present: true, codec: "aac", stereo: true },
      durationSeconds: 11.5,
      loudness: { integratedLufs: -16.1, targetLufs: -16, ok: true },
      stuckAudio: { repeats: 0, ok: true },
      black: { count: 0, review: false },
      freeze: { count: 0, review: false },
      failures: [],
      reviews: [],
      ...overrides,
    },
  };
}

describe("checkVerify", () => {
  it("passes a clean report", () => {
    const checked = checkVerify("voice en", "out.mp4", 345, verifyReport());
    expect(checked.ok).toBe(true);
    expect(checked.lines.join("\n")).toContain("frames=345 expected=345");
  });

  it("fails a frame mismatch", () => {
    const report = verifyReport({
      status: "fail",
      failures: ["frame mismatch: 344, plan 345"],
      frames: { actual: 344, expected: 345, ok: false },
    });
    expect(() => checkVerify("voice en", "out.mp4", 345, { exitCode: 2, report })).toThrow(
      /frame mismatch/,
    );
  });

  it("records silent-fake loudness as not applicable instead of failing", () => {
    const checked = checkVerify(
      "punch-in en",
      "out.mp4",
      59,
      verifyReport({
        status: "fail",
        failures: ["integrated loudness is unavailable"],
        loudness: { integratedLufs: null, targetLufs: -16, ok: false },
        exitCode: 2,
      }),
    );
    expect(checked.ok).toBe(true);
    expect(checked.loudnessNotApplicable).toBe(true);
    expect(checked.lines.join("\n")).toContain("not applicable");
  });

  it("fails loudness when other checks fail too", () => {
    const verify = verifyReport({
      status: "fail",
      failures: ["frame mismatch: 1, plan 2", "integrated loudness is unavailable"],
      frames: { actual: 1, expected: 2, ok: false },
      loudness: { integratedLufs: null, targetLufs: -16, ok: false },
    });
    expect(() => checkVerify("voice en", "out.mp4", 2, verify)).toThrow(/frame mismatch/);
  });

  it("keeps black and freeze findings as accepted review notes", () => {
    const verify = verifyReport({
      status: "review",
      reviews: ["freezedetect found 1 interval(s)"],
      freeze: { count: 1, review: true },
    });
    const checked = checkVerify("punch-in en", "out.mp4", 59, verify);
    expect(checked.ok).toBe(true);
    expect(checked.lines.join("\n")).toContain("verify review (accepted)");
  });
});
