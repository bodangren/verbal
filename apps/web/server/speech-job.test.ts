import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobError, JobRegistry, createMemoryJobStore } from "@verbal/core";
import {
  AiError,
  createFakeSpeechProvider,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechResult,
} from "@verbal/ai";
import { VOICE_CONSENT_SENTENCE, hashScriptSnapshot } from "@verbal/core/project-db";
import { canonicalJson } from "@verbal/storyboard/hash";
import { scriptSnapshot } from "@verbal/takes";
import { createSpeechStore, SpeechStoreError, type SpeechStore } from "./speech-store";
import { approveSpeechLanguage, setSpeechPricing } from "./speech-pricing";
import { runSpeechJob, startSpeechConfirmation } from "./speech-job";
import { resetSpeechRecoveryForTests } from "./speech-db";
import { setSpeechProviderForTests } from "./speech-provider";
import { makeTestProject, type TestProject } from "./test-project";
import quoteHandler from "../pages/api/speech/quote";
import confirmHandler from "../pages/api/speech/confirm";
import type { IncomingMessage, ServerResponse } from "node:http";

const NOW = new Date("2026-11-30T10:00:00.000Z");
const MODEL = "speech-2.8-hd";
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  setSpeechProviderForTests(null);
  resetSpeechRecoveryForTests();
  registryRef.current = null;
  vi.unstubAllEnvs();
});

function projectWithVoice(): TestProject {
  const project = makeTestProject();
  projects.push(project);
  const db = project.open();
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => NOW);
  } finally {
    db.close();
  }
  return project;
}

function saveEditor(project: TestProject, texts: readonly string[]) {
  const script = texts.join("\n");
  const snapshot = scriptSnapshot(script);
  const settingsJson = canonicalJson({});
  const settingsHash = createHash("sha256").update(settingsJson).digest("hex");
  const db = project.open();
  try {
    db.saveEditorScript({
      scriptText: script,
      snapshotJson: snapshot.snapshotJson,
      scriptRevision: hashScriptSnapshot(snapshot.snapshotJson),
      speechSettingsJson: settingsJson,
      settingsHash,
    });
  } finally {
    db.close();
  }
  return {
    scriptRevision: hashScriptSnapshot(snapshot.snapshotJson),
    beats: snapshot.beats.map((beat) => ({ beatId: beat.id, text: beat.text })),
  };
}

function raw(project: TestProject): DatabaseSync {
  return new DatabaseSync(path.join(project.root, "project.db"));
}

