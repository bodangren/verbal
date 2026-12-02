import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { SequenceState, Target } from "@verbal/sequence";
import { type TakeRow } from "@verbal/core/project-db";
import {
  attemptIntervals,
  buildAttempts,
  chooseAttempts,
  deriveCards,
  mapMarkerTimes,
  splitBeats,
  tokenize,
  type Beat,
  type CardPlan,
} from "@verbal/takes";
import {
  buildRecordingContext,
  cueContextOf,
  resolveBeatAnchor,
  resolveCueWordId,
  resolveSceneAnchor,
  resolveWordAnchor,
  unresolvedSceneReasons,
  type AnchorContext,
} from "./anchor-resolve";
import { makeTestProject, sampleWords, seedDraftTake, type TestProject } from "./test-project";

const EN_BEATS = [
  { id: "b0", text: "one two three four" },
  { id: "b1", text: "five six seven" },
];

const THAI_BEATS = [{ id: "b0", text: "เด็กๆ เล่น" }];

const times = (index: number) => ({ start: index * 0.5, end: index * 0.5 + 0.4 });

function step(tokenIndex: number, indexes: number[], matched = true) {
  const first = times(indexes[0] ?? 0);
  const last = times(indexes[indexes.length - 1] ?? 0);
  return {
    tokenIndex,
    takeWordIds: indexes.map((index) => `w${index}`),
    startSeconds: indexes.length === 0 ? null : first.start,
    endSeconds: indexes.length === 0 ? null : last.end,
    matched,
  };
}

function projection(indexes: number[], removed: number[] = []) {
  const removedSet = new Set(removed);
  return indexes.map((index) => ({
    key: `w${index}@${removedSet.has(index) ? "rm" : "clip"}`,
    wordId: `w${index}`,
    text: `w${index}`,
    ...times(index),
    state: (removedSet.has(index) ? "removed" : "kept") as "kept" | "removed",
    itemId: removedSet.has(index) ? "rm" : "clip",
    paragraphStart: index === 0,
    origin: "source" as const,
  }));
}

function beatPlayback(
  tokenMap: ReturnType<typeof step>[],
  issue?: "beat-skipped" | "ambiguous-attempt",
) {
  return { attempt: issue === undefined ? 1 : null, tokenMap, ...(issue === undefined ? {} : { issue }) };
}

function context(overrides: Partial<AnchorContext> = {}): AnchorContext {
  const state: SequenceState = {
    sequenceId: "seq-1",
    sourceId: "src-1",
    sourceDurationSeconds: 20,
    items: [],
    paragraphBreaks: [],
  };
  return {
    kind: "recording",
    sourceId: "src-1",
    scriptRevision: "rev-1",
    language: "en",
    transcriptVersion: 1,
    beats: EN_BEATS,
    state,
    projection: projection([0, 1, 2, 3, 4, 5, 6]),
    playback: new Map([
      ["b0", beatPlayback([step(0, [0]), step(1, [1]), step(2, [2]), step(3, [3])])],
      ["b1", beatPlayback([step(0, [4]), step(1, [5]), step(2, [6])])],
    ]),
    ...overrides,
  };
}

const beatAnchor = (overrides: Record<string, unknown> = {}) => ({
  kind: "beats" as const,
  scriptRevision: "rev-1",
  startBeatId: "b0",
  endBeatId: "b0",
  ...overrides,
});

