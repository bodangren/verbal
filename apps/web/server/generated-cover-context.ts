import { createHash } from "node:crypto";
import { readFile, realpath as nodeRealpath } from "node:fs/promises";
import {
  nodeFileSystem,
  projectPaths,
  resolveContainedFile,
  ProjectError,
  type RealpathFn,
} from "@verbal/core";
import {
  compileSequence,
  project as projectWords,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { parseStoryboard, type StoryboardDocument } from "@verbal/storyboard";
import { buildRecordingContext, cueContextOf, resolveStoryboard } from "./anchor-resolve";
import { chooseCover, type CoverScene } from "./cover";
import { resolvePropCuesWithReport, type DroppedPropCue } from "./prop-cues";
import { computeSceneSlices, sceneAtGeneratedItemStart, wordPositions } from "./talk-ranges";

export type ResolvedGeneratedCover = {
  cover: ReturnType<typeof chooseCover>["cover"];
  assetPath?: string;
  assetHash?: string;
  warning?: string;
};

export function resolveStoryboardPropsWithCues(
  document: StoryboardDocument,
  state: SequenceState,
  words: readonly SourceWord[],
  slices: ReturnType<typeof computeSceneSlices>,
  context: Parameters<typeof cueContextOf>[0],
): {
  document: StoryboardDocument;
  dropped: (DroppedPropCue & { sceneId: string })[];
} {
  const cueContext = cueContextOf(context);
  const positions = wordPositions(state, projectWords(state, words));
  const dropped: (DroppedPropCue & { sceneId: string })[] = [];
  const scenes = document.scenes.map((scene) => {
    if (scene.props === undefined) return scene;
    const slice = slices.find((candidate) => candidate.id === scene.id);
    const outcome = resolvePropCuesWithReport(
      scene.props,
      positions,
      slice?.items ?? [],
      cueContext,
    );
    dropped.push(...outcome.dropped.map((entry) => ({ ...entry, sceneId: scene.id })));
    return { ...scene, props: outcome.props };
  });
  return { document: { ...document, scenes }, dropped };
}

export async function resolveGeneratedCoverContext(input: {
  root: string;
  state: SequenceState;
  sourceId: string;
  transcriptVersion: number;
  words: readonly SourceWord[];
  sequenceId: string;
  revision: number;
  fps: number;
  sourceDurationSeconds: number;
  realpath?: RealpathFn;
}): Promise<Map<string, ResolvedGeneratedCover>> {
  const generatedFacts = input.state.items.filter(
    (item): item is Extract<(typeof input.state.items)[number], { kind: "generated" }> =>
      item.kind === "generated",
  );
  const compiledById = new Map(
    compileSequence(input.state)
      .filter((item) => item.kind === "generated")
      .map((item) => [item.itemId, item]),
  );
  const automatic = generatedFacts.filter((item) => item.cover === "auto");
  const result = new Map<string, ResolvedGeneratedCover>();
  if (automatic.length === 0) {
    for (const entry of generatedFacts) {
      const item = compiledById.get(entry.id);
      if (item === undefined) continue;
      const resolved = chooseCover({
        cover: entry.cover,
        coverSourceSeconds: entry.coverSourceSeconds,
        visualOffsetSeconds: item.visualOffsetSeconds,
        sourceDurationSeconds: input.sourceDurationSeconds,
        scene: null,
        hasSceneAsset: false,
        punchedText: entry.text,
      });
      result.set(entry.id, { cover: resolved.cover, ...(resolved.warning === null ? {} : { warning: resolved.warning }) });
    }
    return result;
  }

  let document: StoryboardDocument;
  try {
    document = parseStoryboard(await nodeFileSystem.readFile(projectPaths(input.root).storyboard));
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      for (const entry of generatedFacts) {
        const item = compiledById.get(entry.id);
        if (item === undefined) continue;
        const resolved = chooseCover({
          cover: entry.cover,
          coverSourceSeconds: entry.coverSourceSeconds,
          visualOffsetSeconds: item.visualOffsetSeconds,
          sourceDurationSeconds: input.sourceDurationSeconds,
          scene: null,
          hasSceneAsset: false,
          punchedText: entry.text,
        });
        result.set(entry.id, {
          cover: resolved.cover,
          ...(resolved.warning === null ? {} : { warning: resolved.warning }),
        });
      }
      return result;
    }
    throw error;
  }

  const context = buildRecordingContext(input.root, input.sourceId, {
    sequenceId: input.sequenceId,
    revision: input.revision,
    transcriptVersion: input.transcriptVersion,
  });
  const anchored = resolveStoryboard(document, context);
  const slices = computeSceneSlices({
    state: input.state,
    words: input.words,
    scenes: anchored.anchors,
    fps: input.fps,
    sourceVideoDurationSeconds: input.sourceDurationSeconds,
  });
  const sceneById = new Map(anchored.document.scenes.map((scene) => [scene.id, scene]));
  const realpath = input.realpath ?? nodeRealpath;
  const cued = resolveStoryboardPropsWithCues(
    anchored.document,
    input.state,
    input.words,
    slices,
    context,
  );
  const cueScenes = new Map(cued.document.scenes.map((scene) => [scene.id, scene]));
  for (const entry of input.state.items) {
    if (entry.kind !== "generated") continue;
    const item = compiledById.get(entry.id);
    if (item === undefined) continue;
    const sceneId = sceneAtGeneratedItemStart(slices, item.itemId);
    const rawScene = sceneId === null ? null : cueScenes.get(sceneId) ?? null;
    const scene = rawScene === null ? null : sceneById.get(rawScene.id) ?? null;
    let coverScene: CoverScene | null = null;
    let assetPath: string | undefined;
    let assetHash: string | undefined;
    if (scene !== null) {
      coverScene = {
        visual: scene.visual,
        ...(scene.disabled === undefined ? {} : { disabled: scene.disabled }),
        ...(scene.template === undefined ? {} : { template: scene.template }),
        ...(rawScene?.props === undefined ? {} : { props: rawScene.props }),
        ...(scene.assetId === undefined ? {} : { assetId: scene.assetId }),
      };
      if (
        (scene.visual === "generated-image" || scene.visual === "generated-video") &&
        scene.assetId !== undefined
      ) {
        try {
          assetPath = await resolveContainedFile(
            input.root,
            `assets/generated/${scene.assetId}`,
            realpath,
          );
          assetHash = createHash("sha256").update(await readFile(assetPath)).digest("hex");
        } catch (error) {
          const missing =
            (error instanceof ProjectError && error.code === "not-found") ||
            (typeof error === "object" &&
              error !== null &&
              "code" in error &&
              (error as { code?: unknown }).code === "ENOENT");
          if (!missing) {
            throw error;
          }
          assetPath = undefined;
          assetHash = undefined;
        }
      }
    }
    const resolved = chooseCover({
      cover: entry.cover,
      coverSourceSeconds: entry.coverSourceSeconds,
      visualOffsetSeconds: item.visualOffsetSeconds,
      sourceDurationSeconds: input.sourceDurationSeconds,
      scene: coverScene,
      hasSceneAsset: assetPath !== undefined,
      punchedText: entry.text,
    });
    result.set(entry.id, {
      cover: resolved.cover,
      ...(assetPath === undefined ? {} : { assetPath }),
      ...(assetHash === undefined ? {} : { assetHash }),
      ...(resolved.warning === null ? {} : { warning: resolved.warning }),
    });
  }
  return result;
}
