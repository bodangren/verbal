import { ProjectError } from "@verbal/core";
import type { JobRegistry } from "@verbal/core";
import { detectProposals, type CleanupProposal } from "@verbal/cleanup";
import {
  OLD_PROJECT_MESSAGE,
  ProjectDb,
  checkLinkedSource,
  type ApplyOutcome,
  type HearOperationRow,
  type SequenceView,
} from "@verbal/core/project-db";
import type {
  CleanupBinding,
  CutOperation,
  InspectorPresentation,
  JumpRequest,
  Operation,
  OperationRequest,
  Point,
  ProjectedWord,
  PunchInOperation,
  SequenceState,
  SourceWord,
  StoredPunchInOperation,
  Target,
} from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";
import {
  apply,
  inspectorLabel,
  recordedCutInput,
  resolveCut,
  validateJumpRequest,
  validateRequest,
} from "@verbal/sequence";
import { failure } from "./api-errors";
import { checkCardFix } from "./card-fix";
import { hearDurationSentence, HEAR_MAX_CLIP_SECONDS, textHashFor } from "./hear-job";
import type { ApiResponse } from "./jobs-api";
import { getJobRegistry } from "./registry";
import { resolveMatchedAsset } from "./matched-asset";
import { createSpeechRuntime } from "./speech-provider";
import { withProjectLock } from "./project-lock";
import { checkCardDecision } from "./review-cards";
import { asRecord, requireAbsolutePath } from "./validation";

/** The largest POST body for one operation request (spec "HTTP contract"). */
export const SEQUENCE_BODY_LIMIT_BYTES = 256 * 1024;

/** The most characters that the reason of one edit holds. */
const MAX_REASON_CHARACTERS = 200;

/** The answer to a reason that breaks the rule of `readReason`, or that an edit cannot take. */
export const INVALID_REASON: ApiResponse = {
  status: 400,
  body: {
    code: "invalid-reason",
    message:
      "A reason has 1 to 200 characters and no control character. Undo and redo take no reason.",
  },
};

/** The trimmed reason of an edit, or null when the value is not a valid reason. */
export function readReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const reason = value.trim();
  const characters = [...reason];
  const control = characters.some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
  return characters.length >= 1 && characters.length <= MAX_REASON_CHARACTERS && !control
    ? reason
    : null;
}

function stripClientPunchInFacts(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const request = body as Record<string, unknown>;
  const op = request["op"];
  if (typeof op !== "object" || op === null || Array.isArray(op)) return body;
  const operation = op as Record<string, unknown>;
  if (operation["kind"] !== "punchIn") return body;
  const clientOperation = { ...operation };
  delete clientOperation["assetDurationSeconds"];
  delete clientOperation["words"];
  delete clientOperation["coverSourceSeconds"];
  delete clientOperation["providerAssetId"];
  return { ...request, op: clientOperation };
}

/** The number of word texts a label shows before it ends with an ellipsis. */
const LABEL_WORD_LIMIT = 3;

/**
 * True when a word's midpoint lies in `[inSeconds, outSeconds)`, by the whole
 * microsecond rule of the cut: a word belongs when `2·in <= start + end < 2·out`,
 * with every time in whole microseconds (`project()` in the sequence package).
 */
function wordInRange(
  word: { start: number; end: number },
  inSeconds: number,
  outSeconds: number,
): boolean {
  const micro = (seconds: number): number => Math.round(seconds * 1_000_000);
  const midpoint = micro(word.start) + micro(word.end);
  return midpoint >= 2 * micro(inSeconds) && midpoint < 2 * micro(outSeconds);
}

/** The texts of the kept words whose midpoint lies inside one target range. */
function targetWords(view: SequenceView, target: Target): string[] {
  if (!("inSeconds" in target)) return [];
  return view.projection
    .filter(
      (word) =>
        word.state === "kept" &&
        word.itemId === target.itemId &&
        wordInRange(word, target.inSeconds, target.outSeconds),
    )
    .map((word) => word.text);
}

/** The texts of the removed words that the targets of a restore name. */
function restoreWords(view: SequenceView, targets: readonly Target[]): string[] {
  return targets.flatMap((target) =>
    view.projection
      .filter((word) => {
        if (word.state !== "removed" || word.itemId !== target.itemId) return false;
        if (!("inSeconds" in target)) return true;
        return wordInRange(word, target.inSeconds, target.outSeconds);
      })
      .map((word) => word.text),
  );
}