describe("resolveBeatAnchor: D7 resolution table", () => {
  it("resolves two matched tokens to the first start word and the last end word", () => {
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 2 }), context());
    expect(result).toEqual({
      ok: true,
      startSeconds: 0,
      endSeconds: 1.4,
      startWordId: "w0",
      endWordId: "w2",
    });
  });

  it("uses the first and last word of a join (one token to three take words)", () => {
    const ctx = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [0, 1, 2]), step(1, [3])])],
      ]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 0 }), ctx);
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w2" });
  });

  it("picks the occurrence named by the index when a token repeats", () => {
    const ctx = context({
      beats: [{ id: "b0", text: "go go go" }],
      playback: new Map([
        ["b0", beatPlayback([step(0, [0]), step(1, [1]), step(2, [2])])],
      ]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 1, endTokenIndex: 1 }), ctx);
    expect(result).toMatchObject({ ok: true, startWordId: "w1", endWordId: "w1" });
  });

  it("tries the next matched token when the start token is unmatched", () => {
    const ctx = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [], false), step(1, [1])])],
      ]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 1 }), ctx);
    expect(result).toMatchObject({ ok: true, startWordId: "w1" });
  });

  it("returns token-missing when no later token in the beat matches", () => {
    const ctx = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [], false), step(1, [], false)])],
      ]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 1 }), ctx);
    expect(result).toEqual({ ok: false, reason: "token-missing" });
  });

  it("tries the previous matched token when the end token is unmatched", () => {
    const ctx = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [0]), step(1, [1]), step(2, [], false)])],
      ]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 2 }), ctx);
    expect(result).toMatchObject({ ok: true, endWordId: "w1" });
  });

  it("returns end-token-missing when no earlier token in the end beat matches", () => {
    const ctx = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [0])])],
        ["b1", beatPlayback([step(0, [], false), step(1, [], false)])],
      ]),
    });
    const result = resolveBeatAnchor(
      beatAnchor({ startBeatId: "b0", endBeatId: "b1", startTokenIndex: 0, endTokenIndex: 1 }),
      ctx,
    );
    expect(result).toEqual({ ok: false, reason: "end-token-missing" });
  });

  it("refuses reversed indexes inside one beat", () => {
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 2, endTokenIndex: 1 }), context());
    expect(result).toEqual({ ok: false, reason: "invalid-anchor" });
  });

  it("refuses a start beat that comes after the end beat", () => {
    const result = resolveBeatAnchor(
      beatAnchor({ startBeatId: "b1", endBeatId: "b0", startTokenIndex: 0, endTokenIndex: 0 }),
      context(),
    );
    expect(result).toEqual({ ok: false, reason: "invalid-anchor" });
  });

  it("refuses a missing beat id", () => {
    const result = resolveBeatAnchor(beatAnchor({ startBeatId: "missing" }), context());
    expect(result).toEqual({ ok: false, reason: "invalid-anchor" });
  });

  it("refuses a stale script revision without remapping by position", () => {
    const result = resolveBeatAnchor(beatAnchor({ scriptRevision: "rev-old" }), context());
    expect(result).toEqual({ ok: false, reason: "stale-script" });
  });

  it("reports a skipped beat as beat-skipped", () => {
    const ctx = context({
      playback: new Map([["b0", beatPlayback([], "beat-skipped")]]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0 }), ctx);
    expect(result).toEqual({ ok: false, reason: "beat-skipped" });
  });

  it("reports two playing attempts as ambiguous-attempt", () => {
    const ctx = context({
      playback: new Map([["b0", beatPlayback([step(0, [0])], "ambiguous-attempt")]]),
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0 }), ctx);
    expect(result).toEqual({ ok: false, reason: "ambiguous-attempt" });
  });

  it("reports both anchor words removed as words-removed", () => {
    const ctx = context({ projection: projection([0, 1, 2], [0, 2]) });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 2 }), ctx);
    expect(result).toEqual({ ok: false, reason: "words-removed" });
  });

  it("keeps the end word when an ordinary cut removes the start word", () => {
    const ctx = context({ projection: projection([0, 1, 2], [0]) });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 2 }), ctx);
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w2" });
  });

  it("reports a punch-in replaced word as replaced-words", () => {
    const ctx = context({
      replacedWordKeys: new Set(["w0@removed-1"]),
      projection: [
        ...projection([1, 2]),
        { ...projection([0])[0]!, key: "w0@removed-1", state: "removed" as const, itemId: "removed-1", origin: "source" as const },
      ],
    });
    const result = resolveBeatAnchor(beatAnchor({ startTokenIndex: 0, endTokenIndex: 2 }), ctx);
    expect(result).toEqual({ ok: false, reason: "replaced-words" });
  });

  it("reports no-script-context when no take owns the active source", () => {
    const result = resolveBeatAnchor(beatAnchor(), null);
    expect(result).toEqual({ ok: false, reason: "no-script-context" });
  });

  it("defaults an absent start index to 0 and an absent end index to the last token", () => {
    const result = resolveBeatAnchor(beatAnchor(), context());
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w3" });
  });

  it("defaults the end index from Thai tokenization, including the repeat mark", () => {
    const last = tokenize(THAI_BEATS[0]!.text, "th").length - 1;
    expect(last).toBe(2);
    const ctx = context({
      language: "th",
      beats: THAI_BEATS,
      playback: new Map([
        ["b0", beatPlayback([step(0, [0]), step(1, [1]), step(2, [2])])],
      ]),
    });
    const result = resolveBeatAnchor(beatAnchor(), ctx);
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w2" });
  });

});

