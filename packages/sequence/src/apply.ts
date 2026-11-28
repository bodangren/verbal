import { EPSILON, roundSeconds } from "./time";
import { MAX_GAP_SECONDS } from "./types";
import type {
  ApplyResult,
  Clip,
  EditOperation,
  InsertGapOperation,
  MoveOperation,
  Point,
  RestoreOperation,
  SequenceItem,
  SequenceState,
  SetParagraphBreakOperation,
  Target,
} from "./types";

/** An item under construction. A fresh item takes its `<opId>:<n>` id when the result is built. */
type Node = { item: SequenceItem; fresh: boolean };

/** A piece of a move: its origin item index, and whether the move takes it. */
type MoveNode = Node & { origin: number; selected: boolean };

/** A source range `[from, to]`. A whole gap has the span `[-Infinity, Infinity]`. */
type Span = [number, number];

const isClip = (item: SequenceItem): item is Clip => item.kind === "clip";
const refuse = (message: string): ApplyResult => ({ ok: false, code: "invalid-operation", message });
const close = (a: number, b: number) => Math.abs(a - b) <= EPSILON;
const inside = (clip: Clip, at: number) => at > clip.inSeconds + EPSILON && at < clip.outSeconds - EPSILON;
const toNodes = (items: SequenceItem[]): Node[] => items.map(item => ({ item: { ...item }, fresh: false }));

/** Creates a sequence with one clip that covers its source. */
export function createSequence(sequenceId: string, sourceId: string, sourceDurationSeconds: number): SequenceState {
  const duration = roundSeconds(sourceDurationSeconds);
  return {
    sequenceId,
    sourceId,
    sourceDurationSeconds: duration,
    items: [{ kind: "clip", id: `${sequenceId}:c0`, inSeconds: 0, outSeconds: duration }],
    paragraphBreaks: [],
  };
}

/** Returns the rounded sum of the clip and gap seconds. */
export function sequenceDuration(state: SequenceState): number {
  return roundSeconds(state.items.reduce((sum, item) => sum + (item.kind === "clip" ? item.outSeconds - item.inSeconds : item.seconds), 0));
}

/** Gives each fresh item its `<opId>:<n>` id, numbered from 1 from left to right. */
function assignIds(nodes: Node[], opId: string): SequenceItem[] {
  let next = 0;
  return nodes.map(({ item, fresh }) => (fresh ? { ...item, id: `${opId}:${++next}` } : item));
}

function result(state: SequenceState, items: SequenceItem[]): ApplyResult {
  return { ok: true, state: { ...state, items, paragraphBreaks: [...state.paragraphBreaks] } };
}

/** Checks cut or move targets and groups their spans by item id. Returns the refusal text on error. */
function groupTargets(items: SequenceItem[], targets: Target[]): Map<string, Span[]> | string {
  if (targets.length === 0) return "The target list is empty.";
  const groups = new Map<string, Span[]>();
  for (const target of targets) {
    const item = items.find(candidate => candidate.id === target.itemId);
    if (!item) return `Item ${target.itemId} does not exist.`;
    let span: Span = [-Infinity, Infinity];
    if (item.kind === "clip") {
      if (!("inSeconds" in target)) return `Clip ${item.id} needs a source range.`;
      const from = roundSeconds(target.inSeconds);
      const to = roundSeconds(target.outSeconds);
      if (from >= to || from < item.inSeconds - EPSILON || to > item.outSeconds + EPSILON) {
        return `The range is empty or outside clip ${item.id}.`;
      }
      span = [from, to];
    } else if ("inSeconds" in target) {
      return `Gap ${item.id} has no source range.`;
    }
    const spans = groups.get(item.id) ?? [];
    if (spans.some(([from, to]) => span[0] < to - EPSILON && from < span[1] - EPSILON)) return `Targets overlap on ${item.id}.`;
    groups.set(item.id, [...spans, span]);
  }
  return groups;
}

/** The parts of a clip that the spans leave, in source order. */
function remainingParts(clip: Clip, spans: Span[]): Span[] {
  const parts: Span[] = [];
  let from = clip.inSeconds;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (start - from >= EPSILON) parts.push([from, start]);
    from = Math.max(from, end);
  }
  if (clip.outSeconds - from >= EPSILON) parts.push([from, clip.outSeconds]);
  return parts;
}

function cutOp(state: SequenceState, targets: Target[], opId: string): ApplyResult {
  const groups = groupTargets(state.items, targets);
  if (typeof groups === "string") return refuse(groups);
  const nodes: Node[] = [];
  for (const item of state.items) {
    const spans = groups.get(item.id);
    if (!spans) nodes.push({ item: { ...item }, fresh: false });
    else if (isClip(item)) {
      remainingParts(item, spans).forEach(([from, to], index) => nodes.push({ item: { ...item, inSeconds: from, outSeconds: to }, fresh: index > 0 }));
    }
  }
  return result(state, assignIds(nodes, opId));
}

