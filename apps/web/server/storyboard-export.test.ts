import { execFile } from "node:child_process";
import { constants, mkdtempSync, rmSync } from "node:fs";
import { lstat, mkdtemp, open, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import type { AssemblyStep } from "@verbal/compose";
import * as media from "@verbal/media";
import { runStoryboardExport } from "./storyboard-export";

/** Runs one time, directly before the export reads or opens `file`. */
const race = vi.hoisted(() => ({ file: "", run: undefined as undefined | (() => Promise<void>) }));

async function raced(file: unknown): Promise<void> {
  const { run } = race;
  if (run === undefined || file !== race.file) return;
  race.run = undefined;
  await run();
}

/** Runs with each file that the export makes new, before the export gets its handle. */
const made = vi.hoisted(() => ({
  run: undefined as
    | undefined
    | ((file: string, handle: import("node:fs/promises").FileHandle) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await raced(args[0]);
      const handle = await actual.open(...args);
      if (args[1] === "wx") await made.run?.(String(args[0]), handle);
      return handle;
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      await raced(args[0]);
      return actual.readFile(...args);
    },
  };
});

/** A provenance file that an earlier export wrote: the export may replace it. */
const OLD_PROVENANCE = `${JSON.stringify(
  {
    schemaVersion: 1,
    createdAt: "2026-11-20T00:00:00.000Z",
    outputPath: "/old/film.mp4",
    brandKitHash: "0".repeat(64),
    scenes: [{ sceneId: "s1" }],
  },
  null,
  2,
)}\n`;

const now = () => new Date("2026-11-20T00:00:00.000Z");

/** The output folder of the cases that rename and remove with stubs. */
const OUT = mkdtempSync(path.join(tmpdir(), "sb-unit-"));
afterAll(() => rmSync(OUT, { recursive: true, force: true }));

const plan: AssemblyStep[] = [
  { kind: "scene", sceneId: "s1", durationSeconds: 2 },
];

async function makeJob() {
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  const job = await registry.create("export");
  return { registry, job };
}

describe("runStoryboardExport", () => {
  it("assembles, writes provenance, and completes the job", async () => {
    const { registry, job } = await makeJob();
    const assemble = vi.fn(async () => ({ files: ["a.mp4", "b.mp4"] }));
    const provenanceText = vi.fn(async () => "/out/manifest.json");

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: `${OUT}/final.mp4`,
      assemble,
      provenanceText,
      rename: vi.fn(async () => undefined),
      unlink: vi.fn(async () => undefined),
    });

    expect(assemble).toHaveBeenCalledTimes(1);
    expect(provenanceText).toHaveBeenCalledTimes(1);
    expect(registry.get(job.id)).toMatchObject({
      status: "done",
      result: {
        outputPath: `${OUT}/final.mp4`,
        manifestPath: `${OUT}/final.mp4.provenance.json`,
        files: 2,
        sequenceId: "seq_test",
        revision: 3,
      },
    });
  });

  it("concatenates into a partial path and renames it over the destination", async () => {
    const { registry, job } = await makeJob();
    const assemble = vi.fn(async () => ({ files: [] }));
    const provenanceText = vi.fn(async () => "/out/manifest.json");
    const rename = vi.fn(async () => undefined);

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: `${OUT}/final.mp4`,
      assemble,
      provenanceText,
      rename,
      unlink: vi.fn(async () => undefined),
    });

    expect(assemble).toHaveBeenCalledWith(plan, `${OUT}/final.${job.id}.partial.mp4`, expect.anything(), expect.anything());
    expect(rename).toHaveBeenCalledWith(`${OUT}/final.${job.id}.partial.mp4`, `${OUT}/final.mp4`);
  });

  it("fails the job when assembly fails", async () => {
    const { registry, job } = await makeJob();
    const unlink = vi.fn(async () => undefined);

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: `${OUT}/final.mp4`,
      assemble: async () => {
        throw new Error("concat failed");
      },
      provenanceText: async () => "/out/manifest.json",
      unlink,
    });

    expect(registry.get(job.id)).toMatchObject({
      status: "failed",
      error: "concat failed",
    });
    expect(unlink).toHaveBeenCalledWith(`${OUT}/final.${job.id}.partial.mp4`);
  });

  it("does not write provenance when assembly fails", async () => {
    const { registry, job } = await makeJob();
    const provenanceText = vi.fn(async () => "/out/manifest.json");
    const rename = vi.fn(async () => undefined);

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: `${OUT}/final.mp4`,
      assemble: async () => {
        throw new Error("nope");
      },
      provenanceText,
      rename,
      unlink: vi.fn(async () => undefined),
    });

    expect(provenanceText).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
  });

  it("a cancel before publish skips the rename and removes the partial", async () => {
    const { registry, job } = await makeJob();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const assemble = vi.fn(async () => {
      await blocked;
      return { files: [] };
    });
    const rename = vi.fn(async () => undefined);
    const unlink = vi.fn(async () => undefined);

    const running = runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: `${OUT}/final.mp4`,
      assemble,
      provenanceText: vi.fn(async () => "/out/manifest.json"),
      rename,
      unlink,
    });

    await vi.waitFor(() => expect(assemble).toHaveBeenCalled());
    await registry.cancel(job.id);
    release();
    await running;

    expect(rename).not.toHaveBeenCalled();
    expect(unlink).toHaveBeenCalledWith(`${OUT}/final.${job.id}.partial.mp4`);
    expect(registry.get(job.id)?.status).toBe("cancelled");
  });

  it("rejects a cancel that arrives after beginPublish and ends the job done", async () => {
    const { registry, job } = await makeJob();
    let cancelError: unknown;
    const rename = vi.fn(async () => {
      cancelError = await registry.cancel(job.id).catch((error) => error);
    });

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: `${OUT}/final.mp4`,
      assemble: vi.fn(async () => ({ files: [] })),
      provenanceText: vi.fn(async () => "/out/manifest.json"),
      rename,
      unlink: vi.fn(async () => undefined),
    });

    expect(cancelError).toMatchObject({ code: "publishing" });
    expect(rename).toHaveBeenCalled();
    expect(registry.get(job.id)?.status).toBe("done");
  });
});

