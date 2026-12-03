import { describe, expect, it } from "vitest";
import {
  assertBeatsCoverScript,
  assertCoverDiffers,
  assertRerunKeepsAssets,
  assertSameSequence,
  assertSameWords,
  cachedRerunCheck,
  checkPunchInLoudness,
  checkSilentPreview,
  checkVerify,
  mergeStillSpans,
  expectedPlainFrames,
  generatedCoverCheck,
  generatedExportSpan,
  parseVolumeDb,
  previewCardCheck,
  previewProvenanceCheck,
  previewStillSpans,
  previewAfterCardAt,
  sequenceSnapshot,
  slug,
  sourceProbeWindow,
  uncachedCount,
  wordsEqual,
} from "./voice-clone.mjs";
const previewPlan = {
  steps: [
    {
      kind: "preview-card",
      id: "preview",
      label: "PREVIEW — synthetic voice",
      startSeconds: 0,
      endSeconds: 2,
      startFrame: 0,
      endFrame: 60,
    },
    { kind: "brand", id: "title", startSeconds: 2, endSeconds: 5, startFrame: 60, endFrame: 150 },
    { kind: "scene", id: "s0", startSeconds: 5, endSeconds: 8.5, startFrame: 150, endFrame: 255 },
    {
      kind: "brand",
      id: "outro",
      startSeconds: 8.5,
      endSeconds: 11.5,
      startFrame: 255,
      endFrame: 345,
    },
  ],
  totalFrames: 345,
  fps: 30,
};

