// @vitest-environment node
//
// The real-engine draft test (spec S4, NFR1, NFR3).
//
// It builds its fixtures from cached recordings with FFmpeg, runs the whole
// draft job (real normalization, local transcription, planning and apply), and
// asserts the draft: a retried beat keeps only its good attempt, a long pause
// plays as 0.3 s, a wrong number raises its reason, the two Undos reverse the
// pause cut then the attempt cut, and a later transcription changes nothing.
//
// Gated by VERBAL_REAL_ASR=1 so `npm run check` never runs a real engine. The
// NFR1 timing block needs VERBAL_NFR1=1 too.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  JobRegistry,
  createMemoryJobStore,
  nodeFileSystem,
  type JobRecord,
} from "@verbal/core";
import {
  ProjectDb,
  type NewTakeMarker,
  type ProjectLanguage,
  type TakeRow,
} from "@verbal/core/project-db";
import {
  attemptIntervals,
  buildAttempts,
  countWords,
  isUnmarked,
  mapMarkerTimes,
  planDraft,
  validateMarkers,
  type Beat,
  type BuildAttemptsInput,
  type MarkedInterval,
  type TakeWord,
} from "@verbal/takes";
import { spawnCapture } from "./capture-spawn";
import { createDraftJobDeps, runDraftJob, type DraftJobResult } from "./draft-job";
import {
  buildEnglishDraftFixture,
  buildEnglishLongFixture,
  buildThaiDraftFixture,
  buildThaiLongFixture,
  ENGLISH_SOURCES,
  missingSources,
  probeStreams,
  THAI_SOURCES,
  type BuiltFixture,
  type NfrFixture,
} from "./draft-fixtures";
import { runNormalizeJob } from "./normalize-job";
import { createTakeApi } from "./take-api";
import { createTranscribeService, resolveSystemAsr } from "./transcribe-service";

const SCRATCH = process.env.TMPDIR ?? os.tmpdir();
const REAL_ASR = process.env.VERBAL_REAL_ASR === "1";
const NFR1 = process.env.VERBAL_NFR1 === "1";
const MISSING = missingSources([...THAI_SOURCES, ...ENGLISH_SOURCES]);
const REST_DIR = "/home/daniebo/.cache/verbal-s4";

if (REAL_ASR && MISSING.length > 0) {
  console.warn(`Real draft test skipped: missing ${MISSING.join(", ")}`);
}

const workspaces: string[] = [];

