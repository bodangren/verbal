import { afterEach, describe, expect, it } from "vitest";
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
import type { Operation } from "@verbal/sequence";
import type { ApiResponse } from "./jobs-api";
import { createReviewCardsApi } from "./review-cards";
import { makeTestProject, type TestProject } from "./test-project";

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

type CardBody = { takeId: string; cards: Array<{
  id: { takeId: string; scriptRevision: string; beatId: string };
  beatIndex: number;
  reasons: string[];
  open: boolean;
  closedBy: string | null;
  options: { keep: boolean; swap: unknown[]; cut: unknown };
}> };

async function cardsOf(root: string, takeId: string): Promise<CardBody> {
  const response: ApiResponse = await api.list({ root, takeId });
  if (response.status !== 200) throw new Error(`list failed: ${JSON.stringify(response.body)}`);
  return response.body as CardBody;
}

const SCRIPT = "Hello there.\nGoodbye now.";
const TWO_GOOD: TakeSpec[] = [
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b0", words: ["Hello", "there"] },
  { beatId: "b1", words: ["Goodbye", "now"] },
];

describe("review cards from the take and the sequence", () => {
  it("derives the cards from the draft transcript version", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const first = await cardsOf(project.root, takeId);
    expect(first.cards.map((card) => card.id.beatId)).toEqual(["b0"]);
    expect(first.cards[0]!.reasons).toEqual(["two-good-attempts"]);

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

  it("stores a Keep with the current fingerprint and closes the card", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const first = await cardsOf(project.root, takeId);
    const card = first.cards[0]!;

    const kept = await api.keep({
      root: project.root,
      takeId,
      scriptRevision: card.id.scriptRevision,
      beatId: card.id.beatId,
    });

    expect(kept.status).toBe(200);
    const after = (kept.body as CardBody).cards[0]!;
    expect(after).toMatchObject({ open: false, closedBy: "keep" });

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
      expect(rows[0]!.rangesFingerprint).toMatch(/^\d+-\d+(,\d+-\d+)*$/);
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
    const skipped = (await cardsOf(project.root, takeId)).cards.find(
      (card) => card.id.beatId === "b1",
    )!;
    expect(skipped.reasons).toEqual(["skipped"]);
    expect(skipped.options).toMatchObject({ keep: true, swap: [], cut: null });

    const kept = await api.keep({
      root: project.root,
      takeId,
      scriptRevision: skipped.id.scriptRevision,
      beatId: skipped.id.beatId,
    });

    expect(kept.status).toBe(200);
    expect(
      (kept.body as CardBody).cards.find((card) => card.id.beatId === "b1"),
    ).toMatchObject({ open: false, closedBy: "keep" });
  });

  it("runs Keep, manual edit, Swap, Undo and Redo through the effective history", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const first = await cardsOf(project.root, takeId);
    const card = first.cards[0]!;

    await api.keep({
      root: project.root,
      takeId,
      scriptRevision: card.id.scriptRevision,
      beatId: card.id.beatId,
    });
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "keep",
    });

    // A manual edit inside the beat's kept extent makes the Keep stale.
    const cut = card.options.cut as { targets: Array<{ itemId: string; inSeconds: number; outSeconds: number }> };
    const target = cut.targets[0]!;
    const middle = (target.inSeconds + target.outSeconds) / 2;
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
    const opened = (await cardsOf(project.root, takeId)).cards[0]!;
    expect(opened).toMatchObject({ open: true, closedBy: null });

    // The Swap that closes the card deletes the Keep row.
    const swapOption = (opened.options.swap as Array<{
      restore: unknown[];
      cut: unknown[];
    }>)[0]!;
    db = project.open();
    try {
      const view = db.view();
      const swapped = db.applyOperation(
        {
          opId: "op-swap",
          sequenceId,
          expectedRevision: view.revision,
          op: {
            kind: "swap",
            restore: swapOption.restore,
            cut: swapOption.cut,
            card: opened.id,
          } as Operation,
        },
        "Swap beat 1",
      );
      expect(swapped.status).toBe(200);
      expect(db.reviewDecisions(takeId)).toEqual([]);
    } finally {
      db.close();
    }
    expect((await cardsOf(project.root, takeId)).cards[0]).toMatchObject({
      open: false,
      closedBy: "swap",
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
    });
  });

  it("refuses an unknown or closed card id", async () => {
    const { project, takeId } = seed(SCRIPT, TWO_GOOD);
    const unknown = await api.keep({
      root: project.root,
      takeId,
      scriptRevision: "rev-unknown",
      beatId: "b9",
    });
    expect(unknown.status).toBe(422);

    const card = (await cardsOf(project.root, takeId)).cards[0]!;
    await api.keep({
      root: project.root,
      takeId,
      scriptRevision: card.id.scriptRevision,
      beatId: card.id.beatId,
    });
    const closed = await api.keep({
      root: project.root,
      takeId,
      scriptRevision: card.id.scriptRevision,
      beatId: card.id.beatId,
    });
    expect(closed.status).toBe(422);
  });
});
