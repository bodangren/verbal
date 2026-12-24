import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Operation } from "@verbal/sequence";
import {
  attemptCutStep,
  attemptIntervals,
  buildAttempts,
  isUnmarked,
  mapMarkerTimes,
  pauseCutStep,
  planDraft,
  splitBeats,
  type Beat,
  type MarkedInterval,
  type TakeWord,
} from "@verbal/takes";
import type { ApiResponse } from "./jobs-api";
import { buildCards, createReviewCardsApi } from "./review-cards";
import { createSequenceApi } from "./sequence-api";
import { makeTestProject, type TestProject } from "./test-project";
import type { SequenceView } from "@verbal/core/project-db";

type TakeSpec = { beatId: string; words: string[] };

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
});

function layout(script: string, takes: TakeSpec[], language: "en" | "th" = "en") {
  const beats = splitBeats(script, language);
  const words: TakeWord[] = [];
  takes.forEach((take, index) => {
    const base = index * 10;
    take.words.forEach((text, position) => {
      const start = base + position * 0.5;
      words.push({ text, start, end: start + 0.4 });
    });
  });
  return { beats, words, sourceSeconds: takes.length * 10 };
}

/** The marker list that gives each take spec its own 10 s interval. */
function markersFor(takes: TakeSpec[]) {
  const markers: {
    seq: number;
    kind: "start" | "next" | "retry";
    beatId: string;
    attempt: number;
    recordedSeconds: number;
  }[] = [];
  let previousBeat: string | null = null;
  let previousAttempt = 0;
  takes.forEach((take, index) => {
    const base = index * 10;
    if (index === 0) {
      markers.push({ seq: index, kind: "start", beatId: take.beatId, attempt: 1, recordedSeconds: base });
    } else if (take.beatId === previousBeat) {
      markers.push({ seq: index, kind: "retry", beatId: take.beatId, attempt: previousAttempt + 1, recordedSeconds: base });
    } else {
      markers.push({ seq: index, kind: "next", beatId: take.beatId, attempt: 1, recordedSeconds: base });
    }
    previousBeat = take.beatId;
    previousAttempt = index === 0 ? 1 : markers[index]!.attempt;
  });
  return markers;
}

type Seeded = {
  project: TestProject;
  takeId: string;
  beats: Beat[];
  sourceSeconds: number;
};

function seed(script: string, takes: TakeSpec[], language: "en" | "th" = "en"): Seeded {
  const laid = layout(script, takes, language);
  const project = makeTestProject({
    media: { fileName: "clip.mp4", durationSeconds: laid.sourceSeconds },
    words: laid.words.map((word, index) => ({ id: `w${index}`, ...word })),
    language,
  });
  projects.push(project);
  const takeId = "take-1";
  const db = project.open();
  try {
    db.recordTakeUpload({
      take: {
        id: takeId,
        uploadPath: "takes/take-1.webm",
        scriptJson: JSON.stringify(laid.beats.map((beat) => ({ beatId: beat.id, text: beat.text }))),
        language,
        recordedSeconds: laid.sourceSeconds,
      },
      markers: markersFor(takes),
    });
    db.completeStep(takeId, { step: "normalized", normalizedPath: "takes/take-1.mp4" });
    db.completeStep(takeId, { step: "registered", sourceId: project.sourceId! });
    db.completeStep(takeId, { step: "transcribed", transcriptVersion: 1 });

    const markers = db.markers(takeId).map((marker) => ({
      kind: marker.kind,
      beatId: marker.beatId,
      attempt: marker.attempt,
      recordedSeconds: marker.recordedSeconds,
    }));
    const base = {
      beats: laid.beats,
      words: laid.words,
      sourceSeconds: laid.sourceSeconds,
      language,
    };
    let input;
    if (isUnmarked(markers)) {
      input = { ...base, unmarked: true as const };
    } else {
      const mapped = mapMarkerTimes(markers, laid.sourceSeconds, laid.sourceSeconds);
      const check = attemptIntervals(mapped, laid.sourceSeconds);
      if (!check.ok) throw new Error(check.reason);
      const intervals: MarkedInterval[] = check.intervals.map((interval, index) => ({
        beatId: mapped[index]!.beatId,
        attempt: mapped[index]!.attempt,
        start: interval.start,
        end: interval.end,
      }));
      input = { ...base, intervals };
    }
    const attempts = buildAttempts(input);
    const plan = planDraft(input);
    expect(attempts.length).toBe(takes.length);
    const applied = db.applyDraft({
      takeId,
      sequenceId: project.sequenceId!,
      expectedRevision: 0,
      transcriptVersion: 1,
      steps: [
        attemptCutStep(takeId, plan.attemptRanges),
        pauseCutStep(takeId, plan.pauseRanges),
      ],
    });
    expect(applied.status).toBe(200);
  } finally {
    db.close();
  }
  return { project, takeId, beats: laid.beats, sourceSeconds: laid.sourceSeconds };
}

