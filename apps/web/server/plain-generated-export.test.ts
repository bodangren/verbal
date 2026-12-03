import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { ExportError } from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import {
  assertPlannedOutputDuration,
  planPlainGeneratedSteps,
  runPlainGeneratedExport,
} from "./plain-generated-export";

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
        probeOutput: async () => ({ durationSeconds: 2 }),
      });

      expect(registry.get(job.id)?.status).toBe("failed");
      await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
