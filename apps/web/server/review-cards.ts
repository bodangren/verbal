import { ProjectError } from "@verbal/core";
import { ProjectDb, type TakeRow } from "@verbal/core/project-db";
import type { LogEntry, SequenceState, SourceWord, Target } from "@verbal/sequence";
import {
  attemptIntervals,
  buildAttempts,
  chooseAttempts,
  countWords,
  deriveCards,
  isUnmarked,
  mapMarkerTimes,
  rangesFingerprint,
  sameTargets,
  beatRanges,
  type Beat,
  type BuildAttemptsInput,
  type Card,
  type CardPlan,
  type EffectiveCardOp,
} from "@verbal/takes";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { normalizeTakeId } from "./take-api";
import { asRecord, requireAbsolutePath, requireString } from "./validation";

/** The cards of one take, bound to the sequence state the creator reviewed. */
export type TakeCardsBody = {
  takeId: string;
  sourceId: string | null;
  sequenceId: string | null;
  revision: number;
  /** The take language the cards were derived with; punch-in quotes need it. */
  language: "th" | "en" | null;
  /** The transcript version the cards were derived with. */
  transcriptVersion: number | null;
  cards: Card[];
};

type BuiltCards = {
  cards: Card[];
  /** The fingerprint that a Keep would store, per beat id. */
  fingerprintOf: Map<string, string>;
  sourceId: string | null;
  sequenceId: string | null;
  revision: number;
  state: SequenceState;
  language: "th" | "en" | null;
  transcriptVersion: number | null;
};

type BuildFailure = { response: ApiResponse };

type PlanBase = {
  take: TakeRow;
  sourceId: string | null;
  sequenceId: string | null;
  revision: number;
  state: SequenceState;
  log: readonly LogEntry[];
};

/** The inputs the draft plan needs, shared by cards and the anchor resolver. */
export type TakePlanBundle = PlanBase & {
  language: "th" | "en";
  transcriptVersion: number;
  words: SourceWord[];
  beats: Beat[];
  plan: CardPlan;
};

export type TakePlanOutcome =
  | { kind: "ok"; bundle: TakePlanBundle }
  | { kind: "empty"; base: PlanBase }
  | { kind: "response"; response: ApiResponse };

/** The media snapshot a plan must use instead of the current draft state. */
export type TakePlanAt = {
  sequenceId?: string;
  revision?: number;
  transcriptVersion?: number;
};

const EMPTY_STATE: SequenceState = {
  sequenceId: "",
  sourceId: "",
  sourceDurationSeconds: 0,
  items: [],
  paragraphBreaks: [],
};

/** Reads the stored script snapshot into beats, with the take's language. */
function readScriptSnapshot(take: TakeRow, language: "th" | "en"): Beat[] | null {
  try {
    const raw: unknown = JSON.parse(take.scriptJson);
    if (!Array.isArray(raw) || raw.length === 0) return null;
    return raw.map((entry, index) => {
      const record = entry as { beatId?: unknown; text?: unknown };
      if (typeof record.beatId !== "string" || typeof record.text !== "string") {
        throw new Error("bad beat");
      }
      return {
        id: record.beatId,
        index,
        text: record.text,
        wordCount: countWords(record.text, language),
      };
    });
  } catch {
    return null;
  }
}

/** The planner input for the take's markers, exactly as the draft job builds it. */
function attemptsInputFor(
  db: ProjectDb,
  take: TakeRow,
  sourceSeconds: number,
  beats: readonly Beat[],
  words: BuildAttemptsInput["words"],
  language: "th" | "en",
): { input: BuildAttemptsInput } | { message: string } {
  const base = { beats, words, sourceSeconds, language };
  const markers = db.markers(take.id).map((marker) => ({
    kind: marker.kind,
    beatId: marker.beatId,
    attempt: marker.attempt,
    recordedSeconds: marker.recordedSeconds,
  }));
  if (isUnmarked(markers)) {
    return { input: { ...base, unmarked: true } };
  }

  const mapped = mapMarkerTimes(markers, take.recordedSeconds, sourceSeconds);
  const check = attemptIntervals(mapped, sourceSeconds);
  if (!check.ok) return { message: check.reason };
  const intervals = check.intervals.map((interval, index) => ({
    beatId: mapped[index]!.beatId,
    attempt: mapped[index]!.attempt,
    start: interval.start,
    end: interval.end,
  }));
  return { input: { ...base, intervals } };
}

/**
 * The effective carded edits of a log. This mirrors `history.fold`'s stacks:
 * an edit pushes, an undo moves the newest edit to the redo stack, a redo
 * moves it back, and a new edit clears the redo stack.
 */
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

  return effective.flatMap(({ op }): EffectiveCardOp[] =>
    (op.kind === "cut" || op.kind === "swap") && op.card !== undefined
      ? [{ kind: op.kind, card: op.card }]
      : op.kind === "punchIn" && op.card !== undefined
        ? [{ kind: "punchIn" as const, card: op.card }]
        : [],
  );
}