describe("splitSliceRuns", () => {
  const video = (startSeconds: number, endSeconds: number) => ({
    kind: "video" as const,
    startSeconds,
    endSeconds,
  });
  const generated = (itemId: string) => ({
    kind: "generated" as const,
    itemId,
    assetId: "asset-sha",
    inSeconds: 0,
    durationSeconds: 1,
    cover: { kind: "text-card" as const, text: "fixed" },
    visualOffsetSeconds: 0,
  });

  it("splits a slice at generated edges in slice order", async () => {
    const { splitSliceRuns } = await import("./storyboard-export");
    const runs = splitSliceRuns([
      video(0, 1),
      generated("g"),
      video(1, 2),
    ]);

    expect(runs).toEqual([
      { kind: "source", items: [video(0, 1)] },
      { kind: "generated", item: generated("g") },
      { kind: "source", items: [video(1, 2)] },
    ]);
  });

  it("keeps touching source items in one run", async () => {
    const { splitSliceRuns } = await import("./storyboard-export");
    const runs = splitSliceRuns([
      video(0, 1),
      { kind: "silence" as const, durationSeconds: 0.5 },
      video(1, 2),
    ]);

    expect(runs).toEqual([
      {
        kind: "source",
        items: [video(0, 1), { kind: "silence", durationSeconds: 0.5 }, video(1, 2)],
      },
    ]);
  });

  it("returns one run for a slice without generated items", async () => {
    const { splitSliceRuns } = await import("./storyboard-export");
    expect(splitSliceRuns([])).toEqual([]);
    expect(splitSliceRuns([video(0, 1)])).toEqual([{ kind: "source", items: [video(0, 1)] }]);
  });
});

/** One step of the publication order that FR9 fixes. */
type PublicationStep =
  | "assemble"
  | "verify"
  | "sidecar-text"
  | "check"
  | "begin"
  | "rename-media"
  | "rename-sidecar";

const publicationFolders: string[] = [];

afterEach(async () => {
  while (publicationFolders.length > 0) {
    await rm(publicationFolders.pop()!, { recursive: true, force: true });
  }
});

