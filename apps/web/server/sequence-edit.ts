// The word-level edit route (spec FR3). It turns an intent on projection keys
// into one operation of `POST /api/sequence/ops` and applies it on that path.
// It holds no edit rule of its own: the sequence package resolves the targets
// and compares them with the named words, and `applyRequest` checks and writes.
import path from "node:path";
import {
  detectProposals,
  PROPOSAL_CATEGORIES,
  type CleanupProposal,
  type ProposalCategory,
} from "@verbal/cleanup";
import { ProjectDb, type SequenceView } from "@verbal/core/project-db";
import {
  MAX_GAP_SECONDS,
  apply,
  changesUnnamedWords,
  gapPointAfterWord,
  moveDestination,
  recordedCutInput,
  resolveCut,
  resolveMove,
  resolveRestoreKeys,
  validateRequest,
  type EditOperation,
  type NamedWords,
  type Operation,
  type OperationRequest,
  type ProjectedWord,
  type RecordedCutInput,
  type SequenceState,
} from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { withProjectLock } from "./project-lock";
import {
  INVALID_REASON,
  applyRequest,
  applyResponse,
  cleanupTargets,
  openFailure,
  readReason,
  sourceWarningFor,
} from "./sequence-api";
import { asRecord } from "./validation";

type Intent =
  | { kind: "cut" | "restore"; from: string; to: string }
  | { kind: "move"; from: string; to: string; before: string | null }
  | { kind: "gap"; after: string; seconds: number }
  | { kind: "paragraph"; at: string; on: boolean }
  | { kind: "cleanup"; proposalIds?: string[]; categories?: string[] }
  | { kind: "undo" | "redo" };

type EditRequest = {
  root: string;
  opId: string;
  sequenceId: string;
  expectedRevision: number;
  /** Only undo and redo can leave it out. */
  transcriptVersion?: number;
  reason?: string;
  intent: Intent;
};

/** A check that fails ends the request with this answer. */
type Checked<T> = { ok: true; value: T } | { ok: false; response: ApiResponse };

function refuse(
  status: number,
  code: string,
  message: string,
  fields: Record<string, unknown> = {},
): { ok: false; response: ApiResponse } {
  return { ok: false, response: { status, body: { code, message, ...fields } } };
}

const invalidRequest = (message: string) => refuse(400, "invalid-request", message);
const invalidIntent = (message: string, fields?: Record<string, unknown>) =>
  refuse(400, "invalid-intent", message, fields);
const emptyEdit = (message: string) => refuse(422, "empty-edit", message);
/** A refusal of a resolver of the sequence package, with its message. */
const unresolved = (message: string) => refuse(422, "invalid-intent", message);

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

/** Checks the fields of one intent. */
function parseIntent(value: unknown): Checked<Intent> {
  const intent = asRecord(value);
  const { kind, from, to } = intent;
  switch (kind) {
    case "cut":
    case "restore":
      if (!isText(from) || !isText(to)) return invalidRequest("intent.from and intent.to are keys");
      return { ok: true, value: { kind, from, to } };
    case "move": {
      const { before } = intent;
      if (!isText(from) || !isText(to) || (before !== null && !isText(before))) {
        return invalidRequest("intent.from and intent.to are keys; intent.before is a key or null");
      }
      return { ok: true, value: { kind, from, to, before } };
    }
    case "gap": {
      const { after, seconds } = intent;
      if (!isText(after) || typeof seconds !== "number") {
        return invalidRequest("intent.after is a key and intent.seconds is a number");
      }
      if (!(seconds > 0 && seconds <= MAX_GAP_SECONDS)) {
        return invalidIntent(`seconds must be above 0 and at most ${MAX_GAP_SECONDS}`);
      }
      return { ok: true, value: { kind, after, seconds } };
    }
    case "paragraph": {
      const { at, on } = intent;
      if (!isText(at) || typeof on !== "boolean") {
        return invalidRequest("intent.at is a key and intent.on is a boolean");
      }
      return { ok: true, value: { kind, at, on } };
    }
    case "cleanup": {
      const { proposalIds, categories } = intent;
      for (const list of [proposalIds, categories]) {
        if (list !== undefined && !isTextList(list)) {
          return invalidRequest("intent.proposalIds and intent.categories are lists of texts");
        }
      }
      const lists = [proposalIds, categories].filter(isTextList);
      if (lists.length === 0 || lists.some((list) => list.length === 0)) {
        return invalidIntent("a cleanup needs proposalIds or categories, with one entry or more");
      }
      return {
        ok: true,
        value: {
          kind,
          ...(isTextList(proposalIds) ? { proposalIds } : {}),
          ...(isTextList(categories) ? { categories } : {}),
        },
      };
    }
    case "undo":
    case "redo":
      return { ok: true, value: { kind } };
    default:
      return typeof kind === "string"
        ? invalidIntent(`intent.kind ${kind} is unknown`)
        : invalidRequest("intent.kind is missing");
  }
}

