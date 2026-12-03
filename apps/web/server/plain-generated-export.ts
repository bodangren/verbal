import path from "node:path";
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import {
  buildConcatArgs,
  buildConcatListContent,
  createFileSlideCache,
  createStepRenderer,
  plannedFrames,
  type AssemblyStep,
  type FfmpegRun,
  type GeneratedStepMedia,
  type StepScene,
} from "@verbal/compose";
import { nodeFileSystem, type JobRegistry } from "@verbal/core";
import { ExportError, probeMedia, publishAtomically, runCommand, spawnProcess } from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import { runExportJob } from "./export-job";
import { createStoryboardRenderer } from "./remotion-renderer";
import { splitSliceRuns } from "./storyboard-export";

/** The inputs one segment-based plain export renders and concatenates. */
export type PlainGeneratedExportInput = {
  projectRoot: string;
  mediaPath: string;
  outputPath: string;
  presetId: string;
  sequenceId: string;
  revision: number;
  /** The rounded timeline with resolved D12 covers. */
  items: readonly TimelineItem[];
  /** The resolved matched-audio file of every generated asset id. */
  generated: Record<string, string>;
  /** The resolved storyboard asset file for each generated item. */
  coverAssets?: Record<string, string>;
  /** Cover fallbacks selected before the job starts. */
  warnings?: string[];
  hasAudio: boolean;
  geometry: { width: number; height: number; fps: number };
  codecs: { videoCodec?: string; audioCodec?: string; videoArgs?: string[]; audioArgs?: string[] };
  /** The probed video length first (spec D12: one cover policy). */
  sourceDurationSeconds: number;
  registry: JobRegistry;
  jobId: string;
  /** Runs each segment; injected so tests never spawn ffmpeg. */
  run?: FfmpegRun;
  /** Probes the private concat output before publication. */
  probeOutput?: (file: string) => Promise<{ durationSeconds: number | null }>;
  /** Receives the planned total duration before the first segment renders. */
  onPlanned?: (durationSeconds: number) => void;
  /**
   * Runs after the atomic publish, inside the job: verify the render,
   * publish the file, and answer the served path.
   */
  afterPublish?: (outputPath: string) => Promise<string>;
};

/** One plain-export segment plan: steps in order with their scenes. */
export type PlainGeneratedPlan = {
  steps: AssemblyStep[];
  scenes: Map<string, StepScene>;
};

/** Rejects a private output whose probed length differs from the frame plan. */
export function assertPlannedOutputDuration(
  observedDurationSeconds: number | null,
  plannedDurationSeconds: number,
  fps: number,
): void {
  if (
    observedDurationSeconds === null ||
    !Number.isFinite(observedDurationSeconds) ||
    Math.abs(observedDurationSeconds - plannedDurationSeconds) > 1 / fps
  ) {
    throw new ExportError(
      "output-failed",
      "the rendered export does not match the planned duration",
    );
  }
}

/**
 * Splits a rounded timeline into plain-export steps (pure).
 *
 * Source pieces render through the source-range and silence builders;
 * generated runs become generated steps with the matched audio and the same
 * D12 cover as the storyboard export: the cover starts at the item's own
 * offset for the item's own duration, with no source trim. A missing matched
 * file refuses, as it does before the job.
 */
export function planPlainGeneratedSteps(
  items: readonly TimelineItem[],
  generated: Record<string, string>,
  mediaPath: string,
  sourceDurationSeconds: number,
  coverAssets: Record<string, string> = {},
): PlainGeneratedPlan {
  const steps: AssemblyStep[] = [];
  const scenes = new Map<string, StepScene>();
  let pieces = 0;
  for (const run of splitSliceRuns(items)) {
    if (run.kind === "generated") {
      pieces += 1;
      const stepId = `__plain-generated-${pieces}`;
      const audioPath = generated[run.item.assetId];
      if (audioPath === undefined) {
        throw new ExportError(
          "output-failed",
          `The generated clip in ${run.item.itemId} is missing. Undo the punch-in.`,
        );
      }
      const media: GeneratedStepMedia = {
        cover: run.item.cover,
        matchedAudioPath: audioPath,
        inSeconds: run.item.inSeconds,
        visualOffsetSeconds: run.item.visualOffsetSeconds,
        coverDurationSeconds: run.item.coverDurationSeconds ?? run.item.durationSeconds,
      };
      if (coverAssets[run.item.itemId] !== undefined) {
        media.coverAssetPath = coverAssets[run.item.itemId];
      }
      if (run.item.cover.kind === "source-video") {
        media.sourcePath = mediaPath;
        media.sourceDurationSeconds = sourceDurationSeconds;
      }
      scenes.set(stepId, { generated: media });
      steps.push({ kind: "generated", stepId, durationSeconds: run.item.durationSeconds, media });
      continue;
    }
    for (const item of run.items) {
      pieces += 1;
      const sceneId = `__plain-piece-${pieces}`;
      if (item.kind === "silence") {
        scenes.set(sceneId, { silence: true });
        steps.push({ kind: "scene", sceneId, durationSeconds: item.durationSeconds });
      } else if (item.kind === "video") {
        scenes.set(sceneId, {
          videoRange: {
            input: mediaPath,
            startSeconds: item.startSeconds,
            durationSeconds: item.endSeconds - item.startSeconds,
          },
        });
        steps.push({
          kind: "scene",
          sceneId,
          durationSeconds: item.endSeconds - item.startSeconds,
        });
      } else {
        throw new ExportError("output-failed", "a generated run needs its own step");
      }
    }
  }
  if (steps.length === 0) {
    throw new ExportError("empty-cut-list", "cannot export an empty cut list");
  }
  return { steps, scenes };
}