describe("runStoryboardExport verified publication (S8b)", () => {
  /**
   * Runs one export to a real folder with an old media file and an old sidecar.
   * `failAt` throws at one step, `cancelAt` cancels the job at one step. The
   * event list names each step in its order.
   */
  async function runPublication(options: { failAt?: PublicationStep; cancelAt?: PublicationStep } = {}) {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-publish-"));
    publicationFolders.push(directory);
    const outputPath = path.join(directory, "out.mp4");
    const sidecarPath = `${outputPath}.provenance.json`;
    await writeFile(outputPath, "old-media");
    await writeFile(sidecarPath, OLD_PROVENANCE);
    const { registry, job } = await makeJob();
    const sidecarPartial = path.join(directory, `provenance.${job.id}.partial`);
    const events: string[] = [];
    const removed: string[] = [];
    const record = (step: PublicationStep) => {
      events.push(step);
      if (options.failAt === step) throw new Error(`${step} failed`);
    };
    const beginPublish = registry.beginPublish.bind(registry);
    vi.spyOn(registry, "beginPublish").mockImplementation((jobId: string) => {
      record("begin");
      return beginPublish(jobId);
    });

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath,
      assemble: async (_plan: AssemblyStep[], partialPath: string) => {
        record("assemble");
        await writeFile(partialPath, "new-media");
        return { files: [] };
      },
      verifyPartial: async (partialPath: string) => {
        record("verify");
        expect(await readFile(partialPath, "utf8")).toBe("new-media");
        if (options.cancelAt === "verify") await registry.cancel(job.id);
      },
      provenanceText: async (finalPath: string) => {
        record("sidecar-text");
        expect(finalPath).toBe(outputPath);
        return "new-sidecar";
      },
      checkDestination: async () => {
        record("check");
      },
      rename: async (from: string, to: string) => {
        record(to === sidecarPath ? "rename-sidecar" : "rename-media");
        await rename(from, to);
      },
      unlink: async (target: string) => {
        removed.push(target);
        await unlink(target);
      },
    } as unknown as Parameters<typeof runStoryboardExport>[0]);

    return { registry, job, directory, outputPath, sidecarPath, sidecarPartial, events, removed };
  }

  async function partialFiles(directory: string): Promise<string[]> {
    return (await readdir(directory)).filter((file) => file.includes(".partial"));
  }

  // FR9: media partial, verification, sidecar partial, destination check,
  // beginPublish, media rename, sidecar rename.
  it("writes and renames the sidecar around the media rename in the FR9 order", async () => {
    const { events, sidecarPath } = await runPublication();

    expect(await readFile(sidecarPath, "utf8")).toBe("new-sidecar");
    expect(events).toEqual([
      "assemble",
      "verify",
      "sidecar-text",
      "check",
      "begin",
      "rename-media",
      "rename-sidecar",
    ]);
  });

  it("fails the job and keeps the old media and sidecar when the verification fails", async () => {
    const state = await runPublication({ failAt: "verify" });

    expect(state.registry.get(state.job.id)).toMatchObject({
      status: "failed",
      error: "verify failed",
    });
    expect(await readFile(state.outputPath, "utf8")).toBe("old-media");
    expect(await readFile(state.sidecarPath, "utf8")).toBe(OLD_PROVENANCE);
    expect(state.events).not.toContain("rename-media");
    expect(await partialFiles(state.directory)).toEqual([]);
  });

  it("fails the job and keeps the old media and sidecar when the sidecar text fails", async () => {
    const state = await runPublication({ failAt: "sidecar-text" });

    expect(state.registry.get(state.job.id)).toMatchObject({
      status: "failed",
      error: "sidecar-text failed",
    });
    expect(await readFile(state.outputPath, "utf8")).toBe("old-media");
    expect(await readFile(state.sidecarPath, "utf8")).toBe(OLD_PROVENANCE);
    expect(state.events).not.toContain("rename-media");
    expect(await partialFiles(state.directory)).toEqual([]);
  });

  it("ends the job done with one sidecar warning and no manifestPath when the sidecar rename fails", async () => {
    const state = await runPublication({ failAt: "rename-sidecar" });

    const record = state.registry.get(state.job.id);
    expect(record?.status).toBe("done");
    const result = record?.result as { warnings?: string[]; manifestPath?: string };
    expect(result.warnings ?? []).toHaveLength(1);
    expect(result.warnings?.[0]).toContain("out.mp4.provenance.json");
    expect(result.warnings?.[0]).toMatch(/earlier/);
    expect(result.manifestPath).toBeUndefined();
    expect(await readFile(state.sidecarPath, "utf8")).toBe(OLD_PROVENANCE);
    expect(state.removed).toContain(state.sidecarPartial);
    expect(await partialFiles(state.directory)).toEqual([]);
  });

  it.each(["check", "begin", "rename-media"] as const)(
    "removes its own provenance partial when %s fails",
    async (step) => {
      const state = await runPublication({ failAt: step });

      expect(state.registry.get(state.job.id)?.status).toBe("failed");
      expect(state.removed).toContain(state.sidecarPartial);
      expect(await readFile(state.sidecarPath, "utf8")).toBe(OLD_PROVENANCE);
      expect(await partialFiles(state.directory)).toEqual([]);
    },
  );

  it("a cancel before publish leaves neither new file and removes both partials", async () => {
    const state = await runPublication({ cancelAt: "verify" });

    expect(state.registry.get(state.job.id)?.status).toBe("cancelled");
    expect(state.events).not.toContain("rename-media");
    expect(state.events).not.toContain("rename-sidecar");
    expect(await readFile(state.outputPath, "utf8")).toBe("old-media");
    expect(await readFile(state.sidecarPath, "utf8")).toBe(OLD_PROVENANCE);
    expect(state.removed).toContain(state.sidecarPartial);
    expect(await partialFiles(state.directory)).toEqual([]);
  });
});

