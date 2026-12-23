import {
  MAX_GAP_SECONDS,
  type CardIdentity,
  type CleanupBinding,
  type Generated,
  type JumpRequest,
  type Operation,
  type OperationRequest,
  type Point,
  type PunchInOperation,
  type Refusal,
  type SequenceState,
  type SourceWord,
  type StoredPunchInOperation,
  type Target,
} from "./types";

/** The longest replaced source span one punch-in may cover (spec D9). */
export const MAX_PUNCH_IN_SECONDS = 30;

/** An `opId` is a UUID: 8-4-4-4-12 hexadecimal digits, in any case. */
const OP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Checked<T> = { ok: true; value: T } | Refusal;

function refuse(message: string): Refusal {
  return { ok: false, code: "invalid-operation", message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function finiteNumber(value: unknown, field: string): Checked<number> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return refuse(`${field} must be a finite number`);
  }
  return { ok: true, value };
}

function time(value: unknown, field: string): Checked<number> {
  const checked = finiteNumber(value, field);
  if (!checked.ok) return checked;
  if (checked.value < 0) return refuse(`${field} must not be negative`);
  return checked;
}

function timeRange(record: Record<string, unknown>): Checked<{ inSeconds: number; outSeconds: number }> {
  const inSeconds = time(record.inSeconds, "inSeconds");
  if (!inSeconds.ok) return inSeconds;
  const outSeconds = time(record.outSeconds, "outSeconds");
  if (!outSeconds.ok) return outSeconds;
  if (inSeconds.value >= outSeconds.value) {
    return refuse("inSeconds must be less than outSeconds");
  }
  return { ok: true, value: { inSeconds: inSeconds.value, outSeconds: outSeconds.value } };
}

function target(value: unknown): Checked<Target> {
  if (!isRecord(value)) return refuse("target must be an object");
  const itemId = value.itemId;
  if (!isText(itemId)) return refuse("itemId must be a non-empty string");
  if (value.inSeconds === undefined && value.outSeconds === undefined) {
    return { ok: true, value: { itemId } };
  }
  if (value.inSeconds === undefined) return refuse("inSeconds must be given with outSeconds");
  if (value.outSeconds === undefined) return refuse("outSeconds must be given with inSeconds");
  const range = timeRange(value);
  if (!range.ok) return range;
  return { ok: true, value: { itemId, ...range.value } };
}

function targetList(
  value: unknown,
  field: string,
  allowEmpty: boolean,
): Checked<Target[]> {
  if (!Array.isArray(value)) return refuse(`${field} must be an array`);
  if (!allowEmpty && value.length === 0) return refuse(`${field} must not be empty`);
  const result: Target[] = [];
  for (const entry of value) {
    const checked = target(entry);
    if (!checked.ok) return checked;
    result.push(checked.value);
  }
  return { ok: true, value: result };
}

function targets(value: unknown): Checked<Target[]> {
  return targetList(value, "targets", false);
}

/** Checks the optional card identity Swap and Cut carry (spec D9). */
function card(value: unknown): Checked<CardIdentity | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isRecord(value)) return refuse("card must be an object");
  const takeId = value.takeId;
  if (!isText(takeId)) return refuse("card.takeId must be a non-empty string");
  const scriptRevision = value.scriptRevision;
  if (!isText(scriptRevision)) {
    return refuse("card.scriptRevision must be a non-empty string");
  }
  const beatId = value.beatId;
  if (!isText(beatId)) return refuse("card.beatId must be a non-empty string");
  const attemptIndex = value.attemptIndex;
  if (attemptIndex === undefined) {
    return { ok: true, value: { takeId, scriptRevision, beatId } };
  }
  if (
    typeof attemptIndex !== "number" ||
    !Number.isInteger(attemptIndex) ||
    attemptIndex < 1
  ) {
    return refuse("card.attemptIndex must be a positive integer");
  }
  return { ok: true, value: { takeId, scriptRevision, beatId, attemptIndex } };
}

