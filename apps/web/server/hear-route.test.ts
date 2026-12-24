import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { VOICE_CONSENT_SENTENCE } from "@verbal/core/project-db";
import { createFakeSpeechProvider } from "@verbal/ai";
import handler, { resetHearStarterForTests, setHearStarterForTests } from "../pages/api/speech/hear";
import { createSpeechRuntime, setSpeechProviderForTests } from "../server/speech-provider";
import { createSpeechStore } from "../server/speech-store";
import { runSpeechJob } from "../server/speech-job";
import { setJobRegistry } from "../server/registry";
import { makeTestProject, sampleWords, type TestProject } from "../server/test-project";
import { openSpeechDatabase } from "../server/speech-db";

const MODEL = "speech-2.8-hd";
const NOW = () => new Date("2026-11-30T10:00:00.000Z");

let project: TestProject;

beforeEach(() => {
  project = makeTestProject({
    media: { fileName: "take.wav", durationSeconds: 12 },
    words: sampleWords(["one", "two", "three"], 3.5),
  });
  const db = project.open();
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, NOW);
  } finally {
    db.close();
  }
  setSpeechProviderForTests(createFakeSpeechProvider());
});

afterEach(() => {
  project.cleanup();
  resetHearStarterForTests();
  setSpeechProviderForTests(null);
  setJobRegistry(undefined);
});

function request(body: unknown): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.method = "POST";
  req.headers = { host: "127.0.0.1" };
  (req as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return req;
}

function response(): ServerResponse & { statusCode?: number; body?: unknown } {
  const result: {
    statusCode?: number;
    body?: unknown;
    writeHead(status: number): unknown;
    setHeader(): unknown;
    end(body: string): void;
  } = {
    writeHead(status: number) {
      result.statusCode = status;
      return result;
    },
    setHeader() {},
    end(body: string) {
      result.body = JSON.parse(body);
    },
  };
  return result as unknown as ServerResponse & { statusCode?: number; body?: unknown };
}

function clipId(): string {
  const db = project.open();
  try {
    const item = db.view().items[0];
    if (item === undefined || item.kind !== "clip") throw new Error("no initial clip");
    return item.id;
  } finally {
    db.close();
  }
}

function storeFor(durationSeconds = 1.2) {
  return createSpeechStore({
    root: project.root,
    provider: createFakeSpeechProvider({ durationSeconds }),
    model: MODEL,
    env: { SPEECH_LIVE: "0" },
    now: NOW,
  });
}

async function readyPart(
  text: string,
  target: { itemId: string; inSeconds: number; outSeconds: number },
  durationSeconds = 1.2,
): Promise<void> {
  const store = storeFor(durationSeconds);
  const db = project.open();
  const view = db.view();
  db.close();
  const quote = store.quote({
    purpose: "punch-in",
    language: "en",
    text,
    sequenceId: view.sequenceId!,
    expectedRevision: view.revision,
    transcriptVersion: view.transcriptVersion!,
    targets: [target],
  });
  const registry = await JobRegistry.open(createMemoryJobStore(), NOW);
  const speechJob = await registry.create("speech");
  const confirmed = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: `confirm-${text}-${durationSeconds}`,
    jobId: speechJob.id,
  });
  if (confirmed.status !== "job") throw new Error("expected a speech job");
  await runSpeechJob(
    { registry, store, provider: createFakeSpeechProvider({ durationSeconds }) },
    { jobId: speechJob.id },
  );
}

function hearBody(target: { itemId: string; inSeconds: number; outSeconds: number }, text = "fixed words") {
  const db = project.open();
  try {
    const view = db.view();
    return {
      root: project.root,
      targets: [target],
      expectedRevision: view.revision,
      sequenceId: view.sequenceId!,
      transcriptVersion: view.transcriptVersion!,
      language: "en",
      text,
    };
  } finally {
    db.close();
  }
}

describe("POST /api/speech/hear", () => {
  it("starts one local job and returns the heard identity and settings hash", async () => {
    const target = { itemId: clipId(), inSeconds: 4, outSeconds: 5 };
    await readyPart("fixed words", target);
    const seen: { jobId: string; heardId: string; requestKey: string }[] = [];
    setHearStarterForTests(async (input) => {
      seen.push({ jobId: input.jobId, heardId: input.request.heardId, requestKey: input.request.requestKey });
      return { run: Promise.resolve() };
    });
    const runtime = createSpeechRuntime(project.root);
    const prepared = runtime.store.prepareHear({
      language: "en",
      text: "fixed words",
      sequenceId: project.sequenceId!,
      expectedRevision: 0,
      transcriptVersion: 1,
      targets: [target],
    });

    const res = response();
    await handler(request(hearBody(target)), res);

    expect(res.statusCode).toBe(202);
    const body = res.body as { jobId: string; heardId: string; heardSettingsHash: string };
    expect(typeof body.jobId).toBe("string");
    expect(body.heardId).toBe(body.jobId);
    expect(body.heardSettingsHash).toBe(prepared.settingsHash);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.heardId).toBe(body.jobId);
    expect(seen[0]!.requestKey).toBe(prepared.requestKey);
  });

  it("refuses a stale transcript before target resolution", async () => {
    const res = response();
    await handler(
      request({ ...hearBody({ itemId: clipId(), inSeconds: 4, outSeconds: 5 }), transcriptVersion: 99, targets: [{ itemId: "nope" }] }),
      res,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "stale-transcript" });
  });

  it("refuses a missing part and never synthesizes", async () => {
    const res = response();
    await handler(request(hearBody({ itemId: clipId(), inSeconds: 4, outSeconds: 5 }, "never cached")), res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "speech-not-ready" });
    expect(String((res.body as { error: string }).error)).toContain("not ready");
    const db = openSpeechDatabase(project.root);
    try {
      const rows = db.prepare("SELECT COUNT(*) AS total FROM hear_records").get() as { total: number };
      expect(Number(rows.total)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("refuses a clip longer than 10 s and keeps the cache", async () => {
    const target = { itemId: clipId(), inSeconds: 4, outSeconds: 5 };
    await readyPart("a long sentence that runs past ten seconds", target, 11);
    const res = response();
    await handler(request(hearBody(target, "a long sentence that runs past ten seconds")), res);
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatchObject({ code: "limit-duration" });
    expect(String((res.body as { error: string }).error)).toMatch(/shorten the text to 10 s or less/i);
    const db = openSpeechDatabase(project.root);
    try {
      const rows = db.prepare("SELECT COUNT(*) AS total FROM hear_records").get() as { total: number };
      expect(Number(rows.total)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("refuses a target outside the recorded clip", async () => {
    const res = response();
    await handler(
      request(hearBody({ itemId: clipId(), inSeconds: 40, outSeconds: 41 })),
      res,
    );
    expect(res.statusCode).toBe(422);
    expect(res.body).toMatchObject({ code: "invalid-target" });
  });
});
