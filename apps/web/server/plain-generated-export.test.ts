import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore, type JobStatus } from "@verbal/core";
import * as media from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import {
  assertPlannedOutputDuration,
  planPlainGeneratedSteps,
  runPlainGeneratedExport,
} from "./plain-generated-export";

const { ExportError } = media;

/** The sound frames that the join reads, when a test sets them. */
const sound = vi.hoisted(() => ({ frames: null as null | { time: number; samples: number }[] }));
vi.mock("@verbal/media", async (importOriginal) => {
  const real = await importOriginal<typeof import("@verbal/media")>();
  return { ...real, readSoundFrames: async (file: string) => sound.frames ?? real.readSoundFrames(file) };
});

const MATCHED = { "asset-sha": "/media/matched.wav" };

function video(startSeconds: number, endSeconds: number): TimelineItem {
  return { kind: "video", startSeconds, endSeconds };
}

function generated(itemId: string): TimelineItem {
  return {
    kind: "generated",
    itemId,
    assetId: "asset-sha",
    inSeconds: 0.5,
    durationSeconds: 1.2,
    cover: { kind: "text-card", text: "fixed" },
    visualOffsetSeconds: 0.5,
  };
}

/** A keep-picture item: no renderer and no source probe in the job. */
function keepPicture(): TimelineItem {
  return {
    kind: "generated",
    itemId: "generated-1",
    assetId: "asset-sha",
    inSeconds: 0,
    durationSeconds: 1,
    cover: { kind: "source-video", sourceSeconds: 0, mute: true, freezeLastFrame: true },
    visualOffsetSeconds: 0,
  };
}

type Lstat = (path: string) => Promise<{
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  isSymbolicLink: () => boolean;
}>;

type DestinationExports = {
  destinationSignature?: (path: string, lstat?: Lstat) => Promise<string | null>;
  assertDestinationUnchanged?: (path: string, observed: string | null, lstat?: Lstat) => Promise<void>;
};

/** The two publish helpers, or a failed assertion while they are missing. */
function destinationExports(): Required<DestinationExports> {
  const pub = media as unknown as DestinationExports;
  expect(pub.destinationSignature, "destinationSignature export").toEqual(expect.any(Function));
  expect(pub.assertDestinationUnchanged, "assertDestinationUnchanged export").toEqual(
    expect.any(Function),
  );
  return pub as Required<DestinationExports>;
}

async function partialFiles(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((file) => file.includes(".partial"));
}

/**
 * Runs one plain export in a fresh folder and changes the destination inside
 * the job, after the render and before publication.
 */
