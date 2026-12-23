import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AiError } from "@verbal/ai";
import {
  JobRegistry,
  createMemoryJobStore,
  nodeFileSystem,
  type FileSystem,
  type JobKind,
  type JobRecord,
} from "@verbal/core";
import { ProjectDb, type ProjectLanguage } from "@verbal/core/project-db";
import { scriptSnapshot } from "@verbal/takes";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizeJobInput } from "./normalize-job";
import {
  registerProjectMedia,
  type MediaProbe,
  type RegisterProjectMediaOptions,
  type RegisterProjectMediaResult,
} from "./project-sources";
import { createTakeApi, normalizeTakeId } from "./take-api";
import { addTake, readTakes, takeMediaPath } from "./take-store";
import { withProjectLock } from "./project-lock";
import { makeTestProject } from "./test-project";

const SCRATCH = process.env.TMPDIR ?? os.tmpdir();
const NOW = () => new Date("2026-11-23T10:00:00.000Z");
const probe: MediaProbe = async () => ({ durationSeconds: 12, hasVideo: true, hasAudio: true });

/** The take fields every upload carries; tests override the ones they exercise. */
function uploadBody(takeId: string, overrides: Record<string, unknown> = {}) {
  return {
    takeId,
    durationSeconds: 12,
    recordedSeconds: 12,
    script: "First beat.",
    markers: [{ kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
    language: "en",
    ...overrides,
  };
}

function jobRecord(id: string, kind: JobKind): JobRecord {
  return {
    id,
    kind,
    status: "queued",
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z",
    progress: 0,
    message: null,
    result: null,
    error: null,
  };
}

type RegisterFn = (
  root: string,
  mediaPath: string,
  options: RegisterProjectMediaOptions,
) => Promise<RegisterProjectMediaResult>;


/**
 * Drives `api.upload` with a fake normalize that writes a distinct byte string
 * to the temporary output and then runs `onOutput`, so the full commit path is
 * exercised. Errors thrown by `onOutput` are captured for the failure tests.
 */
async function createUploader(
  root: string,
  opts: { fs?: FileSystem; register?: RegisterFn } = {},
) {
  const fs = opts.fs ?? nodeFileSystem;
  const normalizes: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  let uploadCount = 0;
  const registry = await JobRegistry.open(createMemoryJobStore(), NOW);

  const api = createTakeApi({
    registry,
    now: NOW,
    fs,
    probe,
    register: opts.register,
    transcribe: async () => {
      throw new AiError("not-configured", "no engine");
    },
    runNormalize: async (input) => {
      const task = (async () => {
        uploadCount += 1;
        await writeFile(input.outputPath, `take bytes ${uploadCount}`);
        try {
          return await input.onOutput?.(input.outputPath);
        } catch (error) {
          errors.push(error);
          throw error;
        }
      })();
      normalizes.push(task);
      return task;
    },
  });

  return {
    async upload(takeId: string, durationSeconds: number) {
      const response = await api.upload({
        root,
        ...uploadBody(takeId, { durationSeconds, recordedSeconds: durationSeconds }),
        dataBase64: Buffer.from("x").toString("base64"),
      });
      expect(response.status).toBe(202);
      await Promise.allSettled(normalizes);
      await waitForJob(registry, (response.body as JobRecord).id);
    },
    errors,
  };
}


const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

async function freshProject(): Promise<string> {
  const parent = await mkdtemp(path.join(SCRATCH, "verbal-take-api-"));
  roots.push(parent);
  return makeTestProject({ parent, name: "Take" }).root;
}

/** The upload file the take row names now. */
function uploadPathOf(root: string, takeId: string): string {
  const db = ProjectDb.open(root);
  try {
    const take = db.take(takeId);
    if (take === null) {
      throw new Error(`take ${takeId} is missing`);
    }
    return path.join(root, take.uploadPath);
  } finally {
    db.close();
  }
}

/** The upload files of one take, oldest name first. */
async function uploadFiles(root: string, takeId: string): Promise<string[]> {
  const names = await readdir(path.join(root, "takes")).catch(() => [] as string[]);
  return names
    .filter((name) => name.startsWith(`${takeId}.`) && name.endsWith(".upload"))
    .sort();
}

async function setup(options: {
  env?: Readonly<Record<string, string | undefined>>;
  probe?: MediaProbe;
  transcribe?: (input: { mediaPath: string; language: ProjectLanguage }) => Promise<{
    engine: string;
    language: string | null;
    words: readonly { text: string; start: number; end: number }[];
  }>;
  runNormalize?: (input: NormalizeJobInput) => Promise<void>;
} = {}) {
  const root = await freshProject();

  const normalized: NormalizeJobInput[] = [];
  const registry = await JobRegistry.open(createMemoryJobStore(), NOW);

  const api = createTakeApi({
    registry,
    now: NOW,
    probe: options.probe ?? probe,
    env: options.env,
    transcribe:
      options.transcribe ??
      (async () => {
        throw new AiError("not-configured", "no engine");
      }),
    runNormalize: options.runNormalize ?? (async (input) => {
      normalized.push(input);
      await writeFile(input.outputPath, "normalized bytes");
      return input.onOutput?.(input.outputPath);
    }),
  });

  return { root, api, normalized, registry };
}

async function waitForJob(registry: JobRegistry, id: string): Promise<JobRecord> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const job = registry.get(id);
    if (job !== undefined && job.status !== "queued" && job.status !== "running") {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${id} did not finish`);
}

describe("take api", () => {
  it("lists an empty manifest", async () => {
    const { api, root } = await setup();

    expect(await api.list({ root })).toEqual({ status: 200, body: { takes: [] } });
  });

  it("registers an uploaded take without changing the active source", async () => {
    const { api, root, normalized, registry } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("recorded bytes").toString("base64"),
    });

    expect(response.status).toBe(202);
    await waitForJob(registry, (response.body as JobRecord).id);

    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.inputPath).toBe(uploadPathOf(root, "take-1"));

    expect((await readTakes(nodeFileSystem, root)).takes).toEqual([
      {
        id: "take-1",
        fileName: "take-1.mp4",
        createdAt: "2026-11-23T10:00:00.000Z",
        durationSeconds: 12,
      },
    ]);
    const hash = createHash("sha256").update("normalized bytes").digest("hex");
    const db = ProjectDb.open(root);
    try {
      expect(db.sourceByHash(hash)).toMatchObject({ path: `assets/sources/${hash}.mp4` });
      expect(db.project().activeSourceId).toBeNull();
      expect(db.take("take-1")?.sourceId).toBe(db.sourceByHash(hash)?.id);
    } finally {
      db.close();
    }
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("recorded bytes");
  });

  it("reports whether a draft job is running for a take", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { api, root, registry } = await setup({
      transcribe: async () => {
        entered();
        await gate;
        throw new AiError("not-configured", "no engine");
      },
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("recorded bytes").toString("base64"),
    });
    await reached;

    const runningOf = async (): Promise<boolean> => {
      const list = await api.list({ root });
      const entries = (list.body as { takes: Array<Record<string, unknown>> }).takes;
      const entry = entries.find((candidate) => candidate["id"] === "take-1");
      return (entry?.["draft"] as { running?: boolean } | undefined)?.running === true;
    };

    expect(await runningOf()).toBe(true);
    release();
    await waitForJob(registry, (response.body as JobRecord).id);
    expect(await runningOf()).toBe(false);

    // A persisted running job from before a restart does not mark the take.
    const stale = await registry.create("capture");
    await registry.start(stale.id);
    expect(await runningOf()).toBe(false);
  });

  it("returns the draft revisions so a zero-cut draft keeps its message", async () => {
    const { api, root } = await setup();
    const db = ProjectDb.open(root);
    try {
      const added = db.addSource({
        contentHash: "c".repeat(64),
        path: `assets/sources/${"c".repeat(64)}.mp4`,
        mode: "copy",
        sizeBytes: 1,
        mtimeMs: 0,
        durationSeconds: 12,
        hasVideo: true,
        hasAudio: true,
      });
      db.recordTakeUpload({
        take: {
          id: "take-1",
          uploadPath: "takes/take-1.upload",
          scriptJson: '[{"beatId":"b0","text":"First beat."}]',
          language: "en",
          recordedSeconds: 12,
        },
        markers: [],
      });
      db.completeStep("take-1", { step: "normalized", normalizedPath: "takes/take-1.mp4" });
      db.completeStep("take-1", { step: "registered", sourceId: added.source.id });
      const transcript = db.addTranscriptVersion(added.source.id, {
        engine: "fake-asr",
        language: "en",
        words: [{ id: "w0", text: "First", start: 0.1, end: 0.5 }],
      });
      db.completeStep("take-1", {
        step: "transcribed",
        transcriptVersion: transcript.version,
      });
      expect(db.applyDraft({
        takeId: "take-1",
        sequenceId: added.sequenceId,
        expectedRevision: 0,
        transcriptVersion: transcript.version,
        steps: [],
      })).toMatchObject({ status: 200, firstRevision: 0, lastRevision: 0 });
    } finally {
      db.close();
    }

    const list = await api.list({ root });
    expect(list.status).toBe(200);
    const entries = (list.body as { takes: Array<Record<string, unknown>> }).takes;
    expect(entries.find((entry) => entry["id"] === "take-1")).toMatchObject({
      draft: {
        step: "drafted",
        firstRevision: 0,
        lastRevision: 0,
        running: false,
      },
    });
  });

  it("lists a take that failed before registration", async () => {
    const { api, root } = await setup();
    const db = ProjectDb.open(root);
    try {
      db.recordTakeUpload({
        take: {
          id: "take-early",
          uploadPath: "takes/take-early.11111111-2222-3333-4444-555555555555.upload",
          scriptJson: JSON.stringify([{ beatId: "b0", text: "Hello" }]),
          language: "auto",
          recordedSeconds: 2,
        },
        error: "The markers must be a list.",
      });
    } finally {
      db.close();
    }

    const list = await api.list({ root });

    expect(list.status).toBe(200);
    const entries = (list.body as { takes: Array<Record<string, unknown>> }).takes;
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "take-early",
          draft: {
            step: "uploaded",
            error: "The markers must be a list.",
            code: "markers",
            sourceId: null,
            firstRevision: null,
            lastRevision: null,
            running: false,
          },
        }),
      ]),
    );
  });

  it("returns each take's stored draft state with the list", async () => {
    const { api, root, registry } = await setup();
    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("recorded bytes").toString("base64"),
    });
    await waitForJob(registry, (response.body as JobRecord).id);

    const list = await api.list({ root });
    expect(list.status).toBe(200);
    const entries = (list.body as { takes: Array<Record<string, unknown>> }).takes;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "take-1",
      draft: {
        step: "registered",
        error: "No local speech engine is installed, so install one or edit the take manually.",
        code: "engine",
        sourceId: expect.any(String),
        running: false,
      },
    });
    const db = ProjectDb.open(root);
    try {
      expect(entries[0]?.draft).toMatchObject({ sourceId: db.take("take-1")?.sourceId });
    } finally {
      db.close();
    }
  });

  it("runs one draft job after an upload", async () => {
    const { api, root, registry } = await setup({
      transcribe: async () => ({
        engine: "fake-asr",
        language: "en",
        words: [
          { text: "first", start: 0.1, end: 0.3 },
          { text: "beat", start: 0.4, end: 0.6 },
        ],
      }),
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("recorded bytes").toString("base64"),
    });

    expect(response.status).toBe(202);
    const job = await waitForJob(registry, (response.body as JobRecord).id);
    expect(job.result).toMatchObject({ status: "drafted", firstRevision: 1, lastRevision: 1 });
    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({
        draftStep: "drafted",
        draftFirstRevision: 1,
        draftLastRevision: 1,
        draftError: null,
      });
    } finally {
      db.close();
    }
    expect(await uploadFiles(root, "take-1")).toEqual([]);
  });

  it("stores the take, its snapshot, language and markers in project.db", async () => {
    const { api, root, registry } = await setup();
    const markers = [
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 },
      { kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 4.5 },
    ];

    const response = await api.upload({
      root,
      ...uploadBody("take-1", {
        script: "First beat.\nSecond beat.",
        language: "th",
        markers,
      }),
      dataBase64: Buffer.from("recorded bytes").toString("base64"),
    });

    expect(response.status).toBe(202);
    await waitForJob(registry, (response.body as JobRecord).id);

    const db = ProjectDb.open(root);
    try {
      const take = db.take("take-1");
      expect(take).toMatchObject({
        uploadPath: expect.stringMatching(/^takes\/take-1\.[0-9a-f-]{36}\.upload$/),
        language: "th",
        recordedSeconds: 12,
        draftStep: "registered",
        draftError: "No local speech engine is installed, so install one or edit the take manually.",
        scriptRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(take?.scriptJson).toBe(
        scriptSnapshot("First beat.\nSecond beat.").snapshotJson,
      );
      expect(JSON.parse(take?.scriptJson ?? "")).toEqual([
        { beatId: "b0", text: "First beat." },
        { beatId: "b1", text: "Second beat." },
      ]);
      expect(db.markers("take-1")).toEqual(
        markers.map((marker, index) => ({ takeId: "take-1", seq: index, ...marker })),
      );
    } finally {
      db.close();
    }
    expect((await readTakes(nodeFileSystem, root)).takes).toHaveLength(1);
  });

  it("resolves a migrated project's language through the D4 policy", async () => {
    const { api, root, registry } = await setup({ env: { VERBAL_ASR_LANGUAGE: "th" } });
    const raw = new DatabaseSync(path.join(root, "project.db"));
    try {
      raw.exec("UPDATE project SET language = NULL");
    } finally {
      raw.close();
    }

    const response = await api.upload({
      root,
      ...uploadBody("take-1", { language: null }),
      dataBase64: Buffer.from("thai take").toString("base64"),
    });

    expect(response.status).toBe(202);
    await waitForJob(registry, (response.body as JobRecord).id);

    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")?.language).toBe("th");
    } finally {
      db.close();
    }
  });

  it("keeps an upload with an unknown beat and records the reason", async () => {
    const { api, root } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1", {
        markers: [{ kind: "start", beatId: "b9", attempt: 1, recordedSeconds: 0 }],
      }),
      dataBase64: Buffer.from("bad markers").toString("base64"),
    });

    expect(response.status).toBe(422);
    const reason = (response.body as { error?: string }).error;
    expect(reason).toMatch(/unknown beat/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("bad markers");

    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({
        uploadPath: expect.stringMatching(/^takes\/take-1\.[0-9a-f-]{36}\.upload$/),
        draftStep: "uploaded",
        draftError: reason,
        language: "en",
      });
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
    expect((await readTakes(nodeFileSystem, root)).takes).toEqual([]);
  });

  it("refuses a marker at Stop and keeps the upload for retry", async () => {
    const { api, root } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1", {
        markers: [
          { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
          { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 12 },
        ],
      }),
      dataBase64: Buffer.from("bad markers").toString("base64"),
    });

    expect(response.status).toBe(422);
    expect((response.body as { error?: string }).error).toMatch(/before the recording ends/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("bad markers");

    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({
        draftStep: "uploaded",
        draftError: expect.any(String),
      });
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does not interleave two uploads of the same take", async () => {
    const root = await freshProject();
    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const api = createTakeApi({
      registry,
      now: NOW,
      probe,
      transcribe: async () => {
        throw new AiError("not-configured", "no engine");
      },
      runNormalize: async () => undefined,
    });
    const markersA = [
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 },
    ];
    const markersB = [
      { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
      { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 4 },
    ];
    const bytesA = "first upload bytes";
    const bytesB = "second upload bytes";

    let release!: () => void;
    const held = withProjectLock(
      root,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const first = api.upload({
      root,
      ...uploadBody("take-1", { script: "One.\nTwo.", markers: markersA }),
      dataBase64: Buffer.from(bytesA).toString("base64"),
    });
    const second = api.upload({
      root,
      ...uploadBody("take-1", { script: "One.\nTwo.", markers: markersB }),
      dataBase64: Buffer.from(bytesB).toString("base64"),
    });
    release();
    await held;

    expect((await Promise.all([first, second])).map((item) => item.status)).toEqual([202, 202]);

    const db = ProjectDb.open(root);
    let stored;
    try {
      stored = db.markers("take-1");
    } finally {
      db.close();
    }
    const file = await readFile(uploadPathOf(root, "take-1"), "utf8");
    const holdsA = stored.length === 2 && stored[1]?.recordedSeconds === 3;
    expect(file).toBe(holdsA ? bytesA : bytesB);
    expect(stored.map((marker) => marker.recordedSeconds)).toEqual(holdsA ? [0, 3] : [0, 4]);
  });

  it("leaves the earlier take and upload when a re-upload cannot commit", async () => {
    const { api, root } = await setup({ runNormalize: async () => undefined });

    const first = await api.upload({
      root,
      ...uploadBody("take-1", { script: "One.\nTwo." }),
      dataBase64: Buffer.from("first bytes").toString("base64"),
    });
    expect(first.status).toBe(202);
    const before = ProjectDb.open(root);
    let beforeTake;
    let beforeMarkers;
    try {
      beforeTake = before.take("take-1");
      beforeMarkers = before.markers("take-1");
    } finally {
      before.close();
    }
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("first bytes");

    const raw = new DatabaseSync(path.join(root, "project.db"));
    try {
      raw.exec(
        "CREATE TRIGGER fail_marker BEFORE INSERT ON take_markers BEGIN SELECT RAISE(ABORT, 'injected marker failure'); END;",
      );
    } finally {
      raw.close();
    }

    const second = await api.upload({
      root,
      ...uploadBody("take-1", {
        script: "One.\nTwo.",
        markers: [
          { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
          { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 },
        ],
      }),
      dataBase64: Buffer.from("second bytes").toString("base64"),
    });
    expect(second.status).toBe(500);

    const after = ProjectDb.open(root);
    try {
      expect(after.take("take-1")).toEqual(beforeTake);
      expect(after.markers("take-1")).toEqual(beforeMarkers);
    } finally {
      after.close();
    }
    const files = await uploadFiles(root, "take-1");
    expect(files).toHaveLength(1);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("first bytes");
  });

  it("removes the new upload when the project database cannot open", async () => {
    const root = await freshProject();
    const api = createTakeApi({
      registry: {
        create: async (kind: JobKind) => jobRecord(`job-${kind}`, kind),
      } as unknown as JobRegistry,
      now: NOW,
      probe,
      runNormalize: async () => undefined,
      openDb: () => {
        throw new Error("database unavailable");
      },
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("orphan bytes").toString("base64"),
    });

    expect(response.status).toBe(500);
    expect(await uploadFiles(root, "take-1")).toEqual([]);
  });

  it("never deletes a replaced upload path outside takes", async () => {
    const { api, root } = await setup({ runNormalize: async () => undefined });
    await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("first bytes").toString("base64"),
    });

    const victim = path.join(path.dirname(root), "victim.txt");
    await writeFile(victim, "do not delete");
    const raw = new DatabaseSync(path.join(root, "project.db"));
    try {
      raw.exec("UPDATE takes SET upload_path = '../victim.txt' WHERE id = 'take-1'");
    } finally {
      raw.close();
    }

    const second = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("second bytes").toString("base64"),
    });

    expect(second.status).toBe(202);
    expect(await readFile(victim, "utf8")).toBe("do not delete");
    const db = ProjectDb.open(root);
    let stored: string | null = null;
    try {
      stored = db.take("take-1")?.uploadPath ?? null;
    } finally {
      db.close();
    }
    expect(stored).toMatch(/^takes\/take-1\.[0-9a-f-]{36}\.upload$/);
  });

  it("refuses a wrong attempt number and keeps the upload", async () => {
    const { api, root } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1", {
        script: "First beat.\nSecond beat.",
        markers: [
          { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
          { kind: "next", beatId: "b1", attempt: 2, recordedSeconds: 3 },
        ],
      }),
      dataBase64: Buffer.from("wrong attempt").toString("base64"),
    });

    expect(response.status).toBe(422);
    expect((response.body as { error?: string }).error).toMatch(/attempt 1/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("wrong attempt");
    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({ draftError: expect.stringMatching(/attempt 1/) });
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses a marker time that does not increase and keeps the upload", async () => {
    const { api, root } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1", {
        script: "First beat.\nSecond beat.",
        markers: [
          { kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
          { kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 },
          { kind: "retry", beatId: "b1", attempt: 2, recordedSeconds: 3 },
        ],
      }),
      dataBase64: Buffer.from("same time").toString("base64"),
    });

    expect(response.status).toBe(422);
    expect((response.body as { error?: string }).error).toMatch(/increase/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("same time");
    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({ draftError: expect.stringMatching(/increase/) });
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps the upload when normalization fails", async () => {
    const { api, root, registry } = await setup({ runNormalize: async () => undefined });

    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("kept bytes").toString("base64"),
    });

    expect(response.status).toBe(202);
    await waitForJob(registry, (response.body as JobRecord).id);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("kept bytes");
    await expect(readFile(path.join(root, "takes", "take-1.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await readTakes(nodeFileSystem, root)).takes).toEqual([]);
  });

  it("keeps the recording when the markers are malformed", async () => {
    const { api, root } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1", {
        markers: [{ kind: "start", beatId: "b0", attempt: "one", recordedSeconds: 0 }],
      }),
      dataBase64: Buffer.from("bad markers").toString("base64"),
    });

    expect(response.status).toBe(422);
    const reason = (response.body as { error?: string }).error;
    expect(reason).toMatch(/attempt/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("bad markers");

    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({ draftStep: "uploaded", draftError: reason });
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses a marker list that is not a list", async () => {
    const { api, root } = await setup();

    const response = await api.upload({
      root,
      ...uploadBody("take-1", { markers: "nope" }),
      dataBase64: Buffer.from("bad markers").toString("base64"),
    });

    expect(response.status).toBe(422);
    expect((response.body as { error?: string }).error).toMatch(/list/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("bad markers");
  });

  it("rejects a body that is not valid base64", async () => {
    const { api, root } = await setup();

    for (const dataBase64 of ["!!!!", "abc", "ab=c", "a b c"]) {
      const response = await api.upload({
        root,
        ...uploadBody("take-1"),
        dataBase64,
      });
      expect(response.status).toBe(400);
    }
    expect(await uploadFiles(root, "take-1")).toEqual([]);
    expect((await readTakes(nodeFileSystem, root)).takes).toEqual([]);
  });

  it("accepts padded base64 and rejects a script above its limits", async () => {
    const { api, root } = await setup({ runNormalize: async () => undefined });

    expect(
      (await api.upload({ root, ...uploadBody("take-ok"), dataBase64: "abc=" })).status,
    ).toBe(202);
    expect(
      (
        await api.upload({
          root,
          ...uploadBody("take-long", { script: "a".repeat(100_001) }),
          dataBase64: "eA==",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api.upload({
          root,
          ...uploadBody("take-many", { script: "a.\n".repeat(2_001) }),
          dataBase64: "eA==",
        })
      ).status,
    ).toBe(400);
  });

  it("accepts a script at the character and beat limits", async () => {
    const { api, root } = await setup({ runNormalize: async () => undefined });

    expect(
      (
        await api.upload({
          root,
          ...uploadBody("take-chars", { script: "a".repeat(100_000) }),
          dataBase64: "eA==",
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await api.upload({
          root,
          ...uploadBody("take-beats", { script: "a.\n".repeat(2_000) }),
          dataBase64: "eA==",
        })
      ).status,
    ).toBe(202);
  });

  it("stores a take for a marker list above its limit", async () => {
    const { api, root } = await setup();
    const markers = Array.from({ length: 10_001 }, (_, index) => ({
      kind: index === 0 ? "start" : "retry",
      beatId: "b0",
      attempt: index + 1,
      recordedSeconds: index * 0.3,
    }));

    const response = await api.upload({
      root,
      ...uploadBody("take-1", { recordedSeconds: 3600, durationSeconds: 3600, markers }),
      dataBase64: Buffer.from("many markers").toString("base64"),
    });

    expect(response.status).toBe(422);
    expect((response.body as { error?: string }).error).toMatch(/10,000|10000/);
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("many markers");
    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({ draftError: expect.any(String) });
      expect(db.markers("take-1")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("accepts a marker list at its limit", async () => {
    const { api, root } = await setup({ runNormalize: async () => undefined });
    const markers = Array.from({ length: 10_000 }, (_, index) => ({
      kind: index === 0 ? "start" : "retry",
      beatId: "b0",
      attempt: index + 1,
      recordedSeconds: index * 0.3,
    }));

    const response = await api.upload({
      root,
      ...uploadBody("take-1", { recordedSeconds: 3600, durationSeconds: 3600, markers }),
      dataBase64: Buffer.from("many markers").toString("base64"),
    });

    expect(response.status).toBe(202);
    const db = ProjectDb.open(root);
    try {
      expect(db.markers("take-1")).toHaveLength(10_000);
    } finally {
      db.close();
    }
  });

  it("rejects a bad id, an empty body, and a bad duration", async () => {
    const { api, root } = await setup();

    expect(
      (await api.upload({ root, ...uploadBody("bad/id"), dataBase64: "eA==" })).status,
    ).toBe(400);
    expect(
      (await api.upload({ root, ...uploadBody("take-2"), dataBase64: "" })).status,
    ).toBe(400);
    expect(
      (
        await api.upload({
          root,
          ...uploadBody("take-3", { durationSeconds: 0, recordedSeconds: 0 }),
          dataBase64: "eA==",
        })
      ).status,
    ).toBe(400);
  });

  it("answers 413 for an upload above the byte limit without writing it", async () => {
    const registry = {
      create: async () => {
        throw new Error("no job expected");
      },
    } as unknown as JobRegistry;
    const { root } = await setup();
    const api = createTakeApi({
      registry,
      maxUploadBytes: 16,
      runNormalize: async () => undefined,
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-big", { durationSeconds: 1, recordedSeconds: 1 }),
      dataBase64: "A".repeat(64),
    });

    expect(response.status).toBe(413);
    expect(await uploadFiles(root, "take-big")).toEqual([]);
  });

  it("writes the decoded recording to a temporary file before the rename", async () => {
    const { root } = await setup();
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 7, 0x5a);
    let seen: Buffer | undefined;
    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const api = createTakeApi({
      registry,
      runNormalize: async (input) => {
        seen = await readFile(input.inputPath);
      },
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-stream", { durationSeconds: 3, recordedSeconds: 3 }),
      dataBase64: bytes.toString("base64"),
    });

    expect(response.status).toBe(202);
    await waitForJob(registry, (response.body as JobRecord).id);
    expect(seen?.equals(bytes)).toBe(true);
    const leftovers = (await readdir(path.join(root, "takes"))).filter((name) =>
      name.endsWith(".part"),
    );
    expect(leftovers).toEqual([]);
  });

  it("normalizes only short slugs", () => {
    expect(normalizeTakeId("take-2026-1")).toBe("take-2026-1");
    expect(() => normalizeTakeId("../escape")).toThrow(/slug/);
    expect(() => normalizeTakeId("UPPER")).toThrow(/slug/);
  });

  it("keeps the old manifest when the source registration fails", async () => {
    const root = await freshProject();
    await mkdir(path.join(root, "takes"), { recursive: true });
    await writeFile(path.join(root, "takes", "take-1.mp4"), "old take bytes");
    await addTake(nodeFileSystem, root, {
      id: "take-1",
      fileName: "take-1.mp4",
      createdAt: "2026-11-23T10:00:00.000Z",
      durationSeconds: 12,
    });

    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const api = createTakeApi({
      registry,
      now: NOW,
      probe,
      transcribe: async () => {
        throw new AiError("not-configured", "no engine");
      },
      register: async () => {
        throw new Error("save failed");
      },
      runNormalize: async (input) => {
        await writeFile(input.outputPath, "new take bytes");
        return input.onOutput?.(input.outputPath);
      },
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-1"),
      dataBase64: Buffer.from("recorded bytes").toString("base64"),
    });
    expect(response.status).toBe(202);
    await waitForJob(registry, (response.body as JobRecord).id);

    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({
        draftStep: "normalized",
        draftError: "Source registration failed, so retry the take.",
      });
    } finally {
      db.close();
    }
    expect((await readTakes(nodeFileSystem, root)).takes).toEqual([
      {
        id: "take-1",
        fileName: "take-1.mp4",
        createdAt: "2026-11-23T10:00:00.000Z",
        durationSeconds: 12,
      },
    ]);
    await expect(readFile(path.join(root, "takes", "take-1.job-1.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("a re-upload lands the new bytes at the canonical path and leaves no temporary", async () => {
    const root = await freshProject();

    const uploader = await createUploader(root);
    await uploader.upload("take-1", 12);
    expect(await readFile(path.join(root, "takes", "take-1.mp4"), "utf8")).toBe("take bytes 1");

    await uploader.upload("take-1", 20);

    expect(takeMediaPath(root, "take-1")).toBe(path.join(root, "takes", "take-1.mp4"));
    expect(await readFile(path.join(root, "takes", "take-1.mp4"), "utf8")).toBe("take bytes 2");
    await expect(readFile(path.join(root, "takes", "take-1.job-1.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(path.join(root, "takes", "take-1.job-2.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const takes = (await readTakes(nodeFileSystem, root)).takes;
    expect(takes).toHaveLength(1);
    expect(takes[0]?.fileName).toBe("take-1.mp4");
    expect(takes[0]?.durationSeconds).toBe(12);
    expect((await readdir(path.join(root, "assets", "sources"))).sort()).toHaveLength(2);
  });

  it("keeps the old manifest until the source registration commits", async () => {
    const root = await freshProject();
    await mkdir(path.join(root, "takes"), { recursive: true });
    await writeFile(path.join(root, "takes", "take-1.mp4"), "old bytes");
    await addTake(nodeFileSystem, root, {
      id: "take-1",
      fileName: "take-1.mp4",
      createdAt: "2026-11-23T10:00:00.000Z",
      durationSeconds: 20,
    });

    let releaseRegistration!: () => void;
    let registrationStarted = false;
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    const gatedRegister: RegisterFn = async (projectRoot, mediaPath, options) => {
      registrationStarted = true;
      await registrationGate;
      return registerProjectMedia(projectRoot, mediaPath, options);
    };

    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const api = createTakeApi({
      registry,
      now: NOW,
      probe,
      transcribe: async () => {
        throw new AiError("not-configured", "no engine");
      },
      register: gatedRegister,
      runNormalize: async (input) => {
        await writeFile(input.outputPath, "new bytes");
        return input.onOutput?.(input.outputPath);
      },
    });

    const response = await api.upload({
      root,
      ...uploadBody("take-1", { durationSeconds: 20, recordedSeconds: 20 }),
      dataBase64: Buffer.from("x").toString("base64"),
    });
    expect(response.status).toBe(202);

    await vi.waitFor(() => expect(registrationStarted).toBe(true));
    expect(await readFile(path.join(root, "takes", "take-1.mp4"), "utf8")).toBe("new bytes");
    expect((await readTakes(nodeFileSystem, root)).takes).toHaveLength(1);

    releaseRegistration();
    await waitForJob(registry, (response.body as JobRecord).id);
    expect((await readTakes(nodeFileSystem, root)).takes[0]?.durationSeconds).toBe(12);
    await expect(readFile(path.join(root, "takes", "take-1.job-1.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("a failing final rename keeps the old bytes, removes the temporary, and fails the job", async () => {
    const root = await freshProject();
    await mkdir(path.join(root, "takes"), { recursive: true });
    await writeFile(path.join(root, "takes", "take-1.mp4"), "old bytes");
    await addTake(nodeFileSystem, root, {
      id: "take-1",
      fileName: "take-1.mp4",
      createdAt: "2026-11-23T10:00:00.000Z",
      durationSeconds: 12,
    });

    const failingRenameFs: FileSystem = {
      ...nodeFileSystem,
      async rename(from: string, to: string) {
        if (to.endsWith("take-1.mp4")) {
          throw new Error("rename failed");
        }
        return nodeFileSystem.rename(from, to);
      },
    };

    const uploader = await createUploader(root, { fs: failingRenameFs });
    await uploader.upload("take-1", 20);

    const db = ProjectDb.open(root);
    try {
      expect(db.take("take-1")).toMatchObject({
        draftStep: "uploaded",
        draftError: "Normalization failed, so retry the take.",
      });
    } finally {
      db.close();
    }
    expect(await readFile(path.join(root, "takes", "take-1.mp4"), "utf8")).toBe("old bytes");
    expect(await readFile(uploadPathOf(root, "take-1"), "utf8")).toBe("x");
    await expect(readFile(path.join(root, "takes", "take-1.job-1.mp4"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("a consumer resolving takeMediaPath after a re-upload finds the new file", async () => {
    const root = await freshProject();

    const uploader = await createUploader(root);
    await uploader.upload("take-1", 12);
    await uploader.upload("take-1", 20);

    const mediaPath = takeMediaPath(root, "take-1");
    expect(mediaPath).toBe(path.join(root, "takes", "take-1.mp4"));
    await expect(stat(mediaPath)).resolves.toMatchObject({ size: expect.any(Number) });
    expect(await readFile(mediaPath, "utf8")).toBe("take bytes 2");
  });
});
