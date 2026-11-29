import {
  MAX_GAP_SECONDS,
  type CardIdentity,
  type Operation,
  type OperationRequest,
  type Point,
  type Refusal,
  type Target,
} from "./types";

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
      return {
        ok: true,
        op: {
          kind: "cut",
          targets: list.value,
          ...(identity.value === undefined ? {} : { card: identity.value }),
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
    case "undo":
      return { ok: true, op: { kind: "undo" } };
    case "redo":
      return { ok: true, op: { kind: "redo" } };
    default:
      return refuse("kind must name a known operation");
  }
}

/**
 * Checks the structure of one request body and returns a clean copy of it.
 * Extra keys are dropped at every level. The check uses no sequence state.
 * @param value The parsed JSON body of a request.
 * @returns The clean request, or a refusal that names the bad field.
 */
export function validateRequest(value: unknown): { ok: true; request: OperationRequest } | Refusal {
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
  const op = validateOperation(value.op);
  if (!op.ok) return op;
  return { ok: true, request: { opId, sequenceId, expectedRevision, op: op.op } };
}