describe("runStoryboardExport provenance partial (FR9)", () => {
  const taken = (name: string) =>
    `The export was not saved, because something else has the name ${name} in the folder of the output file.`;

  /** Exports once after `place` put an entry at the name of the provenance partial. */
  async function exportOver(
    place: (partial: string, recording: string) => Promise<void>,
    assemble: () => Promise<void> = async () => undefined,
  ) {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-partial-"));
    publicationFolders.push(directory);
    const output = path.join(directory, "out.mp4");
    const recording = path.join(directory, "take.mp4");
    await writeFile(output, "old-media");
    await writeFile(`${output}.provenance.json`, OLD_PROVENANCE);
    await writeFile(recording, "the recording");
    const { registry, job } = await makeJob();
    const name = `provenance.${job.id}.partial`;
    const partial = path.join(directory, name);
    await place(partial, recording);

    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath: output,
      assemble: async (_plan, partialPath) => {
        await writeFile(partialPath, "new-media");
        await assemble();
        return { files: [] };
      },
      provenanceText: async () => "new-sidecar",
    });

    expect(await readFile(output, "utf8")).toBe("old-media");
    expect(await readFile(`${output}.provenance.json`, "utf8")).toBe(OLD_PROVENANCE);
    const partials = (await readdir(directory)).filter((file) => file.includes(".partial"));
    expect(partials).toEqual([name]);
    return { record: registry.get(job.id), name, partial, recording };
  }

  it("keeps the recording that a link at its name points to, and fails the job", async () => {
    const state = await exportOver((partial, recording) => symlink(recording, partial));

    expect(await readFile(state.recording, "utf8")).toBe("the recording");
    expect(await readlink(state.partial)).toBe(state.recording);
    expect(state.record).toMatchObject({ status: "failed", error: taken(state.name) });
  });

  it("keeps a file that has its name, and fails the job", async () => {
    const state = await exportOver((partial) => writeFile(partial, "keep this file"));

    expect(await readFile(state.partial, "utf8")).toBe("keep this file");
    expect(state.record).toMatchObject({ status: "failed", error: taken(state.name) });
  });

  it("keeps an entry at its name when the job fails before it writes", async () => {
    const state = await exportOver(
      (partial) => writeFile(partial, "keep this file"),
      async () => {
        throw new Error("concat failed");
      },
    );

    expect(await readFile(state.partial, "utf8")).toBe("keep this file");
    expect(state.record).toMatchObject({ status: "failed", error: "concat failed" });
  });
});

