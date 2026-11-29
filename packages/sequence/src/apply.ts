import { roundSeconds } from "./time";
import { MAX_GAP_SECONDS } from "./types";
import type {
  ApplyResult,
  Clip,
  EditOperation,
  InsertGapOperation,
  MoveOperation,
  Point,
  Removed,
  SequenceItem,
  SequenceState,
  SetParagraphBreakOperation,
  SwapOperation,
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
const isRemoved = (item: SequenceItem): item is Removed => item.kind === "removed";
const isRanged = (item: SequenceItem): item is Clip | Removed => isClip(item) || isRemoved(item);
const refuse = (message: string): ApplyResult => ({ ok: false, code: "invalid-operation", message });
const toNodes = (items: SequenceItem[]): Node[] => items.map(item => ({ item: { ...item }, fresh: false }));
const rangeSpan = (item: Clip | Removed): Span => [toMicro(item.inSeconds), toMicro(item.outSeconds)];
const inside = (item: Clip | Removed, at: number): boolean => {
  const [from, to] = rangeSpan(item);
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

/** Returns the rounded sum of the clip and gap seconds. Removed ranges play nothing. */
export function sequenceDuration(state: SequenceState): number {
  return roundSeconds(
    state.items.reduce(
      (sum, item) => sum + (item.kind === "clip" ? item.outSeconds - item.inSeconds : item.kind === "gap" ? item.seconds : 0),
      0,
    ),
  );
}

/** Gives each fresh item its `<opId>:<n>` id, numbered from 1 from left to right. */
function assignIds(nodes: Node[], opId: string): SequenceItem[] {
  let next = 0;
  return nodes.map(({ item, fresh }) => (fresh ? { ...item, id: `${opId}:${++next}` } : item));
}

/**
 * Merges neighbouring clips whose source ranges touch in integer
 * microseconds; the merged clip keeps the earlier id. Removed ranges never
 * merge: each keeps the exact range of the cut that made it. Then numbers
 * the fresh items from left to right.
 */
function normalize(nodes: Node[], opId: string): SequenceItem[] {
  const merged: Node[] = [];
  for (const node of nodes) {
    const last = merged[merged.length - 1];
    if (
      last &&
      isClip(last.item) &&
      isClip(node.item) &&
      toMicro(last.item.outSeconds) === toMicro(node.item.inSeconds)
    ) {
      last.item = { ...last.item, outSeconds: node.item.outSeconds };
      continue;
    }
    merged.push(node);
  }
  return assignIds(merged, opId);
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

/**
 * Checks targets against which kinds take a source range and which take a
 * whole item, and groups their spans by item id. Returns the refusal text on
 * error.
 */
function groupTargets(
  items: SequenceItem[],
  targets: Target[],
  rangeKinds: ReadonlySet<SequenceItem["kind"]>,
  wholeKinds: ReadonlySet<SequenceItem["kind"]>,
): Map<string, Span[]> | string {
  if (targets.length === 0) return "The target list is empty.";
  const groups = new Map<string, Span[]>();
  for (const target of targets) {
    const item = items.find(candidate => candidate.id === target.itemId);
    if (!item) return `Item ${target.itemId} does not exist.`;
    let span: Span = [-Infinity, Infinity];
    if ("inSeconds" in target) {
      if (!rangeKinds.has(item.kind)) return `Item ${item.id} cannot take a source range.`;
      if (!Number.isFinite(target.inSeconds) || !Number.isFinite(target.outSeconds)) return `The range of item ${item.id} is not a number.`;
      const ranged = item as Clip | Removed;
      const [itemFrom, itemTo] = rangeSpan(ranged);
      const from = toMicro(target.inSeconds);
      const to = toMicro(target.outSeconds);
      if (from >= to || from < itemFrom || to > itemTo) return `The range is empty or outside item ${item.id}.`;
      span = [from, to];
    } else if (!wholeKinds.has(item.kind)) {
      return `Item ${item.id} cannot be a whole target.`;
    }
    const spans = groups.get(item.id) ?? [];
    if (spans.some(([from, to]) => span[0] < to && from < span[1])) return `Targets overlap on ${item.id}.`;
    groups.set(item.id, [...spans, span]);
  }
  return groups;
}

const CUT_RANGES: ReadonlySet<SequenceItem["kind"]> = new Set(["clip"]);
const CUT_WHOLE: ReadonlySet<SequenceItem["kind"]> = new Set(["gap"]);
const RESTORE_KINDS: ReadonlySet<SequenceItem["kind"]> = new Set(["removed"]);
const MOVE_RANGES: ReadonlySet<SequenceItem["kind"]> = new Set(["clip", "removed"]);
const MOVE_WHOLE: ReadonlySet<SequenceItem["kind"]> = new Set(["gap", "removed"]);

function cutOp(state: SequenceState, targets: Target[], opId: string): ApplyResult {
  const groups = groupTargets(state.items, targets, CUT_RANGES, CUT_WHOLE);
  if (typeof groups === "string") return refuse(groups);
  const nodes: Node[] = [];
  for (const item of state.items) {
    const spans = groups.get(item.id);
    if (!spans) {
      nodes.push({ item: { ...item }, fresh: false });
      continue;
    }
    if (item.kind === "gap") continue;
    if (!isClip(item)) return refuse(`A cut cannot target removed range ${item.id}.`);
    const [itemFrom, itemTo] = rangeSpan(item);
    let cursor = itemFrom;
    let first = true;
    const push = (from: number, to: number, kind: "clip" | "removed"): void => {
      if (kind === "clip") {
        nodes.push({ item: { ...item, inSeconds: toSeconds(from), outSeconds: toSeconds(to) }, fresh: !first });
      } else {
        nodes.push({ item: { kind: "removed", id: item.id, inSeconds: toSeconds(from), outSeconds: toSeconds(to) }, fresh: !first });
      }
      first = false;
    };
    for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
      if (start > cursor) push(cursor, start, "clip");
      push(start, end, "removed");
      cursor = end;
    }
    if (cursor < itemTo) push(cursor, itemTo, "clip");
  }
  return result(state, normalize(nodes, opId));
}

function restoreOp(state: SequenceState, targets: Target[], opId: string): ApplyResult {
  const groups = groupTargets(state.items, targets, RESTORE_KINDS, RESTORE_KINDS);
  if (typeof groups === "string") return refuse(groups);
  const nodes: Node[] = [];
  for (const item of state.items) {
    const spans = groups.get(item.id);
    if (!spans) {
      nodes.push({ item: { ...item }, fresh: false });
      continue;
    }
    if (!isRemoved(item)) return refuse(`A restore can only target a removed range, not item ${item.id}.`);
    const [itemFrom, itemTo] = rangeSpan(item);
    if (spans.length === 1 && spans[0]![0] === -Infinity) {
      nodes.push({ item: { kind: "clip", id: item.id, inSeconds: item.inSeconds, outSeconds: item.outSeconds }, fresh: false });
      continue;
    }
    let cursor = itemFrom;
    let first = true;
    const push = (from: number, to: number, kind: "clip" | "removed"): void => {
      if (kind === "clip") {
        nodes.push({ item: { kind: "clip", id: item.id, inSeconds: toSeconds(from), outSeconds: toSeconds(to) }, fresh: !first });
      } else {
        nodes.push({ item: { ...item, inSeconds: toSeconds(from), outSeconds: toSeconds(to) }, fresh: !first });
      }
      first = false;
    };
    for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
      if (start > cursor) push(cursor, start, "removed");
      push(start, end, "clip");
      cursor = end;
    }
    if (cursor < itemTo) push(cursor, itemTo, "removed");
  }
  return result(state, normalize(nodes, opId));
}

/** Replaces open whole-item spans with the item bounds, then joins the spans. */
function finiteSpans(spans: Span[], item: Clip | Removed): Span[] {
  const [from, to] = rangeSpan(item);
  return mergeSpans(
    spans.map(([start, end]) => [start === -Infinity ? from : start, end === Infinity ? to : end] as Span),
  );
}

/** The source spans of the ranged items that a target group names. */
function sourceSpans(groups: Map<string, Span[]>, items: SequenceItem[]): Span[] {
  return mergeSpans(
    [...groups].flatMap(([id, spans]) => {
      const item = items.find((candidate) => candidate.id === id);
      return item !== undefined && isRanged(item) ? finiteSpans(spans, item) : [];
    }),
  );
}

/** True when one span of each sorted list shares source seconds. */
function overlaps(left: Span[], right: Span[]): boolean {
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i]![0] < right[j]![1] && right[j]![0] < left[i]![1]) return true;
    if (left[i]![1] <= right[j]![1]) i += 1;
    else j += 1;
  }
  return false;
}