/** The parts of `[from, to]` that no clip holds, in source order. */
function missingParts(items: SequenceItem[], from: number, to: number): Span[] {
  const held = items.filter(isClip).sort((a, b) => a.inSeconds - b.inSeconds);
  const parts: Span[] = [];
  let cursor = from;
  for (const clip of held) {
    if (cursor >= to - EPSILON) break;
    if (clip.outSeconds <= cursor + EPSILON) continue;
    if (clip.inSeconds > cursor + EPSILON) parts.push([cursor, Math.min(clip.inSeconds, to)]);
    cursor = Math.max(cursor, clip.outSeconds);
  }
  if (cursor < to - EPSILON) parts.push([cursor, to]);
  return parts.filter(([start, end]) => end - start >= EPSILON);
}

/**
 * Places one missing part by the first rule that applies:
 * (1) bridge, (2) next clip, (3) previous clip, (4) after the latest clip before it, (5) sequence start.
 * Rules 1 to 3 keep the id of the existing clip. Rules 4 and 5 add a clip with a new id.
 */
function insertPart(nodes: Node[], from: number, to: number): void {
  const endIndex = nodes.findIndex(({ item }) => isClip(item) && close(item.outSeconds, from));
  const startIndex = nodes.findIndex(({ item }) => isClip(item) && close(item.inSeconds, to));
  const ending = nodes[endIndex];
  const following = nodes[endIndex + 1];
  if (ending && following && isClip(ending.item) && isClip(following.item) && close(following.item.inSeconds, to)) {
    ending.item = { ...ending.item, outSeconds: following.item.outSeconds };
    nodes.splice(endIndex + 1, 1);
    return;
  }
  const starting = nodes[startIndex];
  if (starting && isClip(starting.item)) {
    starting.item = { ...starting.item, inSeconds: from };
    return;
  }
  if (ending && isClip(ending.item)) {
    ending.item = { ...ending.item, outSeconds: to };
    return;
  }
  let before = -1;
  let latest = -Infinity;
  for (const [index, { item }] of nodes.entries()) {
    if (item.kind === "clip" && item.outSeconds <= from + EPSILON && item.outSeconds >= latest - EPSILON) {
      before = index;
      latest = item.outSeconds;
    }
  }
  nodes.splice(before + 1, 0, { item: { kind: "clip", id: "", inSeconds: from, outSeconds: to }, fresh: true });
}

function restoreOp(state: SequenceState, op: RestoreOperation, opId: string): ApplyResult {
  const from = roundSeconds(op.inSeconds);
  const to = roundSeconds(op.outSeconds);
  if (from >= to) return refuse("The restore range is empty.");
  if (from < 0 || to > state.sourceDurationSeconds) return refuse("The restore range is outside the source.");
  const parts = missingParts(state.items, from, to);
  if (parts.length === 0) return refuse("The restore range is already in the sequence.");
  const nodes = toNodes(state.items);
  for (const [start, end] of parts) insertPart(nodes, start, end);
  return result(state, assignIds(nodes, opId));
}

/** Finds the node index of a point. A point with a time splits its clip first. */
function resolvePoint(nodes: Node[], point: Exclude<Point, null>): number | string {
  const index = nodes.findIndex(({ item }) => item.id === point.itemId);
  if (index < 0) return "The point names an item that does not exist.";
  if (!("atSeconds" in point)) return index;
  const { item, fresh } = nodes[index]!;
  const at = roundSeconds(point.atSeconds);
  if (item.kind !== "clip" || !inside(item, at)) return "The point time is not inside a clip.";
  nodes.splice(index, 1, { item: { ...item, outSeconds: at }, fresh }, { item: { ...item, inSeconds: at }, fresh: true });
  return index + 1;
}

function insertGapOp(state: SequenceState, op: InsertGapOperation, opId: string): ApplyResult {
  const seconds = roundSeconds(op.seconds);
  if (!(seconds > 0 && seconds <= MAX_GAP_SECONDS)) return refuse("Gap seconds must be greater than zero and at most 60.");
  const nodes = toNodes(state.items);
  const index = op.at === null ? nodes.length : resolvePoint(nodes, op.at);
  if (typeof index === "string") return refuse(index);
  nodes.splice(index, 0, { item: { kind: "gap", id: "", seconds }, fresh: true });
  return result(state, assignIds(nodes, opId));
}

