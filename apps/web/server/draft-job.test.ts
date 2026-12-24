import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AiError } from "@verbal/ai";
import {
  JobRegistry,
  createMemoryJobStore,
  nodeFileSystem,
  type JobRecord,
  type JobRegistry as Registry,
} from "@verbal/core";
import { ProjectDb, type NewTakeMarker, type ProjectLanguage } from "@verbal/core/project-db";
import { afterEach, describe, expect, it } from "vitest";
import {
  DETECTION_FAILED_MESSAGE,
  MARKERS_INVALID_MESSAGE,
  NO_LOCAL_ENGINE_MESSAGE,
  NORMALIZE_FAILED_MESSAGE,
  createDraftJobDeps,
  runDraftJob,
  retryDraft,
  type DraftJobDeps,
  type DraftJobResult,
} from "./draft-job";
import type { NormalizeJobInput, NormalizeJobOutcome } from "./normalize-job";
import { withProjectLock } from "./project-lock";
import { takeUploadRelativePath } from "./take-store";
import { makeTestProject } from "./test-project";

const roots: string[] = [];
const NOW = () => new Date("2026-11-30T09:00:00.000Z");
const SOURCE_BYTES = "normalized take media";

const SCRIPT = JSON.stringify([
  { beatId: "b0", text: "One two." },
  { beatId: "b1", text: "Three four." },
]);
const ONE_BEAT_SCRIPT = JSON.stringify([{ beatId: "b0", text: "One two." }]);

/** Beat zero holds a 0.9 s pause that the draft trims. */
const WORDS = [
  { text: "one", start: 0.1, end: 0.3 },
  { text: "two", start: 1.2, end: 1.4 },
  { text: "three", start: 3.1, end: 3.3 },
  { text: "four", start: 3.4, end: 3.6 },
];

const MARKERS: NewTakeMarker[] = [
  { seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 },
  { seq: 1, kind: "next", beatId: "b1", attempt: 1, recordedSeconds: 3 },
];

const UPLOADED_ITEMS = [
  { kind: "clip", start: 0, end: 0.45 },
  { kind: "removed", start: 0.45, end: 1.05 },
  { kind: "clip", start: 1.05, end: 1.55 },
  { kind: "removed", start: 1.55, end: 3 },
  { kind: "clip", start: 3, end: 3.75 },
  { kind: "removed", start: 3.75, end: 4 },
];

const ATTEMPT_ITEMS = [
  { kind: "clip", start: 0, end: 1.55 },
  { kind: "removed", start: 1.55, end: 3 },
  { kind: "clip", start: 3, end: 3.75 },
  { kind: "removed", start: 3.75, end: 4 },
];

const INITIAL_ITEMS = [{ kind: "clip", start: 0, end: 4 }];

/**
 * The test projects go on the RAM disk where there is one. A test here spends
 * most of its time in the disk syncs of its SQLite commits (24 in the marker
 * test), so a slow runner disk took one test past its 5 s limit. No test here
 * checks what stays on a disk after a power loss.
 */
const TEMP = existsSync("/dev/shm") ? "/dev/shm" : (process.env.TMPDIR ?? os.tmpdir());

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

type Project = {
  root: string;
  registry: Registry;
  deps: DraftJobDeps;
};

async function makeProject(
  options: {
    probeSeconds?: number;
    transcribe?: DraftJobDeps["transcribe"];
    onStepCommitted?: DraftJobDeps["onStepCommitted"];
    normalize?: (input: NormalizeJobInput) => Promise<NormalizeJobOutcome | void>;
    fs?: DraftJobDeps["fs"];
  } = {},
): Promise<Project> {
  const parent = await mkdtemp(path.join(TEMP, "verbal-draft-job-"));
  roots.push(parent);
  const root = makeTestProject({ parent, name: "Draft" }).root;
  const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
  const deps: DraftJobDeps = {
    registry,
    runNormalize: async (input) => {
      if (options.normalize !== undefined) {
        return options.normalize(input);
      }
      await writeFile(input.outputPath, SOURCE_BYTES);
      return input.onOutput?.(input.outputPath);
    },
    transcribe:
      options.transcribe ??
      (async ({ language }) => ({
        engine: "fake-asr",
        language: language === "auto" ? "en" : language,
        words: WORDS,
      })),
    probe: async () => ({
      durationSeconds: options.probeSeconds ?? 4,
      hasVideo: true,
      hasAudio: true,
    }),
    now: NOW,
    onStepCommitted: options.onStepCommitted,
    fs: options.fs,
  };
  return { root, registry, deps };
}

