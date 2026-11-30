import { nodeFileSystem, type FileSystem } from "@verbal/core";
import { probeMedia, runCommand, type MediaInfo } from "@verbal/media";
import { ProjectDb } from "@verbal/core/project-db";
import { PREVIEW_CARD_LABEL, validateBrandKit, type BrandKit } from "@verbal/compose";
import {
  formatLink,
  parseLink,
  StoryboardError,
  type LinkGeometry,
  type LinkTarget,
  type Scene,
  type StoryboardDocument,
} from "@verbal/storyboard";
import {
  compileSequence,
  compiledDuration,
  project,
  toTranscriptDocument,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { cueContextOf, resolveStoryboard } from "./anchor-resolve";
import { cueSecondsInSlice, cueWordIdsOf, type PropCueContext } from "./prop-cues";
import {
  assertExportable,
  parseMediaContext,
  planPreviewOutput,
  readMediaContext,
  readProjectSequence,
  readSourceTiming,
  readStoryboardSnapshot,
  staleStoryboardVersionIfChanged,
  type ProjectSequence,
  type SequenceAt,
} from "./storyboard-api";
import { computeSceneSlices, wordPositions, type SceneSlice } from "./talk-ranges";
import { requireAbsolutePath } from "./validation";

const MICROSECONDS = 1_000_000;
const DEFAULT_FPS = 30;
const DEFAULT_BRAND_LOUDNESS = -16;

export type ResolveSceneResponse = {
  t: number;
  sceneId: string;
  sceneIndex: number;
  sceneStart: number;
  sceneEnd: number;
  wordIds: string[];
  sequenceItemId: string | null;
  cueWordIds: string[];
  /** Scenes that could not resolve, each with its machine reason. */
  unresolvedScenes?: readonly { sceneId: string; reason: string }[];
  link: string;
};

export type ResolveBrandResponse = {
  brand: "title" | "outro";
  t: number;
  start: number;
  end: number;
  link: string;
};

export type ResolvePreviewCardResponse = {
  preview: string;
  t: number;
  start: number;
  end: number;
  link: string;
};

export type ResolveQuery = {
  root: unknown;
  t?: unknown;
  scene?: unknown;
  word?: unknown;
  xywh?: unknown;
  brand?: unknown;
  includeBrand?: unknown;
  fps?: unknown;
  /** Optional JSON-encoded media context (spec D8). */
  context?: unknown;
};

export type ResolveApiDeps = {
  fs: FileSystem;
  readProject?: (root: string, at?: SequenceAt) => ProjectSequence;
  /** Reads source streams. Defaults to ffprobe; injected in tests. */
  probe?: (file: string) => Promise<MediaInfo>;
};

type SceneStep = {
  kind: "scene";
  sceneId: string;
  sceneIndex: number;
  startUs: number;
  endUs: number;
  slice: SceneSlice;
};

type BrandStep = {
  kind: "brand";
  brand: "title" | "outro";
  startUs: number;
  endUs: number;
};

type PreviewCardStep = {
  kind: "preview-card";
  startUs: number;
  endUs: number;
};

type PlannedStep = SceneStep | BrandStep | PreviewCardStep;

type WordOccurrence = {
  docId: string;
  sourceId: string;
  itemId: string;
  positionUs: number;
  sceneIndex: number;
};

type ClipPlay = {
  itemId: string;
  startUs: number;
  endUs: number;
  inUs: number;
  outUs: number;
};

type ScenePlan = {
  scene: Scene;
  slice: SceneSlice;
  sceneIndex: number;
};

function toMicroseconds(seconds: number): number {
  return Math.round(seconds * MICROSECONDS);
}

function singleValue(value: unknown, field: string): unknown {
  if (Array.isArray(value)) {
    throw new StoryboardError("invalid-link", `${field} must be a single value`);
  }
  return value;
}

function sliceDurationSeconds(items: SceneSlice["items"]): number {
  return items.reduce(
    (sum, item) =>
      sum + (item.kind === "video" ? item.endSeconds - item.startSeconds : item.durationSeconds),
    0,
  );
}

function defaultBrand(projectName: string): BrandKit {
  return {
    title: { text: projectName },
    outro: { text: "" },
    contact: { name: "" },
    lowerThird: { name: "" },
    loudnessLufs: DEFAULT_BRAND_LOUDNESS,
  };
}

function readProjectName(root: string): string {
  const db = ProjectDb.open(root);
  try {
    return db.project().name;
  } finally {
    db.close();
  }
}

function parseBrand(value: unknown): BrandKit {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new StoryboardError("invalid-link", "brand must be valid JSON");
    }
  }

  return validateBrandKit(parsed);
}