const api = createReviewCardsApi();

type SwapView = {
  attemptIndex: number;
  playback: { start: number; end: number };
  restore: Array<{ itemId: string; inSeconds?: number; outSeconds?: number }>;
  cut: Array<{ itemId: string; inSeconds?: number; outSeconds?: number }>;
};

type CardView = {
  id: { takeId: string; scriptRevision: string; beatId: string; attemptIndex?: number };
  beatIndex: number;
  reasons: string[];
  open: boolean;
  closedBy: string | null;
  selectedAttempt: number | null;
  options: {
    keep: boolean;
    swap: SwapView[];
    cut: { targets: Array<{ itemId: string; inSeconds?: number; outSeconds?: number }> } | null;
  };
  fix?: { kind: string; reason?: string; targets?: unknown[]; text?: string };
};

type CardBody = {
  takeId: string;
  sourceId: string | null;
  sequenceId: string | null;
  revision: number;
  cards: CardView[];
};

async function cardsOf(root: string, takeId: string): Promise<CardBody> {
  const response: ApiResponse = await api.list({ root, takeId });
  if (response.status !== 200) throw new Error(`list failed: ${JSON.stringify(response.body)}`);
  return response.body as CardBody;
}

async function keepCard(
  project: TestProject,
  takeId: string,
  body: CardBody,
  card: CardView,
  overrides: Record<string, unknown> = {},
): Promise<ApiResponse> {
  return api.keep({
    root: project.root,
    takeId,
    scriptRevision: card.id.scriptRevision,
    beatId: card.id.beatId,
    sequenceId: body.sequenceId,
    expectedRevision: body.revision,
    ...overrides,
  });
}

const SCRIPT = "Hello there.\nGoodbye now.";
const THREE_GOOD: TakeSpec[] = [
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b1", words: ["Goodbye", "now"] },
];
const TWO_GOOD: TakeSpec[] = [
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b1", words: ["Goodbye", "now"] },
];