async function addTake(
  project: Project,
  options: {
    takeId: string;
    uploadBytes?: string;
    scriptJson?: string;
    markers?: readonly NewTakeMarker[];
    language?: ProjectLanguage;
    recordedSeconds?: number;
  },
): Promise<{ uploadPath: string; recordedSeconds: number }> {
  const uploadId = randomUUID();
  const uploadPath = takeUploadRelativePath(options.takeId, uploadId);
  const db = ProjectDb.open(project.root);
  try {
    db.recordTakeUpload({
      take: {
        id: options.takeId,
        uploadPath,
        scriptJson: options.scriptJson ?? SCRIPT,
        language: options.language ?? "en",
        recordedSeconds: options.recordedSeconds ?? 4,
      },
      markers: options.markers ?? MARKERS,
    });
  } finally {
    db.close();
  }
  await mkdir(path.join(project.root, "takes"), { recursive: true });
  await writeFile(path.join(project.root, uploadPath), options.uploadBytes ?? "upload bytes");
  return { uploadPath, recordedSeconds: options.recordedSeconds ?? 4 };
}

async function startDraft(
  project: Project,
  takeId: string,
  uploadPath: string,
  recordedSeconds: number,
): Promise<DraftJobResult> {
  const job = await project.registry.create("capture");
  return runDraftJob(project.deps, {
    jobId: job.id,
    root: project.root,
    takeId,
    uploadPath,
    recordedSeconds,
  });
}