function readIncludeBrand(value: unknown): boolean {
  if (value === undefined || value === null || value === "") {
    return true;
  }
  if (value === true || value === "true") {
    return true;
  }
  if (value === false || value === "false") {
    return false;
  }
  throw new StoryboardError("invalid-link", "includeBrand must be true or false");
}

export type ResolveOverrides = {
  brand?: BrandKit;
  includeBrand: boolean;
  fps: number;
};

/** Validates the optional brand, fps and includeBrand overrides once. */
export function validateResolveOverrides(input: {
  brand?: unknown;
  includeBrand?: unknown;
  fps?: unknown;
}): ResolveOverrides {
  const brandValue = singleValue(input.brand, "brand");
  const overrides: ResolveOverrides = {
    includeBrand: readIncludeBrand(singleValue(input.includeBrand, "includeBrand")),
    fps: readFps(singleValue(input.fps, "fps")),
  };
  if (brandValue !== undefined && brandValue !== null && brandValue !== "") {
    overrides.brand = parseBrand(brandValue);
  }
  return overrides;
}

function readFps(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_FPS;
  }
  const fps = typeof value === "number" ? value : Number(String(value));
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new StoryboardError("invalid-link", "fps must be a finite positive number");
  }
  return fps;
}

function parseSelector(
  query: ResolveQuery,
  root: string,
): {
  target: LinkTarget;
  geometry?: LinkGeometry;
} {
  const selectors: [string, unknown][] = [];
  if (query.t !== undefined && query.t !== null) selectors.push(["t", query.t]);
  if (query.scene !== undefined && query.scene !== null) selectors.push(["scene", query.scene]);
  if (query.word !== undefined && query.word !== null) selectors.push(["word", query.word]);

  if (selectors.length !== 1) {
    throw new StoryboardError("invalid-link", "resolve needs exactly one of t, scene, or word");
  }

  const [key, value] = selectors[0]!;
  const raw = typeof value === "string" ? value : String(value);
  const encoded = key === "t" ? raw : encodeURIComponent(raw);
  let candidate = `verbal:${encodeURIComponent(root)}#${key}=${encoded}`;
  if (query.xywh !== undefined && query.xywh !== null) {
    candidate += `&xywh=${String(query.xywh)}`;
  }

  const parsed = parseLink(candidate);
  return parsed.geometry === undefined
    ? { target: parsed.target }
    : { target: parsed.target, geometry: parsed.geometry };
}

function cueWordIdsFor(
  scene: Scene,
  slice: SceneSlice,
  words: readonly SourceWord[],
  cueContext?: PropCueContext,
): string[] {
  if (scene.disabled === true) {
    return [];
  }

  const ids = cueWordIdsOf(scene.props ?? {}, cueContext);
  const starts = new Map(words.map((word) => [word.id, word.start] as const));
  return [...ids].filter((id) => {
    const start = starts.get(id);
    return start !== undefined && cueSecondsInSlice(slice.items, start) !== null;
  });
}

function wordIdsFor(occurrences: readonly WordOccurrence[], sceneIndex: number): string[] {
  return occurrences.filter((entry) => entry.sceneIndex === sceneIndex).map((entry) => entry.docId);
}

/**
 * The played clips in sequence order, with their exact output and source
 * microsecond ranges.
 *
 * This follows `compileSequence`: removed items and zero-length items play
 * nothing, so they take no output space. Touching clips stay separate here,
 * which keeps their identities even when the compiler merges their ranges.
 */