function joinWordTexts(texts: readonly string[]): string {
  const thai = /\p{Script=Thai}/u;
  return texts.reduce((joined, text, index) => {
    if (index === 0) return text;
    const previous = texts[index - 1] ?? "";
    const separator = thai.test(previous.slice(-1)) && thai.test(text.slice(0, 1)) ? "" : " ";
    return `${joined}${separator}${text}`;
  }, "");
}

/** `alpha beta …` when more words follow, `alpha beta` otherwise. */
function quotedWords(texts: readonly string[]): string {
  const shown = joinWordTexts(texts.slice(0, LABEL_WORD_LIMIT));
  return texts.length > LABEL_WORD_LIMIT ? `${shown} …` : shown;
}

/** `cut "alpha beta"`, or the verb alone when no word falls in the ranges. */
function editLabel(
  kind: "cut" | "move" | "restore" | "swap",
  texts: readonly string[],
): string {
  if (texts.length === 0) return kind;
  return `${kind} "${quotedWords(texts)}"`;
}

/** A card's beat number for people, one-based, or null for an unknown id. */
function beatNumberOf(beatId: string): number | null {
  const match = /^b(\d+)$/.exec(beatId);
  return match === null ? null : Number(match[1]) + 1;
}

/** `Swap beat 3` or `Cut beat 3`; null when the card id is not a beat id. */
function cardLabel(kind: "Swap" | "Cut", beatId: string): string | null {
  const number = beatNumberOf(beatId);
  return number === null ? null : `${kind} beat ${number}`;
}

/** A Hear refusal for an Insert: the route answers 409, or 422 for an over-long clip. */
export type HearInsertRefusal = {
  status: 409 | 422;
  code:
    | "heard-not-ready"
    | "heard-expired"
    | "heard-mismatch"
    | "stale-transcript"
    | "asset-missing"
    | "limit-duration";
  message: string;
};

/**
 * Fills a client punch-in with the server-owned facts of its Hear record
 * (spec D9, D13). Client values stay dropped: only the row may fill them. A
 * changed setting, a retranscription or a missing asset refuses with
 * `heard-mismatch`; a changed revision or an expired row refuses with
 * `heard-expired`; a running or failed Hear refuses with `heard-not-ready`.
 */