/** Splits one ranged item into the selected and the untouched pieces, in order. */
function pushSplit(
  nodes: Node[],
  item: Clip | Removed,
  spans: Span[],
  selected: "clip" | "removed",
): void {
  const [itemFrom, itemTo] = rangeSpan(item);
  const other = selected === "clip" ? "removed" : "clip";
  let cursor = itemFrom;
  let first = true;
  const push = (from: number, to: number, kind: "clip" | "removed"): void => {
    const base = { id: item.id, inSeconds: toSeconds(from), outSeconds: toSeconds(to) };
    nodes.push({
      item: kind === "clip" ? { kind: "clip", ...base } : { kind: "removed", ...base },
      fresh: !first,
    });
    first = false;
  };
  for (const [start, end] of spans) {
    if (start > cursor) push(cursor, start, other);
    push(start, end, selected);
    cursor = end;
  }
  if (cursor < itemTo) push(cursor, itemTo, other);
}

/**
 * Restores the alternative and cuts the kept attempt in one step (spec D9).
 * Both lists are checked against the input state before any piece changes.
 */
function swapOp(state: SequenceState, op: SwapOperation, opId: string): ApplyResult {
  if (op.restore.length === 0 && op.cut.length === 0) {
    return refuse("A swap needs at least one restore or cut target.");
  }
  const restoreGroups =
    op.restore.length === 0
      ? new Map<string, Span[]>()
      : groupTargets(state.items, op.restore, RESTORE_KINDS, RESTORE_KINDS);
  if (typeof restoreGroups === "string") return refuse(restoreGroups);
  const cutGroups =
    op.cut.length === 0
      ? new Map<string, Span[]>()
      : groupTargets(state.items, op.cut, CUT_RANGES, CUT_WHOLE);
  if (typeof cutGroups === "string") return refuse(cutGroups);

  if (overlaps(sourceSpans(restoreGroups, state.items), sourceSpans(cutGroups, state.items))) {
    return refuse("The restore and cut targets overlap.");
  }

  const nodes: Node[] = [];
  for (const item of state.items) {
    const restore = restoreGroups.get(item.id);
    const cut = cutGroups.get(item.id);
    if (restore === undefined && cut === undefined) {
      nodes.push({ item: { ...item }, fresh: false });
      continue;
    }
    if (restore !== undefined) {
      if (!isRemoved(item)) return refuse(`A restore can only target a removed range, not item ${item.id}.`);
      pushSplit(nodes, item, finiteSpans(restore, item), "clip");
      continue;
    }
    if (item.kind === "gap") continue;
    if (!isClip(item)) return refuse(`A cut cannot target removed range ${item.id}.`);
    pushSplit(nodes, item, finiteSpans(cut ?? [], item), "removed");
  }
  return result(state, normalize(nodes, opId));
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
  return result(state, normalize(nodes, opId));
}