function moveOp(state: SequenceState, op: MoveOperation, opId: string): ApplyResult {
  const { items } = state;
  const groups = groupTargets(items, op.targets);
  if (typeof groups === "string") return refuse(groups);
  if (groups.size !== op.targets.length) return refuse("Each move target must name a different item.");

  const selected = items.flatMap((item, index) => (groups.has(item.id) ? [index] : []));
  const last = selected.length - 1;
  for (let k = 1; k <= last; k++) {
    if (selected[k] !== selected[k - 1]! + 1) return refuse("Move targets must be contiguous.");
  }
  for (const [k, index] of selected.entries()) {
    const item = items[index]!;
    const [span] = groups.get(item.id) ?? [];
    if (!isClip(item) || !span) continue;
    const [from, to] = span;
    if ((from > item.inSeconds + EPSILON && k > 0) || (to < item.outSeconds - EPSILON && k < last)) {
      return refuse("Move targets must be contiguous.");
    }
  }

  const { to } = op;
  const toTime = to !== null && "atSeconds" in to ? roundSeconds(to.atSeconds) : null;
  if (to !== null) {
    const pointItem = items.find(item => item.id === to.itemId);
    if (!pointItem) return refuse("The move point does not exist.");
    if (toTime === null) {
      if (groups.has(to.itemId)) return refuse("The move point is inside the targets.");
    } else {
      if (!isClip(pointItem) || !inside(pointItem, toTime)) return refuse("The move point is not inside a clip.");
      const spans = groups.get(to.itemId) ?? [];
      if (spans.some(([from, end]) => toTime >= from - EPSILON && toTime <= end + EPSILON)) {
        return refuse("The move point is inside the targets.");
      }
    }
  }

  const cuts = new Map<string, number[]>();
  for (const item of items) {
    const [span] = groups.get(item.id) ?? [];
    if (!span || !isClip(item)) continue;
    const times: number[] = [];
    if (span[0] > item.inSeconds + EPSILON) times.push(span[0]);
    if (span[1] < item.outSeconds - EPSILON) times.push(span[1]);
    cuts.set(item.id, times);
  }
  if (toTime !== null && to !== null) cuts.set(to.itemId, [...(cuts.get(to.itemId) ?? []), toTime]);

  const pieces: MoveNode[] = [];
  for (const [origin, item] of items.entries()) {
    const [span] = groups.get(item.id) ?? [];
    if (!isClip(item)) {
      pieces.push({ item: { ...item }, fresh: false, origin, selected: span !== undefined });
      continue;
    }
    const bounds = [item.inSeconds, ...[...(cuts.get(item.id) ?? [])].sort((a, b) => a - b), item.outSeconds];
    for (let index = 0; index < bounds.length - 1; index++) {
      const from = bounds[index]!;
      const end = bounds[index + 1]!;
      const selectedPiece = span !== undefined && from >= span[0] - EPSILON && end <= span[1] + EPSILON;
      pieces.push({ item: { ...item, inSeconds: from, outSeconds: end }, fresh: index > 0, origin, selected: selectedPiece });
    }
  }

  const rest = pieces.filter(piece => !piece.selected);
  const moved = pieces.filter(piece => piece.selected);
  let at = rest.length;
  if (to !== null) {
    const toOrigin = items.findIndex(item => item.id === to.itemId);
    at = rest.findIndex(piece => piece.origin === toOrigin && (toTime === null || (piece.item.kind === "clip" && close(piece.item.inSeconds, toTime))));
  }
  rest.splice(at, 0, ...moved);
  return result(state, assignIds(rest, opId));
}

function paragraphOp(state: SequenceState, op: SetParagraphBreakOperation): ApplyResult {
  const at = roundSeconds(op.atSeconds);
  if (at < 0 || at > state.sourceDurationSeconds) return refuse("The paragraph time is outside the source.");
  const index = state.paragraphBreaks.findIndex(time => close(time, at));
  if (op.on === (index >= 0)) return refuse("The paragraph break already has that state.");
  const paragraphBreaks = op.on
    ? [...state.paragraphBreaks, at].sort((a, b) => a - b)
    : state.paragraphBreaks.filter((_, position) => position !== index);
  return { ok: true, state: { ...state, items: state.items.map(item => ({ ...item })), paragraphBreaks } };
}

/**
 * Applies one edit and returns the new state, or a refusal. The input is never changed.
 * New items take `<opId>:<n>` ids, numbered from 1 in the order they appear in the result.
 */
export function apply(state: SequenceState, op: EditOperation, opId: string): ApplyResult {
  switch (op.kind) {
    case "cut":
      return cutOp(state, op.targets, opId);
    case "restore":
      return restoreOp(state, op, opId);
    case "move":
      return moveOp(state, op, opId);
    case "insertGap":
      return insertGapOp(state, op, opId);
    case "setParagraphBreak":
      return paragraphOp(state, op);
  }
}