export async function fillPunchInFromHear(input: {
  db: ProjectDb;
  registry: JobRegistry;
  root: string;
  op: PunchInOperation;
  opId: string;
}): Promise<{ ok: true; op: StoredPunchInOperation } | { ok: false; refusal: HearInsertRefusal }> {
  const { db, registry, root, op, opId } = input;
  const notReady = (message: string): HearInsertRefusal => ({
    status: 409,
    code: "heard-not-ready",
    message,
  });
  const heardId = (op as { heardId?: unknown }).heardId;
  if (typeof heardId !== "string" || heardId === "") {
    return { ok: false, refusal: notReady("The Hear is not ready. Make a new Hear.") };
  }
  const record = createSpeechRuntime(root).store.hearRecord(heardId);
  if (record === null) {
    const job = registry.get(heardId);
    if (job !== undefined && (job.status === "queued" || job.status === "running")) {
      return { ok: false, refusal: notReady("The Hear is still running.") };
    }
    if (job !== undefined) {
      return { ok: false, refusal: notReady("The Hear failed. Make a new Hear.") };
    }
    return {
      ok: false,
      refusal: { status: 409, code: "heard-expired", message: "The Hear expired. Make a new Hear." },
    };
  }
  if (Date.parse(record.expiresAt) <= Date.now()) {
    return {
      ok: false,
      refusal: { status: 409, code: "heard-expired", message: "The Hear expired. Make a new Hear." },
    };
  }
  const mismatch = (message: string): HearInsertRefusal => ({
    status: 409,
    code: "heard-mismatch",
    message,
  });
  const project = db.project();
  const activeSource = db.activeSource();
  const view = db.view();
  if (
    record.projectId !== project.id ||
    activeSource === null ||
    record.sourceId !== activeSource.id ||
    record.sequenceId !== view.sequenceId
  ) {
    return { ok: false, refusal: mismatch("The Hear belongs to another project or source.") };
  }
  if (record.revision !== view.revision) {
    return {
      ok: false,
      refusal: { status: 409, code: "heard-expired", message: "The sequence changed since the Hear." },
    };
  }
  if (
    record.transcriptVersion !== op.transcriptVersion ||
    record.transcriptVersion !== view.transcriptVersion
  ) {
    return { ok: false, refusal: mismatch("The transcript changed since the Hear.") };
  }
  if (canonicalJson(op.targets) !== record.targetsJson) {
    return { ok: false, refusal: mismatch("The Hear targets changed. Make a new Hear.") };
  }
  const cardJson = op.card === undefined ? "null" : canonicalJson(op.card);
  if (cardJson !== (record.cardJson ?? "null")) {
    return { ok: false, refusal: mismatch("The Hear card changed. Make a new Hear.") };
  }
  if (textHashFor(op.text) !== record.textHash) {
    return { ok: false, refusal: mismatch("The Hear text changed. Make a new Hear.") };
  }
  if (op.heardSettingsHash !== record.settingsHash) {
    return { ok: false, refusal: mismatch("The Hear settings changed. Make a new Hear.") };
  }
  const asset = db.speechAsset(record.assetId);
  const assetPath = await resolveMatchedAsset(
    root,
    asset === null
      ? null
      : { assetId: record.assetId, provider: asset.provider, kind: asset.kind, path: asset.path },
    createSpeechRuntime(root).provider.id,
  );
  if (assetPath === null) {
    return {
      ok: false,
      refusal: {
        status: 409,
        code: "asset-missing",
        message: "The heard clip is missing. Make a new Hear.",
      },
    };
  }
  // The client names the matched asset Hear returned (spec D9, D13).
  if (op.assetId !== record.assetId) {
    return { ok: false, refusal: mismatch("The heard clip asset changed. Make a new Hear.") };
  }
  if (record.durationSeconds > HEAR_MAX_CLIP_SECONDS) {
    return {
      ok: false,
      refusal: {
        status: 422,
        code: "limit-duration",
        message: hearDurationSentence(record.durationSeconds),
      },
    };
  }
  const filled = punchInFromHearRecord(op, record, opId);
  if ("status" in filled) return { ok: false, refusal: filled };
  return {
    ok: true,
    op: filled,
  };
}

/** A client punch-in without the asset facts only the server may set. */
export function withoutServerFacts(op: PunchInOperation): PunchInOperation {
  const client: PunchInOperation = { ...op };
  delete client.assetDurationSeconds;
  delete client.words;
  delete client.coverSourceSeconds;
  delete client.providerAssetId;
  return client;
}

type CleanupTargets =
  | { ok: true; targets: Target[]; keys: string[] }
  | { ok: false; message: string };

/**
 * The cut targets of the named cleanup proposals in one view (spec F3). Only
 * the recorded occurrences enter the detector and `resolveCut`; an unknown or
 * removed proposal gives a refusal. A caller that detected the proposals of
 * this view already passes them as `proposals`.
 */
export function cleanupTargets(
  db: ProjectDb,
  view: SequenceView,
  proposalIds: readonly string[],
  proposals?: readonly CleanupProposal[],
): CleanupTargets {
  const refuse = (message: string): CleanupTargets => ({ ok: false, message });
  const transcript = proposals === undefined ? db.readSourceTranscriptView() : null;
  const found = proposals ?? (transcript === null ? null : detectProposals(transcript));
  if (found === null || view.sequenceId === null) return refuse("The transcript is missing.");
  const input = recordedCutInput(view.items, view.projection);
  const detected = new Map(found.map((proposal) => [proposal.id, proposal]));
  const keys: string[] = [];
  for (const id of proposalIds) {
    const proposal = detected.get(id);
    if (proposal === undefined) return refuse(`The cleanup proposal ${id} is unknown.`);
    for (let index = proposal.fromIndex; index <= proposal.toIndex; index += 1) {
      const entry = input.recorded[index];
      if (entry === undefined || entry.state !== "kept") {
        return refuse(`The cleanup proposal ${id} is no longer available.`);
      }
      keys.push(entry.key);
    }
  }
  const state: SequenceState = {
    sequenceId: view.sequenceId,
    sourceId: view.sourceId ?? "",
    sourceDurationSeconds: input.sourceDurationSeconds,
    items: view.items,
    paragraphBreaks: view.paragraphBreaks,
  };
  const targets = resolveCut(state, input.recorded, input.words, keys);
  return Array.isArray(targets) ? { ok: true, targets, keys } : refuse(targets.message);
}

