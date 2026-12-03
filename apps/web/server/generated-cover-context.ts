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
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import { parseStoryboard, type StoryboardDocument } from "@verbal/storyboard";
import { buildRecordingContext, resolveStoryboard } from "./anchor-resolve";
import { chooseCover, type CoverScene } from "./cover";
import { computeSceneSlices, sceneAtGeneratedItemStart } from "./talk-ranges";

export type ResolvedGeneratedCover = {
  cover: ReturnType<typeof chooseCover>["cover"];
  assetPath?: string;
  assetHash?: string;
};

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
      return new Map();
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
  const result = new Map<string, ResolvedGeneratedCover>();
  const realpath = input.realpath ?? nodeRealpath;

  const compiledById = new Map(
    compileSequence(input.state)
      .filter((item) => item.kind === "generated")
      .map((item) => [item.itemId, item]),
  );
  for (const entry of input.state.items) {
    if (entry.kind !== "generated") continue;
    const item = compiledById.get(entry.id);
    if (item === undefined) continue;
    const sceneId = sceneAtGeneratedItemStart(slices, item.itemId);
    const scene = sceneId === null ? null : sceneById.get(sceneId) ?? null;
    let coverScene: CoverScene | null = null;
    let assetPath: string | undefined;
    let assetHash: string | undefined;
    if (scene !== null) {
      coverScene = {
        visual: scene.visual,
        ...(scene.disabled === undefined ? {} : { disabled: scene.disabled }),
        ...(scene.template === undefined ? {} : { template: scene.template }),
        ...(scene.props === undefined ? {} : { props: scene.props }),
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
          if (!(error instanceof ProjectError && error.code === "not-found")) {
            throw error;
          }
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
    });
  }
  return result;
}