describe("runStoryboardExport when the provenance partial changes after it is made", () => {
  const notUpdated =
    "The export was saved, but Verbal could not update the provenance file out.mp4.provenance.json. It can describe an earlier file.";

  afterEach(() => {
    made.run = undefined;
  });

  /** A folder with an old video, its provenance and a recording, and one job. */
  async function setUp() {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-own-"));
    publicationFolders.push(directory);
    const output = path.join(directory, "out.mp4");
    const sidecar = `${output}.provenance.json`;
    const recording = path.join(directory, "take.mp4");
    await writeFile(output, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    await writeFile(recording, "the recording");
    const { registry, job } = await makeJob();
    const partial = path.join(directory, `provenance.${job.id}.partial`);
    const run = (checkDestination: () => Promise<void> = async () => undefined) =>
      runStoryboardExport({
        registry,
        jobId: job.id,
        plan,
        sequenceId: "seq_test",
        revision: 3,
        outputPath: output,
        assemble: async (_plan, partialPath) => {
          await writeFile(partialPath, "new-media");
          return { files: [] };
        },
        provenanceText: async () => "new-sidecar",
        checkDestination,
      });
    const partials = async () =>
      (await readdir(directory)).filter((file) => file.includes(".partial"));
    return { registry, job, output, sidecar, recording, partial, run, partials };
  }

  type State = Awaited<ReturnType<typeof setUp>>;

  const TAKERS: [string, (state: State) => Promise<void>, (state: State) => Promise<void>][] = [
    [
      "a link to a recording",
      async ({ partial, recording }) => {
        await unlink(partial);
        await symlink(recording, partial);
      },
      async ({ partial, recording }) => expect(await readlink(partial)).toBe(recording),
    ],
    [
      "another file",
      async ({ partial }) => {
        await unlink(partial);
        await writeFile(partial, "keep this file");
      },
      async ({ partial }) => expect(await readFile(partial, "utf8")).toBe("keep this file"),
    ],
  ];

  describe.each(TAKERS)("when %s takes its name", (_name, take, stays) => {
    it.each(["directly after it is made", "after it is written"])(
      "publishes the video and keeps that entry, %s",
      async (when) => {
        const state = await setUp();
        if (when === "directly after it is made") made.run = () => take(state);

        await state.run(when === "after it is written" ? () => take(state) : undefined);

        expect(await readFile(state.recording, "utf8")).toBe("the recording");
        await stays(state);
        expect((await lstat(state.sidecar)).isFile()).toBe(true);
        expect(await readFile(state.sidecar, "utf8")).toBe(OLD_PROVENANCE);
        expect(await readFile(state.output, "utf8")).toBe("new-media");
        const record = state.registry.get(state.job.id);
        expect(record).toMatchObject({ status: "done", result: { warnings: [notUpdated] } });
        expect(record?.result).not.toHaveProperty("manifestPath");
      },
    );

    it("keeps that entry when the job then fails", async () => {
      const state = await setUp();

      await state.run(async () => {
        await take(state);
        throw new Error("check failed");
      });

      expect(await readFile(state.recording, "utf8")).toBe("the recording");
      await stays(state);
      expect(await readFile(state.sidecar, "utf8")).toBe(OLD_PROVENANCE);
      expect(await readFile(state.output, "utf8")).toBe("old-media");
      expect(state.registry.get(state.job.id)).toMatchObject({
        status: "failed",
        error: "check failed",
      });
    });
  });

  it.each(["writeFile", "sync"] as const)(
    "fails the job, closes and removes its partial when %s of the handle fails",
    async (step) => {
      const state = await setUp();
      let closed = false;
      made.run = async (_file, handle) => {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          closed = true;
          await close();
        };
        handle[step] = async () => {
          throw new Error("The disk is full (ENOSPC).");
        };
      };

      await state.run();

      expect(state.registry.get(state.job.id)).toMatchObject({
        status: "failed",
        error: "The disk is full (ENOSPC).",
      });
      expect(closed).toBe(true);
      expect(await readFile(state.output, "utf8")).toBe("old-media");
      expect(await readFile(state.sidecar, "utf8")).toBe(OLD_PROVENANCE);
      expect(await state.partials()).toEqual([]);
    },
  );
});