async function waitForJob(registry: Registry, id: string): Promise<JobRecord> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const job = registry.get(id);
    if (job !== undefined && job.status !== "queued" && job.status !== "running") {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${id} did not finish`);
}

function takeRow(project: Project, takeId: string) {
  const db = ProjectDb.open(project.root);
  try {
    return db.take(takeId);
  } finally {
    db.close();
  }
}

function itemsAt(project: Project, sourceId: string, revision: number) {
  const db = ProjectDb.open(project.root);
  try {
    const sequenceId = db.sequenceIdForSource(sourceId);
    if (sequenceId === null) throw new Error("no sequence");
    return db.stateAt(sequenceId, revision)?.items.map((item) =>
      item.kind === "gap"
        ? { kind: item.kind, start: item.seconds, end: item.seconds }
        : { kind: item.kind, start: item.inSeconds, end: item.outSeconds },
    );
  } finally {
    db.close();
  }
}

function projectActiveSource(project: Project): string | null {
  const db = ProjectDb.open(project.root);
  try {
    return db.project().activeSourceId;
  } finally {
    db.close();
  }
}

/** Makes one source active again by reusing its content hash. */
function activateSource(project: Project, sourceId: string): void {
  const db = ProjectDb.open(project.root);
  try {
    const source = db.source(sourceId);
    if (source === null) throw new Error("the source is missing");
    db.addSource(source);
  } finally {
    db.close();
  }
}

function addExternalSource(project: Project, hashChar: string): string {
  const db = ProjectDb.open(project.root);
  try {
    const hash = hashChar.repeat(64);
    return db.addSource({
      contentHash: hash,
      path: `assets/sources/${hash}.mp4`,
      mode: "copy",
      sizeBytes: 10,
      mtimeMs: 1,
      durationSeconds: 4,
      hasVideo: true,
      hasAudio: true,
    }).source.id;
  } finally {
    db.close();
  }
}

describe("runDraftJob", () => {
  it("drafts two revisions and undoes the pause cut first", async () => {
    const project = await makeProject();
    const { uploadPath, recordedSeconds } = await addTake(project, { takeId: "take-1" });

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toMatchObject({
      status: "drafted",
      firstRevision: 1,
      lastRevision: 2,
    });
    if (result.status !== "drafted") throw new Error("the draft must succeed");

    const take = takeRow(project, "take-1");
    expect(take).toMatchObject({
      draftStep: "drafted",
      draftFirstRevision: 1,
      draftLastRevision: 2,
      draftError: null,
      draftTranscriptVersion: 1,
    });
    expect(existsSync(path.join(project.root, uploadPath))).toBe(false);
    expect(itemsAt(project, result.sourceId, 2)).toEqual(UPLOADED_ITEMS);

    activateSource(project, result.sourceId);
    const db = ProjectDb.open(project.root);
    try {
      const sequenceId = db.sequenceIdForSource(result.sourceId)!;
      const undoPause = db.applyOperation(
        { opId: "undo-1", sequenceId, expectedRevision: 2, op: { kind: "undo" } },
        null,
      );
      expect(undoPause.status).toBe(200);
      if (undoPause.status !== 200) throw new Error("the undo must succeed");
      expect(
        undoPause.view.items.map((item) =>
          item.kind === "gap"
            ? { kind: item.kind, start: item.seconds, end: item.seconds }
            : { kind: item.kind, start: item.inSeconds, end: item.outSeconds },
        ),
      ).toEqual(ATTEMPT_ITEMS);

      const undoAttempts = db.applyOperation(
        { opId: "undo-2", sequenceId, expectedRevision: 3, op: { kind: "undo" } },
        null,
      );
      expect(undoAttempts.status).toBe(200);
      if (undoAttempts.status !== 200) throw new Error("the undo must succeed");
      expect(
        undoAttempts.view.items.map((item) =>
          item.kind === "gap"
            ? { kind: item.kind, start: item.seconds, end: item.seconds }
            : { kind: item.kind, start: item.inSeconds, end: item.outSeconds },
        ),
      ).toEqual(INITIAL_ITEMS);
    } finally {
      db.close();
    }
  });

  it("drafts a Thai take with the Thai alignment language", async () => {
    const thaiScript = JSON.stringify([{ beatId: "b0", text: "สวัสดีครับ" }]);
    const project = await makeProject({
      transcribe: async () => ({
        engine: "fake-asr",
        language: "th",
        words: [
          { text: "สวัสดี", start: 0.1, end: 0.4 },
          { text: "ครับ", start: 0.5, end: 0.8 },
        ],
      }),
    });
    const take = await addTake(project, {
      takeId: "take-1",
      scriptJson: thaiScript,
      language: "th",
      markers: [{ seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
    });

    const result = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);

    expect(result).toMatchObject({ status: "drafted" });
    expect(takeRow(project, "take-1")).toMatchObject({ draftStep: "drafted", draftError: null });
  });

  it("applies no operation when the kept extent covers the source", async () => {
    const project = await makeProject();
    const { uploadPath, recordedSeconds } = await addTake(project, {
      takeId: "take-1",
      scriptJson: ONE_BEAT_SCRIPT,
      markers: [{ seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
    });
    project.deps.transcribe = async () => ({
      engine: "fake-asr",
      language: "en",
      words: [
        { text: "one", start: 0, end: 2 },
        { text: "two", start: 2, end: 4 },
      ],
    });

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toMatchObject({
      status: "drafted",
      firstRevision: 0,
      lastRevision: 0,
      message: "The take needs no cuts.",
    });
    const replay = await startDraft(project, "take-1", uploadPath, recordedSeconds);
    expect(replay).toMatchObject({
      status: "drafted",
      firstRevision: 0,
      lastRevision: 0,
      message: "The take needs no cuts.",
    });
    expect(takeRow(project, "take-1")).toMatchObject({ draftStep: "drafted", draftFirstRevision: 0 });
    const db = ProjectDb.open(project.root);
    try {
      const sequenceId = db.sequenceIdForSource(takeRow(project, "take-1")!.sourceId!)!;
      expect(db.stateAt(sequenceId, 0)?.items).toHaveLength(1);
      expect(db.stateAt(sequenceId, 1)).toBeNull();
    } finally {
      db.close();
    }
    expect(existsSync(path.join(project.root, uploadPath))).toBe(false);
  });

  it("skips a reused source that belongs to another take", async () => {
    const project = await makeProject();
    const first = await addTake(project, { takeId: "take-1" });
    const firstResult = await startDraft(project, "take-1", first.uploadPath, first.recordedSeconds);
    if (firstResult.status !== "drafted") throw new Error("the first draft must succeed");

    const second = await addTake(project, { takeId: "take-2", uploadBytes: "second upload" });
    const revisionBefore = (() => {
      const db = ProjectDb.open(project.root);
      try {
        const sequenceId = db.sequenceIdForSource(firstResult.sourceId)!;
        return db.stateAt(sequenceId, 2)?.items;
      } finally {
        db.close();
      }
    })();

    const result = await startDraft(project, "take-2", second.uploadPath, second.recordedSeconds);

    expect(result).toMatchObject({ status: "skipped", sourceId: firstResult.sourceId });
    expect(takeRow(project, "take-2")).toMatchObject({
      draftStep: "skipped",
      sourceId: firstResult.sourceId,
    });
    expect(existsSync(path.join(project.root, second.uploadPath))).toBe(false);
    const db = ProjectDb.open(project.root);
    try {
      const sequenceId = db.sequenceIdForSource(firstResult.sourceId)!;
      expect(db.stateAt(sequenceId, 2)?.items).toEqual(revisionBefore);
    } finally {
      db.close();
    }
  });

  it("reports a missing local engine and keeps the source editable", async () => {
    const project = await makeProject({
      transcribe: async () => {
        throw new AiError("not-configured", "no engine");
      },
    });
    const { uploadPath, recordedSeconds } = await addTake(project, { takeId: "take-1" });

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toEqual({
      status: "failed",
      step: "registered",
      message: NO_LOCAL_ENGINE_MESSAGE,
      reason: "engine",
      retryable: true,
    });
    const take = takeRow(project, "take-1");
    expect(take).toMatchObject({
      draftStep: "registered",
      draftError: NO_LOCAL_ENGINE_MESSAGE,
    });
    expect(take?.sourceId).not.toBeNull();
    expect(existsSync(path.join(project.root, uploadPath))).toBe(true);
  });

  it("stops before alignment when auto detection is not Thai or English", async () => {
    const project = await makeProject({
      transcribe: async () => ({ engine: "fake-asr", language: "fr", words: WORDS }),
    });
    const { uploadPath, recordedSeconds } = await addTake(project, {
      takeId: "take-1",
      language: "auto",
    });

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toEqual({
      status: "failed",
      step: "transcribed",
      message: DETECTION_FAILED_MESSAGE,
      reason: "detection",
      retryable: false,
    });
    const take = takeRow(project, "take-1");
    expect(take).toMatchObject({
      draftStep: "transcribed",
      draftError: DETECTION_FAILED_MESSAGE,
      draftTranscriptVersion: 1,
    });
    expect(existsSync(path.join(project.root, uploadPath))).toBe(true);
  });

  it("applies nothing for a repeated job on a drafted take", async () => {
    const project = await makeProject();
    const { uploadPath, recordedSeconds } = await addTake(project, { takeId: "take-1" });
    const first = await startDraft(project, "take-1", uploadPath, recordedSeconds);
    if (first.status !== "drafted") throw new Error("the draft must succeed");

    const second = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(second).toEqual({
      status: "drafted",
      sourceId: first.sourceId,
      firstRevision: 1,
      lastRevision: 2,
    });
    const db = ProjectDb.open(project.root);
    try {
      const sequenceId = db.sequenceIdForSource(first.sourceId)!;
      expect(db.stateAt(sequenceId, 3)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("refuses to overwrite manual edits and says why", async () => {
    const project = await makeProject();
    const { uploadPath, recordedSeconds } = await addTake(project, { takeId: "take-1" });
    project.deps.transcribe = async () => {
      // The creator cuts the source while the job transcribes.
      const take = takeRow(project, "take-1")!;
      activateSource(project, take.sourceId!);
      const db = ProjectDb.open(project.root);
      try {
        const sequenceId = db.sequenceIdForSource(take.sourceId!)!;
        db.applyOperation(
          {
            opId: "manual",
            sequenceId,
            expectedRevision: 0,
            op: { kind: "cut", targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 }] },
          },
          "manual",
        );
      } finally {
        db.close();
      }
      return { engine: "fake-asr", language: "en", words: WORDS };
    };

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toMatchObject({
      status: "failed",
      step: "transcribed",
      message: "The source has edits, so the draft was not applied.",
      reason: "apply",
      retryable: true,
    });
    expect(takeRow(project, "take-1")).toMatchObject({
      draftStep: "transcribed",
      draftError: "The source has edits, so the draft was not applied.",
    });
  });

  it("ends quietly when a later upload replaced this one", async () => {
    const project = await makeProject();
    const { recordedSeconds } = await addTake(project, { takeId: "take-1" });

    const result = await startDraft(
      project,
      "take-1",
      takeUploadRelativePath("take-1", "99999999-8888-7777-6666-555555555555"),
      recordedSeconds,
    );

    expect(result).toEqual({ status: "superseded" });
    expect(takeRow(project, "take-1")?.draftStep).toBe("uploaded");
  });

  it("fails on stored markers that no longer validate", async () => {
    const project = await makeProject();
    const { uploadPath, recordedSeconds } = await addTake(project, { takeId: "take-1" });
    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw.exec("UPDATE take_markers SET attempt = 3 WHERE seq = 1");
    } finally {
      raw.close();
    }

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toEqual({
      status: "failed",
      step: "uploaded",
      message: MARKERS_INVALID_MESSAGE,
      reason: "markers",
      retryable: false,
    });
    expect(existsSync(path.join(project.root, uploadPath))).toBe(true);
  });

  it("holds the project lock through the canonical rename", async () => {
    const project = await makeProject();
    const take = await addTake(project, { takeId: "take-1" });

    let releaseRename!: () => void;
    let renameStarted!: () => void;
    const atRename = new Promise<void>((resolve) => {
      renameStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let gated = false;
    project.deps.fs = {
      ...nodeFileSystem,
      async rename(from, to) {
        if (!gated && to.endsWith("take-1.mp4")) {
          gated = true;
          renameStarted();
          await gate;
        }
        return nodeFileSystem.rename(from, to);
      },
    };

    const job = await project.registry.create("capture");
    const run = runDraftJob(project.deps, {
      jobId: job.id,
      root: project.root,
      takeId: "take-1",
      uploadPath: take.uploadPath,
      recordedSeconds: take.recordedSeconds,
    });
    await atRename;

    let entered = false;
    const waiter = withProjectLock(project.root, async () => {
      entered = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(entered).toBe(false);

    releaseRename();
    await waiter;
    expect(entered).toBe(true);
    await run;
  });

  it("keeps the newer media when the take is replaced during normalization", async () => {
    const project = await makeProject({
      normalize: async (input) => {
        const bytes = await readFile(input.inputPath);
        await writeFile(input.outputPath, bytes);
        return input.onOutput?.(input.outputPath);
      },
    });
    const first = await addTake(project, { takeId: "take-1", uploadBytes: "first media" });

    let releaseRename!: () => void;
    let renameStarted!: () => void;
    const atRename = new Promise<void>((resolve) => {
      renameStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let gated = false;
    project.deps.fs = {
      ...nodeFileSystem,
      async rename(from, to) {
        if (!gated && to.endsWith("take-1.mp4")) {
          gated = true;
          renameStarted();
          await gate;
        }
        return nodeFileSystem.rename(from, to);
      },
    };

    const firstJob = await project.registry.create("capture");
    const firstRun = runDraftJob(project.deps, {
      jobId: firstJob.id,
      root: project.root,
      takeId: "take-1",
      uploadPath: first.uploadPath,
      recordedSeconds: first.recordedSeconds,
    });
    await atRename;

    const second = await addTake(project, { takeId: "take-1", uploadBytes: "second media" });
    releaseRename();
    expect(await firstRun).toEqual({ status: "superseded" });

    const secondResult = await startDraft(project, "take-1", second.uploadPath, second.recordedSeconds);
    expect(secondResult).toMatchObject({ status: "drafted" });
    expect(await readFile(path.join(project.root, "takes", "take-1.mp4"), "utf8")).toBe(
      "second media",
    );
  });

  it("keeps the active source as the creator chose it", async () => {
    const project = await makeProject();
    const chosen = addExternalSource(project, "a");
    const { uploadPath, recordedSeconds } = await addTake(project, { takeId: "take-1" });
    let sourceDuringNormalize: string | null = null;
    let activeAfterRegister: string | null = null;
    project.deps.runNormalize = async (input) => {
      sourceDuringNormalize = addExternalSource(project, "b");
      await writeFile(input.outputPath, SOURCE_BYTES);
      return input.onOutput?.(input.outputPath);
    };
    project.deps.transcribe = async () => {
      activeAfterRegister = projectActiveSource(project);
      addExternalSource(project, "c");
      return { engine: "fake-asr", language: "en", words: WORDS };
    };

    const result = await startDraft(project, "take-1", uploadPath, recordedSeconds);

    expect(result).toMatchObject({ status: "drafted" });
    if (result.status !== "drafted") throw new Error("the draft must succeed");
    // Registration must not activate the take's source: the source the creator
    // picked during normalization is still active when transcription starts.
    expect(sourceDuringNormalize).not.toBeNull();
    expect(activeAfterRegister).toBe(sourceDuringNormalize);
    expect(result.sourceId).not.toBe(sourceDuringNormalize);
    expect(projectActiveSource(project)).not.toBe(chosen);
    expect(projectActiveSource(project)).not.toBe(result.sourceId);
    expect(itemsAt(project, result.sourceId, 2)).toEqual(UPLOADED_ITEMS);
  });
});

describe("draft lifecycle", () => {
  it("publishes the media before the step and recovers over earlier media", async () => {
    const project = await makeProject({
      normalize: async (input) => {
        const bytes = await readFile(input.inputPath);
        await writeFile(input.outputPath, bytes);
        return input.onOutput?.(input.outputPath);
      },
    });
    const take = await addTake(project, { takeId: "take-1", uploadBytes: "new media" });
    const canonical = path.join(project.root, "takes", "take-1.mp4");
    await writeFile(canonical, "earlier media");

    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw.exec(
        "CREATE TRIGGER fail_normalized BEFORE UPDATE OF draft_step ON takes WHEN NEW.draft_step = 'normalized' BEGIN SELECT RAISE(ABORT, 'injected normalize commit'); END;",
      );
    } finally {
      raw.close();
    }

    const crashed = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);
    expect(crashed).toMatchObject({ status: "failed", reason: "normalize" });
    expect(await readFile(canonical, "utf8")).toBe("new media");
    expect(takeRow(project, "take-1")).toMatchObject({ draftStep: "uploaded" });

    const cleanup = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      cleanup.exec("DROP TRIGGER fail_normalized");
    } finally {
      cleanup.close();
    }

    const job = await retryDraft(project.deps, project.root, "take-1");
    await waitForJob(project.registry, job.id);
    expect(project.registry.get(job.id)?.result).toMatchObject({ status: "drafted" });
    const db = ProjectDb.open(project.root);
    try {
      const row = db.take("take-1")!;
      const source = db.source(row.sourceId!)!;
      expect(await readFile(path.join(project.root, source.path), "utf8")).toBe("new media");
    } finally {
      db.close();
    }
  });

  it("returns the running job for a second retry of the same upload", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    const project = await makeProject({
      transcribe: async () => {
        calls += 1;
        entered();
        await gate;
        throw new AiError("not-configured", "no engine");
      },
    });
    await addTake(project, { takeId: "take-1" });

    const first = await retryDraft(project.deps, project.root, "take-1");
    await reached;
    const second = await retryDraft(project.deps, project.root, "take-1");
    expect(second.id).toBe(first.id);

    release();
    await waitForJob(project.registry, first.id);
    expect(calls).toBe(1);
  });

  it("does not store a late failure from a superseded upload", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const project = await makeProject({
      transcribe: async () => {
        entered();
        await gate;
        throw new AiError("not-configured", "no engine");
      },
    });
    const first = await addTake(project, { takeId: "take-1", uploadBytes: "first media" });

    const job = await project.registry.create("capture");
    const run = runDraftJob(project.deps, {
      jobId: job.id,
      root: project.root,
      takeId: "take-1",
      uploadPath: first.uploadPath,
      recordedSeconds: first.recordedSeconds,
    });
    await reached;
    const second = await addTake(project, { takeId: "take-1", uploadBytes: "second media" });
    release();

    expect(await run).toEqual({ status: "superseded" });
    expect(takeRow(project, "take-1")).toMatchObject({
      uploadPath: second.uploadPath,
      draftError: null,
      draftStep: "uploaded",
    });
  });

  it("uses the take's auto language first and the project language after a detection failure", async () => {
    const calls: string[] = [];
    const project = await makeProject({
      transcribe: async ({ language }) => {
        calls.push(language);
        return { engine: "fake-asr", language: "fr", words: WORDS };
      },
    });
    const setProject = ProjectDb.open(project.root);
    setProject.setProjectLanguage("en");
    setProject.close();
    const take = await addTake(project, { takeId: "take-1", language: "auto" });

    const first = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);
    expect(first).toMatchObject({ status: "failed", reason: "detection" });
    expect(calls).toEqual(["auto"]);

    project.deps.transcribe = async ({ language }) => {
      calls.push(language);
      return { engine: "fake-asr", language: "en", words: WORDS };
    };
    const job = await retryDraft(project.deps, project.root, "take-1");
    await waitForJob(project.registry, job.id);
    expect(calls).toEqual(["auto", "en"]);
    expect(project.registry.get(job.id)?.result).toMatchObject({ status: "drafted" });
  });

  it("keeps the corrected language when a retry transcription fails", async () => {
    const calls: string[] = [];
    let phase = 0;
    const project = await makeProject({
      transcribe: async ({ language }) => {
        calls.push(language);
        if (phase === 0) {
          return { engine: "fake-asr", language: "fr", words: WORDS };
        }
        if (phase === 1) {
          throw new AiError("request-failed", "engine crashed");
        }
        return { engine: "fake-asr", language: "en", words: WORDS };
      },
    });
    const setProject = ProjectDb.open(project.root);
    setProject.setProjectLanguage("en");
    setProject.close();
    const take = await addTake(project, { takeId: "take-1", language: "auto" });

    const first = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);
    expect(first).toMatchObject({ status: "failed", reason: "detection" });

    phase = 1;
    const retry = await retryDraft(project.deps, project.root, "take-1");
    await waitForJob(project.registry, retry.id);
    expect(project.registry.get(retry.id)?.result).toMatchObject({ status: "failed" });
    expect(calls).toEqual(["auto", "en"]);
    expect(takeRow(project, "take-1")).toMatchObject({ language: "en" });

    phase = 2;
    const again = await retryDraft(project.deps, project.root, "take-1");
    await waitForJob(project.registry, again.id);
    expect(calls).toEqual(["auto", "en", "en"]);
    expect(project.registry.get(again.id)?.result).toMatchObject({ status: "drafted" });
  });

  it("completes the job when storing the failure also throws", async () => {
    let databaseDown = false;
    const project = await makeProject({
      onStepCommitted: (step) => {
        if (step === "normalized") {
          databaseDown = true;
          throw new Error("boom");
        }
      },
    });
    const baseOpen = project.deps.openDb;
    project.deps.openDb = (root) => {
      if (databaseDown) throw new Error("database unavailable");
      return baseOpen === undefined ? ProjectDb.open(root) : baseOpen(root);
    };
    const take = await addTake(project, { takeId: "take-1" });

    const job = await project.registry.create("capture");
    const result = await runDraftJob(project.deps, {
      jobId: job.id,
      root: project.root,
      takeId: "take-1",
      uploadPath: take.uploadPath,
      recordedSeconds: take.recordedSeconds,
    });
    const finished = await waitForJob(project.registry, job.id);

    expect(result).toMatchObject({ status: "failed", reason: "unknown" });
    expect(finished.status).toBe("done");
    expect(finished.result).toMatchObject({ status: "failed", reason: "unknown" });
  });

  it("retries an unexpected failure at the uploaded step", async () => {
    const project = await makeProject();
    const take = await addTake(project, { takeId: "take-1" });
    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw.exec("ALTER TABLE take_markers RENAME TO take_markers_broken");
    } finally {
      raw.close();
    }

    const broken = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);
    expect(broken).toMatchObject({ status: "failed", reason: "unknown" });
    expect(takeRow(project, "take-1")).toMatchObject({
      draftStep: "uploaded",
      draftErrorCode: "unknown",
    });

    const fix = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      fix.exec("ALTER TABLE take_markers_broken RENAME TO take_markers");
    } finally {
      fix.close();
    }
    const job = await retryDraft(project.deps, project.root, "take-1");
    await waitForJob(project.registry, job.id);
    expect(project.registry.get(job.id)?.result).toMatchObject({ status: "drafted" });
  });

  it("stores a non-retryable script code for an invalid snapshot", async () => {
    const project = await makeProject();
    const take = await addTake(project, { takeId: "take-1" });
    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw.exec("UPDATE takes SET script_json = 'not json' WHERE id = 'take-1'");
    } finally {
      raw.close();
    }

    const result = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);

    expect(result).toMatchObject({ status: "failed", reason: "script", retryable: false });
    expect(takeRow(project, "take-1")).toMatchObject({
      draftErrorCode: "script",
      draftStep: "uploaded",
    });
  });

  it("classifies the uploaded-step guard by the stored code", async () => {
    const project = await makeProject();
    await addTake(project, { takeId: "take-1" });
    const db = ProjectDb.open(project.root);
    try {
      // The old guard trusted this sentence; the stored code now decides.
      db.recordDraftError("take-1", NORMALIZE_FAILED_MESSAGE, "markers");
    } finally {
      db.close();
    }
    const take = takeRow(project, "take-1")!;

    const result = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);

    expect(result).toMatchObject({
      status: "failed",
      reason: "markers",
      message: NORMALIZE_FAILED_MESSAGE,
      retryable: false,
    });
  });

  it("persists an unknown code for an unexpected step failure", async () => {
    const project = await makeProject({
      onStepCommitted: (step) => {
        if (step === "normalized") throw new Error("boom");
      },
    });
    const take = await addTake(project, { takeId: "take-1" });

    const result = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);

    expect(result).toMatchObject({ status: "failed", reason: "unknown" });
    expect(takeRow(project, "take-1")).toMatchObject({
      draftErrorCode: "unknown",
      draftError: expect.stringMatching(/boom/),
    });
  });
});

describe("createDraftJobDeps", () => {
  it("builds one production deps object for both take routes", async () => {
    const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
    const deps = createDraftJobDeps({ registry, env: {} });

    expect(deps.registry).toBe(registry);
    expect(typeof deps.runNormalize).toBe("function");
    expect(typeof deps.register).toBe("function");
    expect(typeof deps.transcribe).toBe("function");
    expect(deps.runNormalize).not.toBe(undefined);
  });
});

describe("runDraftJob resume", () => {
  const CRASH_STEPS = ["normalized", "registered", "transcribed", "drafted"] as const;

  function compareDraft(project: Project, takeId: string) {
    const take = takeRow(project, takeId);
    expect(take).toMatchObject({ draftStep: "drafted" });
    const sourceId = take!.sourceId!;
    expect(itemsAt(project, sourceId, take!.draftLastRevision!)).toEqual(UPLOADED_ITEMS);
    const db = ProjectDb.open(project.root);
    try {
      expect(db.listTakes().filter((row) => row.sourceId === sourceId)).toHaveLength(1);
      const sequenceId = db.sequenceIdForSource(sourceId)!;
      expect(db.stateAt(sequenceId, take!.draftLastRevision! + 1)).toBeNull();
    } finally {
      db.close();
    }
    return { firstRevision: take!.draftFirstRevision, lastRevision: take!.draftLastRevision };
  }

  it("sends a take back when its transcript artifact is missing", async () => {
    const project = await makeProject({
      onStepCommitted: (step) => {
        if (step === "transcribed") throw new Error("crash after transcribed");
      },
    });
    const take = await addTake(project, { takeId: "take-1" });
    const crashed = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);
    expect(crashed.status).toBe("failed");
    expect(takeRow(project, "take-1")?.draftStep).toBe("transcribed");

    const raw = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      raw.exec("DELETE FROM transcripts");
    } finally {
      raw.close();
    }
    project.deps.onStepCommitted = undefined;

    const job = await retryDraft(project.deps, project.root, "take-1");
    await waitForJob(project.registry, job.id);
    expect(project.registry.get(job.id)?.result).toMatchObject({ status: "drafted" });
    expect(takeRow(project, "take-1")).toMatchObject({
      draftStep: "drafted",
      draftTranscriptVersion: 1,
      draftError: null,
    });
  });

  for (const crashStep of CRASH_STEPS) {
    it(`resumes after a crash after the ${crashStep} step`, async () => {
      const clean = await makeProject();
      const cleanTake = await addTake(clean, { takeId: "take-1" });
      const cleanResult = await startDraft(clean, "take-1", cleanTake.uploadPath, cleanTake.recordedSeconds);
      if (cleanResult.status !== "drafted") throw new Error("the clean draft must succeed");
      const expected = compareDraft(clean, "take-1");

      const project = await makeProject({
        onStepCommitted: (step) => {
          if (step === crashStep) throw new Error(`crash after ${step}`);
        },
      });
      const take = await addTake(project, { takeId: "take-1" });
      const crashed = await startDraft(project, "take-1", take.uploadPath, take.recordedSeconds);
      expect(crashed.status).toBe("failed");

      const job = await retryDraft(project.deps, project.root, "take-1");
      await waitForJob(project.registry, job.id);
      expect(project.registry.get(job.id)?.result).toMatchObject({ status: "drafted" });

      const resumed = compareDraft(project, "take-1");
      expect(resumed).toEqual(expected);
      expect(existsSync(path.join(project.root, take.uploadPath))).toBe(false);
    });
  }
});