afterAll(async () => {
  await Promise.all(workspaces.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspace(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(SCRATCH, `verbal-draft-${name}-`));
  workspaces.push(dir);
  return dir;
}

function realRunNormalize(registry: JobRegistry) {
  return (input: Parameters<typeof runNormalizeJob>[1]) =>
    runNormalizeJob(
      {
        registry,
        spawn: spawnCapture,
        unlink: (target) => nodeFileSystem.unlink(target),
      },
      input,
    );
}

async function waitForJob(registry: JobRegistry, id: string, timeoutMs = 300_000): Promise<JobRecord> {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    const job = registry.get(id);
    if (job !== undefined && job.status !== "queued" && job.status !== "running") {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`job ${id} did not finish in ${timeoutMs} ms`);
}

type DraftRun = {
  root: string;
  registry: JobRegistry;
  takeId: string;
  job: JobRecord;
  result: DraftJobResult;
};

/** Uploads one fixture through the take route and waits for its draft job. */
async function uploadAndDraft(fixture: BuiltFixture, label: string): Promise<DraftRun> {
  const root = path.join(await workspace(label), "project");
  const create = ProjectDb.create(root, { name: `Draft ${label}` });
  create.close();

  const registry = await JobRegistry.open(createMemoryJobStore());
  const api = createTakeApi({ registry, runNormalize: realRunNormalize(registry) });
  const bytes = await readFile(fixture.videoPath);
  const takeId = `take-${label}`;

  const response = await api.upload({
    root,
    takeId,
    durationSeconds: Number(fixture.recordedSeconds.toFixed(3)),
    recordedSeconds: Number(fixture.recordedSeconds.toFixed(3)),
    script: fixture.scriptText,
    markers: fixture.markers,
    language: fixture.language,
    dataBase64: bytes.toString("base64"),
  });
  expect(response.status).toBe(202);

  const job = await waitForJob(registry, (response.body as JobRecord).id);
  return { root, registry, takeId, job, result: job.result as DraftJobResult };
}

type StoredDraft = {
  take: TakeRow;
  sourceId: string;
  sourceDuration: number;
  transcript: { version: number; language: string; words: { text: string; start: number; end: number }[] };
  markers: NewTakeMarker[];
  beats: Beat[];
  sequenceId: string;
  revision: number;
  items: unknown;
};

function openDraft(run: DraftRun, fixture: BuiltFixture): { db: ProjectDb; stored: StoredDraft } {
  const db = ProjectDb.open(run.root);
  const take = db.take(run.takeId);
  if (take === null) throw new Error("the take is missing");
  if (take.sourceId === null) throw new Error("the take has no source");
  const source = db.source(take.sourceId);
  if (source === null) throw new Error("the source is missing");
  if (take.draftTranscriptVersion === null) throw new Error("the take has no transcript");
  const transcript = db.transcriptVersion(take.sourceId, take.draftTranscriptVersion);
  if (transcript === null) throw new Error("the transcript version is missing");
  const sequenceId = db.sequenceIdForSource(take.sourceId);
  if (sequenceId === null) throw new Error("the sequence is missing");
  const markers = db.markers(take.id);
  const beats: Beat[] = (JSON.parse(take.scriptJson) as { beatId: string; text: string }[]).map(
    (beat, index) => ({
      id: beat.beatId,
      index,
      text: beat.text,
      wordCount: countWords(beat.text, fixture.language === "en" ? "en" : "th"),
    }),
  );
  return {
    db,
    stored: {
      take,
      sourceId: take.sourceId,
      sourceDuration: source.durationSeconds,
      transcript: {
        version: transcript.version,
        language: transcript.language,
        words: transcript.words,
      },
      markers,
      beats,
      sequenceId,
      revision: take.draftLastRevision ?? 0,
      items: db.stateAt(sequenceId, take.draftLastRevision ?? 0)?.items,
    },
  };
}

/** Re-plans the draft from the stored data, the way the job did. */
function replan(stored: StoredDraft, language: ProjectLanguage) {
  const words: TakeWord[] = stored.transcript.words.map((word) => ({
    text: word.text,
    start: word.start,
    end: word.end,
  }));
  const base = {
    beats: stored.beats,
    words,
    sourceSeconds: stored.sourceDuration,
    language: language === "en" ? "en" : "th",
  };
  const markers = stored.markers;
  let attempts: BuildAttemptsInput;
  if (isUnmarked(markers)) {
    attempts = { ...base, unmarked: true };
  } else {
    const mapped = mapMarkerTimes(markers, stored.take.recordedSeconds, stored.sourceDuration);
    const check = attemptIntervals(mapped, stored.sourceDuration);
    if (!check.ok) throw new Error(check.reason);
    const intervals: MarkedInterval[] = check.intervals.map((interval, index) => ({
      beatId: mapped[index]!.beatId,
      attempt: mapped[index]!.attempt,
      start: interval.start,
      end: interval.end,
    }));
    attempts = { ...base, intervals };
  }
  const plan = planDraft(attempts);
  return { attempts, plan, decisions: plan.beats, buildAttempts: buildAttempts(attempts) };
}

/** The removed ranges of one operation payload, read from the log. */
function operationRanges(root: string, sequenceId: string, opId: string): Array<{ start: number; end: number }> {
  const raw = new DatabaseSync(path.join(root, "project.db"));
  try {
    const row = raw
      .prepare("SELECT payload_json FROM operations WHERE sequence_id = ? AND op_id = ?")
      .get(sequenceId, opId);
    if (!row) throw new Error(`no operation ${opId}`);
    const payload = JSON.parse(String(row["payload_json"])) as {
      targets?: Array<{ inSeconds: number; outSeconds: number }>;
    };
    return (payload.targets ?? []).map((target) => ({
      start: target.inSeconds,
      end: target.outSeconds,
    }));
  } finally {
    raw.close();
  }
}

/** The source range a mapped spoilt or good attempt occupies. */
function mappedRange(
  stored: StoredDraft,
  beatId: string,
  attempt: number,
): { start: number; end: number } {
  const mapped = mapMarkerTimes(stored.markers, stored.take.recordedSeconds, stored.sourceDuration);
  const check = attemptIntervals(mapped, stored.sourceDuration);
  if (!check.ok) throw new Error(check.reason);
  const index = mapped.findIndex((marker) => marker.beatId === beatId && marker.attempt === attempt);
  if (index < 0) throw new Error(`no marker for ${beatId} attempt ${attempt}`);
  return check.intervals[index]!;
}

/** How much of [from, to) the removed ranges cover. */
/** The inserted pause in source seconds. */
function mappedPause(
  stored: StoredDraft,
  pause: { start: number; end: number },
): { start: number; end: number } {
  const scale = stored.sourceDuration / stored.take.recordedSeconds;
  return { start: pause.start * scale, end: pause.end * scale };
}

/** Every gap between two consecutive words of the planned attempts. */
function wordGaps(attempts: readonly { words: readonly { start: number; end: number }[] }[]): Array<{
  start: number;
  end: number;
}> {
  const gaps: Array<{ start: number; end: number }> = [];
  for (const attempt of attempts) {
    const words = [...attempt.words].sort((left, right) => left.start - right.start);
    for (let index = 1; index < words.length; index += 1) {
      gaps.push({ start: words[index - 1]!.end, end: words[index]!.start });
    }
  }
  return gaps;
}

function removedCoverage(
  ranges: ReadonlyArray<{ start: number; end: number }>,
  from: number,
  to: number,
): number {
  return ranges.reduce(
    (sum, range) => sum + Math.max(0, Math.min(range.end, to) - Math.max(range.start, from)),
    0,
  );
}

const draftSuite = describe.skipIf(!REAL_ASR || MISSING.length > 0);

draftSuite("real draft job", () => {
  let thai: BuiltFixture;
  let english: BuiltFixture;

  beforeAll(async () => {
    thai = await buildThaiDraftFixture(await workspace("thai-fixture"));
    english = await buildEnglishDraftFixture(await workspace("english-fixture"));
  }, 600_000);

  it(
    "drafts a Thai recording with a retried beat, a pause and a wrong number",
    async () => {
      const run = await uploadAndDraft(thai, "thai");

      expect(run.result.status).toBe("drafted");
      if (run.result.status !== "drafted") throw new Error(JSON.stringify(run.result));
      expect(run.result.lastRevision).toBeGreaterThanOrEqual(1);

      const { db, stored } = openDraft(run, thai);
      try {
        expect(stored.take).toMatchObject({
          draftStep: "drafted",
          draftError: null,
          draftErrorCode: null,
          language: "th",
        });
        // The upload is deleted after the draft.
        expect(stored.take.uploadPath).toMatch(/^takes\//);

        const planned = replan(stored, "th");
        expect(validateMarkers(stored.markers, stored.beats, stored.take.recordedSeconds)).toEqual({
          ok: true,
        });

        // The retried beat keeps only its good attempt.
        const retried = planned.decisions.find((decision) => decision.beatId === thai.retried.beatId);
        expect(retried?.attempt?.attempt).toBe(2);
        expect(retried?.reasons).not.toContain("no-good-attempt");
        const spoiltRange = mappedRange(stored, thai.retried.beatId, 1);
        const goodRange = mappedRange(stored, thai.retried.beatId, 2);
        // A 1 ms tolerance: the kept edges are word times, the marker range is float arithmetic.
        expect(retried?.kept?.start).toBeGreaterThanOrEqual(goodRange.start - 0.001);
        expect(retried?.kept?.end).toBeLessThanOrEqual(goodRange.end + 0.001);

        const attemptRanges = operationRanges(
          run.root,
          stored.sequenceId,
          `draft:${run.takeId}:attempts`,
        );
        expect(removedCoverage(attemptRanges, spoiltRange.start, spoiltRange.end)).toBeGreaterThanOrEqual(
          spoiltRange.end - spoiltRange.start - 0.02,
        );

        // The wrong number raises its reason.
        const numberBeat = planned.decisions.find((decision) => decision.beatId === thai.numberBeatId);
        expect(numberBeat?.reasons).toContain("number");

        // Each pause cut leaves about 0.3 s of its word gap, including the one
        // cut inside the inserted 1.5 s pause.
        const pauseRanges = operationRanges(run.root, stored.sequenceId, `draft:${run.takeId}:pauses`);
        expect(pauseRanges.length).toBeGreaterThan(0);
        const gaps = wordGaps(planned.buildAttempts);
        for (const target of pauseRanges) {
          const enclosing = gaps.find(
            (candidate) => candidate.start <= target.start + 0.02 && candidate.end >= target.end - 0.02,
          );
          expect(enclosing).toBeDefined();
          const remaining = enclosing!.end - enclosing!.start - (target.end - target.start);
          expect(remaining).toBeGreaterThan(0.25);
          expect(remaining).toBeLessThan(0.35);
        }
        const inserted = mappedPause(stored, thai.pause);
        const insideInserted = pauseRanges.filter(
          (target) => target.start >= inserted.start - 0.2 && target.end <= inserted.end + 0.2,
        );
        expect(insideInserted).toHaveLength(1);
        const insertedGap = gaps.find(
          (candidate) =>
            candidate.start <= insideInserted[0]!.start + 0.02 &&
            candidate.end >= insideInserted[0]!.end - 0.02,
        )!;
        const insertedRemaining =
          insertedGap.end - insertedGap.start - (insideInserted[0]!.end - insideInserted[0]!.start);
        expect(insertedRemaining).toBeCloseTo(0.3, 1);

        // A later transcription through the service, against the applied draft,
        // changes no draft state.
        db.activateTakeSource(run.takeId);
        db.setProjectLanguage("th");
        const revision = db.view().revision;
        const items = db.view().items;
        const draft = db.take(run.takeId)!;
        const words = await createTranscribeService().transcribeNow(run.root);
        expect(words).toBeGreaterThan(0);
        expect(db.latestTranscript(stored.sourceId)?.version).toBe(
          stored.transcript.version + 1,
        );
        expect(db.take(run.takeId)).toMatchObject({
          draftStep: "drafted",
          draftTranscriptVersion: draft.draftTranscriptVersion,
          draftLastRevision: draft.draftLastRevision,
        });
        expect(db.view().revision).toBe(revision);
        expect(db.view().items).toEqual(items);

        // The two Undos reverse the pause cut, then the attempt cut.
        expect(db.view().undo).toEqual({ label: "draft pauses" });
        const afterPause = db.applyOperation(
          { opId: "undo-1", sequenceId: stored.sequenceId, expectedRevision: stored.revision, op: { kind: "undo" } },
          null,
        );
        expect(afterPause.status).toBe(200);
        expect(db.view().items).toEqual(
          db.stateAt(stored.sequenceId, stored.take.draftFirstRevision ?? 0)?.items,
        );
        expect(db.view().undo).toEqual({ label: "draft attempts" });
        const afterAttempts = db.applyOperation(
          { opId: "undo-2", sequenceId: stored.sequenceId, expectedRevision: stored.revision + 1, op: { kind: "undo" } },
          null,
        );
        expect(afterAttempts.status).toBe(200);
        expect(db.view().undo).toBeNull();
        expect(db.stateAt(stored.sequenceId, 0)?.items).toEqual(db.view().items);

        // The raw upload is gone after the draft.
        expect(existsSync(path.join(run.root, stored.take.uploadPath))).toBe(false);
      } finally {
        db.close();
      }
    },
    600_000,
  );

  it(
    "drafts an English recording with a retried sentence, a pause and a wrong number",
    async () => {
      const run = await uploadAndDraft(english, "english");

      expect(run.result.status).toBe("drafted");
      if (run.result.status !== "drafted") throw new Error(JSON.stringify(run.result));

      const { db, stored } = openDraft(run, english);
      try {
        expect(stored.take).toMatchObject({ draftStep: "drafted", draftError: null, language: "en" });

        const planned = replan(stored, "en");
        expect(validateMarkers(stored.markers, stored.beats, stored.take.recordedSeconds)).toEqual({
          ok: true,
        });

        // The retried sentence keeps only its good attempt.
        const retried = planned.decisions.find((decision) => decision.beatId === english.retried.beatId);
        expect(retried?.attempt?.attempt).toBe(2);
        expect(retried?.reasons).not.toContain("no-good-attempt");
        const spoiltRange = mappedRange(stored, english.retried.beatId, 1);
        const goodRange = mappedRange(stored, english.retried.beatId, 2);
        expect(retried?.kept?.start).toBeGreaterThanOrEqual(goodRange.start);
        expect(retried?.kept?.end).toBeLessThanOrEqual(goodRange.end);
        const attemptRanges = operationRanges(
          run.root,
          stored.sequenceId,
          `draft:${run.takeId}:attempts`,
        );
        expect(removedCoverage(attemptRanges, spoiltRange.start, spoiltRange.end)).toBeGreaterThanOrEqual(
          spoiltRange.end - spoiltRange.start - 0.02,
        );

        // The edited number raises its reason.
        const numberBeat = planned.decisions.find((decision) => decision.beatId === english.numberBeatId);
        expect(numberBeat?.reasons).toContain("number");

        // Each pause cut leaves about 0.3 s of its word gap, including the one
        // cut inside the inserted 1.5 s pause.
        const pauseRanges = operationRanges(run.root, stored.sequenceId, `draft:${run.takeId}:pauses`);
        expect(pauseRanges.length).toBeGreaterThan(0);
        const gaps = wordGaps(planned.buildAttempts);
        for (const target of pauseRanges) {
          const enclosing = gaps.find(
            (candidate) => candidate.start <= target.start + 0.02 && candidate.end >= target.end - 0.02,
          );
          expect(enclosing).toBeDefined();
          const remaining = enclosing!.end - enclosing!.start - (target.end - target.start);
          expect(remaining).toBeGreaterThan(0.25);
          expect(remaining).toBeLessThan(0.35);
        }
        const inserted = mappedPause(stored, english.pause);
        const insideInserted = pauseRanges.filter(
          (target) => target.start >= inserted.start - 0.2 && target.end <= inserted.end + 0.2,
        );
        expect(insideInserted).toHaveLength(1);
        const insertedGap = gaps.find(
          (candidate) =>
            candidate.start <= insideInserted[0]!.start + 0.02 &&
            candidate.end >= insideInserted[0]!.end - 0.02,
        )!;
        const insertedRemaining =
          insertedGap.end - insertedGap.start - (insideInserted[0]!.end - insideInserted[0]!.start);
        expect(insertedRemaining).toBeCloseTo(0.3, 1);

        // A later transcription through the service, against the applied draft,
        // changes no draft state.
        db.activateTakeSource(run.takeId);
        db.setProjectLanguage("en");
        const revision = db.view().revision;
        const items = db.view().items;
        const draft = db.take(run.takeId)!;
        const words = await createTranscribeService().transcribeNow(run.root);
        expect(words).toBeGreaterThan(0);
        expect(db.latestTranscript(stored.sourceId)?.version).toBe(
          stored.transcript.version + 1,
        );
        expect(db.view().revision).toBe(revision);
        expect(db.view().items).toEqual(items);
        expect(db.take(run.takeId)?.draftTranscriptVersion).toBe(draft.draftTranscriptVersion);

        // Two Undos: pause cut first, then the attempt cut.
        expect(db.view().undo).toEqual({ label: "draft pauses" });
        expect(
          db.applyOperation(
            { opId: "undo-1", sequenceId: stored.sequenceId, expectedRevision: stored.revision, op: { kind: "undo" } },
            null,
          ).status,
        ).toBe(200);
        expect(db.view().items).toEqual(
          db.stateAt(stored.sequenceId, stored.take.draftFirstRevision ?? 0)?.items,
        );
        expect(db.view().undo).toEqual({ label: "draft attempts" });
        expect(
          db.applyOperation(
            { opId: "undo-2", sequenceId: stored.sequenceId, expectedRevision: stored.revision + 1, op: { kind: "undo" } },
            null,
          ).status,
        ).toBe(200);
        expect(db.view().undo).toBeNull();
        expect(db.stateAt(stored.sequenceId, 0)?.items).toEqual(db.view().items);
        expect(existsSync(path.join(run.root, stored.take.uploadPath))).toBe(false);
      } finally {
        db.close();
      }
    },
    600_000,
  );
});

// --- NFR1: one 120 s fixture per language, three cold runs each ---------------

type RunRecord = {
  language: ProjectLanguage;
  run: number;
  totalMs: number;
  steps: Array<{ step: string; atMs: number }>;
  result: DraftJobResult["status"];
};

const NFR1_COMMAND =
  "TMPDIR=/home/daniebo/.cache/verbal-tmp HEAVY_PRIORITY=p2 HEAVY_MIN_AVAIL_MB=1500 bash /home/daniebo/Desktop/advantage-pr/scripts/jobs/heavy-run.sh -c 'cd /home/daniebo/Desktop/verbal && export TMPDIR=/home/daniebo/.cache/verbal-tmp VERBAL_REAL_ASR=1 VERBAL_NFR1=1 && npx vitest run apps/web/server/draft-job.integration.test.ts'";

type NfrReport = {
  date: string;
  command: string;
  hardware: { cpu: string; cores: number; totalMemBytes: number; platform: string; arch: string };
  fixtures: Record<string, { encoding: unknown; durationSeconds: number }>;
  engines: Record<string, unknown>;
  runs: RunRecord[];
};

async function timeDraft(
  fixture: NfrFixture,
  language: ProjectLanguage,
  runIndex: number,
  base: string,
): Promise<RunRecord> {
  const root = path.join(base, `run-${language}-${runIndex}`);
  const db = ProjectDb.create(root, { name: `NFR1 ${language} ${runIndex}` });
  const takeId = "take-nfr1";
  const uploadId = randomUUID();
  const uploadPath = path.join("takes", `${takeId}.${uploadId}.upload`);
  const bytes = await readFile(fixture.videoPath);
  await mkdir(path.join(root, "takes"), { recursive: true });
  await writeFile(path.join(root, uploadPath), bytes);
  // NFR1 starts at completed upload storage, before the take row and the job.
  const started = performance.now();
  const beats = fixture.beats;
  db.recordTakeUpload({
    take: {
      id: takeId,
      uploadPath,
      scriptJson: JSON.stringify(beats),
      language,
      recordedSeconds: Number(fixture.durationSeconds.toFixed(3)),
    },
    markers: [],
  });
  db.close();

  const registry = await JobRegistry.open(createMemoryJobStore());
  const job = await registry.create("capture");
  const steps: Array<{ step: string; atMs: number }> = [];
  const deps = {
    ...createDraftJobDeps({ registry }),
    onStepCommitted: (step: string) => {
      steps.push({ step, atMs: performance.now() });
    },
  };
  const result = await runDraftJob(deps, {
    jobId: job.id,
    root,
    takeId,
    uploadPath,
    recordedSeconds: Number(fixture.durationSeconds.toFixed(3)),
  });
  const ended = performance.now();
  return {
    language,
    run: runIndex,
    totalMs: Math.round(ended - started),
    steps: steps.map((entry) => ({ step: entry.step, atMs: Math.round(entry.atMs - started) })),
    result: result.status,
  };
}

const nfr1Suite = describe.skipIf(!REAL_ASR || !NFR1 || MISSING.length > 0);

nfr1Suite("NFR1 draft time", () => {
  let thai: NfrFixture;
  let english: NfrFixture;
  let base: string;

  beforeAll(async () => {
    base = await workspace("nfr1");
    thai = await buildThaiLongFixture(path.join(base, "thai-fixture"));
    english = await buildEnglishLongFixture(path.join(base, "english-fixture"));
  }, 600_000);

  it(
    "drafts six 120 s takes, each within 30 s, and records the step times",
    async () => {
      const runs: RunRecord[] = [];
      for (const [fixture, language] of [
        [thai, "th"],
        [english, "en"],
      ] as const) {
        for (let index = 1; index <= 3; index += 1) {
          runs.push(await timeDraft(fixture, language, index, base));
        }
      }

      const report: NfrReport = {
        date: new Date().toISOString(),
        command: NFR1_COMMAND,
        hardware: {
          cpu: os.cpus()[0]?.model ?? "unknown",
          cores: os.cpus().length,
          totalMemBytes: os.totalmem(),
          platform: os.platform(),
          arch: os.arch(),
        },
        fixtures: {
          th: { encoding: await probeStreams(thai.videoPath), durationSeconds: thai.durationSeconds },
          en: { encoding: await probeStreams(english.videoPath), durationSeconds: english.durationSeconds },
        },
        engines: {
          th: resolveSystemAsr(process.env, "th"),
          en: resolveSystemAsr(process.env, "en"),
        },
        runs,
      };
      await mkdir(REST_DIR, { recursive: true });
      await writeFile(path.join(REST_DIR, "nfr1.json"), `${JSON.stringify(report, null, 2)}\n`);
      console.log(`NFR1 ${JSON.stringify(report)}`);

      for (const run of runs) {
        expect(run.result).toBe("drafted");
        expect(run.totalMs).toBeLessThan(30_000);
      }
    },
    1_800_000,
  );
});