/**
 * Recomputes the cleanup proposals and their cut targets inside the write
 * transaction (spec F3). A stale, unknown, removed or altered target writes
 * nothing.
 */
function checkCleanupBindingInTransaction(
  db: ProjectDb,
  op: CutOperation & { cleanup: CleanupBinding },
  sequenceId: string,
): { ok: true } | { ok: false; message: string } {
  const view = db.currentViewInTransaction();
  if (view.sequenceId === null || view.sequenceId !== sequenceId) {
    return { ok: false, message: "The cleanup belongs to another sequence." };
  }
  const resolved = cleanupTargets(db, view, op.cleanup.proposalIds);
  if (!resolved.ok) return resolved;
  return canonicalJson(resolved.targets) === canonicalJson(op.targets)
    ? { ok: true }
    : { ok: false, message: "The cleanup targets changed." };
}

function checkPunchInBindingInTransaction(
  db: ProjectDb,
  op: PunchInOperation,
  sequenceId: string,
  expectedRevision: number,
): HearOperationRow | HearInsertRefusal {
  const record = db.hearOperation(op.heardId);
  const source = db.activeSource();
  const transcript = source === null ? null : db.latestTranscript(source.id);
  const mismatch = (message: string): HearInsertRefusal => ({
    status: 409,
    code: "heard-mismatch",
    message,
  });
  if (record === null) {
    return { status: 409, code: "heard-expired", message: "The Hear expired. Make a new Hear." };
  }
  if (Date.parse(record.expiresAt) <= Date.now() || record.revision !== expectedRevision) {
    return { status: 409, code: "heard-expired", message: "The sequence changed since the Hear." };
  }
  if (
    record.projectId !== db.project().id ||
    source === null ||
    record.sourceId !== source.id ||
    record.sequenceId !== sequenceId
  ) {
    return mismatch("The Hear belongs to another project or source.");
  }
  if (
    record.transcriptVersion !== op.transcriptVersion ||
    record.transcriptVersion !== transcript?.version
  ) {
    return mismatch("The transcript changed since the Hear.");
  }
  if (canonicalJson(op.targets) !== record.targetsJson) return mismatch("The Hear targets changed. Make a new Hear.");
  if ((op.card === undefined ? "null" : canonicalJson(op.card)) !== (record.cardJson ?? "null")) {
    return mismatch("The Hear card changed. Make a new Hear.");
  }
  if (textHashFor(op.text) !== record.textHash) return mismatch("The Hear text changed. Make a new Hear.");
  if (op.heardSettingsHash !== record.settingsHash) return mismatch("The Hear settings changed. Make a new Hear.");
  if (op.assetId !== record.assetId) return mismatch("The heard clip asset changed. Make a new Hear.");
  return record;
}

function punchInFromHearRecord(
  op: PunchInOperation,
  record: Pick<
    HearOperationRow,
    "assetId" | "providerAssetId" | "durationSeconds" | "wordsJson" | "coverSourceSeconds"
  >,
  opId: string,
): StoredPunchInOperation | HearInsertRefusal {
  let heardWords: unknown;
  try {
    heardWords = JSON.parse(record.wordsJson) as unknown;
  } catch {
    return {
      status: 409,
      code: "heard-mismatch",
      message: "The heard clip changed. Make a new Hear.",
    };
  }
  if (!Array.isArray(heardWords)) {
    return {
      status: 409,
      code: "heard-mismatch",
      message: "The heard clip changed. Make a new Hear.",
    };
  }
  const words: SourceWord[] = [];
  for (const entry of heardWords) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as { text?: unknown }).text !== "string" ||
      typeof (entry as { start?: unknown }).start !== "number" ||
      typeof (entry as { end?: unknown }).end !== "number"
    ) {
      return {
        status: 409,
        code: "heard-mismatch",
        message: "The heard clip changed. Make a new Hear.",
      };
    }
    const word = entry as { text: string; start: number; end: number };
    words.push({ id: `${opId}:w${words.length + 1}`, text: word.text, start: word.start, end: word.end });
  }
  return {
    ...withoutServerFacts(op),
    assetId: record.assetId,
    assetDurationSeconds: record.durationSeconds,
    words,
    coverSourceSeconds: record.coverSourceSeconds,
    providerAssetId: record.providerAssetId,
  };
}