describe("word anchors", () => {
  const wordAnchor = (overrides: Record<string, unknown> = {}) => ({
    kind: "words" as const,
    sourceId: "",
    transcriptVersion: 0,
    startWordId: "w0",
    endWordId: "w2",
    ...overrides,
  });

  it("binds a schema 1 anchor in memory when both word ids exist", () => {
    const result = resolveWordAnchor(wordAnchor(), context());
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w2" });
  });

  it("returns unbound-words when an id does not exist in the transcript version", () => {
    const result = resolveWordAnchor(wordAnchor({ endWordId: "w99" }), context());
    expect(result).toEqual({ ok: false, reason: "unbound-words" });
  });

  it("returns stale-words when a bound anchor names another source or version", () => {
    expect(resolveWordAnchor(wordAnchor({ sourceId: "other" }), context())).toEqual({
      ok: false,
      reason: "stale-words",
    });
    expect(resolveWordAnchor(wordAnchor({ transcriptVersion: 2 }), context())).toEqual({
      ok: false,
      reason: "stale-words",
    });
  });

  it("resolves a bound anchor with a matching source and version", () => {
    const result = resolveWordAnchor(
      wordAnchor({ sourceId: "src-1", transcriptVersion: 1 }),
      context(),
    );
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w2" });
  });

  it("returns recording-words for a preview context", () => {
    const result = resolveWordAnchor(wordAnchor(), context({ kind: "preview" }));
    expect(result).toEqual({ ok: false, reason: "recording-words" });
  });

  it("returns replaced-words for a word inside a live punch-in (A12)", () => {
    const result = resolveWordAnchor(
      wordAnchor(),
      context({ replacedWordKeys: new Set(["w0@clip"]) }),
    );
    expect(result).toEqual({ ok: false, reason: "replaced-words" });
    expect(
      resolveWordAnchor(wordAnchor(), context({ replacedWordKeys: new Set(["w9@clip"]) })),
    ).toMatchObject({ ok: true });
  });

  it("dispatches both anchor kinds through resolveSceneAnchor", () => {
    expect(resolveSceneAnchor(wordAnchor(), context())).toMatchObject({ ok: true });
    expect(resolveSceneAnchor(beatAnchor(), context())).toMatchObject({ ok: true });
  });
});

describe("beat cues", () => {
  const cue = (overrides: Record<string, unknown> = {}) => ({
    cueBeatId: "b0",
    cueTokenIndex: 1,
    cueScriptRevision: "rev-1",
    ...overrides,
  });

  it("resolves a cue through the same token map", () => {
    expect(resolveCueWordId(cue(), context())).toEqual({ ok: true, wordId: "w1" });
  });

  it("returns stale-cue when the cue revision is missing or different", () => {
    expect(resolveCueWordId(cue({ cueScriptRevision: undefined }), context())).toEqual({
      ok: false,
      reason: "stale-cue",
    });
    expect(resolveCueWordId(cue({ cueScriptRevision: "rev-old" }), context())).toEqual({
      ok: false,
      reason: "stale-cue",
    });
  });

  it("returns token-missing for a cue token after the last token", () => {
    expect(resolveCueWordId(cue({ cueTokenIndex: 99 }), context())).toEqual({
      ok: false,
      reason: "token-missing",
    });
  });

  it("returns stale-cue without a context", () => {
    expect(resolveCueWordId(cue(), null)).toEqual({ ok: false, reason: "stale-cue" });
  });

  it("passes the attempt issue into the prop cue context (A08)", () => {
    const ambiguous = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [0]), step(1, [1])], "ambiguous-attempt")],
      ]),
    });
    expect(cueContextOf(ambiguous)?.beatIssues?.get("b0")).toBe("ambiguous-attempt");
  });

  it("returns stale-cue first when the revision is stale and the attempt is ambiguous (B01)", () => {
    const ambiguous = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [0]), step(1, [1])], "ambiguous-attempt")],
      ]),
    });
    expect(resolveCueWordId(cue({ cueScriptRevision: "rev-old" }), ambiguous)).toEqual({
      ok: false,
      reason: "stale-cue",
    });
  });

  it("drops a beat cue on an ambiguous attempt (A08)", () => {
    const ambiguous = context({
      playback: new Map([
        ["b0", beatPlayback([step(0, [0]), step(1, [1])], "ambiguous-attempt")],
      ]),
    });
    expect(resolveCueWordId(cue(), ambiguous)).toEqual({
      ok: false,
      reason: "ambiguous-attempt",
    });
  });
});