function clipPlays(state: SequenceState): ClipPlay[] {
  const plays: ClipPlay[] = [];
  let outputUs = 0;

  for (const item of state.items) {
    if (item.kind === "removed") {
      continue;
    }
    if (item.kind === "gap") {
      const durationUs = toMicroseconds(item.seconds);
      if (durationUs >= 1) {
        outputUs += durationUs;
      }
      continue;
    }

    const inUs = toMicroseconds(item.inSeconds);
    const outUs = toMicroseconds(item.outSeconds);
    if (outUs - inUs < 1) {
      continue;
    }
    plays.push({
      itemId: item.id,
      startUs: outputUs,
      endUs: outputUs + (outUs - inUs),
      inUs,
      outUs,
    });
    outputUs += outUs - inUs;
  }

  return plays;
}

/** The source position of the video frame at an output time inside one scene. */
function playedVideoAt(step: SceneStep, tUs: number): { sourceSeconds: number } | null {
  const offsetSeconds = (tUs - step.startUs) / MICROSECONDS;
  let played = 0;

  for (const item of step.slice.items) {
    const duration =
      item.kind === "video" ? item.endSeconds - item.startSeconds : item.durationSeconds;
    if (offsetSeconds >= played && offsetSeconds < played + duration) {
      return item.kind === "video"
        ? { sourceSeconds: item.startSeconds + (offsetSeconds - played) }
        : null;
    }
    played += duration;
  }

  return null;
}

function clipDistance(clip: ClipPlay, sequenceUs: number): number {
  if (sequenceUs < clip.startUs) return clip.startUs - sequenceUs;
  if (sequenceUs >= clip.endUs) return sequenceUs - clip.endUs + 1;
  return 0;
}

/** Maps a played source interval to the clip occurrence that owns its output position. */
function clipAt(
  clips: readonly ClipPlay[],
  sequenceUs: number,
  sourceSeconds: number,
): string | null {
  const sourceUs = toMicroseconds(sourceSeconds);
  const containing = clips.find((clip) => sequenceUs >= clip.startUs && sequenceUs < clip.endUs);
  if (containing !== undefined && sourceUs >= containing.inUs && sourceUs < containing.outUs) {
    return containing.itemId;
  }

  const matches = clips.filter((clip) => sourceUs >= clip.inUs && sourceUs < clip.outUs);
  if (matches.length === 0) {
    return null;
  }
  return matches.reduce((best, candidate) =>
    clipDistance(candidate, sequenceUs) < clipDistance(best, sequenceUs) ? candidate : best,
  ).itemId;
}

function sequenceItemAt(step: SceneStep, tUs: number, clips: readonly ClipPlay[]): string | null {
  const played = playedVideoAt(step, tUs);
  if (played === null) {
    return null;
  }

  const sequenceUs = step.slice.startUs + (tUs - step.startUs);
  return clipAt(clips, sequenceUs, played.sourceSeconds);
}

/** The output time of a word, kept inside the scene whose frame range holds it. */
function wordTimeUs(step: SceneStep, occurrence: WordOccurrence): number {
  const rawUs = occurrence.positionUs - step.slice.startUs;
  const latestUs = Math.max(0, step.endUs - step.startUs - 1);
  return step.startUs + Math.min(Math.max(rawUs, 0), latestUs);
}

function sceneResponse(input: {
  root: string;
  step: SceneStep;
  tUs: number;
  target: LinkTarget;
  geometry?: LinkGeometry;
  occurrences: readonly WordOccurrence[];
  clips: readonly ClipPlay[];
  cueWordIds: readonly string[];
  unresolvedScenes?: readonly { sceneId: string; reason: string }[];
}): ResolveSceneResponse {
  const { root, step, tUs, target, geometry, occurrences, clips, cueWordIds } = input;
  const t = tUs / MICROSECONDS;
  return {
    t,
    sceneId: step.sceneId,
    sceneIndex: step.sceneIndex,
    sceneStart: step.startUs / MICROSECONDS,
    sceneEnd: step.endUs / MICROSECONDS,
    wordIds: wordIdsFor(occurrences, step.sceneIndex),
    sequenceItemId: sequenceItemAt(step, tUs, clips),
    cueWordIds: [...cueWordIds],
    ...(input.unresolvedScenes === undefined ? {} : { unresolvedScenes: input.unresolvedScenes }),
    link: formatLink({
      root,
      target,
      ...(geometry === undefined ? {} : { geometry }),
    }),
  };
}

