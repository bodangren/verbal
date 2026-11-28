import { describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { ExportError } from "@verbal/media";
import { compiledDuration, type CompiledItem } from "@verbal/sequence";
import { frameRoundItems, frameRoundTimeline, runExportJob } from "./export-job";

const now = () => new Date("2026-11-20T00:00:00.000Z");

async function makeRegistry() {
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  const job = await registry.create("export");
  return { registry, job };
}

describe("runExportJob", () => {
  it("completes the job with the work result", async () => {
    const { registry, job } = await makeRegistry();

    await runExportJob(registry, job.id, async () => ({ outputPath: "/out.mp4" }));

    expect(registry.get(job.id)).toMatchObject({
      status: "done",
      result: { outputPath: "/out.mp4" },
      progress: 1,
    });
  });

  it("records progress reported by the work", async () => {
    const { registry, job } = await makeRegistry();

    await runExportJob(registry, job.id, async (report) => {
      report(0.5, "encoding");
      return null;
    });

    expect(registry.get(job.id)?.message).toBe("encoding");
  });

  it("fails the job when the work throws", async () => {
    const { registry, job } = await makeRegistry();

    await runExportJob(registry, job.id, async () => {
      throw new Error("ffmpeg exploded");
    });

    expect(registry.get(job.id)).toMatchObject({
      status: "failed",
      error: "ffmpeg exploded",
    });
  });

  it("cancels the job when the work reports cancellation", async () => {
    const { registry, job } = await makeRegistry();

    await runExportJob(registry, job.id, async () => {
      throw new ExportError("cancelled", "export cancelled");
    });

    expect(registry.get(job.id)?.status).toBe("cancelled");
  });

  it("passes an abort signal to the work", async () => {
    const { registry, job } = await makeRegistry();
    let sawSignal = false;

    await runExportJob(registry, job.id, async (_report, signal) => {
      sawSignal = signal instanceof AbortSignal;
      return null;
    });

    expect(sawSignal).toBe(true);
  });

  it("passes the registry signal and does not complete after cancellation", async () => {
    const { registry, job } = await makeRegistry();
    let workSignal: AbortSignal | undefined;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const running = runExportJob(registry, job.id, async (_report, signal) => {
      workSignal = signal;
      await blocked;
      return { outputPath: "/published.mp4" };
    });

    await vi.waitFor(() => expect(workSignal).toBeDefined());
    await registry.cancel(job.id);
    release();
    await running;

    expect(workSignal?.aborted).toBe(true);
    expect(registry.get(job.id)?.status).toBe("cancelled");
  });
});

describe("frameRoundTimeline", () => {
  it("reports the frame range of every rounded item", () => {
    const items: CompiledItem[] = [
      { kind: "video", startSeconds: 0, endSeconds: 1.02 },
      { kind: "silence", durationSeconds: 0.01 },
      { kind: "video", startSeconds: 3, endSeconds: 4 },
    ];

    expect(frameRoundTimeline(items, 30)).toEqual([
      {
        item: { kind: "video", startSeconds: 0, endSeconds: 31 / 30 },
        startFrame: 0,
        endFrame: 31,
      },
      {
        item: { kind: "video", startSeconds: 3, endSeconds: 4 },
        startFrame: 31,
        endFrame: 61,
      },
    ]);
  });
});

describe("frameRoundItems", () => {
  it("derives each duration from two rounded cumulative boundaries", () => {
    const items: CompiledItem[] = [
      { kind: "video", startSeconds: 0, endSeconds: 1.02 },
      { kind: "silence", durationSeconds: 0.5 },
      { kind: "video", startSeconds: 3, endSeconds: 4.007 },
    ];

    const rounded = frameRoundItems(items, 30);

    expect(rounded).toEqual([
      { kind: "video", startSeconds: 0, endSeconds: 31 / 30 },
      { kind: "silence", durationSeconds: 15 / 30 },
      { kind: "video", startSeconds: 3, endSeconds: 3 + 30 / 30 },
    ]);
    expect(compiledDuration(rounded)).toBeCloseTo(1.033333 + 0.5 + 1, 5);
  });

  it("drops an item whose boundaries round to the same frame", () => {
    const items: CompiledItem[] = [
      { kind: "video", startSeconds: 0, endSeconds: 0.01 },
      { kind: "video", startSeconds: 1, endSeconds: 2 },
    ];

    expect(frameRoundItems(items, 30)).toEqual([
      { kind: "video", startSeconds: 1, endSeconds: 2 },
    ]);
  });

  it("keeps the total error below one frame for 500 items", () => {
    const items: CompiledItem[] = [];
    for (let index = 0; index < 500; index += 1) {
      items.push({ kind: "video", startSeconds: index * 0.173, endSeconds: index * 0.173 + 0.157 });
    }
    const duration = compiledDuration(items);

    const rounded = frameRoundItems(items, 30);

    expect(Math.abs(compiledDuration(rounded) - duration)).toBeLessThan(1 / 30);
    expect(rounded.length).toBe(500);
  });

  it("moves a tail start back onto the source's last real frame", () => {
    const items: CompiledItem[] = [
      { kind: "video", startSeconds: 0, endSeconds: 59.98 },
      { kind: "video", startSeconds: 59.98, endSeconds: 60 },
    ];

    const rounded = frameRoundItems(items, 30, { durationSeconds: 60, fps: 30 });

    const last = rounded[1];
    expect(last?.kind).toBe("video");
    if (last?.kind === "video") {
      expect(last.startSeconds).toBeCloseTo(60 - 1 / 30, 9);
      expect(last.endSeconds).toBeCloseTo(60, 9);
    }
  });

  it("uses the source frame rate for the last frame, not the output rate", () => {
    const rounded = frameRoundItems(
      [
        { kind: "video", startSeconds: 0, endSeconds: 5.9 },
        { kind: "video", startSeconds: 5.98, endSeconds: 6 },
      ],
      30,
      { durationSeconds: 6, fps: 25 },
    );

    const last = rounded[1];
    expect(last?.kind).toBe("video");
    if (last?.kind === "video") {
      expect(last.startSeconds).toBeCloseTo(5.96, 9);
      expect(last.endSeconds).toBeCloseTo(5.96 + 1 / 30, 9);
    }
  });

  it("keeps a start that already lies on a real source frame", () => {
    const rounded = frameRoundItems(
      [{ kind: "video", startSeconds: 1, endSeconds: 2 }],
      30,
      { durationSeconds: 60, fps: 30 },
    );

    expect(rounded).toEqual([{ kind: "video", startSeconds: 1, endSeconds: 2 }]);
  });

  it("refuses a frame rate that is not above zero", () => {
    expect(() =>
      frameRoundItems([{ kind: "video", startSeconds: 0, endSeconds: 1 }], 0),
    ).toThrow(/fps/);
  });
});