/** Checks the optional cleanup binding of a cut (spec F3). */
function cleanupBinding(value: unknown, hasCard: boolean): Checked<CleanupBinding | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isRecord(value)) return refuse("cleanup must be an object");
  const transcriptVersion = value.transcriptVersion;
  if (
    typeof transcriptVersion !== "number" ||
    !Number.isInteger(transcriptVersion) ||
    transcriptVersion < 1
  ) {
    return refuse("cleanup.transcriptVersion must be a positive integer");
  }
  const proposalIds = value.proposalIds;
  if (!Array.isArray(proposalIds) || proposalIds.length === 0) {
    return refuse("cleanup.proposalIds must be a nonempty array");
  }
  const ids: string[] = [];
  for (const id of proposalIds) {
    if (!isText(id) || ids.includes(id)) {
      return refuse("cleanup.proposalIds must be distinct nonempty strings");
    }
    ids.push(id);
  }
  if (hasCard) return refuse("cleanup must not be used with a card");
  return { ok: true, value: { transcriptVersion, proposalIds: ids } };
}

function point(value: unknown, field: string): Checked<Point> {
  if (value === null) return { ok: true, value: null };
  if (!isRecord(value)) return refuse(`${field} must be null or a point`);
  const itemId = value.itemId;
  if (!isText(itemId)) return refuse("itemId must be a non-empty string");
  if (value.atSeconds === undefined) return { ok: true, value: { itemId } };
  const atSeconds = time(value.atSeconds, "atSeconds");
  if (!atSeconds.ok) return atSeconds;
  return { ok: true, value: { itemId, atSeconds: atSeconds.value } };
}

/**
 * Checks the structure of one operation and returns a clean copy of it.
 * Extra keys are dropped. The check uses no sequence state.
 * @param value The raw operation from a request body.
 * @returns The clean operation, or a refusal that names the bad field.
 */
export function validateOperation(value: unknown): { ok: true; op: Operation } | Refusal {
  if (!isRecord(value)) return refuse("op must be an object");
  switch (value.kind) {
    case "cut": {
      const list = targets(value.targets);
      if (!list.ok) return list;
      const identity = card(value.card);
      if (!identity.ok) return identity;
      const cleanup = cleanupBinding(value.cleanup, identity.value !== undefined);
      if (!cleanup.ok) return cleanup;
      return {
        ok: true,
        op: {
          kind: "cut",
          targets: list.value,
          ...(identity.value === undefined ? {} : { card: identity.value }),
          ...(cleanup.value === undefined ? {} : { cleanup: cleanup.value }),
        },
      };
    }
    case "restore": {
      const list = targets(value.targets);
      if (!list.ok) return list;
      return { ok: true, op: { kind: "restore", targets: list.value } };
    }
    case "swap": {
      const restore = targetList(value.restore, "restore", true);
      if (!restore.ok) return restore;
      const cut = targetList(value.cut, "cut", true);
      if (!cut.ok) return cut;
      const identity = card(value.card);
      if (!identity.ok) return identity;
      return {
        ok: true,
        op: {
          kind: "swap",
          restore: restore.value,
          cut: cut.value,
          ...(identity.value === undefined ? {} : { card: identity.value }),
        },
      };
    }
    case "move": {
      const list = targets(value.targets);
      if (!list.ok) return list;
      const to = point(value.to, "to");
      if (!to.ok) return to;
      return { ok: true, op: { kind: "move", targets: list.value, to: to.value } };
    }
    case "insertGap": {
      const at = point(value.at, "at");
      if (!at.ok) return at;
      const seconds = finiteNumber(value.seconds, "seconds");
      if (!seconds.ok) return seconds;
      if (seconds.value <= 0 || seconds.value > MAX_GAP_SECONDS) {
        return refuse(`seconds must be above 0 and at most ${MAX_GAP_SECONDS}`);
      }
      return { ok: true, op: { kind: "insertGap", at: at.value, seconds: seconds.value } };
    }
    case "setParagraphBreak": {
      const atSeconds = time(value.atSeconds, "atSeconds");
      if (!atSeconds.ok) return atSeconds;
      if (typeof value.on !== "boolean") return refuse("on must be a boolean");
      return { ok: true, op: { kind: "setParagraphBreak", atSeconds: atSeconds.value, on: value.on } };
    }
    case "punchIn": {
      return validatePunchIn(value);
    }
    case "undo":
      return { ok: true, op: { kind: "undo" } };
    case "redo":
      return { ok: true, op: { kind: "redo" } };
    default:
      return refuse("kind must name a known operation");
  }
}