function requestRow(project: TestProject, key: string) {
  const db = raw(project);
  try {
    return db.prepare("SELECT * FROM speech_requests WHERE request_key = ?").get(key) as
      Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function quoteRow(project: TestProject, quoteId: string) {
  const db = raw(project);
  try {
    return db.prepare("SELECT * FROM speech_quotes WHERE id = ?").get(quoteId) as
      Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function countRows(project: TestProject, table: "speech_quotes" | "speech_requests"): number {
  const db = raw(project);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function storeError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SpeechStoreError);
    expect((error as SpeechStoreError).code).toBe(code);
    return;
  }
  throw new Error(`expected a ${code} refusal`);
}

type Spy = {
  provider: SpeechProvider;
  calls: SpeechRequest[];
};

function spyProvider(
  options: {
    usage?: (index: number, request: SpeechRequest) => number | null;
    onSynthesize?: (index: number, request: SpeechRequest) => Promise<void> | void;
    fail?: (index: number) => Error | null;
    voiceFeeIncurred?: boolean;
    id?: "fake" | "minimax";
  } = {},
): Spy {
  const base = createFakeSpeechProvider({ durationSeconds: 0.25 });
  const calls: SpeechRequest[] = [];
  const provider: SpeechProvider = {
    id: options.id ?? "fake",
    estimateCost: () => 0,
    async synthesize(request, providerOptions): Promise<SpeechResult> {
      const index = calls.length;
      calls.push(request);
      await options.onSynthesize?.(index, request);
      const failure = options.fail?.(index) ?? null;
      if (failure !== null) throw failure;
      const result = await base.synthesize(request, providerOptions);
      const usage = options.usage?.(index, request);
      return {
        ...result,
        model: request.settings?.model ?? MODEL,
        voiceId: request.voiceId,
        language: request.language,
        settings: { model: MODEL, speed: 1, volume: 1, pitch: 0, ...request.settings },
        usageCharacters: usage === undefined ? result.usageCharacters : usage,
        voiceFeeIncurred: options.voiceFeeIncurred ?? result.voiceFeeIncurred,
      };
    },
  };
  return { provider, calls };
}

async function setup(
  options: {
    provider?: SpeechProvider;
    live?: boolean;
    usage?: number | null;
  } = {},
) {
  const project = projectWithVoice();
  if (options.live === true) {
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.01,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
  }
  const provider = options.provider ?? spyProvider().provider;
  const store = createSpeechStore({
    root: project.root,
    provider,
    model: MODEL,
    env: { SPEECH_LIVE: options.live === true ? "1" : "0" },
    now: () => NOW,
  });
  const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
  return { project, provider, store, registry };
}

async function confirmAndRun(input: {
  registry: JobRegistry;
  store: SpeechStore;
  provider: SpeechProvider;
  quoteId: string;
  confirmationId: string;
}) {
  const outcome = await startSpeechConfirmation(input);
  if (outcome.run !== null) await outcome.run;
  return outcome;
}

function quotePreview(store: SpeechStore, project: TestProject, texts: readonly string[]) {
  const saved = saveEditor(project, texts);
  return store.quote({
    purpose: "preview",
    language: "en",
    scriptRevision: saved.scriptRevision,
    beats: saved.beats,
  });
}

describe("speech job", () => {
  it("sends each confirmed part once and completes with ready assets", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);

    const outcome = await confirmAndRun({
      registry,
      store,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });

    expect(outcome.status).toBe(202);
    expect(spy.calls).toHaveLength(2);
    const job = registry.get((outcome.body as { jobId: string }).jobId);
    expect(job?.status).toBe("done");
    expect((job?.result as { requestKeys: string[] }).requestKeys).toHaveLength(2);
    expect(job?.result).toMatchObject({ charged: false });
    const result = job?.result as {
      assets: { requestKey: string; assetId: string; durationSeconds: number }[];
    };
    expect(result.assets).toHaveLength(2);
    for (const asset of result.assets) {
      expect(existsSync(path.join(project.root, "assets", "speech", `${asset.assetId}.wav`))).toBe(
        true,
      );
      expect(requestRow(project, asset.requestKey)).toMatchObject({
        status: "ready",
        sent_at: NOW.toISOString(),
      });
    }
  });

  it("returns the first job for a repeated confirmation and sends nothing again", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);

    const first = await confirmAndRun({
      registry,
      store,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });
    const again = await confirmAndRun({
      registry,
      store,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });

    expect(again.status).toBe(202);
    expect((again.body as { jobId: string }).jobId).toBe((first.body as { jobId: string }).jobId);
    expect(again.run).toBeNull();
    expect(spy.calls).toHaveLength(1);
  });

  it("starts one job and one send for concurrent confirmations", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);

    const [first, second] = await Promise.all([
      startSpeechConfirmation({
        registry,
        store,
        provider: spy.provider,
        quoteId: quote.quoteId!,
        confirmationId: "c1",
      }),
      startSpeechConfirmation({
        registry,
        store,
        provider: spy.provider,
        quoteId: quote.quoteId!,
        confirmationId: "c1",
      }),
    ]);
    await Promise.all([first.run, second.run].filter((run) => run !== null));

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect((first.body as { jobId: string }).jobId).toBe((second.body as { jobId: string }).jobId);
    expect(spy.calls).toHaveLength(1);
    const running = registry.list().filter((job) => job.status === "done");
    expect(running).toHaveLength(1);
  });

  it("records an unknown charge when the job is cancelled after the send", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);
    const job = await registry.create("speech");
    store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: job.id });
    spy.calls.length = 0;

    const spyWithCancel: SpeechProvider = {
      ...spy.provider,
      async synthesize(request) {
        await registry.cancel(job.id);
        spy.calls.push(request);
        throw new AiError("request-failed", "cancelled after send");
      },
    };

    await runSpeechJob({ registry, store, provider: spyWithCancel }, { jobId: job.id });

    expect(registry.get(job.id)?.status).toBe("cancelled");
    const [key] = store.claimConfirmedBatch(job.id).requestKeys;
    expect(requestRow(project, key!)).toMatchObject({
      status: "failed",
      charge_state: "unknown",
    });
  });

  it("stops before the next send when cancellation arrives during a successful part", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");

    const provider: SpeechProvider = {
      ...spy.provider,
      async synthesize(request, options) {
        spy.calls.push(request);
        await registry.cancel(job.id);
        const result = await createFakeSpeechProvider({ durationSeconds: 0.25 }).synthesize(
          request,
          options,
        );
        return { ...result, usageCharacters: 6 };
      },
    };

    await runSpeechJob({ registry, store, provider }, { jobId: job.id });

    expect(spy.calls).toHaveLength(1);
    expect(requestRow(project, confirmed.requestKeys[0]!)).toMatchObject({
      status: "failed",
      charge_state: "unknown",
    });
    expect(requestRow(project, confirmed.requestKeys[1]!)).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
    });
  });

  it("reports the recorded charge in the job result", async () => {
    const spy = spyProvider({ id: "minimax", usage: () => 6 });
    const { project, store, registry } = await setup({ provider: spy.provider, live: true });
    const quote = quotePreview(store, project, ["Hello."]);

    const outcome = await confirmAndRun({
      registry,
      store,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });

    const job = registry.get((outcome.body as { jobId: string }).jobId);
    expect(job?.status).toBe("done");
    expect(job?.result).toMatchObject({
      charged: true,
      assets: [{ durationSeconds: 0.25 }],
    });
    const key = (outcome.body as { requestKeys: string[] }).requestKeys[0]!;
    expect(requestRow(project, key)).toMatchObject({
      status: "ready",
      charge_state: "charged",
      usage_characters: 6,
      cost_usd: 0.06,
    });
  });

  it("stops before the next send when reported usage exceeds the confirmed part", async () => {
    const spy = spyProvider({ id: "minimax", usage: () => 10_000 });
    const { project, store, registry } = await setup({ provider: spy.provider, live: true });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");

    await runSpeechJob({ registry, store, provider: spy.provider }, { jobId: job.id });

    expect(spy.calls).toHaveLength(1);
    expect(requestRow(project, confirmed.requestKeys[0]!)).toMatchObject({
      status: "ready",
      error_code: "unexpected-usage",
    });
    expect(requestRow(project, confirmed.requestKeys[1]!)).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
    });
    expect(registry.get(job.id)?.status).toBe("failed");
  });

  it("stops before any send when the script context changed after confirmation", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");

    saveEditor(project, ["Changed."]);

    await runSpeechJob({ registry, store, provider: spy.provider }, { jobId: job.id });

    expect(spy.calls).toHaveLength(0);
    for (const key of confirmed.requestKeys) {
      expect(requestRow(project, key)).toMatchObject({
        status: "failed",
        charge_state: "none",
        error_code: "not-sent",
      });
    }
    expect(registry.get(job.id)?.status).toBe("failed");
    expect(registry.get(job.id)?.error).toMatch(/changed/i);
  });

  it("claims a part once and never reuses the claim", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;

    const claim = store.claimSend({ requestKey: key, jobId: job.id });
    expect(claim.text).toBe("Hello.");
    expect(() => store.claimSend({ requestKey: key, jobId: job.id })).toThrow(SpeechStoreError);
    expect(spy.calls).toHaveLength(0);
  });

  it("allows one new claim only after a fresh quote and confirmation", async () => {
    const spy = spyProvider();
    const { project, store } = await setup({ provider: spy.provider });
    const firstQuote = quotePreview(store, project, ["Hello."]);
    const first = store.confirm({
      quoteId: firstQuote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (first.status !== "job") throw new Error("expected a job");
    const key = first.requestKeys[0]!;
    store.claimSend({ requestKey: key, jobId: "job-1" });
    store.failRequest({
      requestKey: key,
      jobId: "job-1",
      chargeState: "unknown",
      errorCode: "interrupted",
    });

    const secondQuote = quotePreview(store, project, ["Hello."]);
    const second = store.confirm({
      quoteId: secondQuote.quoteId!,
      confirmationId: "c2",
      jobId: "job-2",
    });
    if (second.status !== "job") throw new Error("expected a job");

    expect(store.claimSend({ requestKey: key, jobId: "job-2" }).requestKey).toBe(key);
    expect(() => store.claimSend({ requestKey: key, jobId: "job-2" })).toThrow(SpeechStoreError);
    expect(spy.calls).toHaveLength(0);
  });

  it("refuses an out-of-order claim until the earlier part is ready", async () => {
    const spy = spyProvider();
    const { project, store } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const jobId = "job-order";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const first = confirmed.requestKeys[0]!;
    const second = confirmed.requestKeys[1]!;

    storeError(() => store.claimSend({ requestKey: second, jobId }), "prior-incomplete");
    expect(requestRow(project, second)?.sent_at).toBeNull();

    const claim = store.claimSend({ requestKey: first, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    await store.publish({ requestKey: first, jobId, result });

    expect(store.claimSend({ requestKey: second, jobId }).requestKey).toBe(second);
  });

  it("refuses a later claim when an earlier part failed", async () => {
    const spy = spyProvider();
    const { project, store } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const jobId = "job-failed";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const first = confirmed.requestKeys[0]!;
    const second = confirmed.requestKeys[1]!;

    store.claimSend({ requestKey: first, jobId });
    store.failRequest({ requestKey: first, jobId, chargeState: "none" });
    storeError(() => store.claimSend({ requestKey: second, jobId }), "prior-incomplete");
    expect(requestRow(project, second)?.sent_at).toBeNull();
  });

  it("refuses a later claim when an earlier part has an unknown charge", async () => {
    const spy = spyProvider();
    const { project, store } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const jobId = "job-unknown";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const first = confirmed.requestKeys[0]!;
    const second = confirmed.requestKeys[1]!;

    store.claimSend({ requestKey: first, jobId });
    store.failRequest({
      requestKey: first,
      jobId,
      chargeState: "unknown",
      errorCode: "interrupted",
    });
    storeError(() => store.claimSend({ requestKey: second, jobId }), "unknown-charge");
    expect(requestRow(project, second)?.sent_at).toBeNull();
  });

  it("refuses a later claim when an earlier part exceeded its own bound", async () => {
    const spy = spyProvider({ id: "minimax", usage: () => 10_000 });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const jobId = "job-over";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const first = confirmed.requestKeys[0]!;
    const second = confirmed.requestKeys[1]!;

    const claim = store.claimSend({ requestKey: first, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    await store.publish({ requestKey: first, jobId, result });

    storeError(() => store.claimSend({ requestKey: second, jobId }), "unexpected-usage");
    expect(requestRow(project, second)?.sent_at).toBeNull();
  });

  it("releases every unsent claim when cancellation lands during progress", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");

    const gated = Object.assign(Object.create(registry) as JobRegistry, {
      progress: async (id: string) => {
        await registry.cancel(id);
        throw new JobError("illegal-transition", "cancelled during progress");
      },
    });

    await runSpeechJob({ registry: gated, store, provider: spy.provider }, { jobId: job.id });

    for (const key of confirmed.requestKeys) {
      expect(requestRow(project, key)).toMatchObject({
        status: "failed",
        charge_state: "none",
        error_code: "not-sent",
      });
    }
    expect(spy.calls).toHaveLength(0);
    expect(registry.get(job.id)?.status).toBe("cancelled");
  });

  it("cancels before claim when a successful progress call is cancelled asynchronously", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");

    const gated = Object.assign(Object.create(registry) as JobRegistry, {
      progress: async (id: string) => {
        await registry.cancel(id);
        return registry.get(id)!;
      },
    });

    await runSpeechJob({ registry: gated, store, provider: spy.provider }, { jobId: job.id });

    expect(spy.calls).toHaveLength(0);
    for (const key of confirmed.requestKeys) {
      expect(requestRow(project, key)).toMatchObject({
        status: "failed",
        charge_state: "none",
        error_code: "not-sent",
      });
      expect(requestRow(project, key)?.sent_at).toBeNull();
    }
    expect(registry.get(job.id)?.status).toBe("cancelled");
  });

  it("fails a stale publication, keeps the charge and bytes, and never retries", async () => {
    const projectRef: { current: TestProject | null } = { current: null };
    const spy = spyProvider({
      id: "minimax",
      usage: () => 6,
      onSynthesize: () => {
        if (projectRef.current === null) throw new Error("no project");
        saveEditor(projectRef.current, ["Changed."]);
      },
    });
    const env = await setup({ provider: spy.provider, live: true });
    projectRef.current = env.project;
    const project = env.project;
    const quote = quotePreview(env.store, project, ["Hello."]);
    const outcome = await confirmAndRun({
      registry: env.registry,
      store: env.store,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });
    const jobId = (outcome.body as { jobId: string }).jobId;
    expect(env.registry.get(jobId)?.status).toBe("failed");
    expect(env.registry.get(jobId)?.result).toBeNull();

    const key = (outcome.body as { requestKeys: string[] }).requestKeys[0]!;
    const row = requestRow(project, key)!;
    expect(row).toMatchObject({
      status: "failed",
      charge_state: "charged",
      error_code: "stale-context",
      failure_revision: 1,
    });
    expect(row.cost_usd).toBeCloseTo(0.06);
    expect(typeof row.asset_id).toBe("string");
    expect(
      existsSync(path.join(project.root, "assets", "speech", `${String(row.asset_id)}.wav`)),
    ).toBe(true);
    const db = raw(project);
    try {
      expect(
        db
          .prepare("SELECT provider, kind FROM speech_assets WHERE asset_id = ?")
          .get(String(row.asset_id)),
      ).toMatchObject({ provider: "minimax", kind: "provider" });
    } finally {
      db.close();
    }
    expect(spy.calls).toHaveLength(1);

    const fresh = quotePreview(env.store, project, ["Hello."]);
    expect(fresh.cached).toBe(false);
    expect(fresh.parts[0]?.cached).toBe(false);
    expect(fresh.priceCents).toBeGreaterThan(0);
    expect(spy.calls).toHaveLength(1);
  });

  it("refuses an obsolete voice after synthesis and keeps the audit row", async () => {
    const projectRef: { current: TestProject | null } = { current: null };
    const spy = spyProvider({
      id: "minimax",
      usage: () => 6,
      onSynthesize: () => {
        if (projectRef.current === null) throw new Error("no project");
        const db = raw(projectRef.current);
        try {
          db.prepare("UPDATE project SET voice_id = 'voice-2'").run();
        } finally {
          db.close();
        }
      },
    });
    const env = await setup({ provider: spy.provider, live: true });
    projectRef.current = env.project;
    const project = env.project;
    const quote = quotePreview(env.store, project, ["Hello."]);
    const outcome = await confirmAndRun({
      registry: env.registry,
      store: env.store,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });
    const jobId = (outcome.body as { jobId: string }).jobId;
    expect(env.registry.get(jobId)?.status).toBe("failed");
    expect(env.registry.get(jobId)?.result).toBeNull();

    const key = (outcome.body as { requestKeys: string[] }).requestKeys[0]!;
    const row = requestRow(project, key)!;
    expect(row).toMatchObject({
      status: "failed",
      charge_state: "charged",
      error_code: "stale-context",
      failure_revision: 1,
    });
    expect(row.cost_usd).toBeCloseTo(0.06);
    expect(typeof row.asset_id).toBe("string");
    expect(
      existsSync(path.join(project.root, "assets", "speech", `${String(row.asset_id)}.wav`)),
    ).toBe(true);
    const db = raw(project);
    try {
      expect(
        db
          .prepare("SELECT provider, kind FROM speech_assets WHERE asset_id = ?")
          .get(String(row.asset_id)),
      ).toMatchObject({ provider: "minimax", kind: "provider" });
    } finally {
      db.close();
    }
    expect(spy.calls).toHaveLength(1);

    const fresh = quotePreview(env.store, project, ["Hello."]);
    expect(fresh.cached).toBe(false);
    expect(fresh.parts[0]?.cached).toBe(false);
    expect(fresh.priceCents).toBeGreaterThan(0);
    expect(spy.calls).toHaveLength(1);
  });

  it("invalidates an earlier quote after a failure at the same clock time", async () => {
    const spy = spyProvider();
    const { project, store } = await setup({ provider: spy.provider });
    const earlier = quotePreview(store, project, ["Hello."]);
    const later = quotePreview(store, project, ["Hello."]);
    const jobId = "job-earlier";
    const confirmed = store.confirm({
      quoteId: later.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;

    store.claimSend({ requestKey: key, jobId });
    store.failRequest({ requestKey: key, jobId, chargeState: "none" });

    storeError(
      () =>
        store.confirm({
          quoteId: earlier.quoteId!,
          confirmationId: "c2",
          jobId: "job-2",
        }),
      "quote-stale",
    );

    const fresh = quotePreview(store, project, ["Hello."]);
    const retry = store.confirm({
      quoteId: fresh.quoteId!,
      confirmationId: "c3",
      jobId: "job-3",
    });
    expect(retry.status).toBe("job");
  });

  it("stores the confirmed pricing revision when a claim starts", async () => {
    const spy = spyProvider({ id: "minimax" });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    quotePreview(store, project, ["Hello."]);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.02,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    const second = quotePreview(store, project, ["Hello."]);
    const confirmed = store.confirm({
      quoteId: second.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    expect(requestRow(project, confirmed.requestKeys[0]!)?.pricing_revision).toBe(2);
  });

  it("persists the actual voice fee incurred", async () => {
    const spy = spyProvider({ id: "minimax", usage: () => 6, voiceFeeIncurred: true });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.01,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    const quote = quotePreview(store, project, ["Hello."]);
    const jobId = "job-fee";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;
    const claim = store.claimSend({ requestKey: key, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    const outcome = await store.publish({ requestKey: key, jobId, result });

    expect(outcome.stopBatch).toBe(false);
    expect(requestRow(project, key)).toMatchObject({
      status: "ready",
      charge_state: "charged",
      voice_fee_incurred: 1,
      usage_characters: 6,
    });
    expect(requestRow(project, key)?.cost_usd).toBeCloseTo(0.07);
  });

  it("keeps the original quote while a ready part reports cached and zero", async () => {
    const spy = spyProvider({ id: "minimax" });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    const earlier = quotePreview(store, project, ["Hello."]);
    const later = quotePreview(store, project, ["Hello."]);
    const jobId = "job-ready";
    const confirmed = store.confirm({
      quoteId: later.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;
    const claim = store.claimSend({ requestKey: key, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    await store.publish({ requestKey: key, jobId, result });

    const ready = store.confirm({
      quoteId: earlier.quoteId!,
      confirmationId: "c2",
      jobId: "job-2",
    });
    expect(ready).toMatchObject({ status: "ready", confirmedPriceCents: 0 });
    expect(ready.status === "ready" ? ready.parts[0] : null).toMatchObject({
      cached: true,
      priceCents: 0,
    });
    const replay = store.confirm({
      quoteId: earlier.quoteId!,
      confirmationId: "c2",
      jobId: "job-3",
    });
    expect(replay).toEqual(ready);

    const db = raw(project);
    try {
      expect(
        db
          .prepare(
            "SELECT price_cents, cached, confirmed_price_cents FROM speech_quote_parts WHERE quote_id = ? AND request_key = ?",
          )
          .get(earlier.quoteId!, earlier.parts[0]!.requestKey),
      ).toMatchObject({ price_cents: earlier.parts[0]!.priceCents, cached: 0, confirmed_price_cents: 0 });
    } finally {
      db.close();
    }
  });

  it("replays the same confirmed amount after later usage", async () => {
    const spy = spyProvider({ id: "minimax", usage: () => 6 });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    const quote = quotePreview(store, project, ["Hello."]);
    const jobId = "job-replay";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;
    const claim = store.claimSend({ requestKey: key, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    await store.publish({ requestKey: key, jobId, result });

    expect(
      store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-other" }),
    ).toEqual(confirmed);
    expect(quoteRow(project, quote.quoteId!)?.confirmed_price_cents).toBe(
      confirmed.status === "job" ? confirmed.confirmedPriceCents : -1,
    );
  });

  it("does not consume a quote or start a job when the key is missing at confirm", async () => {
    const spy = spyProvider({ id: "minimax" });
    const { project, store, registry } = await setup({ provider: spy.provider, live: true });
    const quote = quotePreview(store, project, ["Hello."]);
    const missingStore = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "1" },
      configured: false,
      now: () => NOW,
    });

    await expect(
      startSpeechConfirmation({
        registry,
        store: missingStore,
        provider: spy.provider,
        quoteId: quote.quoteId!,
        confirmationId: "c1",
      }),
    ).rejects.toMatchObject({ code: "not-configured" });

    expect(quoteRow(project, quote.quoteId!)).toMatchObject({ consumed_at: null, job_id: null });
    const key = quote.parts[0]!.requestKey;
    expect(requestRow(project, key)).toMatchObject({ status: "reserved", sent_at: null });
    expect(spy.calls).toHaveLength(0);
    expect(
      registry.list().some((job) => job.status === "queued" || job.status === "running"),
    ).toBe(false);

    expect(
      store.confirm({ quoteId: quote.quoteId!, confirmationId: "c2", jobId: "job-2" }).status,
    ).toBe("job");
  });

  it("serves a cache hit without provider configuration", async () => {
    const spy = spyProvider({ id: "minimax" });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    const saved = saveEditor(project, ["Hello."]);
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    const jobId = "job-cache";
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;
    const claim = store.claimSend({ requestKey: key, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    await store.publish({ requestKey: key, jobId, result });

    const noKey = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "1" },
      configured: false,
      now: () => NOW,
    });
    const cached = noKey.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    expect(cached).toMatchObject({ quoteId: null, cached: true });
  });

  it("confirms an already-ready quote without provider configuration", async () => {
    const spy = spyProvider({ id: "minimax" });
    const { project, store } = await setup({ provider: spy.provider, live: true });
    const earlier = quotePreview(store, project, ["Hello."]);
    const later = quotePreview(store, project, ["Hello."]);
    const jobId = "job-ready";
    const confirmed = store.confirm({
      quoteId: later.quoteId!,
      confirmationId: "c1",
      jobId,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;
    const claim = store.claimSend({ requestKey: key, jobId });
    const result = await spy.provider.synthesize(
      {
        text: claim.text,
        voiceId: claim.voiceId,
        language: claim.language,
        settings: JSON.parse(claim.settingsJson),
      },
      {},
    );
    await store.publish({ requestKey: key, jobId, result });

    const noKey = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "1" },
      configured: false,
      now: () => NOW,
    });
    const ready = noKey.confirm({
      quoteId: earlier.quoteId!,
      confirmationId: "c2",
      jobId: "job-early",
    });
    expect(ready).toMatchObject({ status: "ready", confirmedPriceCents: 0 });
    expect(quoteRow(project, earlier.quoteId!)).toMatchObject({
      consumed_at: expect.any(String),
      job_id: null,
    });
  });

  it("recovers an unsent running row with no charge and a sent row as unknown", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello.", "World."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const first = confirmed.requestKeys[0]!;
    const second = confirmed.requestKeys[1]!;

    const db = raw(project);
    try {
      db.prepare(
        "UPDATE speech_requests SET sent_at = ?, updated_at = ? WHERE request_key = ?",
      ).run(NOW.toISOString(), "2026-11-30T09:00:00.000Z", first);
      db.prepare("UPDATE speech_requests SET updated_at = ? WHERE request_key = ?").run(
        "2026-11-30T09:00:00.000Z",
        second,
      );
    } finally {
      db.close();
    }

    expect(store.recoverStaleRunning()).toBe(2);
    expect(requestRow(project, first!)).toMatchObject({
      status: "failed",
      charge_state: "unknown",
      error_code: "interrupted",
    });
    expect(requestRow(project, second!)).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
    });
  });

  it("records charged when the publication fails after a successful provider answer", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);
    const failing: SpeechStore = {
      ...store,
      async publish() {
        throw new Error("disk full");
      },
    };

    const outcome = await startSpeechConfirmation({
      registry,
      store: failing,
      provider: spy.provider,
      quoteId: quote.quoteId!,
      confirmationId: "c1",
    });
    await outcome.run;

    const key = (outcome.body as { requestKeys: string[] }).requestKeys[0]!;
    expect(requestRow(project, key)).toMatchObject({
      status: "failed",
      charge_state: "charged",
    });
    expect(registry.get((outcome.body as { jobId: string }).jobId)?.status).toBe("failed");
  });

  it("refuses a claim from a different provider identity", async () => {
    const spy = spyProvider();
    const { project, store, registry } = await setup({ provider: spy.provider });
    const quote = quotePreview(store, project, ["Hello."]);
    const job = await registry.create("speech");
    store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: job.id });

    const other: SpeechProvider = { ...spy.provider, id: "minimax" };
    await runSpeechJob({ registry, store, provider: other }, { jobId: job.id });

    expect(spy.calls).toHaveLength(0);
    expect(registry.get(job.id)?.status).toBe("failed");
    const key = store.claimConfirmedBatch(job.id).requestKeys[0]!;
    expect(requestRow(project, key)).toMatchObject({
      status: "failed",
      charge_state: "none",
    });
    expect(requestRow(project, key)?.sent_at).toBeNull();
  });
});

function fakeRequest(body: unknown, method = "POST", url = "/api/speech/quote"): IncomingMessage {
  return { method, url, headers: { host: "127.0.0.1" }, body } as unknown as IncomingMessage;
}

function fakeResponse() {
  let status = 200;
  let text = "";
  const headers: Record<string, string> = {};
  return {
    get statusCode() {
      return status;
    },
    set statusCode(value: number) {
      status = value;
    },
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    end(value?: string) {
      text = value ?? "";
    },
    get status() {
      return status;
    },
    get body(): unknown {
      return text === "" ? null : JSON.parse(text);
    },
    headers,
  } as unknown as ServerResponse & {
    status: number;
    body: unknown;
    headers: Record<string, string>;
  };
}

const registryRef = vi.hoisted(() => ({
  current: null as JobRegistry | null,
}));

vi.mock("./registry", () => ({
  getJobRegistry: async () => {
    if (registryRef.current === null) throw new Error("no test registry");
    return registryRef.current;
  },
}));

async function previewBody(project: TestProject, texts: readonly string[]) {
  const saved = saveEditor(project, texts);
  return {
    root: project.root,
    purpose: "preview",
    language: "en",
    scriptRevision: saved.scriptRevision,
    beats: saved.beats,
  };
}

async function waitForJob(registry: JobRegistry, jobId: string) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const job = registry.get(jobId);
    if (job !== undefined && job.status !== "queued" && job.status !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${jobId} did not finish`);
}

describe("speech routes", () => {
  it("quotes without a provider call and confirms the only sender", async () => {
    const spy = spyProvider();
    const project = projectWithVoice();
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    registryRef.current = registry;
    setSpeechProviderForTests(spy.provider);

    const quoteResponse = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), quoteResponse);
    expect(quoteResponse.status).toBe(200);
    const quoted = quoteResponse.body as { quoteId: string };
    expect(quoted.quoteId).toBeTruthy();
    expect(spy.calls).toHaveLength(0);

    const confirmResponse = fakeResponse();
    await confirmHandler(
      fakeRequest({
        root: project.root,
        quoteId: quoted.quoteId,
        confirmationId: "c1",
      }),
      confirmResponse,
    );
    expect(confirmResponse.status).toBe(202);
    const confirmed = confirmResponse.body as { jobId: string };
    expect((await waitForJob(registry, confirmed.jobId)).status).toBe("done");
    expect(spy.calls).toHaveLength(1);
  });

  it("returns the same job for a repeated confirmation", async () => {
    const spy = spyProvider();
    const project = projectWithVoice();
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    registryRef.current = registry;
    setSpeechProviderForTests(spy.provider);

    const quoteResponse = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), quoteResponse);
    const quoteId = (quoteResponse.body as { quoteId: string }).quoteId;
    const body = { root: project.root, quoteId, confirmationId: "c1" };

    const first = fakeResponse();
    await confirmHandler(fakeRequest(body), first);
    const second = fakeResponse();
    await confirmHandler(fakeRequest(body), second);

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect((second.body as { jobId: string }).jobId).toBe((first.body as { jobId: string }).jobId);
    expect((await waitForJob(registry, (first.body as { jobId: string }).jobId)).status).toBe(
      "done",
    );
    expect(spy.calls).toHaveLength(1);
  });

  it("sends one provider call for concurrent confirmations", async () => {
    const spy = spyProvider();
    const project = projectWithVoice();
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    registryRef.current = registry;
    setSpeechProviderForTests(spy.provider);

    const quoteResponse = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), quoteResponse);
    const quoteId = (quoteResponse.body as { quoteId: string }).quoteId;
    const body = { root: project.root, quoteId, confirmationId: "c1" };

    const first = fakeResponse();
    const second = fakeResponse();
    await Promise.all([
      confirmHandler(fakeRequest(body), first),
      confirmHandler(fakeRequest(body), second),
    ]);

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const jobId = (first.body as { jobId: string }).jobId;
    expect((second.body as { jobId: string }).jobId).toBe(jobId);
    expect((await waitForJob(registry, jobId)).status).toBe("done");
    expect(spy.calls).toHaveLength(1);
  });

  it("serves a cache hit without quote, confirmation or a provider call", async () => {
    const spy = spyProvider();
    const project = projectWithVoice();
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    registryRef.current = registry;
    const store = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "0" },
      now: () => NOW,
    });
    const quote = quotePreview(store, project, ["Hello."]);
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;
    store.claimSend({ requestKey: key, jobId: "job-1" });
    const result = await spy.provider.synthesize(
      { text: "Hello.", voiceId: "voice-1", language: "en" },
      {},
    );
    await store.publish({ requestKey: key, jobId: "job-1", result });
    spy.calls.length = 0;

    setSpeechProviderForTests(spy.provider);
    const response = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), response);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ quoteId: null, cached: true });
    expect(spy.calls).toHaveLength(0);
  });

  it("refuses a malformed body and a missing language", async () => {
    const project = projectWithVoice();
    registryRef.current = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    setSpeechProviderForTests(spyProvider().provider);

    const noRoot = fakeResponse();
    await quoteHandler(fakeRequest({ purpose: "preview" }), noRoot);
    expect(noRoot.status).toBe(400);

    const auto = fakeResponse();
    await quoteHandler(
      fakeRequest({ ...(await previewBody(project, ["Hello."])), language: "auto" }),
      auto,
    );
    expect(auto.status).toBe(422);
    expect(auto.body).toMatchObject({ code: "language-required" });

    const badPurpose = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, purpose: "other" }), badPurpose);
    expect(badPurpose.status).toBe(422);
  });

  it("refuses confirm for an unknown quote and a malformed body", async () => {
    registryRef.current = await JobRegistry.open(createMemoryJobStore(), () => NOW);

    const unknown = fakeResponse();
    await confirmHandler(
      fakeRequest({ root: projectWithVoice().root, quoteId: "missing", confirmationId: "c1" }),
      unknown,
    );
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ code: "quote-mismatch" });

    const malformed = fakeResponse();
    await confirmHandler(
      fakeRequest({ root: "/tmp", quoteId: "", confirmationId: "c1" }),
      malformed,
    );
    expect(malformed.status).toBe(400);
  });

  it("serves live-disabled by default and not-configured when the key is missing", async () => {
    const project = projectWithVoice();
    registryRef.current = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    setSpeechProviderForTests(null);
    vi.stubEnv("SPEECH_PROVIDER", "");
    vi.stubEnv("SPEECH_LIVE", "0");
    vi.stubEnv("MINIMAX_API_KEY", "");

    const disabled = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), disabled);
    expect(disabled.status).toBe(409);
    expect(disabled.body).toMatchObject({ code: "live-disabled" });

    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.01,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    vi.stubEnv("SPEECH_LIVE", "1");
    const missing = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), missing);
    expect(missing.status).toBe(503);
    expect(missing.body).toMatchObject({ error: expect.stringMatching(/API key/i) });
    expect(countRows(project, "speech_quotes")).toBe(0);
    expect(countRows(project, "speech_requests")).toBe(0);

    vi.unstubAllEnvs();
  });

  it("recovers interrupted claims once and leaves an active job alone", async () => {
    const spy = spyProvider();
    const project = projectWithVoice();
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    registryRef.current = registry;
    setSpeechProviderForTests(spy.provider);

    const first = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), first);
    expect(first.status).toBe(200);

    const store = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "0" },
      now: () => NOW,
    });
    const quote = quotePreview(store, project, ["World."]);
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    const key = confirmed.requestKeys[0]!;

    const db = raw(project);
    try {
      db.prepare("UPDATE speech_requests SET updated_at = ? WHERE request_key = ?").run(
        "2026-11-30T09:00:00.000Z",
        key,
      );
    } finally {
      db.close();
    }

    const second = fakeResponse();
    await quoteHandler(fakeRequest(await previewBody(project, ["Hello."])), second);
    expect(second.status).toBe(200);
    expect(requestRow(project, key)).toMatchObject({ status: "running" });

    expect(store.recoverStaleRunning({ activeJobIds: [job.id], olderThanMs: 0 })).toBe(0);
    expect(requestRow(project, key)).toMatchObject({ status: "running" });

    expect(store.recoverStaleRunning({ olderThanMs: 0 })).toBe(1);
    expect(requestRow(project, key)).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
    });
  });
});