type DestinationExports = {
  destinationSignature?: (path: string) => Promise<string | null>;
  assertDestinationUnchanged?: (path: string, observed: string | null) => Promise<void>;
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

/**
 * Runs one storyboard export in a fresh folder. `change.during` runs in the
 * assemble step, after the partial is written and before publication.
 */
async function withDestinationChange(
  change: {
    /** Writes the destination before the job, when the case starts with it present. */
    before?: (outputPath: string) => Promise<void>;
    /** Changes the destination inside the job, after the partial is written. */
    during: (outputPath: string) => Promise<void>;
  },
  check: (state: {
    status: string | undefined;
    error: string | null | undefined;
    beginPublish: ReturnType<typeof vi.spyOn>;
    rename: ReturnType<typeof vi.fn>;
    outputPath: string;
    directory: string;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "sb-export-"));
  const outputPath = path.join(directory, "out.mp4");
  await change.before?.(outputPath);
  const { destinationSignature, assertDestinationUnchanged } = destinationExports();
  const token = await destinationSignature(outputPath);
  const { registry, job } = await makeJob();
  const beginPublish = vi.spyOn(registry, "beginPublish");
  const rename = vi.fn(async () => undefined);
  try {
    await runStoryboardExport({
      registry,
      jobId: job.id,
      plan,
      sequenceId: "seq_test",
      revision: 3,
      outputPath,
      assemble: async (_plan: AssemblyStep[], partial: string) => {
        await writeFile(partial, "new-bytes");
        await change.during(outputPath);
        return { files: ["a.mp4"] };
      },
      provenanceText: async () => "/out/manifest.json",
      rename,
      checkDestination: async () => {
        await assertDestinationUnchanged(outputPath, token);
      },
    } as unknown as Parameters<typeof runStoryboardExport>[0]);
    const state = registry.get(job.id);
    await check({
      status: state?.status,
      error: state?.error,
      beginPublish,
      rename,
      outputPath,
      directory,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("runStoryboardExport destination consent (S8a)", () => {
  it("fails when destination changes during the job and leaves bytes in place", async () => {
    await withDestinationChange(
      {
        before: (outputPath) => writeFile(outputPath, "old-bytes"),
        during: (outputPath) => writeFile(outputPath, "someone-else"),
      },
      async ({ status, error, beginPublish, rename, outputPath, directory }) => {
        expect(status).toBe("failed");
        expect(error).toMatch(/destination changed/i);
        expect(error).toMatch(/did not replace/i);
        expect(await readFile(outputPath, "utf8")).toBe("someone-else");
        expect(rename).not.toHaveBeenCalled();
        expect(beginPublish).not.toHaveBeenCalled();
        expect((await readdir(directory)).filter((file) => file.includes(".partial"))).toEqual([]);
      },
    );
  });

  it("fails when destination disappears during the job", async () => {
    await withDestinationChange(
      {
        before: (outputPath) => writeFile(outputPath, "old-bytes"),
        during: (outputPath) => rm(outputPath),
      },
      async ({ status, error, beginPublish, rename, outputPath, directory }) => {
        expect(status).toBe("failed");
        expect(error).toMatch(/destination changed/i);
        expect(error).toMatch(/did not replace/i);
        await expect(readFile(outputPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        expect(rename).not.toHaveBeenCalled();
        expect(beginPublish).not.toHaveBeenCalled();
        expect((await readdir(directory)).filter((file) => file.includes(".partial"))).toEqual([]);
      },
    );
  });

  it("fails when destination appears during the job (absent at start)", async () => {
    await withDestinationChange(
      { during: (outputPath) => writeFile(outputPath, "someone-else") },
      async ({ status, error, beginPublish, rename, outputPath, directory }) => {
        expect(status).toBe("failed");
        expect(error).toMatch(/destination changed/i);
        expect(error).toMatch(/did not replace/i);
        expect(await readFile(outputPath, "utf8")).toBe("someone-else");
        expect(rename).not.toHaveBeenCalled();
        expect(beginPublish).not.toHaveBeenCalled();
        expect((await readdir(directory)).filter((file) => file.includes(".partial"))).toEqual([]);
      },
    );
  });
});

describe("runStoryboardExport beside the video of an earlier export", () => {
  // The two routes set the preset extension, so only the run itself can name a video so.
  it("keeps the video that has the name of its provenance file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sb-beside-"));
    publicationFolders.push(directory);
    const output = path.join(directory, "film.mp4");
    const earlier = `${output}.provenance.json`;
    const exportTo = async (outputPath: string, bytes: string) => {
      const { registry, job } = await makeJob();
      await runStoryboardExport({
        registry,
        jobId: job.id,
        plan,
        sequenceId: "seq_test",
        revision: 3,
        outputPath,
        assemble: async (_plan, partialPath) => {
          await writeFile(partialPath, bytes);
          return { files: [] };
        },
        provenanceText: async () => OLD_PROVENANCE,
      });
      return registry.get(job.id);
    };
    await exportTo(earlier, "video-one");

    const record = await exportTo(output, "video-two");

    expect(record).toMatchObject({
      status: "done",
      result: { warnings: [expect.stringContaining("film.mp4.provenance.json")] },
    });
    expect(record?.result).not.toHaveProperty("manifestPath");
    expect(await readFile(earlier, "utf8")).toBe("video-one");
    expect(await readFile(output, "utf8")).toBe("video-two");
    expect((await readdir(directory)).filter((file) => file.includes(".partial"))).toEqual([]);
  });
});

describe("runStoryboardExport when the provenance file changes under its check", () => {
  const makePipe = (file: string) => promisify(execFile)("mkfifo", [file]);

  it.each(["the read finds no file", "a link takes its place", "a pipe takes its place", "a pipe is there"])(
    "keeps the entry when %s",
    async (state) => {
      const directory = await mkdtemp(path.join(tmpdir(), "sb-race-"));
      publicationFolders.push(directory);
      const output = path.join(directory, "film.mp4");
      const sidecar = `${output}.provenance.json`;
      const target = path.join(directory, "target.json");
      await writeFile(target, OLD_PROVENANCE);
      if (state === "a pipe is there") await makePipe(sidecar);
      else await writeFile(sidecar, OLD_PROVENANCE);
      race.file = sidecar;
      race.run = async () => {
        if (state === "the read finds no file") {
          throw Object.assign(new Error("no such file"), { code: "ENOENT" });
        }
        await unlink(sidecar);
        if (state === "a link takes its place") await symlink(target, sidecar);
        else await makePipe(sidecar);
      };
      // A read that waits on a pipe gets its end here, and the test fails.
      let waited = false;
      const release = setTimeout(() => {
        waited = true;
        void open(sidecar, constants.O_WRONLY | constants.O_NONBLOCK)
          .then((handle) => handle.close())
          .catch(() => undefined);
      }, 3_000);
      const { registry, job } = await makeJob();

      await runStoryboardExport({
        registry,
        jobId: job.id,
        plan,
        sequenceId: "seq_test",
        revision: 3,
        outputPath: output,
        assemble: async (_plan, partialPath) => {
          await writeFile(partialPath, "video");
          return { files: [] };
        },
        provenanceText: async () => "new",
      });
      clearTimeout(release);
      race.run = undefined;

      expect(waited).toBe(false);
      const record = registry.get(job.id);
      expect(record).toMatchObject({
        status: "done",
        result: { warnings: [expect.stringContaining("film.mp4.provenance.json")] },
      });
      expect(record?.result).not.toHaveProperty("manifestPath");
      const entry = await lstat(sidecar);
      if (state === "a link takes its place") expect(entry.isSymbolicLink()).toBe(true);
      else if (state === "the read finds no file") {
        expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      } else expect(entry.isFIFO()).toBe(true);
      expect(await readFile(target, "utf8")).toBe(OLD_PROVENANCE);
      expect((await readdir(directory)).filter((file) => file.includes(".partial"))).toEqual([]);
    },
    10_000,
  );
});
