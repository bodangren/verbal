import { describe, expect, it } from "vitest";
import {
  apply,
  createSequence,
  type SequenceState,
  type Target,
} from "@verbal/sequence";
import type { TakeWord } from "./align";
import { buildAttempts, type Attempt, type MarkedInterval } from "./attempts";
import { splitBeats } from "./beats";
import { chooseAttempts, keptExtent, type BeatDecision, type ChoiceReason } from "./choose";
import { attemptCutStep, pauseCutStep, planDraft, type DraftPlan } from "./draft";
import { pauseRanges } from "./pauses";
import {
  beatRanges,
  decideFixOffer,
  deriveCards,
  deriveFixTarget,
  rangesFingerprint,
  sameTargets,
  toPassageRanges,
  type CardPlan,
  type EffectiveCardOp,
} from "./cards";
import type { LogEntry } from "@verbal/sequence";

type TakeSpec = { beatId: string; words: string[] };

/** Lays each take out in its own 10 s interval, one word every half second. */
function layout(script: string, takes: TakeSpec[], language = "en") {
  const beats = splitBeats(script, language);
  const words: TakeWord[] = [];
  const intervals: MarkedInterval[] = [];

  takes.forEach((take, index) => {
    const base = index * 10;
    const attempt = intervals.filter((item) => item.beatId === take.beatId).length + 1;
    intervals.push({ beatId: take.beatId, attempt, start: base, end: base + 10 });
    take.words.forEach((text, position) => {
      const start = base + position * 0.5;
      words.push({ text, start, end: start + 0.4 });
    });
  });

  const sourceSeconds = takes.length * 10;
  const input = { beats, words, sourceSeconds, intervals, language };
  const attempts = buildAttempts(input);
  const plan = planDraft(input);
  return { beats, words, intervals, attempts, plan, sourceSeconds };
}

function accepted(result: ReturnType<typeof apply>): SequenceState {
  if (!result.ok) throw new Error(`Refused: ${result.message}`);
  return result.state;
}

/** Applies the draft's attempt cut and pause cut, in order. */
function drafted(plan: DraftPlan, sourceSeconds: number): SequenceState {
  let state = createSequence("seq", "src", sourceSeconds);
  for (const build of [
    attemptCutStep("take-1", plan.attemptRanges),
    pauseCutStep("take-1", plan.pauseRanges),
  ]) {
    const step = build(state);
    if (step !== null) state = accepted(apply(state, step.op, step.opId));
  }
  return state;
}

function cardPlan(
  plan: DraftPlan,
  attempts: readonly Attempt[],
  takeId = "take-1",
  scriptRevision = "rev-1",
): CardPlan {
  return { takeId, scriptRevision, beats: plan.beats, attempts };
}

/** Walks the log as `history.fold` does, and keeps the carded edits that are effective. */
function effectiveCardOps(log: readonly LogEntry[]): EffectiveCardOp[] {
  const effective: LogEntry[] = [];
  const redo: LogEntry[] = [];
  for (const entry of log) {
    if (entry.op.kind === "undo") {
      const undone = effective.pop();
      if (undone !== undefined) redo.push(undone);
      continue;
    }
    if (entry.op.kind === "redo") {
      const redone = redo.pop();
      if (redone !== undefined) effective.push(redone);
      continue;
    }
    effective.push(entry);
    redo.length = 0;
  }
  return effective.flatMap(({ op }) =>
    (op.kind === "cut" || op.kind === "swap") && op.card !== undefined
      ? [{ kind: op.kind, card: op.card }]
      : [],
  );
}

/** True when a ranged target shares source seconds with a range. */
function overlapsTarget(target: Target, range: { start: number; end: number }): boolean {
  return (
    "inSeconds" in target &&
    target.inSeconds < range.end &&
    range.start < target.outSeconds
  );
}

const twoGoodTakes: TakeSpec[] = [
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b1", words: ["Goodbye", "now"] },
];