/** Check 1 of FR3: the shape of the body, then the reason. */
function parseBody(body: unknown): Checked<EditRequest> {
  const record = asRecord(body);
  const { root } = record;
  if (typeof root !== "string" || !path.isAbsolute(root) || root.includes("\0")) {
    return invalidRequest("root must be an absolute path");
  }
  // The ids and the revision pass the checks of an ops request.
  const envelope = validateRequest({
    opId: record.opId,
    sequenceId: record.sequenceId,
    expectedRevision: record.expectedRevision,
    op: { kind: "undo" },
  });
  if (!envelope.ok) return invalidRequest(envelope.message);
  const intent = parseIntent(record.intent);
  if (!intent.ok) return intent;

  const history = intent.value.kind === "undo" || intent.value.kind === "redo";
  const version = record.transcriptVersion;
  // Undo and redo need no transcript version, and check one that they get.
  const bound = typeof version === "number" && Number.isInteger(version) && version >= 0;
  if (!bound && !(history && version === undefined)) {
    return invalidRequest("transcriptVersion must be a non-negative integer");
  }
  let reason: string | undefined;
  if (record.reason !== undefined) {
    const read = history ? null : readReason(record.reason);
    if (read === null) return { ok: false, response: INVALID_REASON };
    reason = read;
  }
  const { opId, sequenceId, expectedRevision } = envelope.request;
  return {
    ok: true,
    value: {
      root: path.normalize(root),
      opId,
      sequenceId,
      expectedRevision,
      ...(bound ? { transcriptVersion: version } : {}),
      ...(reason === undefined ? {} : { reason }),
      intent: intent.value,
    },
  };
}

/** Check 3 of FR3: the request names the view that the project has now. */
function checkSnapshot(view: SequenceView, request: EditRequest): ApiResponse | null {
  if (view.sequenceId === null) {
    return { status: 422, body: { code: "no-source", message: "The project has no active source." } };
  }
  if (view.sequenceId !== request.sequenceId) return staleSequence(view.sequenceId);
  if (view.revision !== request.expectedRevision) {
    return { status: 409, body: { code: "stale-revision", revision: view.revision } };
  }
  if (
    request.transcriptVersion !== undefined &&
    request.transcriptVersion !== view.transcriptVersion
  ) {
    return {
      status: 409,
      body: { code: "stale-transcript", transcriptVersion: view.transcriptVersion },
    };
  }
  return null;
}

function staleSequence(sequenceId: string | null): ApiResponse {
  return { status: 409, body: { code: "stale-sequence", sequenceId } };
}

/** What the resolvers of the sequence package read. */
type Snapshot = {
  view: SequenceView;
  state: SequenceState;
  words: RecordedCutInput["words"];
};

function snapshotOf(view: SequenceView, sequenceId: string): Snapshot {
  const input = recordedCutInput(view.items, view.projection);
  return {
    view,
    state: {
      sequenceId,
      sourceId: view.sourceId ?? "",
      sourceDurationSeconds: input.sourceDurationSeconds,
      items: view.items,
      paragraphBreaks: view.paragraphBreaks,
    },
    words: input.words,
  };
}

/** The place of a key in the view. */
function placeOf(snap: Snapshot, key: string): Checked<number> {
  const index = snap.view.projection.findIndex((word) => word.key === key);
  return index < 0
    ? refuse(404, "unknown-word", `no word ${key} in the view`, { key })
    : { ok: true, value: index };
}

type Range = { first: number; last: number; words: ProjectedWord[] };

/** The words from `from` to `to` in view order, both included. */
function rangeOf(snap: Snapshot, from: string, to: string): Checked<Range> {
  const first = placeOf(snap, from);
  if (!first.ok) return first;
  const last = placeOf(snap, to);
  if (!last.ok) return last;
  if (first.value > last.value) return refuse(400, "invalid-range", `${from} comes after ${to}`);
  const words = snap.view.projection.slice(first.value, last.value + 1);
  return { ok: true, value: { first: first.value, last: last.value, words } };
}

const keysIn = (range: Range, state: ProjectedWord["state"]): string[] =>
  range.words.filter((word) => word.state === state).map((word) => word.key);