function brandResponse(input: {
  root: string;
  step: BrandStep;
  tUs: number;
  geometry?: LinkGeometry;
}): ResolveBrandResponse {
  const { root, step, tUs, geometry } = input;
  const t = tUs / MICROSECONDS;
  return {
    brand: step.brand,
    t,
    start: step.startUs / MICROSECONDS,
    end: step.endUs / MICROSECONDS,
    link: formatLink({
      root,
      target: { kind: "time", seconds: t },
      ...(geometry === undefined ? {} : { geometry }),
    }),
  };
}

function previewCardResponse(input: {
  root: string;
  step: PreviewCardStep;
  tUs: number;
  geometry?: LinkGeometry;
}): ResolvePreviewCardResponse {
  const { root, step, tUs, geometry } = input;
  const t = tUs / MICROSECONDS;
  return {
    preview: PREVIEW_CARD_LABEL,
    t,
    start: step.startUs / MICROSECONDS,
    end: step.endUs / MICROSECONDS,
    link: formatLink({
      root,
      target: { kind: "time", seconds: t },
      ...(geometry === undefined ? {} : { geometry }),
    }),
  };
}

function buildPlan(input: {
  storyboard: StoryboardDocument;
  slices: ReturnType<typeof computeSceneSlices>;
  brand: BrandKit;
  includeBrand: boolean;
  preview: boolean;
  fps: number;
}): { steps: PlannedStep[]; scenes: ScenePlan[] } {
  const { storyboard, slices, brand, includeBrand, preview, fps } = input;
  const byId = new Map(storyboard.scenes.map((scene) => [scene.id, scene] as const));
  const scenes: ScenePlan[] = [];
  const assemblyScenes: { sceneId: string; startSeconds: number; endSeconds: number }[] = [];

  slices.forEach((slice) => {
    const scene = byId.get(slice.id);
    if (scene === undefined || slice.items.length === 0) {
      return;
    }
    const duration = sliceDurationSeconds(slice.items);
    if (!Number.isFinite(duration) || duration <= 0) {
      return;
    }
    scenes.push({ scene, slice, sceneIndex: scenes.length });
    assemblyScenes.push({ sceneId: scene.id, startSeconds: 0, endSeconds: duration });
  });

  if (assemblyScenes.length === 0 && !preview) {
    return { steps: [], scenes: [] };
  }

  const output = planPreviewOutput({
    scenes: assemblyScenes,
    brand,
    includeBrand,
    preview,
    fps,
  });
  const bySceneId = new Map(scenes.map((entry) => [entry.scene.id, entry] as const));
  const steps: PlannedStep[] = [];

  for (const step of output.steps) {
    const startUs = toMicroseconds(step.startSeconds);
    const endUs = toMicroseconds(step.endSeconds);
    if (step.kind === "preview-card") {
      steps.push({ kind: "preview-card", startUs, endUs });
      continue;
    }
    if (step.kind === "brand") {
      steps.push({ kind: "brand", brand: step.id as "title" | "outro", startUs, endUs });
      continue;
    }
    const entry = bySceneId.get(step.id);
    if (entry !== undefined) {
      steps.push({
        kind: "scene",
        sceneId: entry.scene.id,
        sceneIndex: entry.sceneIndex,
        startUs,
        endUs,
        slice: entry.slice,
      });
    }
  }

  return { steps, scenes };
}