/**
 * Builds the short label stored with one operation for the Undo and Redo
 * names (spec "Operation contracts"). A cut and a move name the words in
 * their targets; a restore names the removed words its targets cover; a
 * punch-in names its corrected text. Undo and redo entries carry no label.
 */
export function describeOperation(view: SequenceView, op: Operation): string | null {
  switch (op.kind) {
    case "cut": {
      const fromCard = op.card === undefined ? null : cardLabel("Cut", op.card.beatId);
      if (fromCard !== null) return fromCard;
      return editLabel(
        "cut",
        op.targets.flatMap((target) => targetWords(view, target)),
      );
    }
    case "swap": {
      const fromCard = op.card === undefined ? null : cardLabel("Swap", op.card.beatId);
      if (fromCard !== null) return fromCard;
      return editLabel(
        "swap",
        op.cut.flatMap((target) => targetWords(view, target)),
      );
    }
    case "move":
      return editLabel(
        "move",
        op.targets.flatMap((target) => targetWords(view, target)),
      );
    case "punchIn":
      return `punch in "${quotedWords(op.text.split(/\s+/).filter((word) => word !== ""))}"`;
    case "restore":
      return editLabel("restore", restoreWords(view, op.targets));
    case "insertGap":
      return `insert ${op.seconds.toFixed(1)} s of silence`;
    case "setParagraphBreak":
      return op.on ? "split paragraph" : "join paragraphs";
    case "undo":
    case "redo":
      return null;
  }
}

/** The kept or removed projected words inside the target ranges, in display order. */
function projectedWordsInTargets(
  view: SequenceView,
  targets: readonly Target[],
  state: "kept" | "removed",
): ProjectedWord[] {
  const seen = new Set<string>();
  const result: ProjectedWord[] = [];
  for (const word of view.projection) {
    if (word.state !== state) continue;
    const hit = targets.some((target) => {
      if (word.itemId !== target.itemId) return false;
      if (!("inSeconds" in target)) return true;
      return wordInRange(word, target.inSeconds, target.outSeconds);
    });
    if (hit && !seen.has(word.key)) {
      seen.add(word.key);
      result.push(word);
    }
  }
  return result;
}

/**
 * The source start of the first recorded word in display order, or null when
 * every word is generated (spec F7: generated words carry asset times only).
 */
function firstRecordedStart(words: readonly ProjectedWord[]): number | null {
  for (const word of words) {
    if (word.origin === "source") return word.start;
  }
  return null;
}

/** The source duration covered by the clips and removed ranges of a view. */
function sourceDurationOf(view: SequenceView): number {
  let max = 0;
  for (const item of view.items) {
    if (item.kind === "clip" || item.kind === "removed") {
      max = Math.max(max, item.outSeconds);
    }
  }
  return max;
}

/** The source time of one insert point in the pre-edit view. */
function pointSeconds(view: SequenceView, point: Point): number {
  if (point === null) return sourceDurationOf(view);
  if ("atSeconds" in point && point.atSeconds !== undefined) return point.atSeconds;
  const index = view.items.findIndex((item) => item.id === point.itemId);
  if (index < 0) return sourceDurationOf(view);
  const item = view.items[index];
  if (item !== undefined && (item.kind === "clip" || item.kind === "removed")) {
    return item.inSeconds;
  }
  for (let next = index + 1; next < view.items.length; next += 1) {
    const candidate = view.items[next];
    if (candidate !== undefined && (candidate.kind === "clip" || candidate.kind === "removed")) {
      return candidate.inSeconds;
    }
  }
  return sourceDurationOf(view);
}

/**
 * Earlier when the first moved kept word sits at a lower display index after
 * the move than before it, Later when it sits at a higher one (spec F7), and
 * no direction when it keeps its index or cannot be found. The direction comes
 * from the real projection of the resulting state, never from a source time or
 * a destination formula.
 */