describe("review cards from the take and the sequence", () => {
  it("carries the take, source, sequence and reviewed revision", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);

    expect(body).toMatchObject({
      takeId,
      sourceId: project.sourceId,
      sequenceId: project.sequenceId,
      revision: 1,
    });
    expect(body.cards.map((card) => card.id.beatId)).toEqual(["b0"]);
    expect(body.cards[0]!.reasons).toEqual(["two-good-attempts"]);
    expect(body.cards[0]!.selectedAttempt).toBeNull();
  });

  it("derives the cards from the draft transcript version", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const first = await cardsOf(project.root, takeId);

    const db = project.open();
    try {
      db.addTranscriptVersion(project.sourceId!, {
        engine: "newer",
        language: "en",
        words: [{ id: "x0", text: "Other", start: 0, end: 0.4 }],
      });
    } finally {
      db.close();
    }

    expect(await cardsOf(project.root, takeId)).toEqual(first);
  });

  it("offers a swap option with the attempt's playback range", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const card = (await cardsOf(project.root, takeId)).cards[0]!;

    expect(card.options.swap).toHaveLength(1);
    expect(card.options.swap[0]).toMatchObject({
      attemptIndex: 1,
      playback: { start: 0, end: 10 },
    });
  });

  it("stores a Keep with the current fingerprint and closes the card", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const first = await cardsOf(project.root, takeId);
    const card = first.cards[0]!;

    const kept = await keepCard(project, takeId, first, card);

    expect(kept.status).toBe(200);
    const after = kept.body as CardBody;
    expect(after.cards[0]).toMatchObject({ open: false, closedBy: "keep" });

    const db = project.open();
    try {
      const rows = db.reviewDecisions(takeId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        takeId,
        scriptRevision: card.id.scriptRevision,
        beatId: card.id.beatId,
        choice: "keep",
      });
      expect(rows[0]!.rangesFingerprint).toMatch(/^(\d+-\d+(,\d+-\d+)*|none)$/);
    } finally {
      db.close();
    }
  });

  it("answers 409 for a stale Keep revision and stores nothing", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const stale = await keepCard(project, takeId, body, body.cards[0]!, {
      expectedRevision: body.revision + 1,
    });

    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ code: "stale-revision", revision: body.revision });
    const db = project.open();
    try {
      expect(db.reviewDecisions(takeId)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps a skipped beat without recorded material", async () => {
    const { project, takeId } = seed(SCRIPT, [
      { beatId: "b0", words: ["Hello", "there"] },
      { beatId: "b0", words: ["Hello", "there"] },
      { beatId: "b1", words: [] },
    ]);
    const body = await cardsOf(project.root, takeId);
    const skipped = body.cards.find((card) => card.id.beatId === "b1")!;
    expect(skipped.reasons).toEqual(["skipped"]);
    expect(skipped.options).toMatchObject({ keep: true, swap: [], cut: null });

    const kept = await keepCard(project, takeId, body, skipped);

    expect(kept.status).toBe(200);
    expect(
      (kept.body as CardBody).cards.find((card) => card.id.beatId === "b1"),
    ).toMatchObject({ open: false, closedBy: "keep" });
  });

  it("refuses a Keep while the take's source is not active", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);

    const db = project.open();
    try {
      const other = db.addSource({
        contentHash: "d".repeat(64),
        path: `assets/sources/${"d".repeat(64)}.mp4`,
        mode: "copy",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 10,
        hasVideo: true,
        hasAudio: true,
      });
      db.recordTakeUpload({
        take: {
          id: "take-other",
          uploadPath: "takes/take-other.webm",
          scriptJson: '[{"beatId":"b0","text":"Hello there."}]',
          language: "en",
          recordedSeconds: 10,
        },
        markers: [],
      });
      db.completeStep("take-other", { step: "normalized", normalizedPath: "takes/take-other.mp4" });
      db.completeStep("take-other", { step: "registered", sourceId: other.source.id });
      db.activateTakeSource("take-other");
      expect(db.project().activeSourceId).toBe(other.source.id);
    } finally {
      db.close();
    }

    const refused = await keepCard(project, takeId, body, body.cards[0]!);
    expect(refused.status).toBe(422);
    expect(typeof (refused.body as { message?: unknown }).message).toBe("string");

    const rows = project.open();
    try {
      expect(rows.reviewDecisions(takeId)).toEqual([]);
    } finally {
      rows.close();
    }
  });

  it("refuses a carded operation for a take on another source", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const target = body.cards[0]!.options.cut!.targets;

    const db = project.open();
    try {
      const other = db.addSource({
        contentHash: "e".repeat(64),
        path: `assets/sources/${"e".repeat(64)}.mp4`,
        mode: "copy",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 10,
        hasVideo: true,
        hasAudio: true,
      });
      db.recordTakeUpload({
        take: {
          id: "take-other",
          uploadPath: "takes/take-other.webm",
          scriptJson: '[{"beatId":"b0","text":"Hello there."}]',
          language: "en",
          recordedSeconds: 10,
        },
        markers: [],
      });
      db.completeStep("take-other", { step: "normalized", normalizedPath: "takes/take-other.mp4" });
      db.completeStep("take-other", { step: "registered", sourceId: other.source.id });
    } finally {
      db.close();
    }

    const sequences = createSequenceApi();
    const result = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "cut",
        targets: target,
        card: {
          takeId: "take-other",
          scriptRevision: "rev-other",
          beatId: "b0",
        },
      } as Operation,
    });

    expect(result.status).toBe(422);
    expect(typeof (result.body as { message?: unknown }).message).toBe("string");
  });

  it("refuses a carded operation for a stale script revision", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const card = body.cards[0]!;

    const sequences = createSequenceApi();
    const result = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "cut",
        targets: card.options.cut!.targets,
        card: { ...card.id, scriptRevision: "rev-old" },
      } as Operation,
    });

    expect(result.status).toBe(422);
    const db = project.open();
    try {
      expect(db.view().revision).toBe(body.revision);
    } finally {
      db.close();
    }
  });

  it("refuses a carded operation for a take that is not drafted", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);

    const db = project.open();
    try {
      db.rewindTake(takeId, "transcribed");
    } finally {
      db.close();
    }

    const sequences = createSequenceApi();
    const result = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "cut",
        targets: body.cards[0]!.options.cut!.targets,
        card: body.cards[0]!.id,
      } as Operation,
    });

    expect(result.status).toBe(422);
    expect((result.body as { message?: string }).message).toMatch(/drafted/i);
  });

  it("reports the chosen attempt's number and name reasons only", async () => {
    const { project, takeId } = seed("We fly to Bangkok at five thousand dollars.", [
      { beatId: "b0", words: ["We", "fly", "to", "Chiang", "Mai", "at", "five", "thousand", "dollars"] },
      { beatId: "b0", words: ["We", "fly", "to", "Bangkok", "at", "three", "thousand"] },
    ]);

    const card = (await cardsOf(project.root, takeId)).cards[0]!;

    expect(card.reasons).toEqual(["no-good-attempt", "name"]);
  });

  it("refuses a carded cut with a target the card does not offer", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const card = body.cards[0]!;
    const db = project.open();
    let extra: { itemId: string; inSeconds: number; outSeconds: number } | null = null;
    try {
      const view = db.view();
      const offered = new Set(card.options.cut!.targets.map((target) => target.itemId));
      const clip = view.items.find(
        (item) => item.kind === "clip" && !offered.has(item.id),
      );
      extra = {
        itemId: clip!.id,
        inSeconds: (clip as { inSeconds: number }).inSeconds,
        outSeconds: (clip as { inSeconds: number }).inSeconds + 0.5,
      };
    } finally {
      db.close();
    }

    const sequences = createSequenceApi();
    const result = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "cut",
        targets: [...card.options.cut!.targets, extra!],
        card: card.id,
      } as Operation,
    });

    expect(result.status).toBe(422);
    expect((result.body as { message?: string }).message).toMatch(/targets/i);
    const after = await cardsOf(project.root, takeId);
    expect(after.revision).toBe(body.revision);
    expect(after.cards[0]).toMatchObject({ open: true, closedBy: null });
  });

  it("refuses a carded swap with another attempt's targets", async () => {
    const { project, takeId } = seed(SCRIPT, THREE_GOOD);
    const body = await cardsOf(project.root, takeId);
    const card = body.cards[0]!;
    const [first, second] = card.options.swap;
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    const sequences = createSequenceApi();
    const result = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "swap",
        restore: second!.restore,
        cut: second!.cut,
        card: { ...card.id, attemptIndex: first!.attemptIndex },
      } as Operation,
    });

    expect(result.status).toBe(422);
    expect((result.body as { message?: string }).message).toMatch(/targets|attempt/i);
    const after = await cardsOf(project.root, takeId);
    expect(after.revision).toBe(body.revision);
    expect(after.cards[0]).toMatchObject({ open: true, closedBy: null });
  });

  it("refuses a carded swap that does not name the chosen attempt", async () => {
    const { project, takeId } = seed(SCRIPT, THREE_GOOD);
    const body = await cardsOf(project.root, takeId);
    const card = body.cards[0]!;
    const option = card.options.swap[0]!;

    const sequences = createSequenceApi();
    const result = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "swap",
        restore: option.restore,
        cut: option.cut,
        card: card.id,
      } as Operation,
    });

    expect(result.status).toBe(422);
    expect((result.body as { message?: string }).message).toMatch(/attempt/i);
    const after = await cardsOf(project.root, takeId);
    expect(after.revision).toBe(body.revision);
    expect(after.cards[0]).toMatchObject({ open: true, closedBy: null });
  });

  it("applies the cut and swap targets the card offers", async () => {
    const cutSeed = seed(SCRIPT, TWO_GOOD);
    const cutBody = await cardsOf(cutSeed.project.root, cutSeed.takeId);
    const cutCard = cutBody.cards[0]!;
    const sequences = createSequenceApi();
    const cut = await sequences.post({
      root: cutSeed.project.root,
      opId: randomUUID(),
      sequenceId: cutBody.sequenceId,
      expectedRevision: cutBody.revision,
      op: {
        kind: "cut",
        targets: cutCard.options.cut!.targets,
        card: cutCard.id,
      } as Operation,
    });
    expect(cut.status).toBe(200);
    expect((await cardsOf(cutSeed.project.root, cutSeed.takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "cut",
    });

    const swapSeed = seed(SCRIPT, THREE_GOOD);
    const swapBody = await cardsOf(swapSeed.project.root, swapSeed.takeId);
    const swapCard = swapBody.cards[0]!;
    const option = swapCard.options.swap[0]!;
    const swap = await createSequenceApi().post({
      root: swapSeed.project.root,
      opId: randomUUID(),
      sequenceId: swapBody.sequenceId,
      expectedRevision: swapBody.revision,
      op: {
        kind: "swap",
        restore: option.restore,
        cut: option.cut,
        card: { ...swapCard.id, attemptIndex: option.attemptIndex },
      } as Operation,
    });
    expect(swap.status).toBe(200);
    expect((await cardsOf(swapSeed.project.root, swapSeed.takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "swap",
      selectedAttempt: option.attemptIndex,
    });
  });

  it("closes with a carded cut and refuses a decision on the closed card", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const card = body.cards[0]!;
    const sequences = createSequenceApi();

    const first = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: body.sequenceId,
      expectedRevision: body.revision,
      op: {
        kind: "cut",
        targets: card.options.cut!.targets,
        card: card.id,
      } as Operation,
    });
    expect(first.status).toBe(200);

    const after = await cardsOf(project.root, takeId);
    expect(after.cards[0]).toMatchObject({ open: false, closedBy: "cut" });

    const second = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId: after.sequenceId,
      expectedRevision: after.revision,
      op: {
        kind: "cut",
        targets: card.options.cut!.targets,
        card: card.id,
      } as Operation,
    });
    expect(second.status).toBe(422);
  });

  it("reports the selected attempt after a swap and clears it on undo", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const card = body.cards[0]!;
    const option = card.options.swap[0]!;

    const db = project.open();
    try {
      const swapped = db.applyOperation(
        {
          opId: "op-swap",
          sequenceId: body.sequenceId!,
          expectedRevision: body.revision,
          op: {
            kind: "swap",
            restore: option.restore,
            cut: option.cut,
            card: { ...card.id, attemptIndex: option.attemptIndex },
          } as Operation,
        },
        "Swap beat 1",
      );
      expect(swapped.status).toBe(200);
    } finally {
      db.close();
    }

    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "swap",
      selectedAttempt: 1,
    });

    const reopened = project.open();
    try {
      const view = reopened.view();
      reopened.applyOperation(
        { opId: "op-undo", sequenceId: view.sequenceId!, expectedRevision: view.revision, op: { kind: "undo" } },
        null,
      );
    } finally {
      reopened.close();
    }

    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: true,
      closedBy: null,
      selectedAttempt: null,
    });
  });

  it("runs Keep, manual edit, Swap, Undo and Redo through the effective history", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const first = await cardsOf(project.root, takeId);
    const card = first.cards[0]!;

    await keepCard(project, takeId, first, card);
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "keep",
    });

    // A manual edit inside the beat's kept extent makes the Keep stale.
    const cut = card.options.cut!;
    const target = cut.targets[0]!;
    const middle = ((target.inSeconds ?? 0) + (target.outSeconds ?? 0)) / 2;
    let db = project.open();
    let sequenceId: string;
    try {
      const view = db.view();
      sequenceId = view.sequenceId!;
      const edit = db.applyOperation(
        {
          opId: "op-manual",
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "cut",
            targets: [{
              itemId: target.itemId,
              inSeconds: middle - 0.1,
              outSeconds: middle + 0.1,
            }],
          },
        },
        "manual edit",
      );
      expect(edit.status).toBe(200);
    } finally {
      db.close();
    }
    const openedBody = await cardsOf(project.root, takeId);
    const opened = openedBody.cards[0]!;
    expect(opened).toMatchObject({ open: true, closedBy: null });

    // The Swap that closes the card runs through the route and deletes the Keep row.
    const swapOption = opened.options.swap[0]!;
    const sequences = createSequenceApi();
    const swapped = await sequences.post({
      root: project.root,
      opId: randomUUID(),
      sequenceId,
      expectedRevision: openedBody.revision,
      op: {
        kind: "swap",
        restore: swapOption.restore,
        cut: swapOption.cut,
        card: { ...opened.id, attemptIndex: swapOption.attemptIndex },
      } as Operation,
    });
    expect(swapped.status).toBe(200);
    db = project.open();
    try {
      expect(db.reviewDecisions(takeId)).toEqual([]);
    } finally {
      db.close();
    }
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "swap",
      selectedAttempt: swapOption.attemptIndex,
    });

    // Undo reopens the card; Redo closes it again.
    db = project.open();
    try {
      const view = db.view();
      expect(
        db.applyOperation(
          { opId: "op-undo", sequenceId, expectedRevision: view.revision, op: { kind: "undo" } },
          null,
        ).status,
      ).toBe(200);
    } finally {
      db.close();
    }
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: true,
      closedBy: null,
    });

    db = project.open();
    try {
      const view = db.view();
      expect(
        db.applyOperation(
          { opId: "op-redo", sequenceId, expectedRevision: view.revision, op: { kind: "redo" } },
          null,
        ).status,
      ).toBe(200);
    } finally {
      db.close();
    }
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "swap",
      selectedAttempt: swapOption.attemptIndex,
    });
  });

  it("refuses an unknown or closed card id", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const body = await cardsOf(project.root, takeId);
    const unknown = await keepCard(project, takeId, body, {
      ...body.cards[0]!,
      id: { ...body.cards[0]!.id, beatId: "b9" },
    });
    expect(unknown.status).toBe(422);

    await keepCard(project, takeId, body, body.cards[0]!);
    const closed = await keepCard(project, takeId, body, body.cards[0]!);
    expect(closed.status).toBe(422);
  });
});