function wordOccurrences(
  slices: ReturnType<typeof computeSceneSlices>,
  scenes: readonly ScenePlan[],
  state: SequenceState,
  words: readonly SourceWord[],
): WordOccurrence[] {
  const projection = project(state, words);
  const documentWords = toTranscriptDocument(state, projection).document.words;
  const positions = wordPositions(state, projection);
  const sequenceTotalUs = toMicroseconds(compiledDuration(compileSequence(state)));
  const sceneIndexBySlice = new Map(
    scenes.map((entry) => [entry.slice.id, entry.sceneIndex] as const),
  );
  const sliceEndUs = (index: number): number =>
    index + 1 < slices.length ? (slices[index + 1]?.startUs ?? sequenceTotalUs) : sequenceTotalUs;

  const occurrences: WordOccurrence[] = [];
  positions.forEach(({ entry, positionUs }, index) => {
    const docWord = documentWords[index];
    if (entry.state !== "kept" || entry.itemId === null || docWord === undefined) {
      return;
    }
    const sliceIndex = slices.findIndex(
      (slice, candidate) => positionUs >= slice.startUs && positionUs < sliceEndUs(candidate),
    );
    if (sliceIndex < 0) {
      return;
    }
    const slice = slices[sliceIndex]!;
    const sceneIndex = sceneIndexBySlice.get(slice.id);
    if (sceneIndex === undefined) {
      return;
    }
    occurrences.push({
      docId: docWord.id,
      sourceId: entry.wordId,
      itemId: entry.itemId,
      positionUs,
      sceneIndex,
    });
  });

  return occurrences;
}

/**
 * Read-only pointing-link resolver for one project root.
 *
 * `t` is output seconds of the export, brand cards included. A root alone
 * resolves the current planned export, not an arbitrary past export: brand
 * settings are not persisted. Without overrides the default brand applies (the
 * project name as the title, no outro). A caller with a custom brand or frame
 * rate must pass the same `brand` and `fps` on every later resolve. The scene
 * list comes from `computeSceneSlices`.
 */