function moveDirection(
  view: SequenceView,
  state: SequenceState,
  projectState: (state: SequenceState) => ProjectedWord[],
  op: Extract<Operation, { kind: "move" }>,
  opId: string,
): "earlier" | "later" | undefined {
  const first = projectedWordsInTargets(view, op.targets, "kept")[0];
  if (first === undefined) return undefined;
  const from = view.projection.findIndex((word) => word.key === first.key);
  const applied = apply(state, op, opId);
  if (!applied.ok) return undefined;
  const next = projectState(applied.state).findIndex(
    (word) => word.wordId === first.wordId && word.state === "kept",
  );
  if (next < 0 || next === from) return undefined;
  return next < from ? "earlier" : "later";
}

/**
 * Computes the server-only history presentation of one edit from the pre-edit
 * view and the verified operation (spec F7). Never reads client metadata.
 */
function inspectorPresentationFor(
  view: SequenceView,
  op: Operation,
  storedLabel: string | null,
  opId: string,
  state: SequenceState,
  projectState: (state: SequenceState) => ProjectedWord[],
): InspectorPresentation | null {
  switch (op.kind) {
    case "undo":
    case "redo":
      return null;
    case "cut": {
      const affected = projectedWordsInTargets(view, op.targets, "kept");
      const words = affected.map((word) => word.text);
      const first = firstRecordedStart(affected);
      if (op.cleanup !== undefined) {
        return {
          label: inspectorLabel({
            op,
            words,
            cleanupWordCount: affected.length,
            storedLabel,
          }),
          atSeconds: first,
          cleanupWordCount: affected.length,
        };
      }
      return {
        label: inspectorLabel({ op, words, storedLabel }),
        atSeconds: first,
      };
    }
    case "restore": {
      const affected = projectedWordsInTargets(view, op.targets, "removed");
      return {
        label: inspectorLabel({ op, words: affected.map((word) => word.text), storedLabel }),
        atSeconds: firstRecordedStart(affected),
      };
    }
    case "swap": {
      const cut = projectedWordsInTargets(view, op.cut, "kept");
      const restored = projectedWordsInTargets(view, op.restore, "removed");
      const first = firstRecordedStart(cut) ?? firstRecordedStart(restored);
      const words = [...cut, ...restored].map((word) => word.text);
      return {
        label: inspectorLabel({ op, words, storedLabel }),
        atSeconds: first,
      };
    }
    case "move": {
      const affected = projectedWordsInTargets(view, op.targets, "kept");
      const words = affected.map((word) => word.text);
      const direction = moveDirection(view, state, projectState, op, opId);
      return {
        label: inspectorLabel({ op, words, direction, storedLabel }),
        atSeconds: firstRecordedStart(affected),
        ...(direction === undefined ? {} : { direction }),
      };
    }
    case "insertGap":
      return {
        label: inspectorLabel({ op, words: [], storedLabel }),
        atSeconds: pointSeconds(view, op.at),
      };
    case "setParagraphBreak":
      return {
        label: inspectorLabel({ op, words: [], storedLabel }),
        atSeconds: op.atSeconds,
      };
    case "punchIn": {
      const affected = projectedWordsInTargets(view, op.targets, "kept");
      return {
        label: inspectorLabel({
          op,
          words: affected.map((word) => word.text),
          storedLabel,
        }),
        atSeconds: firstRecordedStart(affected),
      };
    }
  }
}

/** The warning for a linked media file that is gone or changed, or null. */
export async function sourceWarningFor(
  db: ProjectDb,
  root: string,
  sourceId: string | null,
): Promise<string | null> {
  const source = sourceId === null ? null : db.source(sourceId);
  if (source === null) return null;
  const check = await checkLinkedSource(root, source);
  return check.ok ? null : check.message;
}

/** Maps a failed ProjectDb.open to its HTTP answer, or null for other errors. */
export function openFailure(error: unknown): ApiResponse | null {
  if (!(error instanceof ProjectError)) return null;
  if (error.code === "old-project") {
    return { status: 410, body: { code: error.code, error: OLD_PROJECT_MESSAGE } };
  }
  if (error.code === "not-found") {
    return { status: 404, body: { error: "no project" } };
  }
  return null;
}