describe("fix with my voice on review cards", () => {
  const NUMBER_SCRIPT = "Call 1999 now.";

  function numberTake(): { project: TestProject; takeId: string } {
    const { project, takeId } = seed(NUMBER_SCRIPT, [
      { beatId: "b0", words: ["Call", "2000", "now"] },
    ]);
    return { project, takeId };
  }

  it("serves the fix target, text, language and transcript version with the cards", async () => {
    const { project, takeId } = numberTake();
    const body = await cardsOf(project.root, takeId);
    const card = body.cards.find((entry) => entry.id.beatId === "b0")!;
    expect(card.open).toBe(true);
    expect(card.fix).toMatchObject({ kind: "ready", text: "1999" });
    expect(card.fix!.targets).toEqual([{ itemId: expect.any(String), inSeconds: 0.5, outSeconds: 0.9 }]);
    const raw = (await api.list({ root: project.root, takeId })) as { body: unknown };
    expect(raw.body).toMatchObject({ language: "en", transcriptVersion: 1 });
  });

  it("closes the card with a punch-in and drops the fix", async () => {
    const { project, takeId } = numberTake();
    const first = await cardsOf(project.root, takeId);
    const scriptRevision = first.cards.find((entry) => entry.id.beatId === "b0")!.id.scriptRevision;
    const db = project.open();
    try {
      const view = db.view();
      const clip = view.items.find((item) => item.kind === "clip")!;
      if (clip.kind !== "clip") throw new Error("no clip");
      const result = db.applyOperation(
        {
          opId: randomUUID(),
          sequenceId: view.sequenceId!,
          expectedRevision: view.revision,
          op: {
            kind: "punchIn",
            targets: [{ itemId: clip.id, inSeconds: 0.5, outSeconds: 0.9 }],
            assetId: "asset-1",
            heardId: "heard-1",
            transcriptVersion: 1,
            heardSettingsHash: "hash",
            text: "1999",
            cover: "auto",
            assetDurationSeconds: 1.2,
            words: [{ id: "w", text: "1999", start: 0, end: 0.5 }],
            coverSourceSeconds: 0.5,
            providerAssetId: "provider-1",
            card: { takeId, scriptRevision, beatId: "b0" },
          },
        },
        'punch in "1999"',
      );
      expect(result.status).toBe(200);
    } finally {
      db.close();
    }
    const after = await cardsOf(project.root, takeId);
    const closed = after.cards.find((entry) => entry.id.beatId === "b0")!;
    expect(closed.open).toBe(false);
    expect(closed.closedBy).toBe("punchIn");
    expect(closed.fix).toMatchObject({ kind: "off" });
  });
});