/** True when an operation would leave the items and the paragraph breaks as they are. */
function changesNothing(snap: Snapshot, op: EditOperation, opId: string): boolean {
  const applied = apply(snap.state, op, opId);
  return (
    applied.ok &&
    canonicalJson([applied.state.items, applied.state.paragraphBreaks]) ===
      canonicalJson([snap.state.items, snap.state.paragraphBreaks])
  );
}

const NOTHING_CHANGES = "The edit changes nothing.";

const INEXACT =
  "The edit cannot keep to the named words. A generated clip moves as a whole, " +
  "and words with overlapping times go together.";

/** Refuses an operation that does more than the intent names, or does it elsewhere. */
function exact(
  snap: Snapshot,
  op: EditOperation,
  opId: string,
  named: NamedWords,
): Checked<EditOperation> {
  return changesUnnamedWords(snap.state, snap.words, snap.view.projection, op, opId, named)
    ? refuse(422, "inexact-edit", INEXACT)
    : { ok: true, value: op };
}

function resolveMoveIntent(
  snap: Snapshot,
  intent: Extract<Intent, { kind: "move" }>,
  opId: string,
): Checked<EditOperation> {
  const range = rangeOf(snap, intent.from, intent.to);
  if (!range.ok) return range;
  const { first, last } = range.value;
  if (intent.before !== null) {
    const before = placeOf(snap, intent.before);
    if (!before.ok) return before;
    if (before.value >= first && before.value <= last) {
      return invalidIntent("before is inside the moved words");
    }
  }
  const keys = keysIn(range.value, "kept");
  if (keys.length === 0) return emptyEdit("The range holds no kept word.");
  const targets = resolveMove(snap.state, snap.view.projection, snap.words, keys);
  if (!Array.isArray(targets)) return unresolved(targets.message);
  const destination = moveDestination(
    { state: snap.state, projection: snap.view.projection },
    intent.before,
    snap.words,
  );
  if (destination === null) return unresolved("The words cannot move to that place.");
  const op: EditOperation = { kind: "move", targets, to: destination.to };
  const checked = exact(snap, op, opId, { kind: "move", keys, before: intent.before });
  if (!checked.ok) return checked;
  // Before the word that already follows them, the words are at the point that
  // `apply` refuses as a point inside the targets.
  const following = snap.view.projection.slice(last + 1).find((word) => word.state === "kept");
  const stays = intent.before === (following?.key ?? null) && !apply(snap.state, op, opId).ok;
  if (stays || changesNothing(snap, op, opId)) return emptyEdit(NOTHING_CHANGES);
  return checked;
}

function resolveCleanupIntent(
  db: ProjectDb,
  snap: Snapshot,
  intent: Extract<Intent, { kind: "cleanup" }>,
  opId: string,
): Checked<EditOperation> {
  const transcript = db.readSourceTranscriptView();
  const version = snap.view.transcriptVersion;
  if (transcript === null || version === null) return emptyEdit("The project has no transcript.");
  const proposals: CleanupProposal[] = detectProposals(transcript);

  const known = new Set(proposals.map((proposal) => proposal.id));
  const unknownIds = (intent.proposalIds ?? []).filter((id) => !known.has(id));
  if (unknownIds.length > 0) {
    return invalidIntent(`unknown cleanup proposal: ${unknownIds.join(", ")}`, {
      proposalIds: unknownIds,
    });
  }
  const unknownCategories = (intent.categories ?? []).filter(
    (category) => !PROPOSAL_CATEGORIES.includes(category as ProposalCategory),
  );
  if (unknownCategories.length > 0) {
    return invalidIntent(`unknown cleanup category: ${unknownCategories.join(", ")}`, {
      categories: unknownCategories,
    });
  }

  const proposalIds = proposals
    .filter(
      (proposal) =>
        (intent.proposalIds?.includes(proposal.id) ?? true) &&
        (intent.categories?.includes(proposal.category) ?? true),
    )
    .map((proposal) => proposal.id);
  if (proposalIds.length === 0) return emptyEdit("No cleanup proposal matches.");
  const resolved = cleanupTargets(db, snap.view, proposalIds, proposals);
  if (!resolved.ok) return unresolved(resolved.message);
  return exact(
    snap,
    { kind: "cut", targets: resolved.targets, cleanup: { transcriptVersion: version, proposalIds } },
    opId,
    { kind: "cut", keys: resolved.keys },
  );
}