describe("unresolvedSceneReasons", () => {
  it("names each unresolved scene with its reason", () => {
    const document = {
      schemaVersion: 2,
      scenes: [
        { id: "s1", anchor: beatAnchor({ scriptRevision: "rev-old" }), visual: "talk", layer: "full-frame", locked: true },
        { id: "s2", anchor: beatAnchor(), visual: "talk", layer: "full-frame" },
      ],
    };
    const reasons = unresolvedSceneReasons(document as never, context());
    expect(reasons.get("s1")).toBe("stale-script");
    expect(reasons.has("s2")).toBe(false);
  });
});

const draftProjects: TestProject[] = [];

afterEach(() => {
  while (draftProjects.length > 0) draftProjects.pop()!.cleanup();
});

function seedDraft(script: string, takes: { words: string[] }[], language: "en" | "th" = "en") {
  const seeded = seedDraftTake({ script, takes, language });
  draftProjects.push(seeded.project);
  return seeded;
}

function makeProjectWithWords(): TestProject {
  const project = makeTestProject({
    media: { fileName: "take.mp4", durationSeconds: 10 },
    words: sampleWords(["one", "two"]),
  });
  draftProjects.push(project);
  return project;
}

function takePlan(project: TestProject, takeId: string, scriptRevision: string, beats: Beat[]): CardPlan {
  const db = project.open();
  try {
    const take = db.take(takeId) as TakeRow;
    const transcript = db.transcriptVersion(project.sourceId!, 1)!;
    const source = db.source(project.sourceId!)!;
    const markers = db.markers(takeId).map((marker) => ({
      kind: marker.kind,
      beatId: marker.beatId,
      attempt: marker.attempt,
      recordedSeconds: marker.recordedSeconds,
    }));
    const mapped = mapMarkerTimes(markers, take.recordedSeconds, source.durationSeconds);
    const checked = attemptIntervals(mapped, source.durationSeconds);
    if (!checked.ok) throw new Error(checked.reason);
    const input = checked.unmarked
      ? { beats, words: transcript.words, sourceSeconds: source.durationSeconds, language: "en" as const, unmarked: true as const }
      : {
          beats,
          words: transcript.words,
          sourceSeconds: source.durationSeconds,
          language: "en" as const,
          intervals: checked.intervals.map((interval, index) => ({
            beatId: mapped[index]!.beatId,
            attempt: mapped[index]!.attempt,
            start: interval.start,
            end: interval.end,
          })),
        };
    const attempts = buildAttempts(input);
    return { takeId, scriptRevision, beats: chooseAttempts(beats, attempts), attempts };
  } finally {
    db.close();
  }
}

function currentState(project: TestProject) {
  const db = project.open();
  try {
    return db.sequenceHistory(project.sourceId!)!.state;
  } finally {
    db.close();
  }
}

function swapOption(project: TestProject, plan: CardPlan) {
  const cards = deriveCards({
    plan,
    state: currentState(project),
    effectiveCardOps: [],
    keepRows: [],
  });
  if (cards[0]?.options.swap[0] === undefined) {
    throw new Error(`no swap option: reasons=${JSON.stringify(plan.beats.map((b) => b.reasons))} attempts=${plan.attempts.length} cards=${cards.length}`);
  }
  return cards[0].options.swap[0];
}

function applyOp(project: TestProject, op: Record<string, unknown>) {
  const db = project.open();
  try {
    const view = db.view();
    const result = db.applyOperation(
      { opId: randomUUID(), sequenceId: view.sequenceId!, expectedRevision: view.revision, op: op as never },
      "test edit",
    );
    if (result.status !== 200) throw new Error(`operation refused: ${result.code}`);
  } finally {
    db.close();
  }
}