/** Maps one ApplyOutcome to its HTTP answer (spec "HTTP contract"). */
export function applyResponse(outcome: ApplyOutcome, sourceWarning: string | null): ApiResponse {
  if (outcome.status === 200) {
    const body =
      outcome.replayed === true
        ? { ...outcome.view, sourceWarning, replayed: true }
        : { ...outcome.view, sourceWarning };
    return { status: 200, body };
  }
  if (outcome.status === 409) {
    if ("revision" in outcome) {
      return { status: 409, body: { code: outcome.code, revision: outcome.revision } };
    }
    const { code, message, transcriptVersion } = outcome;
    return {
      status: 409,
      body: { code, message, ...(transcriptVersion === undefined ? {} : { transcriptVersion }) },
    };
  }
  return { status: 422, body: { code: outcome.code, message: outcome.message } };
}

/**
 * Applies one checked request to an open project: the punch-in facts, the
 * label, the history presentation, the binding checks and the write. The ops
 * route and the edit route both use it. The caller holds the project lock.
 */
export async function applyRequest(
  db: ProjectDb,
  root: string,
  request: OperationRequest,
  reason: string | undefined,
): Promise<{ outcome: ApplyOutcome; sourceWarning: string | null }> {
  if (request.op.kind === "punchIn") {
    const replay = db.applyOperation(request, null);
    if (replay.status === 200 && replay.replayed === true) {
      return { outcome: replay, sourceWarning: null };
    }
    const registry = await getJobRegistry();
    const filled = await fillPunchInFromHear({
      db,
      registry,
      root,
      op: request.op,
      opId: request.opId,
    });
    if (!filled.ok) {
      const refusal = filled.refusal;
      const heard: ApplyOutcome =
        refusal.status === 409
          ? {
              status: 409,
              code: refusal.code as
                | "heard-not-ready"
                | "heard-expired"
                | "heard-mismatch"
                | "asset-missing",
              message: refusal.message,
            }
          : { status: 422, code: "limit-duration", message: refusal.message };
      return { outcome: heard, sourceWarning: null };
    }
    request.op = filled.op;
  }
  const label = describeOperation(db.view(), request.op);
  const op = request.op;
  const card =
    (op.kind === "cut" || op.kind === "swap" || op.kind === "punchIn") &&
    op.card !== undefined
      ? op.card
      : null;
  const cardOp =
    op.kind === "cut"
      ? { kind: "cut" as const, targets: op.targets }
      : op.kind === "swap"
        ? { kind: "swap" as const, restore: op.restore, cut: op.cut }
        : null;
  const cleanup =
    op.kind === "cut" && op.cleanup !== undefined
      ? { ...op, cleanup: op.cleanup }
      : null;
  const decisionCheck = card !== null || cleanup !== null || op.kind === "punchIn"
    ? (transaction: ProjectDb) => {
        if (cleanup !== null) {
          const checkedCleanup = checkCleanupBindingInTransaction(
            transaction,
            cleanup,
            request.sequenceId,
          );
          if (!checkedCleanup.ok) return checkedCleanup.message;
        }
        if (op.kind === "punchIn") {
          const binding = checkPunchInBindingInTransaction(
            transaction,
            op,
            request.sequenceId,
            request.expectedRevision,
          );
          if ("status" in binding) {
            return { code: binding.code, message: binding.message };
          }
          if (binding.durationSeconds > HEAR_MAX_CLIP_SECONDS) {
            return {
              code: "limit-duration" as const,
              message: hearDurationSentence(binding.durationSeconds),
            };
          }
          const transactionOp = punchInFromHearRecord(op, binding, request.opId);
          if ("status" in transactionOp) {
            return { code: transactionOp.code, message: transactionOp.message };
          }
          request.op = transactionOp;
        }
        if (card === null) return null;
        if (op.kind === "punchIn") {
          const fix = checkCardFix(transaction, root, {
            card: {
              takeId: card.takeId,
              scriptRevision: card.scriptRevision,
              beatId: card.beatId,
            },
            sequenceId: request.sequenceId,
            expectedRevision: request.expectedRevision,
            transcriptVersion: op.transcriptVersion,
            heardId: op.heardId,
          });
          if (!fix.ok) return { code: fix.code, message: fix.message };
        }
        const result = checkCardDecision(transaction, {
          takeId: card.takeId,
          scriptRevision: card.scriptRevision,
          beatId: card.beatId,
          sequenceId: request.sequenceId,
          requireActiveSource: false,
          attemptIndex: card.attemptIndex,
          ...(cardOp === null ? {} : { op: cardOp }),
        });
        return result.ok ? null : result.message;
      }
    : undefined;
  const outcome = db.applyOperation(
    request,
    label,
    undefined,
    decisionCheck,
    (preEdit, state, projectState) => {
      const presentation = inspectorPresentationFor(
        preEdit,
        request.op,
        label,
        request.opId,
        state,
        projectState,
      );
      return presentation === null || reason === undefined
        ? presentation
        : { ...presentation, reason };
    },
  );
  if (outcome.status !== 200) return { outcome, sourceWarning: null };
  return { outcome, sourceWarning: await sourceWarningFor(db, root, outcome.view.sourceId) };
}