async function withDestinationChange(
  change: {
    /** Writes the destination before the job, when the case starts with it present. */
    before?: (outputPath: string) => Promise<void>;
    /** Changes the destination inside the job, after the render. */
    during: (outputPath: string) => Promise<void>;
  },
  check: (state: {
    status: JobStatus | undefined;
    error: string | null | undefined;
    beginPublish: ReturnType<typeof vi.spyOn>;
    outputPath: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "verbal-export-dest-"));
  const matchedPath = path.join(root, "matched.wav");
  const outputPath = path.join(root, "output.mp4");
  await writeFile(matchedPath, "matched");
  await change.before?.(outputPath);
  const { destinationSignature, assertDestinationUnchanged } = destinationExports();
  const token = await destinationSignature(outputPath);
  const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
  const job = await registry.create("export");
  const beginPublish = vi.spyOn(registry, "beginPublish");
  try {
    await runPlainGeneratedExport({
      projectRoot: root,
      mediaPath: path.join(root, "source.mp4"),
      outputPath,
      presetId: "default",
      sequenceId: "sequence",
      revision: 1,
      items: [keepPicture()],
      generated: { "asset-sha": matchedPath },
      hasAudio: true,
      geometry: { width: 320, height: 180, fps: 30 },
      codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
      sourceDurationSeconds: 10,
      registry,
      jobId: job.id,
      run: async (_file: string, args: readonly string[]) => {
        const target = args.at(-1);
        if (target !== undefined) {
          await change.during(outputPath);
          await writeFile(target, "rendered");
        }
      },
      probeOutput: async () => ({ durationSeconds: 1, frameCount: 30 }),
      checkDestination: async () => {
        await assertDestinationUnchanged(outputPath, token);
      },
    } as unknown as Parameters<typeof runPlainGeneratedExport>[0]);
    const state = registry.get(job.id);
    await check({
      status: state?.status,
      error: state?.error,
      beginPublish,
      outputPath,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("planPlainGeneratedSteps", () => {
  it("refuses an off-plan duration before publication", () => {
    expect(() => assertPlannedOutputDuration(1.25, 1.2, 30)).toThrow(
      "the rendered export does not match the planned duration",
    );
  });

  it("splits source and generated runs into steps in order", () => {
    const { steps, scenes } = planPlainGeneratedSteps(
      [video(0, 1), generated("g"), video(1, 2)],
      MATCHED,
      "/media/source.mp4",
      10,
    );

    expect(steps.map((step) => step.kind)).toEqual(["scene", "generated", "scene"]);
    const middle = steps[1];
    expect(middle?.kind).toBe("generated");
    if (middle?.kind !== "generated") throw new Error("expected a generated step");
    expect(middle.durationSeconds).toBe(1.2);
    expect(middle.media).toMatchObject({
      matchedAudioPath: "/media/matched.wav",
      inSeconds: 0.5,
      cover: { kind: "text-card", text: "fixed" },
    });
    expect(scenes.get(middle.stepId)?.generated).toEqual(middle.media);
  });

  it("keeps a keep-picture cover on the muted source video", () => {
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "g",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1.2,
      cover: { kind: "source-video", sourceSeconds: 8, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0.5,
    };
    const { steps } = planPlainGeneratedSteps([keep], MATCHED, "/media/source.mp4", 6);

    const only = steps[0];
    expect(only?.kind).toBe("generated");
    if (only?.kind !== "generated") throw new Error("expected a generated step");
    expect(only.media).toMatchObject({
      matchedAudioPath: "/media/matched.wav",
      sourcePath: "/media/source.mp4",
      sourceDurationSeconds: 6,
      cover: { kind: "source-video", sourceSeconds: 8 },
    });
  });

  it("refuses a missing matched file and an empty timeline", () => {
    expect(() => planPlainGeneratedSteps([generated("g")], {}, "/media/source.mp4", 6)).toThrow(
      ExportError,
    );
    expect(() => planPlainGeneratedSteps([], MATCHED, "/media/source.mp4", 6)).toThrow(
      ExportError,
    );
  });
});

describe("runPlainGeneratedExport progress", () => {
  it("moves during the sound pass and keeps a part for the join", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-progress-"));
    const matchedPath = path.join(root, "matched.wav");
    await writeFile(matchedPath, "matched");
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "generated-1",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1,
      cover: { kind: "source-video", sourceSeconds: 0, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0,
    };
    const sound: number[] = [];
    let join = -1;
    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath: path.join(root, "output.mp4"),
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [video(0, 1), keep, video(1, 2)],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
        run: async (_file, args) => {
          // The job writes its progress on a queue; wait for it.
          await new Promise((resolve) => setTimeout(resolve, 20));
          const target = args.at(-1)!;
          const progress = registry.get(job.id)?.progress ?? -1;
          if (target.endsWith(".wav")) sound.push(progress);
          if (args.includes("concat")) join = progress;
          await writeFile(target, "rendered");
        },
        probeOutput: async () => ({ durationSeconds: 3, frameCount: 90 }),
      });

      expect(registry.get(job.id)?.status).toBe("done");
      expect(sound).toHaveLength(3);
      expect(sound[1]).toBeGreaterThan(sound[0]!);
      expect(sound[2]).toBeGreaterThan(sound[1]!);
      expect(join).toBeGreaterThan(sound[2]!);
      expect(join, "a part is left for the join and the publish").toBeLessThanOrEqual(0.95);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("runPlainGeneratedExport step sound", () => {
  it("writes silence only for a source step that has no sound stream", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-soundless-"));
    const matchedPath = path.join(root, "matched.wav");
    await writeFile(matchedPath, "matched");
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "generated-1",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1,
      cover: { kind: "source-video", sourceSeconds: 0, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0,
    };
    const soundCalls: (readonly string[])[] = [];
    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath: path.join(root, "output.mp4"),
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [video(0, 1), keep, video(1, 2)],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
        run: async (_file, args) => {
          const target = args.at(-1)!;
          if (target.endsWith(".wav")) soundCalls.push(args);
          await writeFile(target, "rendered");
        },
        // Every step file reports a picture and no sound, the generated one too.
        probeStep: async () => ({
          durationSeconds: 1,
          formatName: "mp4",
          sizeBytes: 1,
          streams: [{ index: 0, kind: "video", codec: "h264" }],
        }),
        probeOutput: async () => ({ durationSeconds: 3, frameCount: 90 }),
      });

      expect(registry.get(job.id)?.status).toBe("done");
      expect(soundCalls.map((args) => args.includes("anullsrc=r=48000:cl=stereo"))).toEqual([
        true,
        false,
        true,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("warns in the job when a step keeps holes of its sound closed", async () => {
    // 2,099 holes of 10 ms: 99 more than one step fills.
    sound.frames = Array.from({ length: 2100 * 20 }, (_value, index) => ({
      time: (index * 1024 + Math.floor(index / 20) * 480) / 48_000,
      samples: 1024,
    }));
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-holes-"));
    const matchedPath = path.join(root, "matched.wav");
    await writeFile(matchedPath, "matched");
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "generated-1",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1,
      cover: { kind: "source-video", sourceSeconds: 0, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0,
    };
    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath: path.join(root, "output.mp4"),
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [video(0, 1), keep, video(1, 2)],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
        run: async (_file, args) => {
          await writeFile(args.at(-1)!, "rendered");
        },
        // Every step file reports a picture and no sound, the generated one too.
        probeStep: async () => ({
          durationSeconds: 1,
          formatName: "mp4",
          sizeBytes: 1,
          streams: [{ index: 0, kind: "video", codec: "h264" }],
        }),
        probeOutput: async () => ({ durationSeconds: 3, frameCount: 90 }),
      });

      expect(registry.get(job.id)?.status).toBe("done");
      // Only the generated step has sound. The two source steps have none, and
      // this fixture has no source to check that against.
      expect((registry.get(job.id)?.result as { warnings?: string[] }).warnings).toEqual([
        expect.stringContaining("Step 1 has no sound"),
        expect.stringContaining("Step 3 has no sound"),
        expect.stringContaining("Step 2: 99 holes in its sound stay closed, 990 ms in total."),
      ]);
    } finally {
      sound.frames = null;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("runPlainGeneratedExport publication", () => {
  it("refuses a symlinked slide cache before rendering", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-slides-"));
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-export-slides-outside-"));
    const matchedPath = path.join(root, "matched.wav");
    await writeFile(matchedPath, "matched");
    await mkdir(path.join(root, "cache"));
    await symlink(outside, path.join(root, "cache", "slides"));
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    const slide: TimelineItem = {
      kind: "generated",
      itemId: "generated-slide",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1,
      cover: { kind: "text-card", text: "fixed" },
      visualOffsetSeconds: 0,
    };
    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath: path.join(root, "output.mp4"),
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [slide],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
      });
      expect(registry.get(job.id)?.status).toBe("failed");
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked assembly work folder before writing into its target", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-work-"));
    const outside = await mkdtemp(path.join(tmpdir(), "verbal-export-outside-"));
    const matchedPath = path.join(root, "matched.wav");
    await writeFile(matchedPath, "matched");
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    await mkdir(path.join(root, "cache", "assembly"), { recursive: true });
    await symlink(outside, path.join(root, "cache", "assembly", job.id));
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "generated-1",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1,
      cover: { kind: "source-video", sourceSeconds: 0, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0,
    };

    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath: path.join(root, "output.mp4"),
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [keep],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
        run: async (_file, args) => {
          const target = args.at(-1);
          if (target !== undefined) await writeFile(target, "rendered");
        },
      });
      expect(registry.get(job.id)?.status).toBe("failed");
      expect(await readdir(outside)).toEqual([]);
      expect((await lstat(path.join(root, "cache", "assembly", job.id))).isSymbolicLink()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("does not publish a private output when its probed duration is off-plan", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-plan-"));
    const matchedPath = path.join(root, "matched.wav");
    const outputPath = path.join(root, "output.mp4");
    await writeFile(matchedPath, "matched");
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "generated-1",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1,
      cover: { kind: "source-video", sourceSeconds: 0, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0,
    };

    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath,
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [keep],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
        run: async (_file, args) => {
          const target = args.at(-1);
          if (target !== undefined) await writeFile(target, "rendered");
        },
        probeOutput: async () => ({ durationSeconds: 2, frameCount: 60 }),
      });

      expect(registry.get(job.id)?.status).toBe("failed");
      await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails before publish when destination changes during job (real check, S8a)", async () => {
    await withDestinationChange(
      {
        before: (outputPath) => writeFile(outputPath, "old-bytes"),
        during: (outputPath) => writeFile(outputPath, "changed-mid-job"),
      },
      async ({ status, error, beginPublish, outputPath }) => {
        expect(status).toBe("failed");
        expect(error).toMatch(/destination changed/i);
        expect(error).toMatch(/did not replace/i);
        expect(beginPublish).not.toHaveBeenCalled();
        expect(await readFile(outputPath, "utf8")).toBe("changed-mid-job");
        expect(await partialFiles(path.dirname(outputPath))).toEqual([]);
      },
    );
  });

  it("fails before publish when destination disappears during job (real check, S8a)", async () => {
    await withDestinationChange(
      {
        before: (outputPath) => writeFile(outputPath, "old-bytes"),
        during: (outputPath) => rm(outputPath, { force: true }),
      },
      async ({ status, error, beginPublish, outputPath }) => {
        expect(status).toBe("failed");
        expect(error).toMatch(/destination changed/i);
        expect(error).toMatch(/did not replace/i);
        expect(beginPublish).not.toHaveBeenCalled();
        await expect(readFile(outputPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      },
    );
  });

  it("fails before publish when destination appears during job (absent at start, real check, S8a)", async () => {
    await withDestinationChange(
      { during: (outputPath) => writeFile(outputPath, "someone-else") },
      async ({ status, error, beginPublish, outputPath }) => {
        expect(status).toBe("failed");
        expect(error).toMatch(/destination changed/i);
        expect(error).toMatch(/did not replace/i);
        expect(beginPublish).not.toHaveBeenCalled();
        expect(await readFile(outputPath, "utf8")).toBe("someone-else");
      },
    );
  });
});

describe("the words of a plain export job", () => {
  it("say no complete before the served file is published", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "verbal-export-words-"));
    const matchedPath = path.join(root, "matched.wav");
    await writeFile(matchedPath, "matched");
    const registry = await JobRegistry.open(createMemoryJobStore(), () => new Date());
    const job = await registry.create("export");
    let atPublish: string | null | undefined;
    try {
      await runPlainGeneratedExport({
        projectRoot: root,
        mediaPath: path.join(root, "source.mp4"),
        outputPath: path.join(root, "output.mp4"),
        presetId: "default",
        sequenceId: "sequence",
        revision: 1,
        items: [keepPicture()],
        generated: { "asset-sha": matchedPath },
        hasAudio: true,
        geometry: { width: 320, height: 180, fps: 30 },
        codecs: { videoCodec: "mpeg4", audioCodec: "aac" },
        sourceDurationSeconds: 10,
        registry,
        jobId: job.id,
        run: async (_file, args) => {
          const target = args.at(-1);
          if (target !== undefined) await writeFile(target, "rendered");
        },
        probeOutput: async () => ({ durationSeconds: 1, frameCount: 30 }),
        afterPublish: async (published) => {
          // A progress write is queued; let it land before the read.
          await new Promise((resolve) => setTimeout(resolve, 20));
          atPublish = registry.get(job.id)?.message;
          return published;
        },
      });
      expect(registry.get(job.id)?.status).toBe("done");
      expect(atPublish).not.toBe("Export complete");
      expect(registry.get(job.id)?.message).toBe("Export complete");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
