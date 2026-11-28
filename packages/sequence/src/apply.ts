import { roundSeconds } from "./time";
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

/** Microseconds per second. Every comparison in this file runs on whole microseconds. */
const MICROS = 1_000_000;

const toMicro = (seconds: number): number => Math.round(seconds * MICROS);
const toSeconds = (micro: number): number => micro / MICROS;

/** A range in whole microseconds, `[from, to]`. A whole gap has the span `[-Infinity, Infinity]`. */
type Span = [number, number];

/** An item under construction. A fresh item takes its `<opId>:<n>` id when the result is built. */
type Node = { item: SequenceItem; fresh: boolean };

/** A piece of a move: its origin item index, and whether the move takes it. */
type MoveNode = Node & { origin: number; selected: boolean };

const isClip = (item: SequenceItem): item is Clip => item.kind === "clip";
const refuse = (message: string): ApplyResult => ({ ok: false, code: "invalid-operation", message });
const toNodes = (items: SequenceItem[]): Node[] => items.map(item => ({ item: { ...item }, fresh: false }));
const clipSpan = (clip: Clip): Span => [toMicro(clip.inSeconds), toMicro(clip.outSeconds)];
const inside = (clip: Clip, at: number): boolean => {
  const [from, to] = clipSpan(clip);
  return from < at && at < to;
};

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

/** Sorts spans and joins the ones that touch or overlap. */
function mergeSpans(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** Checks cut or move targets and groups their spans by item id. Returns the refusal text on error. */
function groupTargets(items: SequenceItem[], targets: Target[]): Map<string, Span[]> | string {
  if (targets.length === 0) return "The target list is empty.";
  const groups = new Map<string, Span[]>();
  for (const target of targets) {
    const item = items.find(candidate => candidate.id === target.itemId);
    if (!item) return `Item ${target.itemId} does not exist.`;
    let span: Span = [-Infinity, Infinity];
    if (isClip(item)) {
      if (!("inSeconds" in target)) return `Clip ${item.id} needs a source range.`;
      if (!Number.isFinite(target.inSeconds) || !Number.isFinite(target.outSeconds)) return `The range of clip ${item.id} is not a number.`;
      const [clipFrom, clipTo] = clipSpan(item);
      const from = toMicro(target.inSeconds);
      const to = toMicro(target.outSeconds);
      if (from >= to || from < clipFrom || to > clipTo) return `The range is empty or outside clip ${item.id}.`;
      span = [from, to];
    } else if ("inSeconds" in target) {
      return `Gap ${item.id} has no source range.`;
    }
    const spans = groups.get(item.id) ?? [];
    if (spans.some(([from, to]) => span[0] < to && from < span[1])) return `Targets overlap on ${item.id}.`;
    groups.set(item.id, [...spans, span]);
  }
  return groups;
}

/** The parts of a clip that the spans leave, in source order. */
function remainingParts(clip: Clip, spans: Span[]): Span[] {
  const [clipFrom, clipTo] = clipSpan(clip);
  const parts: Span[] = [];
  let from = clipFrom;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (start > from) parts.push([from, start]);
    from = Math.max(from, end);
  }
  if (clipTo > from) parts.push([from, clipTo]);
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
      remainingParts(item, spans).forEach(([from, to], index) =>
        nodes.push({ item: { ...item, inSeconds: toSeconds(from), outSeconds: toSeconds(to) }, fresh: index > 0 }),
      );
    }
  }
  return result(state, assignIds(nodes, opId));
}

