import { ProjectError } from "@verbal/core";
import { ProjectDb, type TakeRow } from "@verbal/core/project-db";
import type { LogEntry, SequenceState } from "@verbal/sequence";
import {
  attemptIntervals,
  buildAttempts,
  chooseAttempts,
  countWords,
  deriveCards,
  isUnmarked,
  mapMarkerTimes,
  rangesFingerprint,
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

/** The cards of one take, as the Edit view reads them. */
export type TakeCardsBody = { takeId: string; cards: Card[] };

type BuiltCards = {
  cards: Card[];
  /** The fingerprint that a Keep would store, per beat id. */
  fingerprintOf: Map<string, string>;
};

type BuildFailure = { response: ApiResponse };

const EMPTY: BuiltCards = { cards: [], fingerprintOf: new Map() };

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

  return effective.flatMap(({ op }) =>
    (op.kind === "cut" || op.kind === "swap") && op.card !== undefined
      ? [{ kind: op.kind, card: op.card }]
      : [],
  );
}

/** Rebuilds the cards of one take from stored data only (spec D9). */
function buildCards(db: ProjectDb, take: TakeRow): BuiltCards | BuildFailure {
  if (take.sourceId === null || take.draftTranscriptVersion === null) return EMPTY;
  const source = db.source(take.sourceId);
  const transcript = db.transcriptVersion(take.sourceId, take.draftTranscriptVersion);
  if (source === null || transcript === null) return EMPTY;

  const history = db.sequenceHistory(take.sourceId);
  if (history === null) return EMPTY;

  const language = take.language !== "auto" ? take.language : transcript.language;
  if (language !== "th" && language !== "en") return EMPTY;

  const beats = readScriptSnapshot(take, language);
  if (beats === null) {
    return {
      response: {
        status: 422,
        body: { code: "invalid-script", message: "The take's script snapshot is not valid." },
      },
    };
  }

  const words = transcript.words.map((word) => ({
    text: word.text,
    start: word.start,
    end: word.end,
  }));
  const built = attemptsInputFor(db, take, source.durationSeconds, beats, words, language);
  if ("message" in built) {
    return {
      response: {
        status: 422,
        body: { code: "invalid-markers", message: built.message },
      },
    };
  }

  const attempts = buildAttempts(built.input);
  const plan: CardPlan = {
    takeId: take.id,
    scriptRevision: take.scriptRevision,
    beats: chooseAttempts(beats, attempts),
    attempts,
  };
  const state: SequenceState = history.state;
  const cards = deriveCards({
    plan,
    state,
    effectiveCardOps: effectiveCardOps(history.log),
    keepRows: db.reviewDecisions(take.id),
  });
  const fingerprintOf = new Map(
    plan.beats.map((decision) => [
      decision.beatId,
      rangesFingerprint(beatRanges(decision, attempts), state),
    ]),
  );
  return { cards, fingerprintOf };
}

/**
 * The review-card endpoints of the HTTP contract (spec D9). The route stays a
 * thin adapter, so the behaviour is tested without HTTP objects.
 */
export function createReviewCardsApi() {
  return {
    /** Returns the cards of one take at `root`. */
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
          return { status: 200, body: { takeId, cards: built.cards } };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },

    /**
     * Stores the Keep decision of one open card, with the beat's current
     * ranges fingerprint. The card id is checked against the derived cards.
     */
    async keep(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const takeId = normalizeTakeId(body.takeId);
        const scriptRevision = requireString(body.scriptRevision, "scriptRevision");
        const beatId = requireString(body.beatId, "beatId");
        const db = ProjectDb.open(root);
        try {
          const take = db.take(takeId);
          if (take === null) {
            throw new ProjectError("not-found", `no take ${takeId}`);
          }
          const built = buildCards(db, take);
          if ("response" in built) return built.response;
          const card = built.cards.find(
            (candidate) =>
              candidate.id.scriptRevision === scriptRevision &&
              candidate.id.beatId === beatId,
          );
          if (card === undefined) {
            return {
              status: 422,
              body: { code: "unknown-card", message: "The card does not exist." },
            };
          }
          if (!card.open) {
            return {
              status: 422,
              body: { code: "closed-card", message: "The card is already closed." },
            };
          }

          db.recordKeepDecision({
            takeId,
            scriptRevision,
            beatId,
            rangesFingerprint: built.fingerprintOf.get(beatId) ?? "",
          });

          const after = buildCards(db, take);
          if ("response" in after) return after.response;
          return { status: 200, body: { takeId, cards: after.cards } };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },
  };
}
