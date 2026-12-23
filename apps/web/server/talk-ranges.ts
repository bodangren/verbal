import type { TimelineItem, TimelineCover } from "@verbal/media";
import {
  compileSequence,
  project,
  toTranscriptDocument,
  type CompiledItem,
  type Generated,
  type ProjectedWord,
  type SequenceItem,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { StoryboardError } from "@verbal/storyboard";
import { frameRoundTimeline } from "./export-job";

/** One second holds this many integer microseconds (spec D10). */
const MICROSECONDS = 1_000_000;

/** An item of one scene's export slice, in sequence order. */
export type TalkItem = TimelineItem;

/** One scene and the anchor words its document id names. */
export type SceneAnchor = {
  id: string;
  /** Places the scene. */
  startWordId: string;
  /** Fallback placement when the start word is no longer in the view. */
  endWordId?: string;
};

/** One scene's slice of the compiled timeline. */
export type SceneSlice = {
  id: string;
  /** Sequence start of the slice, in whole microseconds. */
  startUs: number;
  /** The slice's items, in sequence order. */
  items: TalkItem[];
};

export type SceneSlicesInput = {
  /** The sequence state of the exported revision. */
  state: SequenceState;
  /** Every word of the source's newest transcript version, in source order. */
  words: readonly SourceWord[];
  /** Every scene of the storyboard, in document order. */
  scenes: readonly SceneAnchor[];
  /** Output frame rate. The whole timeline rounds once at this rate (spec D10). */
  fps?: number;
  /**
   * Resolves one generated fragment's cover from the scene at the item's
   * start (spec D12). Every fragment of one item names the same scene, so a
   * scene boundary never changes the cover; a split piece keeps its own
   * offset. Without a resolver the fragments keep the compiled text card.
   */
  resolveCover?: ResolveGeneratedCover;
  /**
   * The source's VIDEO stream length, so a rounded start stays on a real video
   * frame (spec S6-13, S6-20). Defaults to the state's container duration.
   */
  sourceVideoDurationSeconds?: number;
  /** The source's own frame rate, which the last-frame rule uses (spec S6-13). */
  sourceFps?: number;
};

function toMicroseconds(value: number): number {
  return Math.round(value * MICROSECONDS);
}

/** Length of one compiled item in whole microseconds. */
function itemMicroseconds(item: CompiledItem): number {
  if (item.kind === "video") {
    return toMicroseconds(item.endSeconds) - toMicroseconds(item.startSeconds);
  }
  return toMicroseconds(item.durationSeconds);
}

/** The playable sequence time before each state item, in whole microseconds. */
function itemOffsets(state: SequenceState): Map<string, number> {
  const offsets = new Map<string, number>();
  const replacementByPunch = new Map<string, number>();
  let elapsed = 0;
  for (const item of state.items) {
    offsets.set(item.id, elapsed);
    if (item.kind === "clip") {
      elapsed += toMicroseconds(item.outSeconds) - toMicroseconds(item.inSeconds);
    } else if (item.kind === "generated") {
      if (!replacementByPunch.has(item.punchInId)) {
        replacementByPunch.set(item.punchInId, elapsed);
      }
      elapsed += toMicroseconds(item.outSeconds) - toMicroseconds(item.inSeconds);
    } else if (item.kind === "gap") {
      elapsed += toMicroseconds(item.seconds);
    }
  }
  // A removed range plays nothing, so it sits at the running total. But a
  // range that a punch-in replaced sits after its replacement in state order
  // while its words play at the replacement in the compiled timeline: anchor
  // it at the generated item with the same punch id (spec D10). A plain cut
  // range keeps the running total, and so does a replacement whose generated
  // item is gone.
  for (const item of state.items) {
    if (item.kind === "removed" && item.punchInId !== undefined) {
      const replacement = replacementByPunch.get(item.punchInId);
      if (replacement !== undefined) {
        offsets.set(item.id, replacement);
      }
    }
  }
  return offsets;
}

/** The items by id, so that one word costs one lookup in place of a scan. */
function itemsById(state: SequenceState): Map<string, SequenceItem> {
  return new Map(state.items.map((item) => [item.id, item]));
}

/** The sequence position of one kept or removed word occurrence, in microseconds. */
function wordPosition(
  entry: ProjectedWord,
  items: ReadonlyMap<string, SequenceItem>,
  offsets: ReadonlyMap<string, number>,
): number {
  const base = entry.itemId === null ? 0 : (offsets.get(entry.itemId) ?? 0);
  if (entry.state !== "kept" || entry.itemId === null) {
    return base;
  }
  const item = items.get(entry.itemId);
  if (item === undefined) {
    return base;
  }
  if (item.kind === "generated") {
    return base + Math.max(0, toMicroseconds(entry.start) - toMicroseconds(item.inSeconds));
  }
  if (item.kind !== "clip") {
    return base;
  }
  return base + Math.max(0, toMicroseconds(entry.start) - toMicroseconds(item.inSeconds));
}

/** One projected word and its output position in whole microseconds. */
export type WordPosition = {
  entry: ProjectedWord;
  positionUs: number;
};

/** The output position of every projected word, in whole microseconds. */
export function wordPositions(
  state: SequenceState,
  projection: readonly ProjectedWord[],
): WordPosition[] {
  const offsets = itemOffsets(state);
  const items = itemsById(state);
  return projection.map((entry) => ({
    entry,
    positionUs: wordPosition(entry, items, offsets),
  }));
}

/** One generated fragment a cover resolves for, with its own slice offset. */
export type GeneratedCoverRequest = {
  itemId: string;
  cover: "auto" | "keep-picture";
  coverSourceSeconds: number;
  punchedText: string;
  /** The asset-local start of this fragment; split pieces add their slice offset. */
  visualOffsetSeconds: number;
};

/** Resolves one generated fragment's cover from the scene at the item's start. */
export type ResolveGeneratedCover = (
  item: GeneratedCoverRequest,
  sceneId: string | null,
) => TimelineCover;

/** One scene's slice of the timeline, as a frame range at the export rate. */
type SceneBounds = { id: string; startUs: number; startFrame: number; endFrame: number };

/** One scene's slice of the timeline, as a microsecond range without an fps. */
type SceneMicroBounds = { id: string; startUs: number; endUs: number };

function videoFragment(
  item: Extract<CompiledItem, { kind: "video" }>,
  offsetSeconds: number,
  durationSeconds: number,
): TalkItem {
  return {
    kind: "video",
    startSeconds: item.startSeconds + offsetSeconds,
    endSeconds: item.startSeconds + offsetSeconds + durationSeconds,
  };
}

/** Slices one generated piece at a scene edge; the cover stays whole (spec D10). */
function generatedFragment(
  item: Extract<CompiledItem, { kind: "generated" }>,
  offsetSeconds: number,
  durationSeconds: number,
): TalkItem {
  return {
    kind: "generated",
    itemId: item.itemId,
    assetId: item.assetId,
    inSeconds: item.inSeconds + offsetSeconds,
    durationSeconds,
    cover: item.cover,
    visualOffsetSeconds: item.visualOffsetSeconds + offsetSeconds,
    coverDurationSeconds: item.durationSeconds,
  };
}

/**
 * Cuts one rounded timeline into scenes on frame boundaries (spec S6-01).
 *
 * `bounds` are sorted, non-overlapping, and cover `[0, totalFrames)`. A video
 * item that a boundary falls inside splits into two touching source ranges, so
 * every playable frame lands in exactly one scene.
 */
function splitByFrames(
  entries: ReturnType<typeof frameRoundTimeline>,
  bounds: readonly SceneBounds[],
  fps: number,
): Map<string, TalkItem[]> {
  const result = new Map<string, TalkItem[]>();
  for (const bound of bounds) {
    result.set(bound.id, []);
  }
  for (const entry of entries) {
    for (const bound of bounds) {
      const from = Math.max(entry.startFrame, bound.startFrame);
      const to = Math.min(entry.endFrame, bound.endFrame);
      if (to <= from) {
        continue;
      }
      const durationSeconds = (to - from) / fps;
      const offsetSeconds = (from - entry.startFrame) / fps;
      const items = result.get(bound.id);
      if (items === undefined) {
        continue;
      }
      items.push(
        entry.item.kind === "video"
          ? videoFragment(entry.item, offsetSeconds, durationSeconds)
          : entry.item.kind === "generated"
            ? generatedFragment(entry.item, offsetSeconds, durationSeconds)
            : { kind: "silence", durationSeconds },
      );
    }
  }
  return result;
}

/**
 * Cuts one compiled timeline into scenes on exact microseconds.
 *
 * Used by the preview, which needs no frame grid. `bounds` are sorted,
 * non-overlapping, and cover `[0, totalMicroseconds)`.
 */
function splitByMicroseconds(
  items: readonly CompiledItem[],
  bounds: readonly SceneMicroBounds[],
): Map<string, TalkItem[]> {
  const result = new Map<string, TalkItem[]>();
  for (const bound of bounds) {
    result.set(bound.id, []);
  }
  let elapsed = 0;
  for (const item of items) {
    const startUs = elapsed;
    const endUs = elapsed + itemMicroseconds(item);
    elapsed = endUs;
    for (const bound of bounds) {
      const from = Math.max(startUs, bound.startUs);
      const to = Math.min(endUs, bound.endUs);
      if (to <= from) {
        continue;
      }
      const durationSeconds = (to - from) / MICROSECONDS;
      const offsetSeconds = (from - startUs) / MICROSECONDS;
      const sceneItems = result.get(bound.id);
      if (sceneItems === undefined) {
        continue;
      }
      sceneItems.push(
        item.kind === "video"
          ? videoFragment(item, offsetSeconds, durationSeconds)
          : item.kind === "generated"
            ? generatedFragment(item, offsetSeconds, durationSeconds)
            : { kind: "silence", durationSeconds },
      );
    }
  }
  return result;
}

/**
 * Resolves the cover of every generated fragment from the scene at its
 * item's start. The first slice that holds a fragment of the item owns the
 * cover for all of its fragments, so a scene boundary never changes it,
 * while each fragment keeps its own slice offset (spec D12).
 */
function withGeneratedCovers(
  slices: SceneSlice[],
  input: SceneSlicesInput,
): SceneSlice[] {
  const resolveCover = input.resolveCover;
  const itemScene = new Map<string, string | null>();
  if (resolveCover !== undefined) {
    for (const slice of slices) {
      for (const item of slice.items) {
        if (item.kind === "generated" && !itemScene.has(item.itemId)) {
          itemScene.set(item.itemId, sceneAtGeneratedItemStart(slices, item.itemId));
        }
      }
    }
  }
  const storedById = new Map<string, Generated>();
  for (const entry of input.state.items) {
    if (entry.kind === "generated") {
      storedById.set(entry.id, entry);
    }
  }
  return slices.map((slice) => ({
    ...slice,
    items: slice.items.map((item) => {
      if (item.kind !== "generated") {
        return item;
      }
      const stored = storedById.get(item.itemId);
      if (stored === undefined && resolveCover === undefined) {
        return item;
      }
      return {
        ...item,
        ...(stored === undefined
          ? {}
          : { coverDurationSeconds: stored.assetDurationSeconds }),
        ...(resolveCover === undefined || stored === undefined
          ? {}
          : {
              cover: resolveCover(
                {
                  itemId: item.itemId,
                  cover: stored.cover,
                  coverSourceSeconds: stored.coverSourceSeconds,
                  punchedText: stored.text,
                  visualOffsetSeconds: item.visualOffsetSeconds,
                },
                itemScene.get(item.itemId) ?? null,
              ),
            }),
      };
    }),
  }));
}

/** Finds the scene that contains the first fragment of a generated item. */
export function sceneAtGeneratedItemStart(
  slices: readonly SceneSlice[],
  itemId: string,
): string | null {
  for (const slice of slices) {
    if (slice.items.some((item) => item.kind === "generated" && item.itemId === itemId)) {
      return slice.id;
    }
  }
  return null;
}

/**
 * Splits the compiled timeline of one revision into one slice per scene.
 *
 * `compileSequence` runs once, so no scene infers media from word times and no
 * clip is played twice (spec S6-01, S6-02). A scene is placed by the sequence
 * position of its start anchor word, or of its end anchor word when the start
 * word is no longer in the view: the offset of the clip that holds the word
 * plus the word start inside that clip. End anchors never cut a slice and
 * their order never refuses an export (spec S6-16).
 *
 * The first scene starts at 0, and each scene owns the timeline slice up to the
 * next scene's start, so every playable microsecond belongs to exactly one
 * scene. Scenes come back in sequence order, not document order (spec S6-12).
 *
 * With `fps`, the cumulative boundaries of the whole timeline round once at
 * that rate and scenes split on frame boundaries; the concatenated scenes equal
 * the plain export items of the same revision (spec S6-03).
 */
export function computeSceneSlices(input: SceneSlicesInput): SceneSlice[] {
  if (input.scenes.length === 0) {
    return [];
  }

  const projection = project(input.state, input.words);
  const documentWords = toTranscriptDocument(input.state, projection).document.words;
  const indexById = new Map(documentWords.map((word, index) => [word.id, index] as const));
  const offsets = itemOffsets(input.state);
  const items = itemsById(input.state);

  const starts = input.scenes.map((scene) => {
    const anchors = `${scene.startWordId}..${scene.endWordId ?? scene.startWordId}`;
    const index =
      indexById.get(scene.startWordId) ??
      (scene.endWordId === undefined ? undefined : indexById.get(scene.endWordId));
    if (index === undefined) {
      throw new StoryboardError("unknown-anchor", `unknown anchor: ${anchors}`);
    }
    const entry = projection[index];
    return {
      id: scene.id,
      startUs: entry === undefined ? 0 : wordPosition(entry, items, offsets),
    };
  });

  const ordered = [...starts].sort((left, right) => left.startUs - right.startUs);

  const compiled = compileSequence(input.state);

  if (input.fps === undefined) {
    let previous = 0;
    const bounds: SceneMicroBounds[] = ordered.map((scene, index) => {
      const startUs = index === 0 ? 0 : Math.max(previous, scene.startUs);
      previous = startUs;
      return { id: scene.id, startUs, endUs: 0 };
    });
    const totalUs = compiled.reduce((sum, item) => sum + itemMicroseconds(item), 0);
    bounds.forEach((bound, index) => {
      bound.endUs =
        index + 1 < bounds.length ? Math.min(totalUs, bounds[index + 1]!.startUs) : totalUs;
    });
    const split = splitByMicroseconds(compiled, bounds);
    return withGeneratedCovers(
      ordered.map((scene, index) => ({
        id: scene.id,
        startUs: bounds[index]?.startUs ?? scene.startUs,
        items: split.get(scene.id) ?? [],
      })),
      input,
    );
  }

  const fps = input.fps;
  const entries = frameRoundTimeline(compiled, fps, {
    durationSeconds: input.sourceVideoDurationSeconds ?? input.state.sourceDurationSeconds,
    fps: input.sourceFps ?? fps,
  });
  const totalFrames = entries.length > 0 ? (entries[entries.length - 1]?.endFrame ?? 0) : 0;
  let previousFrame = 0;
  const bounds: SceneBounds[] = ordered.map((scene, index) => {
    const frame =
      index === 0 ? 0 : Math.max(previousFrame, Math.round((scene.startUs * fps) / MICROSECONDS));
    previousFrame = frame;
    return {
      id: scene.id,
      startUs: index === 0 ? 0 : scene.startUs,
      startFrame: frame,
      endFrame: 0,
    };
  });
  bounds.forEach((bound, index) => {
    bound.endFrame =
      index + 1 < bounds.length
        ? Math.min(totalFrames, bounds[index + 1]!.startFrame)
        : totalFrames;
  });
  const split = splitByFrames(entries, bounds, fps);
  return withGeneratedCovers(
    ordered.map((scene, index) => ({
      id: scene.id,
      startUs: bounds[index]?.startUs ?? scene.startUs,
      items: split.get(scene.id) ?? [],
    })),
    input,
  );
}