function sourceWord(value: unknown, field: string): Checked<SourceWord> {
  if (!isRecord(value)) return refuse(`${field} must be an object`);
  const id = value.id;
  if (!isText(id)) return refuse(`${field}.id must be a non-empty string`);
  const text = value.text;
  if (typeof text !== "string" || text === "") return refuse(`${field}.text must be a non-empty string`);
  const start = finiteNumber(value.start, `${field}.start`);
  if (!start.ok) return start;
  const end = finiteNumber(value.end, `${field}.end`);
  if (!end.ok) return end;
  if (end.value < start.value) return refuse(`${field}.end must not be before ${field}.start`);
  return { ok: true, value: { id, text, start: start.value, end: end.value } };
}

function punchInCover(value: unknown): Checked<"auto" | "keep-picture"> {
  return value === "auto" || value === "keep-picture"
    ? { ok: true, value }
    : refuse("cover must be auto or keep-picture");
}

/**
 * Checks the structure of one punch-in operation and returns a clean copy.
 * Server-owned facts (`assetDurationSeconds`, `words`, `coverSourceSeconds`,
 * `providerAssetId`) pass through when present; the sequence route ignores a
 * client-sent value and fills them from the Hear record (spec D9).
 */
function validatePunchIn(value: Record<string, unknown>): { ok: true; op: PunchInOperation } | Refusal {
  const list = targets(value.targets);
  if (!list.ok) return list;
  const assetId = value.assetId;
  if (!isText(assetId)) return refuse("assetId must be a non-empty string");
  const heardId = value.heardId;
  if (!isText(heardId)) return refuse("heardId must be a non-empty string");
  const transcriptVersion = value.transcriptVersion;
  if (
    typeof transcriptVersion !== "number" ||
    !Number.isInteger(transcriptVersion) ||
    transcriptVersion < 1
  ) {
    return refuse("transcriptVersion must be a positive integer");
  }
  const heardSettingsHash = value.heardSettingsHash;
  if (!isText(heardSettingsHash)) return refuse("heardSettingsHash must be a non-empty string");
  const text = value.text;
  if (typeof text !== "string" || text.trim() === "") {
    return refuse("text must be a non-empty string");
  }
  const cover = punchInCover(value.cover);
  if (!cover.ok) return cover;
  const identity = card(value.card);
  if (!identity.ok) return identity;
  const op: PunchInOperation = {
    kind: "punchIn",
    targets: list.value,
    assetId,
    heardId,
    transcriptVersion,
    heardSettingsHash,
    text,
    cover: cover.value,
    ...(identity.value === undefined ? {} : { card: identity.value }),
  };
  if (value.assetDurationSeconds !== undefined) {
    const duration = finiteNumber(value.assetDurationSeconds, "assetDurationSeconds");
    if (!duration.ok) return duration;
    op.assetDurationSeconds = duration.value;
  }
  if (value.words !== undefined) {
    if (!Array.isArray(value.words)) return refuse("words must be an array");
    const words: SourceWord[] = [];
    for (const [index, entry] of value.words.entries()) {
      const word = sourceWord(entry, `words[${index}]`);
      if (!word.ok) return word;
      words.push(word.value);
    }
    op.words = words;
  }
  if (value.coverSourceSeconds !== undefined) {
    const coverSource = finiteNumber(value.coverSourceSeconds, "coverSourceSeconds");
    if (!coverSource.ok) return coverSource;
    op.coverSourceSeconds = coverSource.value;
  }
  if (value.providerAssetId !== undefined) {
    if (!isText(value.providerAssetId)) return refuse("providerAssetId must be a non-empty string");
    op.providerAssetId = value.providerAssetId;
  }
  const hasServerFields =
    op.assetDurationSeconds !== undefined ||
    op.words !== undefined ||
    op.coverSourceSeconds !== undefined ||
    op.providerAssetId !== undefined;
  const hasAllServerFields =
    op.assetDurationSeconds !== undefined &&
    op.words !== undefined &&
    op.coverSourceSeconds !== undefined &&
    op.providerAssetId !== undefined;
  if (hasServerFields && !hasAllServerFields) {
    return refuse("a stored punchIn needs assetDurationSeconds, words, coverSourceSeconds and providerAssetId");
  }
  if (hasAllServerFields) {
    const stored: StoredPunchInOperation = {
      ...op,
      assetDurationSeconds: op.assetDurationSeconds as number,
      words: op.words as SourceWord[],
      coverSourceSeconds: op.coverSourceSeconds as number,
      providerAssetId: op.providerAssetId as string,
    };
    return { ok: true, op: stored };
  }
  return { ok: true, op };
}