function moveOp(state: SequenceState, op: MoveOperation, opId: string): ApplyResult {
  const { items } = state;
  const grouped = groupTargets(items, op.targets, MOVE_RANGES, MOVE_WHOLE);
  if (typeof grouped === "string") return refuse(grouped);
  const groups = new Map<string, Span>();
  for (const [id, spans] of grouped) {
    const item = items.find(candidate => candidate.id === id)!;
    let finite = spans;
    if (isRanged(item)) {
      const [from, to] = rangeSpan(item);
      finite = spans.map(([start, end]) => [
        start === -Infinity ? from : start,
        end === Infinity ? to : end,
      ] as Span);
    }
    const merged = mergeSpans(finite);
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
    if (!isRanged(item)) continue;
    const [from, to] = groups.get(item.id)!;
    const [itemFrom, itemTo] = rangeSpan(item);
    if ((from > itemFrom && k > 0) || (to < itemTo && k < last)) return refuse("Move targets must be contiguous.");
  }

  const { to } = op;
  if (to !== null) {
    const pointIndex = items.findIndex(item => item.id === to.itemId);
    const pointItem = items[pointIndex];
    if (!pointItem) return refuse("The move point does not exist.");
    const span = groups.get(pointItem.id);
    if (!("atSeconds" in to)) {
      if (span && (!isRanged(pointItem) || span[0] === rangeSpan(pointItem)[0])) return refuse("The move point is inside the targets.");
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
    if (!span || !isRanged(item)) continue;
    const [itemFrom, itemTo] = rangeSpan(item);
    const times: number[] = [];
    if (span[0] > itemFrom) times.push(span[0]);
    if (span[1] < itemTo) times.push(span[1]);
    cuts.set(item.id, times);
  }
  if (to !== null && "atSeconds" in to) cuts.set(to.itemId, [...(cuts.get(to.itemId) ?? []), toMicro(to.atSeconds)]);

  const pieces: MoveNode[] = [];
  for (const [origin, item] of items.entries()) {
    const span = groups.get(item.id);
    if (!isRanged(item)) {
      pieces.push({ item: { ...item }, fresh: false, origin, selected: span !== undefined });
      continue;
    }
    const [itemFrom, itemTo] = rangeSpan(item);
    const bounds = [...new Set([itemFrom, ...[...(cuts.get(item.id) ?? [])].sort((a, b) => a - b), itemTo])];
    for (let index = 0; index < bounds.length - 1; index++) {
      const from = bounds[index]!;
      const end = bounds[index + 1]!;
      const selectedPiece = span !== undefined && from >= span[0] && end <= span[1];
      const piece: Clip | Removed = item.kind === "clip"
        ? { kind: "clip", id: item.id, inSeconds: toSeconds(from), outSeconds: toSeconds(end) }
        : { kind: "removed", id: item.id, inSeconds: toSeconds(from), outSeconds: toSeconds(end) };
      pieces.push({ item: piece, fresh: index > 0, origin, selected: selectedPiece });
    }
  }

  const rest = pieces.filter(piece => !piece.selected);
  const moved = pieces.filter(piece => piece.selected);
  let at = rest.length;
  if (to !== null) {
    const toTime = "atSeconds" in to ? toMicro(to.atSeconds) : null;
    at = rest.findIndex(
      piece => piece.origin === toOrigin && (toTime === null || (isRanged(piece.item) && toMicro(piece.item.inSeconds) === toTime)),
    );
  }
  rest.splice(at, 0, ...moved);
  return result(state, normalize(rest, opId));
}

function paragraphOp(state: SequenceState, op: SetParagraphBreakOperation, opId: string): ApplyResult {
  if (!Number.isFinite(op.atSeconds)) return refuse("The paragraph time is outside the source.");
  const at = toMicro(op.atSeconds);
  if (at < 0 || at > toMicro(state.sourceDurationSeconds)) return refuse("The paragraph time is outside the source.");
  const index = state.paragraphBreaks.findIndex(time => toMicro(time) === at);
  if (op.on === (index >= 0)) return refuse("The paragraph break already has that state.");
  const paragraphBreaks = op.on
    ? [...state.paragraphBreaks, toSeconds(at)].sort((a, b) => a - b)
    : state.paragraphBreaks.filter((_, position) => position !== index);
  return { ok: true, state: { ...state, items: normalize(toNodes(state.items), opId), paragraphBreaks } };
}

/**
 * Applies one edit and returns the new state, or a refusal. The input is never changed.
 * Merges neighbours of the same ranged kind that touch, then gives new items
 * `<opId>:<n>` ids, numbered from 1 in the order they appear in the result.
 */
export function apply(state: SequenceState, op: EditOperation, opId: string): ApplyResult {
  switch (op.kind) {
    case "cut":
      return cutOp(state, op.targets, opId);
    case "restore":
      return restoreOp(state, op.targets, opId);
    case "swap":
      return swapOp(state, op, opId);
    case "move":
      return moveOp(state, op, opId);
    case "insertGap":
      return insertGapOp(state, op, opId);
    case "setParagraphBreak":
      return paragraphOp(state, op, opId);
  }
}