describe("previewCardCheck", () => {
  it("accepts one leading 2.0 s PREVIEW card and reports the frame plan", () => {
    expect(previewCardCheck("voice en", previewPlan)).toEqual({ totalFrames: 345, fps: 30 });
  });

  it("refuses a missing PREVIEW card", () => {
    expect(() =>
      previewCardCheck("voice en", { ...previewPlan, steps: previewPlan.steps.slice(1) }),
    ).toThrow(/exactly one PREVIEW card/);
  });

  it("refuses a PREVIEW card that is not first", () => {
    const [card, ...rest] = previewPlan.steps;
    expect(() => previewCardCheck("voice en", { ...previewPlan, steps: [...rest, card] })).toThrow(
      /first/,
    );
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

  it("refuses a wrong label", () => {
    const [card, ...rest] = previewPlan.steps;
    expect(() =>
      previewCardCheck("voice en", {
        ...previewPlan,
        steps: [{ ...card, label: "Preview" }, ...rest],
      }),
    ).toThrow(/PREVIEW/);
  });

  it("refuses a card that does not start at zero", () => {
    const [card, ...rest] = previewPlan.steps;
    expect(() =>
      previewCardCheck("voice en", {
        ...previewPlan,
        steps: [{ ...card, startSeconds: 0.5, endSeconds: 2.5 }, ...rest],
      }),
    ).toThrow(/start at 0/);
  });

  it("refuses a non-finite card boundary", () => {
    const [card, ...rest] = previewPlan.steps;
    expect(() =>
      previewCardCheck("voice en", {
        ...previewPlan,
        steps: [{ ...card, endSeconds: Number.POSITIVE_INFINITY }, ...rest],
      }),
    ).toThrow(/finite/);
  });
});

describe("previewProvenanceCheck", () => {
  it("accepts the walkthrough export shape", () => {
    expect(
      previewProvenanceCheck("voice en", {
        preview: true,
        previewLabel: "PREVIEW — synthetic voice",
      }),
    ).toBe("PREVIEW — synthetic voice");
  });

  it("accepts the storyboard nested-preview shape", () => {
    expect(
      previewProvenanceCheck("voice en", { preview: { label: "PREVIEW — synthetic voice" } }),
    ).toBe("PREVIEW — synthetic voice");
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
      generatedCoverCheck(
        "punch-in en",
        view,
        { document: { scenes: [disabledSlide] } },
        "hello again",
      ),
    ).toBe("text-card:hello again");
  });
});

describe("wordsEqual", () => {
  it("compares ids, text and both markers in order", () => {
    const words = [
      { id: "w0", text: "hello", generated: false, removed: false },
      { id: "op:1:w1", text: "again", generated: true, removed: false },
    ];
    expect(wordsEqual(words, structuredClone(words))).toBe(true);
    expect(wordsEqual(words, [{ ...words[0] }])).toBe(false);
    const renamed = structuredClone(words);
    renamed[1].text = "AGAIN";
    expect(wordsEqual(words, renamed)).toBe(false);
    const unmarked = structuredClone(words);
    unmarked[1].generated = false;
    expect(wordsEqual(words, unmarked)).toBe(false);
    const removed = structuredClone(words);
    removed[0].removed = true;
    expect(wordsEqual(words, removed)).toBe(false);
  });
});

describe("cachedRerunCheck", () => {
  it("accepts an all-cached quote with no quote to confirm", () => {
    const quote = {
      state: "all-cached",
      quoteId: null,
      parts: [
        { cached: true, priceCents: 0, assetId: "a1" },
        { cached: true, priceCents: 0, assetId: "a2" },
      ],
    };
    expect(cachedRerunCheck("voice en", quote)).toBe(2);
  });

  it("refuses an empty parts list", () => {
    expect(() =>
      cachedRerunCheck("voice en", { state: "all-cached", quoteId: null, parts: [] }),
    ).toThrow(/name its cached parts/);
  });

  it("refuses a cached part without a ready asset id", () => {
    expect(() =>
      cachedRerunCheck("voice en", {
        state: "all-cached",
        quoteId: null,
        parts: [{ cached: true, priceCents: 0, assetId: null }],
      }),
    ).toThrow(/ready asset id/);
  });

  it("refuses a quote that still misses parts", () => {
    expect(() =>
      cachedRerunCheck("voice en", {
        state: "quoted",
        quoteId: "q1",
        parts: [
          { cached: true, priceCents: 0, assetId: "a" },
          { cached: false, priceCents: 60, assetId: null },
        ],
      }),
    ).toThrow(/all-cached/);
  });

  it("refuses a cached quote that still offers a confirm", () => {
    expect(() =>
      cachedRerunCheck("voice en", {
        state: "all-cached",
        quoteId: "q1",
        parts: [{ cached: true, assetId: "a" }],
      }),
    ).toThrow(/no quote to confirm/);
  });

  it("refuses a cached rerun that still charges", () => {
    expect(() =>
      cachedRerunCheck("voice en", {
        state: "all-cached",
        quoteId: null,
        priceCents: 60,
        parts: [{ cached: true, assetId: "a" }],
      }),
    ).toThrow(/free/);
  });
});

describe("assertRerunKeepsAssets", () => {
  const before = [
    { requestKey: "k1", assetId: "a1" },
    { requestKey: "k2", assetId: "a2" },
  ];
  const rerun = {
    priceCents: 0,
    parts: [
      { requestKey: "k1", assetId: "a1" },
      { requestKey: "k2", assetId: "a2" },
    ],
  };

  it("accepts the same ordered keys and asset ids with no price", () => {
    expect(assertRerunKeepsAssets("resume en", before, rerun)).toBe(2);
  });

  it("refuses reordered or renamed part keys", () => {
    expect(() =>
      assertRerunKeepsAssets("resume en", before, {
        priceCents: 0,
        parts: [
          { requestKey: "k2", assetId: "a2" },
          { requestKey: "k1", assetId: "a1" },
        ],
      }),
    ).toThrow(/ordered part keys/);
  });

  it("refuses a changed ready asset id", () => {
    expect(() =>
      assertRerunKeepsAssets("resume en", before, {
        priceCents: 0,
        parts: [
          { requestKey: "k1", assetId: "a1" },
          { requestKey: "k2", assetId: "other" },
        ],
      }),
    ).toThrow(/ready asset id/);
  });

  it("refuses a rerun that charges again", () => {
    expect(() => assertRerunKeepsAssets("resume en", before, { ...rerun, priceCents: 60 })).toThrow(
      /free/,
    );
  });

  it("ignores a beat that was still missing before the retry", () => {
    const retry = [
      { requestKey: "k1", assetId: "a1" },
      { requestKey: "k2", assetId: null },
    ];
    const filled = {
      priceCents: 0,
      parts: [
        { requestKey: "k1", assetId: "a1" },
        { requestKey: "k2", assetId: "a2-new" },
      ],
    };
    expect(assertRerunKeepsAssets("resume en", retry, filled)).toBe(2);
  });
});

describe("assertBeatsCoverScript", () => {
  const beats = [
    { text: "The harbor bell rings at dawn." },
    { text: "A xylophone answers from the pier." },
  ];

  it("accepts a finished transcript that holds both beats", () => {
    expect(
      assertBeatsCoverScript(
        "resume en",
        beats,
        "The harbor bell rings at dawn.\nA xylophone answers from the pier.",
      ),
    ).toBe(2);
  });

  it("refuses a finished transcript that drops a beat", () => {
    expect(() =>
      assertBeatsCoverScript(
        "resume en",
        [beats[0]],
        "The harbor bell rings at dawn.\nA xylophone answers from the pier.",
      ),
    ).toThrow(/finished preview transcript/);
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
    sequenceId: "seq",
    sourceId: "src",
    revision: 4,
    transcriptVersion: 2,
    items: [
      { kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 },
      {
        kind: "generated",
        id: "op:1",
        assetId: "sha",
        assetDurationSeconds: 1,
        inSeconds: 0,
        outSeconds: 1,
        punchInId: "op:1",
        words: [],
        text: "hello again",
        cover: "auto",
        coverSourceSeconds: 0,
      },
    ],
    paragraphBreaks: [1],
    projection: [
      {
        key: "w0@a",
        wordId: "w0",
        text: "hello",
        start: 0,
        end: 0.4,
        state: "kept",
        itemId: "a",
        origin: "source",
        paragraphStart: true,
      },
      {
        key: "op:1:w1@op:1",
        wordId: "op:1:w1",
        text: "again",
        start: 0.1,
        end: 0.5,
        state: "kept",
        itemId: "op:1",
        origin: "generated",
        paragraphStart: false,
      },
    ],
    undo: { label: "punch in" },
    redo: null,
  };

  it("compares the full saved state except revision and undo/redo availability", () => {
    const clone = structuredClone(view);
    clone.revision = 9;
    clone.undo = null;
    clone.redo = { label: "punch in" };
    expect(() => assertSameSequence("punch-in en", view, clone, "Undo")).not.toThrow();
  });

  it("drops only revision and undo/redo availability from the snapshot", () => {
    const snapshot = sequenceSnapshot(view);
    expect(snapshot.revision).toBe(undefined);
    expect(snapshot.undo).toBe(undefined);
    expect(snapshot.redo).toBe(undefined);
    expect(snapshot.sequenceId).toBe("seq");
    expect(snapshot.sourceId).toBe("src");
    expect(snapshot.transcriptVersion).toBe(2);
    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.paragraphBreaks).toEqual([1]);
    expect(snapshot.projection).toHaveLength(2);
  });

  it("refuses a changed paragraph break", () => {
    const changed = structuredClone(view);
    changed.paragraphBreaks = [2];
    expect(() => assertSameSequence("punch-in en", view, changed, "Undo")).toThrow(/Undo/);
  });

  it("refuses a changed word time", () => {
    const changed = structuredClone(view);
    changed.projection[1].end = 0.9;
    expect(() => assertSameSequence("punch-in en", view, changed, "Undo")).toThrow(/Undo/);
  });

  it("refuses a changed generated or removed marker", () => {
    const changed = structuredClone(view);
    changed.projection[1].origin = "source";
    expect(() => assertSameSequence("punch-in en", view, changed, "Redo")).toThrow(/Redo/);
    const removed = structuredClone(view);
    removed.projection[0].state = "removed";
    expect(() => assertSameSequence("punch-in en", view, removed, "Undo")).toThrow(/Undo/);
  });

  it("refuses a changed item id or transcript version", () => {
    const changed = structuredClone(view);
    changed.items[0].id = "other";
    expect(() => assertSameSequence("punch-in en", changed, view, "Undo")).toThrow(/Undo/);
    const changedVersion = structuredClone(view);
    changedVersion.transcriptVersion = 3;
    expect(() => assertSameSequence("punch-in en", view, changedVersion, "Undo")).toThrow(/Undo/);
  });

  it("accepts identical word lists and refuses changed ones", () => {
    const words = [
      { id: "w0", text: "hello", generated: false, removed: false },
      { id: "op:1:w1", text: "again", generated: true, removed: false },
    ];
    expect(wordsEqual(words, structuredClone(words))).toBe(true);
    const renamed = structuredClone(words);
    renamed[1].text = "AGAIN";
    expect(wordsEqual(words, renamed)).toBe(false);
  });

  it("checks the DOM word list with the same markers", () => {
    const words = [
      { id: "w0", text: "hello", generated: false, removed: false },
      { id: "op:1:w1", text: "again", generated: true, removed: false },
    ];
    expect(() =>
      assertSameWords("punch-in en", words, structuredClone(words), "Undo"),
    ).not.toThrow();
    const dropped = structuredClone(words);
    dropped[1].generated = false;
    expect(() => assertSameWords("punch-in en", words, dropped, "Undo")).toThrow(/Undo/);
  });
});

function verifyReport(overrides = {}) {
  return {
    exitCode: 0,
    report: {
      status: "pass",
      frames: { actual: 345, expected: 345, ok: true },
      video: { codec: "h264" },
      audio: { present: true, codec: "aac", stereo: true, sampleRate: 48000 },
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

  it("requires 48 kHz stereo audio", () => {
    const mono = verifyReport();
    mono.report.audio = { present: true, codec: "aac", stereo: false, sampleRate: 48000 };
    expect(() => checkVerify("voice en", "out.mp4", 345, mono)).toThrow(/stereo/);
    const rate = verifyReport();
    rate.report.audio = { present: true, codec: "aac", stereo: true, sampleRate: 44100 };
    expect(() => checkVerify("voice en", "out.mp4", 345, rate)).toThrow(/48 kHz/);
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

  it("ignores a loudness-only failure here; loudness is asserted separately", () => {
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
      freeze: { count: 1, review: true, intervals: [{ start: 0.5, end: 1.5, duration: 1 }] },
    });
    const checked = checkVerify("punch-in en", "out.mp4", 59, verify, {
      stillSpans: [[0.2, 1.52]],
    });
    expect(checked.ok).toBe(true);
    expect(checked.lines.join("\n")).toContain("voice still: freeze");
  });

  it("refuses a black interval outside every intentional still", () => {
    const verify = verifyReport({
      status: "review",
      reviews: ["blackdetect found 1 interval(s)"],
      black: { count: 1, review: true, intervals: [{ start: 5, end: 6, duration: 1 }] },
    });
    expect(() => checkVerify("voice en", "out.mp4", 345, verify, { stillSpans: [[0, 2]] })).toThrow(
      /outside every intentional still/,
    );
  });

  it("refuses a freeze that starts in a still and runs past it", () => {
    const verify = verifyReport({
      status: "review",
      reviews: ["freezedetect found 1 interval(s)"],
      freeze: { count: 1, review: true, intervals: [{ start: 1.5, end: 3, duration: 1.5 }] },
    });
    expect(() => checkVerify("voice en", "out.mp4", 345, verify, { stillSpans: [[0, 2]] })).toThrow(
      /outside every intentional still/,
    );
  });

  it("accepts a freeze across two adjacent stills", () => {
    const verify = verifyReport({
      status: "review",
      reviews: ["freezedetect found 1 interval(s)"],
      freeze: { count: 1, review: true, intervals: [{ start: 0.6, end: 5.02, duration: 4.42 }] },
    });
    const checked = checkVerify("voice en", "out.mp4", 345, verify, {
      stillSpans: [
        [2, 5],
        [0, 2],
      ],
    });
    expect(checked.lines.join("\n")).toContain("lies inside planned still 0-5s");
  });

  it("never waives a failure that is not about loudness", () => {
    const verify = verifyReport({
      status: "fail",
      failures: ["video frame count is unavailable", "integrated loudness is unavailable"],
    });
    expect(() => checkVerify("voice en", "out.mp4", 345, verify)).toThrow(
      /frame count is unavailable/,
    );
  });
});

describe("mergeStillSpans", () => {
  it("merges touching spans and keeps separate ones apart", () => {
    expect(
      mergeStillSpans([
        [4, 6],
        [0, 2],
        [2, 3],
      ]),
    ).toEqual([
      [0, 3],
      [4, 6],
    ]);
  });
});

describe("previewStillSpans", () => {
  it("collects the PREVIEW card and every brand card", () => {
    expect(
      previewStillSpans({
        steps: [
          { kind: "preview-card", startSeconds: 0, endSeconds: 2 },
          { kind: "scene", startSeconds: 2, endSeconds: 5 },
          { kind: "brand", startSeconds: 5, endSeconds: 8 },
          { kind: "brand", startSeconds: 8, endSeconds: 11 },
        ],
      }),
    ).toEqual([
      [0, 2],
      [5, 8],
      [8, 11],
    ]);
  });

  it("names the midpoint after the card for the after-card frame", () => {
    expect(
      previewAfterCardAt({
        steps: [
          { kind: "preview-card", startSeconds: 0, endSeconds: 2 },
          { kind: "scene", startSeconds: 2, endSeconds: 5 },
        ],
      }),
    ).toBe(3.5);
    expect(() =>
      previewAfterCardAt({ steps: [{ kind: "preview-card", startSeconds: 0, endSeconds: 2 }] }),
    ).toThrow(/nothing after/);
  });
});

describe("slug", () => {
  it("makes filesystem-safe stems", () => {
    expect(slug("Voice EN")).toBe("voice-en");
    expect(slug("punch-in English Recording")).toBe("punch-in-english-recording");
  });
});

describe("generatedExportSpan", () => {
  it("returns the generated item's export-time span", () => {
    expect(
      generatedExportSpan([
        { kind: "clip", id: "a", inSeconds: 0, outSeconds: 0.5 },
        { kind: "generated", id: "g", inSeconds: 0, outSeconds: 0.4 },
        { kind: "removed", id: "r", inSeconds: 0.5, outSeconds: 0.9 },
        { kind: "clip", id: "b", inSeconds: 0.9, outSeconds: 2 },
        { kind: "gap", id: "p", seconds: 0.25 },
      ]),
    ).toEqual([0.5, 0.9]);
  });

  it("refuses a timeline with no generated item", () => {
    expect(() =>
      generatedExportSpan([{ kind: "clip", id: "a", inSeconds: 0, outSeconds: 1 }]),
    ).toThrow(/no generated item span/);
  });
});

describe("sourceProbeWindow", () => {
  const items = [
    { kind: "clip", id: "a", inSeconds: 0, outSeconds: 0.7 },
    { kind: "generated", id: "g", inSeconds: 0, outSeconds: 0.5 },
    { kind: "clip", id: "b", inSeconds: 0.9, outSeconds: 2 },
  ];

  it("prefers a retained clip before the generated span", () => {
    expect(sourceProbeWindow(items, 0.7, 1.2)).toEqual([0.05, 0.45]);
  });

  it("falls back to a clip after the generated span", () => {
    const leading = [
      { kind: "generated", id: "g", inSeconds: 0, outSeconds: 0.5 },
      { kind: "clip", id: "b", inSeconds: 0.9, outSeconds: 2 },
    ];
    expect(sourceProbeWindow(leading, 0, 0.5)).toEqual([0.55, 0.95]);
  });

  it("refuses a timeline with no retained clip to probe", () => {
    expect(() =>
      sourceProbeWindow([{ kind: "generated", id: "g", inSeconds: 0, outSeconds: 0.5 }], 0, 0.5),
    ).toThrow(/no .* retained clip/);
  });
});

describe("parseVolumeDb", () => {
  it("parses finite, silent and missing readings", () => {
    expect(parseVolumeDb("mean_volume: -22.5 dB")).toBe(-22.5);
    expect(parseVolumeDb("mean_volume: -inf dB")).toBe(-Infinity);
    expect(parseVolumeDb("mean_volume: n/a")).toBe(null);
    expect(parseVolumeDb("no levels here")).toBe(null);
  });
});

describe("checkSilentPreview", () => {
  it("records silent fake audio as N/A", () => {
    expect(checkSilentPreview("voice en", { loudness: { integratedLufs: null } })).toContain("N/A");
    expect(checkSilentPreview("voice en", { loudness: { integratedLufs: -70 } })).toContain("-70");
  });

  it("refuses a preview that is not silent", () => {
    expect(() => checkSilentPreview("voice en", { loudness: { integratedLufs: -16.2 } })).toThrow(
      /silent fake audio/,
    );
  });
});

describe("checkPunchInLoudness", () => {
  it("accepts retained mix outside and silence inside", () => {
    const line = checkPunchInLoudness("punch-in en", -20.5, -Infinity);
    expect(line).toContain("retained source");
  });

  it("refuses a silent stretch outside the generated span", () => {
    expect(() => checkPunchInLoudness("punch-in en", -Infinity, -Infinity)).toThrow(
      /retained source/,
    );
  });

  it("refuses a loud generated span", () => {
    expect(() => checkPunchInLoudness("punch-in en", -20.5, -30)).toThrow(/silent matched/);
  });
});

describe("assertCoverDiffers", () => {
  it("accepts a rendered cover that differs from the source frame", () => {
    expect(assertCoverDiffers("punch-in en", 12.4)).toContain("differs");
  });

  it("refuses an identical frame as no cover at all", () => {
    expect(() => assertCoverDiffers("punch-in en", Number.POSITIVE_INFINITY)).toThrow(
      /must differ/,
    );
    expect(() => assertCoverDiffers("punch-in en", 40)).toThrow(/must differ/);
  });
});