/**
 * The sequence endpoints of the HTTP contract (spec "HTTP contract").
 * Route handlers stay a thin adapter around this, so the behaviour is tested
 * without starting a server or fabricating HTTP objects.
 */
export function createSequenceApi() {
  return {
    /** Returns the Edit view of the project at `query.root`, with the linked-source warning. */
    async get(query: { root: unknown }): Promise<ApiResponse> {
      try {
        const root = requireAbsolutePath(query.root, "root");
        const db = ProjectDb.open(root);
        try {
          const view = db.view();
          const sourceWarning = await sourceWarningFor(db, root, view.sourceId);
          return { status: 200, body: { ...view, sourceWarning } };
        } finally {
          db.close();
        }
      } catch (error) {
        return openFailure(error) ?? failure(error);
      }
    },

    /** Applies one operation to the project at `body.root`, one writer at a time. */
    async post(body: unknown): Promise<ApiResponse> {
      try {
        const record = asRecord(body);
        const root = requireAbsolutePath(record.root, "root");
        const rawOp = record.op;
        const isJump =
          typeof rawOp === "object" &&
          rawOp !== null &&
          !Array.isArray(rawOp) &&
          (rawOp as Record<string, unknown>).kind === "jump";
        if (isJump) {
          if (record.reason !== undefined) return INVALID_REASON;
          const checkedJump = validateJumpRequest(body);
          if (!checkedJump.ok) {
            return {
              status: 422,
              body: { code: checkedJump.code, message: checkedJump.message },
            };
          }
          const request: JumpRequest = checkedJump.request;
          const { outcome, sourceWarning } = await withProjectLock(root, async () => {
            const db = ProjectDb.open(root);
            try {
              const outcome = db.applyJump(request);
              if (outcome.status !== 200) return { outcome, sourceWarning: null };
              const sourceWarning = await sourceWarningFor(db, root, outcome.view.sourceId);
              return { outcome, sourceWarning };
            } finally {
              db.close();
            }
          });
          return applyResponse(outcome, sourceWarning);
        }
        const checked = validateRequest(stripClientPunchInFacts(body));
        if (!checked.ok) {
          return { status: 422, body: { code: checked.code, message: checked.message } };
        }
        let reason: string | undefined;
        if (record.reason !== undefined) {
          const kind = checked.request.op.kind;
          const read = kind === "undo" || kind === "redo" ? null : readReason(record.reason);
          if (read === null) return INVALID_REASON;
          reason = read;
        }
        // The asset facts of a punch-in are server-owned (spec D9): a client
        // value is dropped here and only the Hear record may fill them, in
        // fillPunchInFromHear below. Until that fill, every punch-in refuses.
        if (checked.request.op.kind === "punchIn") {
          checked.request.op = withoutServerFacts(checked.request.op);
        }
        const { outcome, sourceWarning } = await withProjectLock(root, async () => {
          const db = ProjectDb.open(root);
          try {
            return await applyRequest(db, root, checked.request, reason);
          } finally {
            db.close();
          }
        });
        return applyResponse(outcome, sourceWarning);
      } catch (error) {
        return openFailure(error) ?? failure(error);
      }
    },
  };
}