describe("card decisions after a jump with interleaved sequences (Phase 3, F10)", () => {
  // The log's `seq` is global across sequences; a card's pinned revision is the
  // sequence-local `revision`. Filtering the log by `seq <= revision` drops edits of this
  // sequence whenever another sequence wrote rows in between.
  const HASH_B = "b".repeat(64);

  /** Seeds a take, then writes three rows on a second sequence before the carded swap. */
  async function seedInterleaved() {
    const seeded = seed(SCRIPT, TWO_GOOD);
    const { project, takeId } = seeded;
    const first = await cardsOf(project.root, takeId);
    const card = first.cards[0]!;
    const option = card.options.swap[0]!;
    const db = project.open();
    try {
      db.addSource({
        contentHash: HASH_B,
        path: `assets/sources/${HASH_B}.mp4`,
        mode: "copy",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 10,
        hasVideo: true,
        hasAudio: true,
      });
      for (let index = 0; index < 3; index += 1) {
        const other = db.view();
        const clip = other.items.find(
          (item) => item.kind === "clip" && item.inSeconds <= index * 2 && item.outSeconds >= index * 2 + 1,
        )!;
        expect(
          db.applyOperation(
            {
              opId: `other-${index}`,
              sequenceId: other.sequenceId!,
              expectedRevision: other.revision,
              op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: index * 2, outSeconds: index * 2 + 1 }] },
            },
            "cut",
          ).status,
        ).toBe(200);
      }
      db.activateTakeSource(takeId);
      const swapped = db.applyOperation(
        {
          opId: "op-swap",
          sequenceId: first.sequenceId!,
          expectedRevision: first.revision,
          op: {
            kind: "swap",
            restore: option.restore,
            cut: option.cut,
            card: { ...card.id, attemptIndex: option.attemptIndex },
          } as Operation,
        },
        "Swap beat 1",
      );
      expect(swapped.status).toBe(200);
    } finally {
      db.close();
    }
    return { ...seeded, first, option };
  }

  function jump(root: string, sequenceId: string, expectedRevision: number, targetSeq: number) {
    return createSequenceApi().post({
      root,
      opId: randomUUID(),
      sequenceId,
      expectedRevision,
      op: { kind: "jump", targetSeq },
    });
  }

  it("reads the latest decision from the sequence-local log after interleaved writes", async () => {
    const { project, takeId, option } = await seedInterleaved();

    const body = await cardsOf(project.root, takeId);

    expect(body.revision).toBe(2);
    expect(body.cards[0]).toMatchObject({ open: false, closedBy: "swap", selectedAttempt: option.attemptIndex });
  });

  it("reads a pinned decision by local revision, not by global seq", async () => {
    const { project, takeId, first, option } = await seedInterleaved();
    const db = project.open();
    try {
      const take = db.take(takeId)!;
      const afterDraft = buildCards(db, take, { sequenceId: first.sequenceId!, revision: 1 });
      const afterSwap = buildCards(db, take, { sequenceId: first.sequenceId!, revision: 2 });
      if ("response" in afterDraft || "response" in afterSwap) throw new Error("the cards did not build");

      expect(afterDraft.cards[0]).toMatchObject({ open: true, closedBy: null });
      expect(afterSwap.cards[0]).toMatchObject({ open: false, closedBy: "swap", selectedAttempt: option.attemptIndex });
    } finally {
      db.close();
    }
  });

  it("reopens the card on a jump back across the swap and closes it on a jump forward", async () => {
    const { project, takeId, first, option } = await seedInterleaved();
    const sequences = createSequenceApi();
    const view = (await sequences.get({ root: project.root })).body as SequenceView;
    expect(view.history.map((row) => row.state)).toEqual(["current", "past"]);
    const [swapEntry, draftEntry] = view.history;

    const back = await jump(project.root, first.sequenceId!, view.revision, draftEntry!.seq);
    expect(back.status).toBe(200);
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({ open: true, closedBy: null, selectedAttempt: null });

    const forward = await jump(project.root, first.sequenceId!, (back.body as SequenceView).revision, swapEntry!.seq);
    expect(forward.status).toBe(200);
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "swap",
      selectedAttempt: option.attemptIndex,
    });

    // The pinned view of the jump's own rows follows the local revision too.
    const db = project.open();
    try {
      const take = db.take(takeId)!;
      const afterBack = buildCards(db, take, { sequenceId: first.sequenceId!, revision: 3 });
      const afterForward = buildCards(db, take, { sequenceId: first.sequenceId!, revision: 4 });
      if ("response" in afterBack || "response" in afterForward) throw new Error("the cards did not build");
      expect(afterBack.cards[0]).toMatchObject({ open: true, closedBy: null });
      expect(afterForward.cards[0]).toMatchObject({ open: false, closedBy: "swap" });
    } finally {
      db.close();
    }
  });
});