describe("buildRecordingContext attempts", () => {
  it("resolves against the single attempt the draft keeps", () => {
    const { project, scriptRevision } = seedDraft("one two three four.", [
      { words: ["one", "two", "three", "four"] },
    ]);
    const ctx = buildRecordingContext(project.root, project.sourceId!);
    expect(ctx).not.toBeNull();
    const result = resolveBeatAnchor(
      { kind: "beats", scriptRevision, startBeatId: "b0", endBeatId: "b0" },
      ctx,
    );
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w3" });
  });

  it("a Swap leaves one playing attempt and resolves against its words", () => {
    const script = "one two three four.";
    const { project, takeId, scriptRevision } = seedDraft(script, [
      { words: ["one", "two", "three", "four"] },
      { words: ["one", "two", "three", "four"] },
    ]);
    const plan = takePlan(project, takeId, scriptRevision, splitBeats(script, "en"));
    const option = swapOption(project, plan);
    applyOp(project, { kind: "swap", restore: option.restore, cut: option.cut });
    const ctx = buildRecordingContext(project.root, project.sourceId!);
    const result = resolveBeatAnchor(
      { kind: "beats", scriptRevision, startBeatId: "b0", endBeatId: "b0" },
      ctx,
    );
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w3" });
    expect(ctx!.playback.get("b0")?.attempt).toBe(option.attemptIndex);
    expect(option.attemptIndex).toBe(1);
  });

  it("builds a word-anchor context without a drafted take (A03)", () => {
    const project = makeProjectWithWords();
    const ctx = buildRecordingContext(project.root, project.sourceId!, {
      sequenceId: project.sequenceId!,
      revision: 0,
      transcriptVersion: 1,
    });
    expect(ctx).not.toBeNull();
    expect(ctx!.kind).toBe("recording");
    expect(ctx!.transcriptVersion).toBe(1);
    expect(ctx!.playback.size).toBe(0);
    const result = resolveWordAnchor(
      {
        kind: "words",
        sourceId: project.sourceId!,
        transcriptVersion: 1,
        startWordId: "w0",
        endWordId: "w1",
      },
      ctx,
    );
    expect(result).toMatchObject({ ok: true, startWordId: "w0", endWordId: "w1" });
    expect(
      resolveBeatAnchor({ kind: "beats", scriptRevision: "r", startBeatId: "b0", endBeatId: "b0" }, ctx),
    ).toEqual({ ok: false, reason: "no-script-context" });
  });

  it("resolves an older revision after a Swap against the attempt that played then (A04)", () => {
    const script = "one two three four.";
    const { project, takeId, scriptRevision } = seedDraft(script, [
      { words: ["one", "two", "three", "four"] },
      { words: ["one", "two", "three", "four"] },
    ]);
    const plan = takePlan(project, takeId, scriptRevision, splitBeats(script, "en"));
    const option = swapOption(project, plan);
    const dbBefore = project.open();
    let revision = 1;
    try {
      revision = dbBefore.view().revision;
    } finally {
      dbBefore.close();
    }
    applyOp(project, { kind: "swap", restore: option.restore, cut: option.cut });
    const before = buildRecordingContext(project.root, project.sourceId!, {
      sequenceId: project.sequenceId!,
      revision,
      transcriptVersion: 1,
    });
    const after = buildRecordingContext(project.root, project.sourceId!, {
      sequenceId: project.sequenceId!,
      revision: revision + 1,
      transcriptVersion: 1,
    });
    expect(before!.playback.get("b0")?.attempt).not.toBe(after!.playback.get("b0")?.attempt);
    expect(before!.state).not.toEqual(after!.state);
  });

  it("a manual restore leaves two playing attempts and is ambiguous", () => {
    const script = "one two three four.";
    const { project, takeId, scriptRevision } = seedDraft(script, [
      { words: ["one", "two", "three", "four"] },
      { words: ["one", "two", "three", "four"] },
    ]);
    const plan = takePlan(project, takeId, scriptRevision, splitBeats(script, "en"));
    const restore: Target[] = swapOption(project, plan).restore;
    applyOp(project, { kind: "restore", targets: restore });
    const ctx = buildRecordingContext(project.root, project.sourceId!);
    const result = resolveBeatAnchor(
      { kind: "beats", scriptRevision, startBeatId: "b0", endBeatId: "b0" },
      ctx,
    );
    expect(result).toEqual({ ok: false, reason: "ambiguous-attempt" });
  });
});