/**
 * Builds one take's draft plan from stored data only (spec D9, D7).
 *
 * The anchor resolver reuses this plan so it aligns tokens against the same
 * attempts the review cards show.
 */
export function buildTakePlan(db: ProjectDb, take: TakeRow, at: TakePlanAt = {}): TakePlanOutcome {
  const history = take.sourceId === null ? null : db.sequenceHistory(take.sourceId);
  const sequenceId = at.sequenceId ?? history?.sequenceId ?? null;
  const revision = at.revision ?? history?.revision ?? 0;
  const state =
    sequenceId === null ? (history?.state ?? EMPTY_STATE) : (db.stateAt(sequenceId, revision) ?? EMPTY_STATE);
  const log = (history?.log ?? []).filter(
    (entry) => (entry.revision ?? entry.seq) <= revision,
  );
  const base: PlanBase = { take, sourceId: take.sourceId, sequenceId, revision, state, log };

  const transcriptVersion = at.transcriptVersion ?? take.draftTranscriptVersion;
  if (take.sourceId === null || transcriptVersion === null) {
    return { kind: "empty", base };
  }
  const source = db.source(take.sourceId);
  const transcript = db.transcriptVersion(take.sourceId, transcriptVersion);
  if (source === null || transcript === null || history === null) {
    return { kind: "empty", base };
  }

  const language = take.language !== "auto" ? take.language : transcript.language;
  if (language !== "th" && language !== "en") {
    return { kind: "empty", base };
  }

  const beats = readScriptSnapshot(take, language);
  if (beats === null) {
    return {
      kind: "response",
      response: {
        status: 422,
        body: { code: "invalid-script", message: "The take's script snapshot is not valid." },
      },
    };
  }

  const words = transcript.words.map((word) => ({
    id: word.id,
    text: word.text,
    start: word.start,
    end: word.end,
  }));
  const built = attemptsInputFor(db, take, source.durationSeconds, beats, words, language);
  if ("message" in built) {
    return {
      kind: "response",
      response: {
        status: 422,
        body: { code: "invalid-markers", message: built.message },
      },
    };
  }

  const attempts = buildAttempts(built.input);
  return {
    kind: "ok",
    bundle: {
      ...base,
      language,
      transcriptVersion,
      words,
      beats,
      plan: {
        takeId: take.id,
        scriptRevision: take.scriptRevision,
        beats: chooseAttempts(beats, attempts),
        attempts,
      },
    },
  };
}

/** Rebuilds the cards of one take from stored data only (spec D9). */
export function buildCards(db: ProjectDb, take: TakeRow, at: TakePlanAt = {}): BuiltCards | BuildFailure {
  const planned = buildTakePlan(db, take, at);
  if (planned.kind === "response") return { response: planned.response };
  if (planned.kind === "empty") {
    const { sourceId, sequenceId, revision, state } = planned.base;
    return { cards: [], fingerprintOf: new Map(), sourceId, sequenceId, revision, state, language: null, transcriptVersion: null };
  }

  const { bundle } = planned;
  const { plan, state } = bundle;
  const cards = deriveCards({
    plan,
    state,
    effectiveCardOps: effectiveCardOps(bundle.log),
    keepRows: db.reviewDecisions(take.id),
    fixContext: {
      beatTexts: new Map(bundle.beats.map((beat) => [beat.id, beat.text])),
      language: bundle.language,
    },
  });
  const fingerprintOf = new Map(
    plan.beats.map((decision) => [
      decision.beatId,
      rangesFingerprint(beatRanges(decision, plan.attempts), state),
    ]),
  );
  return {
    cards,
    fingerprintOf,
    sourceId: bundle.sourceId,
    sequenceId: bundle.sequenceId,
    revision: bundle.revision,
    state,
    language: bundle.language,
    transcriptVersion: bundle.transcriptVersion,
  };
}

function bodyOf(takeId: string, built: BuiltCards): TakeCardsBody {
  return {
    takeId,
    sourceId: built.sourceId,
    sequenceId: built.sequenceId,
    revision: built.revision,
    language: built.language,
    transcriptVersion: built.transcriptVersion,
    cards: built.cards,
  };
}

/** One card decision check's outcome (spec D9, S5-A03). */
export type CardDecisionCheck =
  | { ok: true; rangesFingerprint: string }
  | { ok: false; code: string; message: string };

/** The operation targets a carded Cut or Swap carries. */
export type CardTargetsOp =
  | { kind: "cut"; targets: Target[] }
  | { kind: "swap"; restore: Target[]; cut: Target[] };

export type CardDecisionInput = {
  takeId: string;
  scriptRevision: string;
  beatId: string;
  sequenceId: string;
  /** True for a Keep, which must not decide a source the Edit view does not show. */
  requireActiveSource: boolean;
  /** The chosen alternative of a Swap, from the operation's card. */
  attemptIndex?: number;
  /** The operation targets, checked against the card's offered choices. */
  op?: CardTargetsOp;
};