/** Whole microseconds of a seconds value. */
function validateMicroseconds(value: number): number {
  return Math.round(value * 1_000_000);
}

/**
 * Checks one stored sequence state against the coverage invariant (spec D9):
 * clips and removed ranges cover `[0, sourceDurationSeconds]` exactly once,
 * and every generated item carries a valid asset range with asset-local words.
 * @param state The stored state to check.
 * @returns Null when the state is valid, else the refusal sentence.
 */
export function validateState(state: SequenceState): string | null {
  if (!Number.isFinite(state.sourceDurationSeconds) || state.sourceDurationSeconds <= 0) {
    return "The source duration must be a positive number.";
  }
  const endUs = validateMicroseconds(state.sourceDurationSeconds);
  // Coverage is a source property, not a playback property: a move reorders
  // the items without changing the covered source, so the check sorts the
  // clip and removed ranges into source order first.
  const ranges: { id: string; from: number; to: number }[] = [];
  for (const item of state.items) {
    if (item.kind === "clip" || item.kind === "removed") {
      if (!Number.isFinite(item.inSeconds) || !Number.isFinite(item.outSeconds)) {
        return `Item ${item.id} has a non-finite range.`;
      }
      const from = validateMicroseconds(item.inSeconds);
      const to = validateMicroseconds(item.outSeconds);
      if (from < 0 || to > endUs || from >= to) {
        return `Item ${item.id} is outside the source.`;
      }
      ranges.push({ id: item.id, from, to });
      continue;
    }
    if (item.kind === "gap") {
      if (!Number.isFinite(item.seconds) || item.seconds <= 0 || item.seconds > MAX_GAP_SECONDS) {
        return `Gap ${item.id} must hold between 0 and ${MAX_GAP_SECONDS} seconds.`;
      }
      continue;
    }
    const failure = validateGenerated(item);
    if (failure !== null) return failure;
  }
  ranges.sort((left, right) => left.from - right.from || left.to - right.to);
  let cursor = 0;
  for (const range of ranges) {
    if (range.from !== cursor) {
      return "Clips and removed ranges must cover the source exactly once.";
    }
    cursor = range.to;
  }
  if (cursor !== endUs) {
    return "Clips and removed ranges must cover the source exactly once.";
  }
  const breaks = [...state.paragraphBreaks].sort((a, b) => a - b);
  for (const [index, breakTime] of breaks.entries()) {
    if (!Number.isFinite(breakTime) || breakTime < 0 || breakTime > state.sourceDurationSeconds) {
      return "A paragraph break is outside the source.";
    }
    if (index > 0 && validateMicroseconds(breakTime) === validateMicroseconds(breaks[index - 1] as number)) {
      return "A paragraph break is repeated.";
    }
  }
  return null;
}