async function ensureCheckedDirectory(root: string, directory: string): Promise<void> {
  const rootPath = path.resolve(root);
  const rootStat = await lstat(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (await realpath(rootPath)) !== rootPath) {
    throw new ExportError("output-failed", "the project work directory is not a canonical directory");
  }
  const targetPath = path.resolve(directory);
  const relative = path.relative(rootPath, targetPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ExportError("output-failed", "the export work directory is outside the project");
  }
  let current = rootPath;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      await mkdir(current);
    } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error &&
          (error as { code?: unknown }).code === "EEXIST")) {
        throw error;
      }
    }
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(current)) !== current) {
      throw new ExportError("output-failed", "the export work directory is not a canonical directory");
    }
  }
}

/**
 * Exports a timeline with generated items as segments (spec D10).
 *
 * The segments concatenate with a stream copy, so every step carries the
 * same audio format. Progress reports per rendered step.
 */
export async function runPlainGeneratedExport(input: PlainGeneratedExportInput): Promise<void> {
  await runExportJob(input.registry, input.jobId, async (report, signal) => {
    const generated = input.generated;
    const { steps, scenes } = planPlainGeneratedSteps(
      input.items,
      generated,
      input.mediaPath,
      input.sourceDurationSeconds,
      input.coverAssets,
    );

    const run: FfmpegRun = input.run ?? (async (file, args, options) => {
      await spawnProcess(file, args, { signal: options.signal });
    });
    const slideCacheDirectory = path.join(input.projectRoot, "cache", "slides");
    const workDirectory = path.join(input.projectRoot, "cache", "assembly", input.jobId);
    await ensureCheckedDirectory(input.projectRoot, slideCacheDirectory);
    await ensureCheckedDirectory(input.projectRoot, workDirectory);
    const cache = createFileSlideCache(nodeFileSystem, slideCacheDirectory);
    const renderStep = createStepRenderer({
      renderer: createStoryboardRenderer(),
      cache,
      run,
      workDirectory,
      ensureDirectory: (directory) => ensureCheckedDirectory(input.projectRoot, directory),
      geometry: input.geometry,
      speaker: { input: input.mediaPath, hasAudio: input.hasAudio },
      audio: {},
      scenes,
      codecs: input.codecs,
      signal,
    });

    const plannedFramesTotal = steps.reduce(
      (sum, step) => sum + plannedFrames(step.durationSeconds, input.geometry.fps),
      0,
    );
    input.onPlanned?.(plannedFramesTotal / input.geometry.fps);

    try {
      const files: string[] = [];
      for (const [index, step] of steps.entries()) {
        if (signal.aborted) {
          throw new ExportError("cancelled", "export cancelled");
        }
        report(index / (steps.length + 1), `Rendering step ${index + 1} of ${steps.length}`);
        files.push(await renderStep(step, index));
      }
      report(steps.length / (steps.length + 1), "Concatenating segments");
      const listPath = path.join(workDirectory, "concat.txt");
      await writeFile(listPath, buildConcatListContent(files));
      await publishAtomically({
        outputPath: input.outputPath,
        jobId: input.jobId,
        write: async (partialPath) => {
          await run(
            "ffmpeg",
            buildConcatArgs(listPath, partialPath),
            { signal },
          );
          const probe = input.probeOutput ?? (async (file: string) => probeMedia(runCommand, file));
          const result = await probe(partialPath);
          const plannedDuration = plannedFramesTotal / input.geometry.fps;
          assertPlannedOutputDuration(result.durationSeconds, plannedDuration, input.geometry.fps);
        },
        beforeRename: () => input.registry.beginPublish(input.jobId),
      });
    } finally {
      await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
    }

    report(1, "Export complete");
    const served =
      input.afterPublish === undefined ? input.outputPath : await input.afterPublish(input.outputPath);
    return {
      outputPath: served,
      preset: input.presetId,
      sequenceId: input.sequenceId,
      revision: input.revision,
      ...(input.warnings === undefined ? {} : { warnings: input.warnings }),
    };
  });
}