describe("deriveCards", () => {
  it("shows one card per beat with a reason, in beat order", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);

    const cards = deriveCards({
      plan: cardPlan(plan, attempts),
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards.map((card) => card.id.beatId)).toEqual(["b0"]);
    expect(cards[0]).toMatchObject({
      id: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
      beatIndex: 0,
      reasons: ["two-good-attempts"],
      open: true,
      closedBy: null,
    });
    expect(cards[0]!.options.keep).toBe(true);
  });

  it("gives no card to a beat with one clear good attempt", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);

    const cards = deriveCards({
      plan: cardPlan(plan, attempts),
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards.some((card) => card.id.beatId === "b1")).toBe(false);
  });

  it("shows every reason that applies", () => {
    const { plan, attempts, sourceSeconds } = layout("We fly to Bangkok at five thousand dollars.", [
      { beatId: "b0", words: ["We", "fly", "to", "Chiang", "Mai", "at", "three", "thousand", "dollars"] },
    ]);
    const state = drafted(plan, sourceSeconds);

    const cards = deriveCards({
      plan: cardPlan(plan, attempts),
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]!.reasons).toEqual(["no-good-attempt", "number", "name"]);
  });

  it("shows a number reason for a Thai take", () => {
    const { plan, attempts, sourceSeconds } = layout("ราคาห้าพันบาท", [
      { beatId: "b0", words: ["ราคา", "สามพัน", "บาท"] },
    ], "th");
    const state = drafted(plan, sourceSeconds);

    const cards = deriveCards({
      plan: cardPlan(plan, attempts),
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]!.reasons).toContain("number");
  });

  it("closes a card with a Keep row whose fingerprint matches", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const planWithCards = cardPlan(plan, attempts);
    const decision = planWithCards.beats[0]!;
    const fingerprint = rangesFingerprint(
      [{ start: decision.kept!.start, end: decision.kept!.end }],
      state,
    );

    const cards = deriveCards({
      plan: planWithCards,
      state,
      effectiveCardOps: [],
      keepRows: [{
        takeId: "take-1",
        scriptRevision: "rev-1",
        beatId: "b0",
        rangesFingerprint: fingerprint,
      }],
    });

    expect(cards[0]).toMatchObject({ open: false, closedBy: "keep" });
  });

  it("keeps a Keep closed when a manual edit changes another beat", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const planWithCards = cardPlan(plan, attempts);
    const b0 = planWithCards.beats[0]!;
    const fingerprint = rangesFingerprint(
      [{ start: b0.kept!.start, end: b0.kept!.end }],
      state,
    );
    const b1 = planWithCards.beats[1]!;
    const edited = accepted(
      apply(state, {
        kind: "cut",
        targets: [{
          itemId: state.items.find(
            (item) =>
              item.kind === "clip" &&
              item.inSeconds <= b1.kept!.start &&
              item.outSeconds >= b1.kept!.end,
          )!.id,
          inSeconds: b1.kept!.start + 0.5,
          outSeconds: b1.kept!.start + 0.6,
        }],
      }, "manual"),
    );

    const cards = deriveCards({
      plan: planWithCards,
      state: edited,
      effectiveCardOps: [],
      keepRows: [{
        takeId: "take-1",
        scriptRevision: "rev-1",
        beatId: "b0",
        rangesFingerprint: fingerprint,
      }],
    });

    expect(cards[0]).toMatchObject({ open: false, closedBy: "keep" });
  });

  it("reopens a Keep when a manual edit changes the beat's kept ranges", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const planWithCards = cardPlan(plan, attempts);
    const b0 = planWithCards.beats[0]!;
    const fingerprint = rangesFingerprint(
      [{ start: b0.kept!.start, end: b0.kept!.end }],
      state,
    );
    const clip = state.items.find(
      (item) =>
        item.kind === "clip" &&
        item.inSeconds <= b0.kept!.start &&
        item.outSeconds >= b0.kept!.end,
    );
    if (clip === undefined) throw new Error("no clip for the kept extent");
    const edited = accepted(
      apply(state, {
        kind: "cut",
        targets: [{ itemId: clip.id, inSeconds: b0.kept!.start + 0.2, outSeconds: b0.kept!.start + 0.4 }],
      }, "manual"),
    );

    const cards = deriveCards({
      plan: planWithCards,
      state: edited,
      effectiveCardOps: [],
      keepRows: [{
        takeId: "take-1",
        scriptRevision: "rev-1",
        beatId: "b0",
        rangesFingerprint: fingerprint,
      }],
    });

    expect(cards[0]).toMatchObject({ open: true, closedBy: null });
  });

  it("offers a swap per other usable attempt with valid targets", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const cards = deriveCards({
      plan: cardPlan(plan, attempts),
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    const swap = cards[0]!.options.swap;
    expect(swap).toHaveLength(1);
    expect(swap[0]).toMatchObject({
      attemptIndex: 1,
      status: "good",
      playback: { start: 0, end: 10 },
    });
    expect(swap[0]!.restore.length).toBeGreaterThan(0);
    expect(swap[0]!.cut.length).toBeGreaterThan(0);

    const result = apply(state, {
      kind: "swap",
      restore: swap[0]!.restore,
      cut: swap[0]!.cut,
    }, "op-swap");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.items).not.toEqual(state.items);
  });

  it("closes with an effective swap, reopens on undo, closes on redo", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const planWithCards = cardPlan(plan, attempts);
    const card = deriveCards({
      plan: planWithCards,
      state,
      effectiveCardOps: [],
      keepRows: [],
    })[0]!;
    const swapOp = {
      kind: "swap" as const,
      restore: card.options.swap[0]!.restore,
      cut: card.options.swap[0]!.cut,
      card: { ...card.id, attemptIndex: card.options.swap[0]!.attemptIndex },
    };
    const swapped = accepted(apply(state, swapOp, "op-swap"));
    const swapEntry: LogEntry = { seq: 1, opId: "op-swap", op: swapOp, label: "Swap beat 1" };
    const undoEntry: LogEntry = { seq: 2, opId: "op-undo", op: { kind: "undo" }, label: null };
    const redoEntry: LogEntry = { seq: 3, opId: "op-redo", op: { kind: "redo" }, label: null };

    expect(deriveCards({
      plan: planWithCards,
      state: swapped,
      effectiveCardOps: effectiveCardOps([swapEntry]),
      keepRows: [],
    })[0]).toMatchObject({ open: false, closedBy: "swap", selectedAttempt: 1 });

    const undone = deriveCards({
      plan: planWithCards,
      state,
      effectiveCardOps: effectiveCardOps([swapEntry, undoEntry]),
      keepRows: [],
    });
    expect(undone[0]).toMatchObject({ open: true, closedBy: null, selectedAttempt: null });

    expect(deriveCards({
      plan: planWithCards,
      state: swapped,
      effectiveCardOps: effectiveCardOps([swapEntry, undoEntry, redoEntry]),
      keepRows: [],
    })[0]).toMatchObject({ open: false, closedBy: "swap", selectedAttempt: 1 });
  });

  it("runs Keep, manual edit, Swap, Undo and Redo as closed, open, closed, open, closed", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const planWithCards = cardPlan(plan, attempts);
    const decision = planWithCards.beats[0]!;
    const fingerprint = rangesFingerprint(
      [{ start: decision.kept!.start, end: decision.kept!.end }],
      state,
    );
    const keepRows = [{
      takeId: "take-1",
      scriptRevision: "rev-1",
      beatId: "b0",
      rangesFingerprint: fingerprint,
    }];

    const kept = deriveCards({ plan: planWithCards, state, effectiveCardOps: [], keepRows })[0]!;
    expect(kept).toMatchObject({ open: false, closedBy: "keep" });

    const clip = state.items.find(
      (item) =>
        item.kind === "clip" &&
        item.inSeconds <= decision.kept!.start &&
        item.outSeconds >= decision.kept!.end,
    );
    if (clip === undefined) throw new Error("no clip for the kept extent");
    const edited = accepted(
      apply(state, {
        kind: "cut",
        targets: [{ itemId: clip.id, inSeconds: decision.kept!.start + 0.2, outSeconds: decision.kept!.start + 0.4 }],
      }, "manual"),
    );
    const opened = deriveCards({
      plan: planWithCards, state: edited, effectiveCardOps: [], keepRows,
    })[0]!;
    expect(opened).toMatchObject({ open: true, closedBy: null });

    // The store deletes the Keep row when the swap commits.
    const swap = opened.options.swap[0]!;
    const swapOp = {
      kind: "swap" as const,
      restore: swap.restore,
      cut: swap.cut,
      card: { ...opened.id, attemptIndex: swap.attemptIndex },
    };
    const swapped = accepted(apply(edited, swapOp, "op-swap"));
    const entry: LogEntry = { seq: 1, opId: "op-swap", op: swapOp, label: "Swap beat 1" };
    const swapCards = deriveCards({
      plan: planWithCards,
      state: swapped,
      effectiveCardOps: effectiveCardOps([entry]),
      keepRows: [],
    })[0]!;
    expect(swapCards).toMatchObject({ open: false, closedBy: "swap", selectedAttempt: swap.attemptIndex });

    const undoEntry: LogEntry = { seq: 2, opId: "op-undo", op: { kind: "undo" }, label: null };
    expect(deriveCards({
      plan: planWithCards,
      state: edited,
      effectiveCardOps: effectiveCardOps([entry, undoEntry]),
      keepRows: [],
    })[0]).toMatchObject({ open: true, closedBy: null });

    const redoEntry: LogEntry = { seq: 3, opId: "op-redo", op: { kind: "redo" }, label: null };
    expect(deriveCards({
      plan: planWithCards,
      state: swapped,
      effectiveCardOps: effectiveCardOps([entry, undoEntry, redoEntry]),
      keepRows: [],
    })[0]).toMatchObject({ open: false, closedBy: "swap" });
  });

  it("covers a manually restored other attempt in the beat's material and fingerprint", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const planWithCards = cardPlan(plan, attempts);
    const decision = planWithCards.beats[0]!;
    const attempt1 = attempts.find((item) => item.beatId === "b0" && item.attempt === 1)!;
    const attempt2 = attempts.find((item) => item.beatId === "b0" && item.attempt === 2)!;
    const extent1 = keptExtent(attempt1)!;
    const extent2 = keptExtent(attempt2)!;
    const removed = state.items.find(
      (item) =>
        item.kind === "removed" &&
        item.inSeconds <= extent1.start &&
        item.outSeconds >= extent1.end,
    );
    if (removed === undefined) throw new Error("no removed range for attempt 1");

    const restored = accepted(
      apply(state, {
        kind: "restore",
        targets: [{ itemId: removed.id, inSeconds: extent1.start, outSeconds: extent1.end }],
      }, "manual"),
    );

    const before = rangesFingerprint(beatRanges(decision, attempts), state);
    const after = rangesFingerprint(beatRanges(decision, attempts), restored);
    expect(after).not.toBe(before);

    const card = deriveCards({
      plan: planWithCards,
      state: restored,
      effectiveCardOps: [],
      keepRows: [],
    })[0]!;

    const cut = card.options.cut!.targets;
    expect(cut.some((target) => overlapsTarget(target, extent1))).toBe(true);
    expect(cut.some((target) => overlapsTarget(target, extent2))).toBe(true);

    const swap = card.options.swap[0]!;
    expect(swap.playback).toEqual({ start: 0, end: 10 });
    expect(swap.cut.some((target) => overlapsTarget(target, extent1))).toBe(false);
    expect(swap.cut.some((target) => overlapsTarget(target, extent2))).toBe(true);

    expect(apply(restored, { kind: "cut", targets: cut }, "cut-all").ok).toBe(true);
    expect(
      apply(restored, { kind: "swap", restore: swap.restore, cut: swap.cut }, "swap-one").ok,
    ).toBe(true);
  });

  it("offers valid choices for a skipped beat with speech from the real planner", () => {
    const laid = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(laid.plan, laid.sourceSeconds);
    const chosen = laid.attempts.filter((attempt) => attempt.beatId === "b0").at(-1)!;
    // The chosen attempt has speech but no room for a kept span: skipped.
    chosen.bounds = { start: chosen.start, end: chosen.start };
    const decisions = chooseAttempts(laid.beats, laid.attempts);
    expect(decisions[0]).toMatchObject({ attempt: null, kept: null, reasons: ["skipped"] });

    const card = deriveCards({
      plan: {
        takeId: "take-1",
        scriptRevision: "rev-1",
        beats: decisions,
        attempts: laid.attempts,
      },
      state,
      effectiveCardOps: [],
      keepRows: [],
    })[0]!;

    expect(card.reasons).toEqual(["skipped"]);
    expect(card.options.swap.length > 0 || card.options.cut !== null).toBe(true);
    if (card.options.cut !== null) {
      expect(
        apply(state, { kind: "cut", targets: card.options.cut.targets }, "cut-beat").ok,
      ).toBe(true);
    }
    for (const option of card.options.swap) {
      expect(
        apply(state, { kind: "swap", restore: option.restore, cut: option.cut }, "swap-beat").ok,
      ).toBe(true);
    }
  });

  it("reports the chosen attempt's number and name reasons only", () => {
    const laid = layout("We fly to Bangkok at five thousand dollars.", [
      { beatId: "b0", words: ["We", "fly", "to", "Chiang", "Mai", "at", "five", "thousand", "dollars"] },
      { beatId: "b0", words: ["We", "fly", "to", "Bangkok", "at", "three", "thousand"] },
    ]);
    const decisions = chooseAttempts(laid.beats, laid.attempts);
    const chosen = decisions[0]!;
    expect(chosen.attempt?.attempt).toBe(1);
    expect(chosen.reasons).toEqual(["no-good-attempt", "name"]);
    expect(chosen.reasons).not.toContain("number");

    const state = drafted(laid.plan, laid.sourceSeconds);
    const card = deriveCards({
      plan: { takeId: "take-1", scriptRevision: "rev-1", beats: decisions, attempts: laid.attempts },
      state,
      effectiveCardOps: [],
      keepRows: [],
    })[0]!;
    expect(card.reasons).toEqual(["no-good-attempt", "name"]);
  });

  it("enforces the reason rule instead of trusting a stale reason list", () => {
    const { plan, attempts, sourceSeconds } = layout("Hello there.\nGoodbye now.", twoGoodTakes);
    const state = drafted(plan, sourceSeconds);
    const decision = plan.beats[0]!;
    const forged: BeatDecision = {
      ...decision,
      reasons: ["two-good-attempts", "number"],
    };

    const cards = deriveCards({
      plan: { takeId: "take-1", scriptRevision: "rev-1", beats: [forged], attempts },
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards[0]!.reasons).toEqual(["two-good-attempts"]);
  });

  it("compares target lists after microsecond rounding, in any order", () => {
    const state = createSequence("s", "src", 10);
    const clip = "s:c0";

    expect(
      sameTargets(
        [{ itemId: clip, inSeconds: 1.0000004, outSeconds: 2 }],
        [{ itemId: clip, inSeconds: 1, outSeconds: 2 }],
        state,
      ),
    ).toBe(true);
    expect(
      sameTargets(
        [
          { itemId: clip, inSeconds: 1, outSeconds: 2 },
          { itemId: clip, inSeconds: 3, outSeconds: 4 },
        ],
        [
          { itemId: clip, inSeconds: 3, outSeconds: 4 },
          { itemId: clip, inSeconds: 1, outSeconds: 2 },
        ],
        state,
      ),
    ).toBe(true);
    // A whole target is the item's full span.
    expect(
      sameTargets([{ itemId: clip }], [{ itemId: clip, inSeconds: 0, outSeconds: 10 }], state),
    ).toBe(true);
    expect(
      sameTargets(
        [{ itemId: clip, inSeconds: 1, outSeconds: 2 }],
        [{ itemId: clip, inSeconds: 1, outSeconds: 3 }],
        state,
      ),
    ).toBe(false);
  });

  it("never offers an alternative without a kept extent", () => {
    const chosen = attemptOf({
      text: "Hello",
      start: 12,
      end: 12.4,
      usable: true,
      attempt: 2,
      bounds: { start: 10, end: 20 },
    });
    const validAlt = attemptOf({
      text: "Hello",
      start: 1,
      end: 1.4,
      usable: true,
      attempt: 1,
      bounds: { start: 0, end: 10 },
    });
    const nullAlt = attemptOf({
      text: "Hello",
      start: 5,
      end: 5.4,
      usable: true,
      attempt: 3,
      bounds: { start: 5, end: 5 },
    });
    const decision: BeatDecision = {
      beatId: "b0",
      beatIndex: 0,
      attempt: chosen,
      kept: { start: 11.85, end: 12.55 },
      reasons: ["two-good-attempts"],
    };
    const state: SequenceState = {
      sequenceId: "s",
      sourceId: "src",
      sourceDurationSeconds: 20,
      items: [
        { kind: "removed", id: "r1", inSeconds: 0, outSeconds: 11.85 },
        { kind: "clip", id: "c1", inSeconds: 11.85, outSeconds: 12.55 },
        { kind: "removed", id: "r2", inSeconds: 12.55, outSeconds: 20 },
      ],
      paragraphBreaks: [],
    };

    const card = deriveCards({
      plan: {
        takeId: "take-1",
        scriptRevision: "rev-1",
        beats: [decision],
        attempts: [validAlt, chosen, nullAlt],
      },
      state,
      effectiveCardOps: [],
      keepRows: [],
    })[0]!;

    expect(card.options.swap.map((option) => option.attemptIndex)).toEqual([1]);
    for (const option of card.options.swap) {
      expect(option.restore.length).toBeGreaterThan(0);
    }
  });

  it("cuts a manually restored pause inside the alternative's extent on swap", () => {
    const beats = splitBeats("Hello there.");
    const words: TakeWord[] = [
      { text: "Hello", start: 1.0, end: 1.4 },
      { text: "there", start: 2.2, end: 2.6 },
      { text: "Hello", start: 12.0, end: 12.4 },
      { text: "there", start: 12.5, end: 12.9 },
    ];
    const intervals: MarkedInterval[] = [
      { beatId: "b0", attempt: 1, start: 0, end: 10 },
      { beatId: "b0", attempt: 2, start: 10, end: 20 },
    ];
    const input = { beats, words, sourceSeconds: 20, intervals, language: "en" };
    const attempts = buildAttempts(input);
    const plan = planDraft(input);
    const draftedState = drafted(plan, 20);

    const alternative = attempts.find((attempt) => attempt.attempt === 1)!;
    const extent = keptExtent(alternative)!;
    const [pause] = pauseRanges(alternative.words, [extent]);
    expect(pause).toBeDefined();
    const removed = draftedState.items.find(
      (item) =>
        item.kind === "removed" &&
        item.inSeconds <= pause!.start &&
        item.outSeconds >= pause!.end,
    );
    if (removed === undefined) throw new Error("no removed range for the pause");

    const restored = accepted(
      apply(draftedState, {
        kind: "restore",
        targets: [{ itemId: removed.id, inSeconds: pause!.start, outSeconds: pause!.end }],
      }, "manual"),
    );
    const card = deriveCards({
      plan: {
        takeId: "take-1",
        scriptRevision: "rev-1",
        beats: plan.beats,
        attempts,
      },
      state: restored,
      effectiveCardOps: [],
      keepRows: [],
    })[0]!;
    const option = card.options.swap.find((candidate) => candidate.attemptIndex === 1)!;

    expect(option.cut.some((target) => overlapsTarget(target, pause!))).toBe(true);

    const swapped = apply(
      restored,
      { kind: "swap", restore: option.restore, cut: option.cut },
      "swap",
    );
    expect(swapped.ok).toBe(true);
    if (!swapped.ok) return;
    const pauseStillKept = swapped.state.items.some(
      (item) =>
        item.kind === "clip" && item.inSeconds < pause!.end && pause!.start < item.outSeconds,
    );
    expect(pauseStillKept).toBe(false);
  });

  it("offers Keep only to a skipped beat without recorded material", () => {
    const decision: BeatDecision = {
      beatId: "b0",
      beatIndex: 0,
      attempt: null,
      kept: null,
      reasons: ["skipped"],
    };
    const unusable = attemptOf({ text: "", start: 0, end: 0, usable: false });
    const state = createSequence("s", "src", 10);

    const cards = deriveCards({
      plan: { takeId: "take-1", scriptRevision: "rev-1", beats: [decision], attempts: [unusable] },
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards[0]!.options).toMatchObject({ keep: true, swap: [], cut: null });
    expect(rangesFingerprint([], state)).toBe("none");
  });

  it("offers Swap to a skipped beat that has speech", () => {
    const decision: BeatDecision = {
      beatId: "b0",
      beatIndex: 0,
      attempt: null,
      kept: null,
      reasons: ["skipped"],
    };
    const withSpeech = attemptOf({ text: "Hello", start: 1, end: 1.4, usable: true });
    const state: SequenceState = {
      sequenceId: "s",
      sourceId: "src",
      sourceDurationSeconds: 10,
      items: [
        { kind: "removed", id: "r", inSeconds: 0, outSeconds: 4 },
        { kind: "clip", id: "c", inSeconds: 4, outSeconds: 10 },
      ],
      paragraphBreaks: [],
    };

    const cards = deriveCards({
      plan: {
        takeId: "take-1",
        scriptRevision: "rev-1",
        beats: [decision],
        attempts: [withSpeech],
      },
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    expect(cards[0]!.options.swap).toHaveLength(1);
    expect(cards[0]!.options.swap[0]!.restore.length).toBeGreaterThan(0);
    expect(cards[0]!.options.cut).toBeNull();
  });

  it("does not offer an attempt whose swap lists are both empty", () => {
    const decision: BeatDecision = {
      beatId: "b0",
      beatIndex: 0,
      attempt: null,
      kept: null,
      reasons: ["skipped"],
    };
    const withSpeech = attemptOf({ text: "Hello", start: 0.2, end: 0.6, usable: true });
    const state = createSequence("s", "src", 10);

    const cards = deriveCards({
      plan: {
        takeId: "take-1",
        scriptRevision: "rev-1",
        beats: [decision],
        attempts: [withSpeech],
      },
      state,
      effectiveCardOps: [],
      keepRows: [],
    });

    // The attempt's own extent is the beat's material and is kept, so its
    // restore and cut lists are both empty: no Swap option. Cut still offers
    // the beat's material.
    expect(cards[0]!.options.swap).toEqual([]);
    expect(cards[0]!.options.cut).not.toBeNull();
  });
});

function attemptOf(input: {
  text: string;
  start: number;
  end: number;
  usable: boolean;
  attempt?: number;
  bounds?: { start: number; end: number };
}): Attempt {
  const words = input.text === "" ? [] : [{ text: input.text, start: input.start, end: input.end }];
  return {
    beatId: "b0",
    beatIndex: 0,
    attempt: input.attempt ?? 1,
    start: input.start,
    end: input.end,
    bounds: input.bounds ?? { start: 0, end: 4 },
    words,
    usable: input.usable,
    alignment: {
      beatId: "b0",
      index: 0,
      status: input.usable ? "good" : "skipped",
      coverage: input.usable ? 1 : 0,
      confidence: input.usable ? 1 : 0,
      startSeconds: input.usable ? input.start : null,
      endSeconds: input.usable ? input.end : null,
      spokeText: input.text,
    },
  };
}

describe("fix with my voice", () => {
  const RESTORE_ID = "11111111-2222-4333-8444-555555555555";
  const CUT_ID = "22222222-3333-4444-8555-666666666666";
  const AMBIGUOUS_MESSAGE = "This beat plays more than one attempt. Keep one attempt before you fix a word.";
  const SEPARATE_MESSAGE = "This beat has more than one separate error. Fix them manually or re-record the beat.";
  const NUMBER_GAP_MESSAGE = "The wrong number has no spoken passage. Cut or re-record the beat.";
  const NAME_GAP_MESSAGE = "The name is missing or ambiguous, so there is no unique passage to replace.";

  function fixed(script: string, takes: TakeSpec[], beatIndex = 0) {
    const { beats, attempts, plan, sourceSeconds } = layout(script, takes);
    const state = drafted(plan, sourceSeconds);
    const decision = plan.beats[beatIndex]!;
    const attempt = decision.attempt;
    if (attempt === null) throw new Error("the beat has no attempt");
    return { beats, attempts, decision, attempt, state };
  }

  function extentsOf(attempts: readonly Attempt[]): { start: number; end: number }[] {
    return attempts.flatMap((attempt) => {
      const extent = keptExtent(attempt);
      return extent === null ? [] : [extent];
    });
  }

  /** Restores one extent and cuts another, so the state plays the kept material. */
  function playOnly(
    state: SequenceState,
    keep: { start: number; end: number },
    drop: { start: number; end: number },
  ): SequenceState {
    const restoreTargets: Target[] = [];
    const cutTargets: Target[] = [];
    for (const item of state.items) {
      if (item.kind === "removed") {
        const start = Math.max(keep.start, item.inSeconds);
        const end = Math.min(keep.end, item.outSeconds);
        if (end > start) restoreTargets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
      }
      if (item.kind === "clip") {
        const start = Math.max(drop.start, item.inSeconds);
        const end = Math.min(drop.end, item.outSeconds);
        if (end > start) cutTargets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
      }
    }
    if (restoreTargets.length === 0 || cutTargets.length === 0) {
      throw new Error("the switch covers nothing");
    }
    const restored = apply(state, { kind: "restore", targets: restoreTargets }, RESTORE_ID);
    if (!restored.ok) throw new Error(`Unexpected refusal: ${restored.message}`);
    const cut = apply(restored.state, { kind: "cut", targets: cutTargets }, CUT_ID);
    if (!cut.ok) throw new Error(`Unexpected refusal: ${cut.message}`);
    return cut.state;
  }

  it("offers one short number span even when no-good-attempt also applies", () => {
    const { beats, attempts, decision, state } = fixed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    expect(decision.reasons).toContain("number");
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix.kind).toBe("ready");
    if (fix.kind !== "ready") throw new Error("expected a ready fix");
    expect(fix.text).toBe("1999");
    expect(fix.targets).toHaveLength(1);
    expect(fix.targets[0]).toMatchObject({ inSeconds: 0.5, outSeconds: 0.9 });
    expect(fix.span.takeWordIds).toHaveLength(1);
  });

  it("covers a number that spans several take words with one span", () => {
    const { beats, attempts, decision, state } = fixed("Pay twenty four now.", [
      { beatId: "b0", words: ["Pay", "twenty", "five", "now"] },
    ]);
    expect(decision.reasons).toContain("number");
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix.kind).toBe("ready");
    if (fix.kind !== "ready") throw new Error("expected a ready fix");
    expect(fix.text).toBe("twenty four");
    expect(fix.span.takeWordIds).toHaveLength(2);
  });

  it("offers a unique name substitution span", () => {
    const { beats, attempts, decision, state } = fixed("Say hello John now.", [
      { beatId: "b0", words: ["Say", "hello", "Joan", "now"] },
    ]);
    expect(decision.reasons).toContain("name");
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix.kind).toBe("ready");
    if (fix.kind !== "ready") throw new Error("expected a ready fix");
    expect(fix.text).toBe("John");
  });

  it("disables a missing name with the name sentence", () => {
    const { beats, attempts, decision, state } = fixed("Say hello John.", [
      { beatId: "b0", words: ["Say", "hello"] },
    ]);
    expect(decision.reasons).toContain("name");
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "disabled", reason: NAME_GAP_MESSAGE });
  });

  it("disables a repeated name with the name sentence", () => {
    const { beats, attempts, state } = fixed("John John.", [
      { beatId: "b0", words: ["Joan"] },
    ]);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "disabled", reason: NAME_GAP_MESSAGE });
  });

  it("disables a gap number with the gap sentence", () => {
    const { beats, attempts, decision, state } = fixed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "now"] },
    ]);
    expect(decision.reasons).toContain("number");
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "disabled", reason: NUMBER_GAP_MESSAGE });
  });

  it("disables two separate errors with the separate sentence", () => {
    const { beats, attempts, state } = fixed("Call 1999 John.", [
      { beatId: "b0", words: ["Call", "2000", "Joan"] },
    ]);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "disabled", reason: SEPARATE_MESSAGE });
  });

  it("disables two equal number expressions with the separate sentence", () => {
    const { beats, attempts, state } = fixed("1999 and 1999.", [
      { beatId: "b0", words: ["2000", "and", "2000"] },
    ]);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "disabled", reason: SEPARATE_MESSAGE });
  });

  it("disables a span over 25 words or 10 s", () => {
    const longIds = Array.from({ length: 26 }, (_, index) => `w${index}`);
    expect(
      decideFixOffer({
        spans: [
          { kind: "name", takeWordIds: longIds, startSeconds: 0, endSeconds: 12.5, text: "John" },
        ],
        gaps: [],
        attemptWordIds: [...longIds, "w26"],
        playingAttempts: 1,
      }),
    ).toEqual({
      kind: "disabled",
      reason: expect.stringContaining("25 words"),
    });
    expect(
      decideFixOffer({
        spans: [{ kind: "number", takeWordIds: ["w0"], startSeconds: 0, endSeconds: 10.5, text: "1999" }],
        gaps: [],
        attemptWordIds: ["w0", "w1"],
        playingAttempts: 1,
      }),
    ).toEqual({
      kind: "disabled",
      reason: expect.stringContaining("10 s"),
    });
  });

  it("disables an ambiguous beat before choosing any span", () => {
    expect(
      decideFixOffer({ spans: [], gaps: [], attemptWordIds: [], playingAttempts: 2 }),
    ).toEqual({ kind: "disabled", reason: AMBIGUOUS_MESSAGE });
  });

  it("disables two playing attempts without guessing", () => {    const { beats, attempts } = fixed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
      { beatId: "b0", words: ["Call", "2001", "now"] },
    ]);
    const both = extentsOf(attempts);
    expect(both).toHaveLength(2);
    const state = createSequence("s", "src", 20);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "disabled", reason: AMBIGUOUS_MESSAGE });
  });

  it("leaves the action absent for skipped and no-good beats", () => {
    const { beats, attempts } = fixed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const state = createSequence("s", "src", 20);
    const beatTexts = new Map([["b0", beats[0]!.text]]);
    for (const reasons of [["skipped"], ["no-good-attempt"]] as ChoiceReason[][]) {
      const cards = deriveCards({
        plan: {
          takeId: "take-1",
          scriptRevision: "rev-1",
          beats: [
            {
              beatId: "b0",
              beatIndex: 0,
              attempt: null,
              kept: null,
              reasons,
            },
          ],
          attempts,
        },
        state,
        effectiveCardOps: [],
        keepRows: [],
        fixContext: { beatTexts, language: "en" },
      });
      expect(cards).toHaveLength(1);
      expect(cards[0]!.fix).toEqual({ kind: "off" });
    }
  });

  it("leaves the action absent when the span replaces the whole beat", () => {
    const { beats, attempts, state } = fixed("John Smith.", [
      { beatId: "b0", words: ["Joan"] },
    ]);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state,
    });
    expect(fix).toEqual({ kind: "off" });
  });

  it("derives the Fix from the playing attempt after a manual restore and cut", () => {
    const { beats, attempts, decision, state } = fixed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
      { beatId: "b0", words: ["Call", "2001", "now"] },
    ]);
    const chosen = decision.attempt;
    if (chosen === null) throw new Error("the beat has no attempt");
    const other = attempts.find(
      (attempt) => attempt.beatId === "b0" && attempt.usable && attempt.attempt !== chosen.attempt,
    );
    if (other === undefined) throw new Error("the beat has no second attempt");
    const chosenExtent = keptExtent(chosen);
    const otherExtent = keptExtent(other);
    if (chosenExtent === null || otherExtent === null) throw new Error("an extent is missing");
    const restoreTargets: { itemId: string; inSeconds: number; outSeconds: number }[] = [];
    const cutTargets: { itemId: string; inSeconds: number; outSeconds: number }[] = [];
    for (const item of state.items) {
      if (item.kind === "removed") {
        const start = Math.max(otherExtent.start, item.inSeconds);
        const end = Math.min(otherExtent.end, item.outSeconds);
        if (end > start) restoreTargets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
      }
      if (item.kind === "clip") {
        const start = Math.max(chosenExtent.start, item.inSeconds);
        const end = Math.min(chosenExtent.end, item.outSeconds);
        if (end > start) cutTargets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
      }
    }
    expect(restoreTargets.length).toBeGreaterThan(0);
    expect(cutTargets.length).toBeGreaterThan(0);
    const restored = apply(state, { kind: "restore", targets: restoreTargets }, RESTORE_ID);
    if (!restored.ok) throw new Error(`Unexpected refusal: ${restored.message}`);
    const cut = apply(restored.state, { kind: "cut", targets: cutTargets }, CUT_ID);
    if (!cut.ok) throw new Error(`Unexpected refusal: ${cut.message}`);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state: cut.state,
    });
    expect(fix.kind).toBe("ready");
    if (fix.kind !== "ready") throw new Error("expected a ready fix");
    expect(fix.text).toBe("1999");
    for (const target of fix.targets) {
      if (!("inSeconds" in target)) throw new Error("expected a ranged target");
      expect(target.inSeconds).toBeGreaterThanOrEqual(otherExtent.start);
      expect(target.outSeconds).toBeLessThanOrEqual(otherExtent.end);
    }
  });

  it("derives the error spans from the attempt that plays now", () => {
    const { beats, attempts, decision, state } = fixed("Call 1999 John.", [
      { beatId: "b0", words: ["Call", "2000", "John"] },
      { beatId: "b0", words: ["Call", "1999", "Joan"] },
    ]);
    const chosen = decision.attempt;
    if (chosen === null) throw new Error("the beat has no attempt");
    const other = attempts.find(
      (attempt) => attempt.beatId === "b0" && attempt.usable && attempt.attempt !== chosen.attempt,
    );
    if (other === undefined) throw new Error("the beat has no second attempt");
    const chosenExtent = keptExtent(chosen);
    const otherExtent = keptExtent(other);
    if (chosenExtent === null || otherExtent === null) throw new Error("an extent is missing");
    const switched = playOnly(state, otherExtent, chosenExtent);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state: switched,
    });
    expect(fix.kind).toBe("ready");
    if (fix.kind !== "ready") throw new Error("expected a ready fix");
    const otherText = other.words.map((word) => word.text).join(" ");
    if (otherText.includes("Joan")) {
      expect(fix.text).toBe("John");
    } else {
      expect(fix.text).toBe("1999");
    }
    for (const target of fix.targets) {
      if (!("inSeconds" in target)) throw new Error("expected a ranged target");
      expect(target.inSeconds).toBeGreaterThanOrEqual(otherExtent.start);
      expect(target.outSeconds).toBeLessThanOrEqual(otherExtent.end);
    }
  });

  it("disables a playing attempt with two distinct errors", () => {
    const { beats, attempts, decision, state } = fixed("Call 1999 John.", [
      { beatId: "b0", words: ["Call", "2000", "John"] },
      { beatId: "b0", words: ["Call", "2001", "Joan"] },
    ]);
    const chosen = decision.attempt;
    if (chosen === null) throw new Error("the beat has no attempt");
    expect(chosen.words.map((word) => word.text)).toContain("2000");
    const other = attempts.find(
      (attempt) => attempt.beatId === "b0" && attempt.usable && attempt.attempt !== chosen.attempt,
    );
    if (other === undefined) throw new Error("the beat has no second attempt");
    const chosenExtent = keptExtent(chosen);
    const otherExtent = keptExtent(other);
    if (chosenExtent === null || otherExtent === null) throw new Error("an extent is missing");
    const switched = playOnly(state, otherExtent, chosenExtent);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state: switched,
    });
    expect(fix).toEqual({ kind: "disabled", reason: SEPARATE_MESSAGE });
  });

  it("resolves no passage for a whole-item target without a range", () => {
    const state = createSequence("s", "src", 10);
    expect(toPassageRanges(state, [{ itemId: "s:c0" }])).toBeNull();
    const ranged = toPassageRanges(state, [{ itemId: "s:c0", inSeconds: 0.5, outSeconds: 0.9 }]);
    expect(ranged).toHaveLength(1);
    expect(ranged![0]).toMatchObject({ itemId: "s:c0", from: 500000, to: 900000 });
  });

  it("leaves the action absent when the error span is only partly kept", () => {    const { beats, attempts, attempt, state } = fixed("Call 1999 now.", [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    const wrong = attempt.words[1];
    if (wrong === undefined) throw new Error("the take has no wrong number");
    const middle = (wrong.start + wrong.end) / 2;
    const clip = state.items.find(
      (item) =>
        item.kind === "clip" && item.inSeconds <= wrong.start && wrong.end <= item.outSeconds,
    );
    if (clip === undefined) throw new Error("the wrong number is not kept");
    const cut = apply(
      state,
      { kind: "cut", targets: [{ itemId: clip.id, inSeconds: wrong.start, outSeconds: middle }] },
      CUT_ID,
    );
    if (!cut.ok) throw new Error(`Unexpected refusal: ${cut.message}`);
    const fix = deriveFixTarget({
      beatText: beats[0]!.text,
      language: "en",
      attempts,
      beatId: "b0",
      state: cut.state,
    });
    expect(fix).toEqual({ kind: "off" });
  });
});