/** One punch-in target resolved to its clip, in whole microseconds. */
export type PassageRange = {
  itemId: string;
  itemIndex: number;
  itemFrom: number;
  itemTo: number;
  from: number;
  to: number;
};

/**
 * Checks punch-in targets against the one-passage rule (spec D9): sorted in
 * state order with no overlap, adjacent inside one clip, whole-item edges
 * with only removed ranges between two clips, and no kept source material
 * between the first and last target in source order. Callers resolve the
 * item kinds first and keep their own kind sentences.
 * @param state The input state.
 * @param ordered The targets sorted by state order, then source time.
 * @returns Null when the targets form one passage, else the refusal sentence.
 */
export function checkPassage(state: SequenceState, ordered: readonly PassageRange[]): string | null {
  if (ordered.length === 0) return "The target list is empty.";
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    if (current.itemIndex === previous.itemIndex) {
      if (current.from < previous.to) return "Targets overlap.";
      if (current.from > previous.to) return "A punch-in replaces one passage.";
      continue;
    }
    if (previous.to !== previous.itemTo || current.from !== current.itemFrom) {
      return "A punch-in replaces one passage.";
    }
    for (let between = previous.itemIndex + 1; between < current.itemIndex; between += 1) {
      if (state.items[between]?.kind !== "removed") {
        return "A punch-in replaces one passage.";
      }
    }
  }
  let start = ordered[0]!.from;
  let end = ordered[0]!.to;
  for (const target of ordered) {
    start = Math.min(start, target.from);
    end = Math.max(end, target.to);
  }
  const spans: [number, number][] = [];
  for (const item of state.items) {
    if (item.kind === "removed") {
      spans.push([validateMicroseconds(item.inSeconds), validateMicroseconds(item.outSeconds)]);
    }
  }
  for (const target of ordered) spans.push([target.from, target.to]);
  spans.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let cursor = start;
  for (const [from, to] of spans) {
    if (to <= cursor) continue;
    if (from > cursor) return "A punch-in replaces one passage.";
    cursor = Math.max(cursor, to);
    if (cursor >= end) break;
  }
  return cursor >= end ? null : "A punch-in replaces one passage.";
}

/** Checks one generated item: the asset range and every asset-local word. */
function validateGenerated(item: Generated): string | null {
  if (item.assetId.trim() === "") return `Generated item ${item.id} needs an asset.`;
  if (!Number.isFinite(item.assetDurationSeconds) || item.assetDurationSeconds <= 0) {
    return `Generated item ${item.id} needs a positive asset duration.`;
  }
  if (!Number.isFinite(item.inSeconds) || !Number.isFinite(item.outSeconds)) {
    return `Generated item ${item.id} has a non-finite range.`;
  }
  const durationUs = validateMicroseconds(item.assetDurationSeconds);
  const from = validateMicroseconds(item.inSeconds);
  const to = validateMicroseconds(item.outSeconds);
  if (from < 0 || to > durationUs || from >= to) {
    return `Generated item ${item.id} is outside its asset.`;
  }
  if (item.cover !== "auto" && item.cover !== "keep-picture") {
    return `Generated item ${item.id} has an unknown cover.`;
  }
  if (!Number.isFinite(item.coverSourceSeconds) || item.coverSourceSeconds < 0) {
    return `Generated item ${item.id} needs a cover source time.`;
  }
  for (const word of item.words) {
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end)) {
      return `Generated item ${item.id} has a word with a non-finite time.`;
    }
    const start = validateMicroseconds(word.start);
    const end = validateMicroseconds(word.end);
    if (start < 0 || end > durationUs || end < start) {
      return `Generated item ${item.id} has a word outside its asset.`;
    }
  }
  return null;
}