function refuseCard(message: string): { ok: false; code: string; message: string } {
  return { ok: false, code: "invalid-operation", message };
}

/**
 * Checks a card decision against the stored take, sequence and cards. It runs
 * inside the caller's transaction, so nothing can change between the check and
 * the decision (spec D9, S5-A03).
 */
export function checkCardDecision(
  db: ProjectDb,
  input: CardDecisionInput,
): CardDecisionCheck {
  const take = db.take(input.takeId);
  if (take === null) return refuseCard("The take does not exist.");
  if (take.sourceId === null) return refuseCard("The take has no source.");
  if (db.sequenceIdForSource(take.sourceId) !== input.sequenceId) {
    return refuseCard("The card belongs to another sequence.");
  }
  if (input.requireActiveSource && db.project().activeSourceId !== take.sourceId) {
    return refuseCard("The card's source is not active.");
  }
  if (take.scriptRevision !== input.scriptRevision) {
    return refuseCard("The script changed, so the card is not current.");
  }
  if (take.draftStep !== "drafted") return refuseCard("The take is not drafted.");

  const built = buildCards(db, take);
  if ("response" in built) {
    const body = built.response.body as { message?: unknown };
    return refuseCard(
      typeof body.message === "string" ? body.message : "The draft is not valid.",
    );
  }
  const card = built.cards.find(
    (candidate) =>
      candidate.id.scriptRevision === input.scriptRevision &&
      candidate.id.beatId === input.beatId,
  );
  if (card === undefined) return refuseCard("The card does not exist.");
  if (!card.open) return refuseCard("The card is not open.");

  if (input.op !== undefined) {
    if (input.op.kind === "cut") {
      const cut = card.options.cut;
      if (cut === null || !sameTargets(input.op.targets, cut.targets, built.state)) {
        return refuseCard("The cut targets are not the card's cut.");
      }
    } else {
      if (input.attemptIndex === undefined) {
        return refuseCard("The swap does not name the chosen attempt.");
      }
      const option = card.options.swap.find(
        (candidate) => candidate.attemptIndex === input.attemptIndex,
      );
      if (option === undefined) {
        return refuseCard("The swap does not name an offered attempt.");
      }
      if (
        !sameTargets(input.op.restore, option.restore, built.state) ||
        !sameTargets(input.op.cut, option.cut, built.state)
      ) {
        return refuseCard("The swap targets are not the offered attempt's targets.");
      }
    }
  }

  return {
    ok: true,
    rangesFingerprint: built.fingerprintOf.get(input.beatId) ?? "none",
  };
}

function readRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectError(
      "invalid-document",
      "expectedRevision must be a non-negative integer",
    );
  }
  return value;
}

/**
 * The review-card endpoints of the HTTP contract (spec D9). The route stays a
 * thin adapter, so the behaviour is tested without HTTP objects.
 */
export function createReviewCardsApi() {
  return {
    /** Returns the cards of one take at `root`, with the reviewed state. */
    async list(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const takeId = normalizeTakeId(body.takeId);
        const db = ProjectDb.open(root);
        try {
          const take = db.take(takeId);
          if (take === null) {
            throw new ProjectError("not-found", `no take ${takeId}`);
          }
          const built = buildCards(db, take);
          if ("response" in built) return built.response;
          return { status: 200, body: bodyOf(takeId, built) };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },

    /**
     * Stores the Keep decision of one open card, with the beat's current
     * fingerprint. The revision, the active source and the open card are
     * checked inside the decision transaction (spec D9, S5-A03/A04).
     */
    async keep(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const takeId = normalizeTakeId(body.takeId);
        const scriptRevision = requireString(body.scriptRevision, "scriptRevision");
        const beatId = requireString(body.beatId, "beatId");
        const sequenceId = requireString(body.sequenceId, "sequenceId");
        const expectedRevision = readRevision(body.expectedRevision);
        const db = ProjectDb.open(root);
        try {
          const take = db.take(takeId);
          if (take === null) {
            throw new ProjectError("not-found", `no take ${takeId}`);
          }
          const outcome = db.recordCardKeep(
            { takeId, scriptRevision, beatId, sequenceId, expectedRevision },
            (transaction) => {
              const checked = checkCardDecision(transaction, {
                takeId,
                scriptRevision,
                beatId,
                sequenceId,
                requireActiveSource: true,
              });
              return checked.ok
                ? { ok: true, rangesFingerprint: checked.rangesFingerprint }
                : { ok: false, code: checked.code, message: checked.message };
            },
          );
          if (outcome.status === 409) {
            return {
              status: 409,
              body: { code: "stale-revision", revision: outcome.revision },
            };
          }
          if (outcome.status === 422) {
            return { status: 422, body: { code: outcome.code, message: outcome.message } };
          }
          const after = buildCards(db, take);
          if ("response" in after) return after.response;
          return { status: 200, body: bodyOf(takeId, after) };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },
  };
}