export function createResolveApi(overrides: Partial<ResolveApiDeps> = {}) {
  const fs = overrides.fs ?? nodeFileSystem;
  const readProject = overrides.readProject ?? readProjectSequence;
  const probe = overrides.probe ?? ((file: string) => probeMedia(runCommand, file));

  return {
    async get(query: ResolveQuery): Promise<ApiResponse> {
      try {
        const root = requireAbsolutePath(singleValue(query.root, "root"), "root");
        const t = singleValue(query.t, "t");
        const scene = singleValue(query.scene, "scene");
        const word = singleValue(query.word, "word");
        const xywh = singleValue(query.xywh, "xywh");
        const selector = parseSelector({ root, t, scene, word, xywh }, root);
        const settings = validateResolveOverrides(query);
        const { fps, includeBrand } = settings;

        const media = readMediaContext(root, parseMediaContext(query.context), readProject);
        if (media.refused !== undefined) {
          return media.refused;
        }
        if (!media.loaded.snapshot.ok) {
          return media.loaded.snapshot.response;
        }
        const { state, words } = media.loaded.snapshot.snapshot;
        const source = media.loaded.source;
        const timing = source === null
          ? { hasAudio: true }
          : await readSourceTiming(probe, root, source);
        const snapshot = await readStoryboardSnapshot(fs, root);
        const stale = staleStoryboardVersionIfChanged(media.context, snapshot);
        if (stale !== undefined) {
          return stale;
        }
        const storyboard = snapshot.document;
        const context = media.anchor;
        const resolved = resolveStoryboard(storyboard, context);
        for (const scene of storyboard.scenes) {
          assertExportable(scene);
        }

        const cueContext = cueContextOf(context);
        if (selector.target.kind === "scene") {
          const reason = resolved.reasons.get(selector.target.sceneId);
          if (reason !== undefined) {
            const sceneId = selector.target.sceneId;
            return {
              status: 422,
              body: {
                code: "unresolved-anchor",
                error: `scene ${sceneId}: ${reason}`,
                sceneIds: [sceneId],
                reasons: { [sceneId]: reason },
              },
            };
          }
        }
        const brand = settings.brand ?? defaultBrand(readProjectName(root));
        const slices = computeSceneSlices({
          state,
          words,
          scenes: resolved.anchors,
          fps,
          ...(timing.videoDurationSeconds === undefined
            ? {}
            : { sourceVideoDurationSeconds: timing.videoDurationSeconds }),
          ...(timing.fps === undefined ? {} : { sourceFps: timing.fps }),
        });
        const { steps, scenes } = buildPlan({
          storyboard: resolved.document,
          slices,
          brand,
          includeBrand,
          preview: media.context?.kind === "preview",
          fps,
        });
        const unresolvedScenes = [...resolved.reasons].map(([sceneId, reason]) => ({
          sceneId,
          reason,
        }));

        if (steps.length === 0) {
          return {
            status: 404,
            body: { code: "no-scenes", error: "storyboard has no renderable scenes" },
          };
        }

        const occurrences = wordOccurrences(slices, scenes, state, words);
        const clips = clipPlays(state);

        if (selector.target.kind === "time") {
          const tUs = toMicroseconds(selector.target.seconds);
          const step = steps.find((candidate) => tUs >= candidate.startUs && tUs < candidate.endUs);
          if (step === undefined) {
            return {
              status: 404,
              body: {
                code: "out-of-range",
                error: `time ${selector.target.seconds} is outside the exported video`,
              },
            };
          }
          if (step.kind === "preview-card") {
            return {
              status: 200,
              body: previewCardResponse({
                root,
                step,
                tUs,
                ...(selector.geometry === undefined ? {} : { geometry: selector.geometry }),
              }),
            };
          }
          if (step.kind === "brand") {
            return {
              status: 200,
              body: brandResponse({
                root,
                step,
                tUs,
                ...(selector.geometry === undefined ? {} : { geometry: selector.geometry }),
              }),
            };
          }
          const cueWordIds = cueWordIdsFor(
            scenes.find((entry) => entry.sceneIndex === step.sceneIndex)!.scene,
            step.slice,
            words,
            cueContext,
          );
          return {
            status: 200,
            body: sceneResponse({
              root,
              step,
              tUs,
              target: { kind: "time", seconds: tUs / MICROSECONDS },
              ...(selector.geometry === undefined ? {} : { geometry: selector.geometry }),
              occurrences,
              clips,
              cueWordIds,
              unresolvedScenes,
            }),
          };
        }

        if (selector.target.kind === "scene") {
          const sceneId = selector.target.sceneId;
          const step = steps.find(
            (candidate) => candidate.kind === "scene" && candidate.sceneId === sceneId,
          );
          if (step === undefined || step.kind !== "scene") {
            return {
              status: 404,
              body: {
                code: "unknown-scene",
                error: `unknown scene: ${sceneId}`,
              },
            };
          }
          const cueWordIds = cueWordIdsFor(
            scenes.find((entry) => entry.sceneIndex === step.sceneIndex)!.scene,
            step.slice,
            words,
            cueContext,
          );
          return {
            status: 200,
            body: sceneResponse({
              root,
              step,
              tUs: step.startUs,
              target: { kind: "scene", sceneId },
              ...(selector.geometry === undefined ? {} : { geometry: selector.geometry }),
              occurrences,
              clips,
              cueWordIds,
              unresolvedScenes,
            }),
          };
        }

        const wordId = selector.target.wordId;
        const occurrence =
          occurrences.find((entry) => entry.docId === wordId) ??
          occurrences.find((entry) => entry.sourceId === wordId);
        if (occurrence === undefined) {
          return {
            status: 404,
            body: { code: "unknown-word", error: `word does not play in the export: ${wordId}` },
          };
        }
        const step = steps.find(
          (candidate) =>
            candidate.kind === "scene" && candidate.sceneIndex === occurrence.sceneIndex,
        );
        if (step === undefined || step.kind !== "scene") {
          return {
            status: 404,
            body: { code: "unknown-word", error: `word does not play in the export: ${wordId}` },
          };
        }
        const cueWordIds = cueWordIdsFor(
          scenes.find((entry) => entry.sceneIndex === step.sceneIndex)!.scene,
          step.slice,
          words,
          cueContext,
        );
        return {
          status: 200,
          body: sceneResponse({
            root,
            step,
            tUs: wordTimeUs(step, occurrence),
            target: { kind: "word", wordId },
            ...(selector.geometry === undefined ? {} : { geometry: selector.geometry }),
            occurrences,
            clips,
            cueWordIds,
            unresolvedScenes,
          }),
        };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
