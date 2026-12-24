import path from "node:path";
import { rm, writeFile } from "node:fs/promises";
import {
  createFileSlideCache,
  createStepRenderer,
  joinSteps,
  plannedFrames,
  type AssemblyStep,
  type FfmpegRun,
  type GeneratedStepMedia,
  type StepScene,
} from "@verbal/compose";
import { nodeFileSystem, type JobRegistry } from "@verbal/core";
import {
  ExportError,
  probeMedia,
  readSoundFrames,
  publishAtomically,
  runCommand,
  spawnProcess,
  type MediaInfo,
} from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import { renderFraction, reportJoin, runExportJob } from "./export-job";
import { lostSoundWarnings } from "./lost-sound";
import { createStoryboardRenderer } from "./remotion-renderer";
import { checkRenderedVideo, probeRenderedVideo, type RenderedVideo } from "./render-probe";
import { splitSliceRuns } from "./storyboard-export";
import { ensureCheckedDirectory, ensureCheckedFile } from "./checked-work-directory";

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
  /** Finds a step file without a sound stream before the join. */
  probeStep?: (file: string) => Promise<MediaInfo>;
  /** Measures the private concat output before publication. Defaults to ffprobe. */
  probeOutput?: (file: string, signal?: AbortSignal) => Promise<RenderedVideo>;
  /**
   * The own check of a private render, such as Play edit. It replaces the
   * check of an export.
   */
  checkJoined?: (file: string) => Promise<void>;
  /** Receives the planned total duration before the first segment renders. */
  onPlanned?: (durationSeconds: number) => void;
  /**
   * Runs after the atomic publish, inside the job: verify the render,
   * publish the file, and answer the served path.
   */
  afterPublish?: (outputPath: string) => Promise<string>;
  /**
   * Runs directly before publication and throws when the destination is not
   * the one that the request consented to. Private cache renders pass none.
   */
  checkDestination?: () => Promise<void>;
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
      ensureFile: (file) => ensureCheckedFile(input.projectRoot, file),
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

    let soundWarnings: string[] = [];
    try {
      const files: string[] = [];
      for (const [index, step] of steps.entries()) {
        if (signal.aborted) {
          throw new ExportError("cancelled", "export cancelled");
        }
        report(renderFraction(index, steps.length), `Rendering step ${index + 1} of ${steps.length}`);
        files.push(await renderStep(step, index));
      }
      await publishAtomically({
        outputPath: input.outputPath,
        jobId: input.jobId,
        write: async (partialPath) => {
          const soundless = await Promise.all(
            files.map(async (file, index) => {
              if (steps[index]!.kind !== "scene") return false;
              const probeStep =
                input.probeStep ?? ((step: string) => probeMedia(runCommand, step));
              // A probe that fails proves nothing: the join then reads the sound.
              const info = await probeStep(file).catch(() => null);
              return (
                info !== null &&
                info.streams.some((stream) => stream.kind === "video") &&
                !info.streams.some((stream) => stream.kind === "audio")
              );
            }),
          );
          soundWarnings = await lostSoundWarnings(steps, scenes, soundless);
          const joined = await joinSteps(
            { run, writeFile, soundFrames: readSoundFrames },
            {
              steps: files.map((file, index) => ({
                file,
                durationSeconds:
                  plannedFrames(steps[index]!.durationSeconds, input.geometry.fps) /
                  input.geometry.fps,
                silent: soundless[index]!,
              })),
              listPath: path.join(workDirectory, "concat.txt"),
              outputPath: partialPath,
              codecs: input.codecs,
              signal,
              onSound: reportJoin(report),
            },
          );
          soundWarnings = [...soundWarnings, ...joined.warnings];
          if (input.checkJoined !== undefined) {
            await input.checkJoined(partialPath);
            return;
          }
          const probe = input.probeOutput ?? probeRenderedVideo;
          const rendered = await probe(partialPath, signal);
          const warning = checkRenderedVideo(rendered, plannedFramesTotal, input.geometry.fps);
          if (warning !== undefined) soundWarnings = [...soundWarnings, warning];
          // This export also keeps its limit of one frame for the header length.
          assertPlannedOutputDuration(
            rendered.containerSeconds === undefined
              ? rendered.durationSeconds
              : rendered.containerSeconds,
            plannedFramesTotal / input.geometry.fps,
            input.geometry.fps,
          );
        },
        beforeRename: async () => {
          await input.checkDestination?.();
          return input.registry.beginPublish(input.jobId);
        },
      });
    } finally {
      await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
    }

    const warnings =
      soundWarnings.length === 0 ? input.warnings : [...(input.warnings ?? []), ...soundWarnings];
    // The served file can still be on its way to its name.
    report(1, "Saving the export");
    const served =
      input.afterPublish === undefined ? input.outputPath : await input.afterPublish(input.outputPath);
    report(1, "Export complete");
    return {
      outputPath: served,
      preset: input.presetId,
      sequenceId: input.sequenceId,
      revision: input.revision,
      ...(warnings === undefined ? {} : { warnings }),
    };
  });
}