/** Check 4 of FR3: the operation that the intent names in this view. */
function resolveIntent(
  db: ProjectDb,
  snap: Snapshot,
  intent: Intent,
  opId: string,
): Checked<Operation> {
  switch (intent.kind) {
    case "cut": {
      const range = rangeOf(snap, intent.from, intent.to);
      if (!range.ok) return range;
      const keys = keysIn(range.value, "kept");
      if (keys.length === 0) return emptyEdit("The range holds no kept word.");
      const targets = resolveCut(snap.state, snap.view.projection, snap.words, keys);
      return Array.isArray(targets)
        ? exact(snap, { kind: "cut", targets }, opId, { kind: "cut", keys })
        : unresolved(targets.message);
    }
    case "restore": {
      const range = rangeOf(snap, intent.from, intent.to);
      if (!range.ok) return range;
      const keys = keysIn(range.value, "removed");
      if (keys.length === 0) return emptyEdit("The range holds no removed word.");
      const resolved = resolveRestoreKeys(snap.state, snap.view.projection, snap.words, keys);
      return "targets" in resolved
        ? exact(snap, { kind: "restore", targets: resolved.targets }, opId, { kind: "restore", keys })
        : unresolved(resolved.message);
    }
    case "move":
      return resolveMoveIntent(snap, intent, opId);
    case "gap": {
      const after = placeOf(snap, intent.after);
      if (!after.ok) return after;
      const point = gapPointAfterWord(snap.state, snap.view.projection, intent.after);
      return point.ok
        ? exact(snap, { kind: "insertGap", at: point.point, seconds: intent.seconds }, opId, {
            kind: "gap",
            after: intent.after,
          })
        : unresolved(point.message);
    }
    case "paragraph": {
      const at = placeOf(snap, intent.at);
      if (!at.ok) return at;
      const word = snap.view.projection[at.value]!;
      if (word.state !== "kept" || word.origin === "generated") {
        return invalidIntent("a paragraph starts only at a kept recorded word");
      }
      const micro = (seconds: number) => Math.round(seconds * 1_000_000);
      const set = snap.state.paragraphBreaks.some((time) => micro(time) === micro(word.start));
      if (set === intent.on) return emptyEdit(NOTHING_CHANGES);
      return exact(snap, { kind: "setParagraphBreak", atSeconds: word.start, on: intent.on }, opId, {
        kind: "paragraph",
        at: intent.at,
      });
    }
    case "cleanup":
      return resolveCleanupIntent(db, snap, intent, opId);
    case "undo":
    case "redo":
      return { ok: true, value: { kind: intent.kind } };
  }
}

/** Checks 2 to 6 of FR3 on an open project. The caller holds the project lock. */
async function editProject(db: ProjectDb, request: EditRequest): Promise<ApiResponse> {
  const { root, opId, sequenceId, expectedRevision, transcriptVersion, reason } = request;
  const view = db.view();
  if (db.hasOperation(opId)) {
    const sourceWarning = await sourceWarningFor(db, root, view.sourceId);
    return { status: 200, body: { ...view, sourceWarning, replayed: true } };
  }
  const stale = checkSnapshot(view, request);
  if (stale !== null) return stale;

  const op = resolveIntent(db, snapshotOf(view, sequenceId), request.intent, opId);
  if (!op.ok) return op.response;

  const operation: OperationRequest = {
    opId,
    sequenceId,
    expectedRevision,
    ...(transcriptVersion === undefined ? {} : { transcriptVersion }),
    op: op.value,
  };
  const { outcome, sourceWarning } = await applyRequest(db, root, operation, reason);
  if (outcome.status === 422) {
    if (outcome.code === "nothing-to-undo" || outcome.code === "nothing-to-redo") {
      return { status: 422, body: { code: "empty-edit", message: outcome.message } };
    }
    // Another process changed the active recording between the read and the write.
    if (outcome.sequenceId !== undefined) return staleSequence(outcome.sequenceId);
  }
  return applyResponse(outcome, sourceWarning);
}

export function createSequenceEditApi() {
  return {
    /** Applies one word-level edit to the project at `body.root`, one writer at a time. */
    async post(body: unknown): Promise<ApiResponse> {
      try {
        const parsed = parseBody(body);
        if (!parsed.ok) return parsed.response;
        const request = parsed.value;
        return await withProjectLock(request.root, async () => {
          const db = ProjectDb.open(request.root);
          try {
            return await editProject(db, request);
          } finally {
            db.close();
          }
        });
      } catch (error) {
        return openFailure(error) ?? failure(error);
      }
    },
  };
}