/** The parts of `[from, to]` that no clip holds, in source order. Values are microseconds. */
function missingParts(items: SequenceItem[], from: number, to: number): Span[] {
  const held = items.filter(isClip).map(clipSpan).sort((a, b) => a[0] - b[0]);
  const parts: Span[] = [];
  let cursor = from;
  for (const [start, end] of held) {
    if (cursor >= to) break;
    if (end <= cursor) continue;
    if (start > cursor) parts.push([cursor, Math.min(start, to)]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < to) parts.push([cursor, to]);
  return parts;
}

/**
 * Places one missing part by the first rule that applies:
 * (1) bridge, (2) next clip, (3) previous clip, (4) after the latest clip before it, (5) sequence start.
 * Rules 1 to 3 keep the id of the existing clip. Rules 4 and 5 add a clip with a new id.
 */
function insertPart(nodes: Node[], from: number, to: number): void {
  const endings = nodes.flatMap((node, index) => (isClip(node.item) && toMicro(node.item.outSeconds) === from ? [index] : []));
  for (const index of endings) {
    const ending = nodes[index]!;
    const following = nodes[index + 1];
    if (following && isClip(ending.item) && isClip(following.item) && toMicro(following.item.inSeconds) === to) {
      ending.item = { ...ending.item, outSeconds: following.item.outSeconds };
      nodes.splice(index + 1, 1);
      return;
    }
  }
  const starting = nodes[nodes.findIndex(({ item }) => isClip(item) && toMicro(item.inSeconds) === to)];
  if (starting && isClip(starting.item)) {
    starting.item = { ...starting.item, inSeconds: toSeconds(from) };
    return;
  }
  const ending = nodes[endings[0] ?? -1];
  if (ending && isClip(ending.item)) {
    ending.item = { ...ending.item, outSeconds: toSeconds(to) };
    return;
  }
  let before = -1;
  let latest = -Infinity;
  for (const [index, { item }] of nodes.entries()) {
    if (!isClip(item)) continue;
    const end = toMicro(item.outSeconds);
    if (end <= from && end >= latest) {
      before = index;
      latest = end;
    }
  }
  nodes.splice(before + 1, 0, { item: { kind: "clip", id: "", inSeconds: toSeconds(from), outSeconds: toSeconds(to) }, fresh: true });
}

/** Checks every restore range and returns it in microseconds, or a refusal. */
function restoreSpans(state: SequenceState, op: RestoreOperation): Span[] | string {
  if (op.ranges.length === 0) return "The restore needs one or more ranges.";
  const spans: Span[] = [];
  for (const range of op.ranges) {
    if (!Number.isFinite(range.inSeconds) || !Number.isFinite(range.outSeconds)) return "The restore range is not a number.";
    const from = toMicro(range.inSeconds);
    const to = toMicro(range.outSeconds);
    if (from >= to) return "The restore range is empty.";
    if (from < 0 || to > toMicro(state.sourceDurationSeconds)) return "The restore range is outside the source.";
    spans.push([from, to]);
  }
  if (spans.some(([from, to], index) => spans.some(([otherFrom, otherTo], other) => other !== index && from < otherTo && otherFrom < to))) {
    return "The restore ranges must not overlap.";
  }
  return spans;
}

/** Restores each range in order. One operation gives one new id per new clip, numbered at the end. */
function restoreOp(state: SequenceState, op: RestoreOperation, opId: string): ApplyResult {
  const spans = restoreSpans(state, op);
  if (typeof spans === "string") return refuse(spans);
  const nodes = toNodes(state.items);
  let added = false;
  for (const [from, to] of spans) {
    const parts = missingParts(nodes.map(node => node.item), from, to);
    for (const [start, end] of parts) {
      insertPart(nodes, start, end);
      added = true;
    }
  }
  if (!added) return refuse("The restore ranges are already in the sequence.");
  return result(state, assignIds(nodes, opId));
}

/** Finds the node index of a point. A point with a time splits its clip first. */
function resolvePoint(nodes: Node[], point: Exclude<Point, null>): number | string {
  const index = nodes.findIndex(({ item }) => item.id === point.itemId);
  if (index < 0) return "The point names an item that does not exist.";
  if (!("atSeconds" in point)) return index;
  const { item, fresh } = nodes[index]!;
  if (!Number.isFinite(point.atSeconds)) return "The point time is not inside a clip.";
  const at = toMicro(point.atSeconds);
  if (!isClip(item) || !inside(item, at)) return "The point time is not inside a clip.";
  nodes.splice(index, 1, { item: { ...item, outSeconds: toSeconds(at) }, fresh }, { item: { ...item, inSeconds: toSeconds(at) }, fresh: true });
  return index + 1;
}

function insertGapOp(state: SequenceState, op: InsertGapOperation, opId: string): ApplyResult {
  const micro = toMicro(op.seconds);
  if (!(micro > 0 && micro <= toMicro(MAX_GAP_SECONDS))) return refuse("Gap seconds must be greater than zero and at most 60.");
  const nodes = toNodes(state.items);
  const index = op.at === null ? nodes.length : resolvePoint(nodes, op.at);
  if (typeof index === "string") return refuse(index);
  nodes.splice(index, 0, { item: { kind: "gap", id: "", seconds: toSeconds(micro) }, fresh: true });
  return result(state, assignIds(nodes, opId));
}

function moveOp(state: SequenceState, op: MoveOperation, opId: string): ApplyResult {
  const { items } = state;
  const grouped = groupTargets(items, op.targets);
  if (typeof grouped === "string") return refuse(grouped);
  const groups = new Map<string, Span>();
  for (const [id, spans] of grouped) {
    const merged = mergeSpans(spans);
    if (merged.length > 1) return refuse("Move targets must be contiguous.");
    groups.set(id, merged[0]!);
  }

  const selected = items.flatMap((item, index) => (groups.has(item.id) ? [index] : []));
  const last = selected.length - 1;
  for (let k = 1; k <= last; k++) {
    if (selected[k] !== selected[k - 1]! + 1) return refuse("Move targets must be contiguous.");
  }
  for (const [k, index] of selected.entries()) {
    const item = items[index]!;
    if (!isClip(item)) continue;
    const [from, to] = groups.get(item.id)!;
    const [clipFrom, clipTo] = clipSpan(item);
    if ((from > clipFrom && k > 0) || (to < clipTo && k < last)) return refuse("Move targets must be contiguous.");
  }

  const { to } = op;
  if (to !== null) {
    const pointIndex = items.findIndex(item => item.id === to.itemId);
    const pointItem = items[pointIndex];
    if (!pointItem) return refuse("The move point does not exist.");
    const span = groups.get(pointItem.id);
    if (!("atSeconds" in to)) {
      if (span && (!isClip(pointItem) || span[0] === clipSpan(pointItem)[0])) return refuse("The move point is inside the targets.");
    } else {
      if (!Number.isFinite(to.atSeconds)) return refuse("The move point is not inside a clip.");
      const at = toMicro(to.atSeconds);
      if (!isClip(pointItem) || !inside(pointItem, at)) return refuse("The move point is not inside a clip.");
      if (span && at >= span[0] && at <= span[1]) return refuse("The move point is inside the targets.");
    }
  }
  const toOrigin = to === null ? -1 : items.findIndex(item => item.id === to.itemId);

  const cuts = new Map<string, number[]>();
  for (const item of items) {
    const span = groups.get(item.id);
    if (!span || !isClip(item)) continue;
    const [clipFrom, clipTo] = clipSpan(item);
    const times: number[] = [];
    if (span[0] > clipFrom) times.push(span[0]);
    if (span[1] < clipTo) times.push(span[1]);
    cuts.set(item.id, times);
  }
  if (to !== null && "atSeconds" in to) cuts.set(to.itemId, [...(cuts.get(to.itemId) ?? []), toMicro(to.atSeconds)]);

  const pieces: MoveNode[] = [];
  for (const [origin, item] of items.entries()) {
    const span = groups.get(item.id);
    if (!isClip(item)) {
      pieces.push({ item: { ...item }, fresh: false, origin, selected: span !== undefined });
      continue;
    }
    const [clipFrom, clipTo] = clipSpan(item);
    const bounds = [clipFrom, ...[...(cuts.get(item.id) ?? [])].sort((a, b) => a - b), clipTo];
    for (let index = 0; index < bounds.length - 1; index++) {
      const from = bounds[index]!;
      const end = bounds[index + 1]!;
      const selectedPiece = span !== undefined && from >= span[0] && end <= span[1];
      pieces.push({ item: { ...item, inSeconds: toSeconds(from), outSeconds: toSeconds(end) }, fresh: index > 0, origin, selected: selectedPiece });
    }
  }

  const rest = pieces.filter(piece => !piece.selected);
  const moved = pieces.filter(piece => piece.selected);
  let at = rest.length;
  if (to !== null) {
    const toTime = "atSeconds" in to ? toMicro(to.atSeconds) : null;
    at = rest.findIndex(
      piece => piece.origin === toOrigin && (toTime === null || (isClip(piece.item) && toMicro(piece.item.inSeconds) === toTime)),
    );
  }
  rest.splice(at, 0, ...moved);
  return result(state, assignIds(rest, opId));
}

function paragraphOp(state: SequenceState, op: SetParagraphBreakOperation): ApplyResult {
  if (!Number.isFinite(op.atSeconds)) return refuse("The paragraph time is outside the source.");
  const at = toMicro(op.atSeconds);
  if (at < 0 || at > toMicro(state.sourceDurationSeconds)) return refuse("The paragraph time is outside the source.");
  const index = state.paragraphBreaks.findIndex(time => toMicro(time) === at);
  if (op.on === (index >= 0)) return refuse("The paragraph break already has that state.");
  const paragraphBreaks = op.on
    ? [...state.paragraphBreaks, toSeconds(at)].sort((a, b) => a - b)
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