/**
 * Checks restore and swap.restore targets against replaced ranges (spec D9).
 * One pure function runs for both operations: any removed target that carries
 * a `punchInId` is refused while a generated item with that `punchInId`
 * remains in the state.
 * @param state The input state.
 * @param targets The restore targets to check.
 * @returns Null when every target is eligible, else the refusal sentence.
 */
export function restoreEligibility(state: SequenceState, targets: readonly Target[]): string | null {
  const remaining = new Set(
    state.items.filter((item) => item.kind === "generated").map((item) => item.punchInId),
  );
  if (remaining.size === 0) return null;
  for (const target of targets) {
    const item = state.items.find((candidate) => candidate.id === target.itemId);
    if (item === undefined || item.kind !== "removed") continue;
    if (item.punchInId !== undefined && remaining.has(item.punchInId)) {
      return "This range is replaced by a generated clip. Undo the punch-in to restore it.";
    }
  }
  return null;
}

/** The optional transcript version of a request, as the fields to copy, or a refusal. */
function readTranscriptBinding(value: unknown): { transcriptVersion?: number } | Refusal {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return refuse("transcriptVersion must be a non-negative integer");
  }
  return { transcriptVersion: value };
}

/**
 * Checks the structure of one request body and returns a clean copy of it.
 * Extra keys are dropped at every level. The check uses no sequence state.
 * @param value The parsed JSON body of a request.
 * @returns The clean request, or a refusal that names the bad field.
 */
export function validateRequest(value: unknown): { ok: true; request: OperationRequest } | Refusal {  if (!isRecord(value)) return refuse("request must be an object");
  const opId = value.opId;
  if (typeof opId !== "string" || !OP_ID_PATTERN.test(opId)) {
    return refuse("opId must be a UUID");
  }
  const sequenceId = value.sequenceId;
  if (!isText(sequenceId)) return refuse("sequenceId must be a non-empty string");
  const expectedRevision = value.expectedRevision;
  if (
    typeof expectedRevision !== "number" ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    return refuse("expectedRevision must be a non-negative integer");
  }
  const binding = readTranscriptBinding(value.transcriptVersion);
  if ("ok" in binding) return binding;
  const op = validateOperation(value.op);
  if (!op.ok) return op;
  return {
    ok: true,
    request: {
      opId,
      sequenceId,
      expectedRevision,
      ...binding,
      op: op.op,
    },
  };
}

/**
 * Checks the structure of one jump request body and returns a flat clean copy
 * (spec F6). A jump is never a stored `Operation`, so it has its own branch.
 * @param value The parsed JSON body of a request.
 * @returns The clean jump request, or a refusal that names the bad field.
 */
export function validateJumpRequest(value: unknown): { ok: true; request: JumpRequest } | Refusal {
  if (!isRecord(value)) return refuse("request must be an object");
  const opId = value.opId;
  if (typeof opId !== "string" || !OP_ID_PATTERN.test(opId)) {
    return refuse("opId must be a UUID");
  }
  const sequenceId = value.sequenceId;
  if (!isText(sequenceId)) return refuse("sequenceId must be a non-empty string");
  const expectedRevision = value.expectedRevision;
  if (
    typeof expectedRevision !== "number" ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    return refuse("expectedRevision must be a non-negative integer");
  }
  const binding = readTranscriptBinding(value.transcriptVersion);
  if ("ok" in binding) return binding;
  const op = value.op;
  if (!isRecord(op) || op.kind !== "jump") {
    return refuse("op must be a jump operation");
  }
  const targetSeq = op.targetSeq;
  if (
    typeof targetSeq !== "number" ||
    !Number.isSafeInteger(targetSeq) ||
    targetSeq < 1
  ) {
    return refuse("targetSeq must be a positive safe integer");
  }
  return { ok: true, request: { opId, sequenceId, expectedRevision, ...binding, targetSeq } };
}
