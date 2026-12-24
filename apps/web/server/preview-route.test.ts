import { createHash } from "node:crypto";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { VOICE_CONSENT_SENTENCE, hashScriptSnapshot } from "@verbal/core/project-db";
import { createFakeSpeechProvider, type SpeechProvider, type SpeechRequest, type SpeechResult } from "@verbal/ai";
import { canonicalJson } from "@verbal/storyboard/hash";
import { scriptSnapshot } from "@verbal/takes";
import {
  approveSpeechLanguage,
  setSpeechPricing,
} from "./speech-pricing";
import { createSpeechStore, type SpeechStore } from "./speech-store";
import { runSpeechJob } from "./speech-job";
import {
  setPreviewBuildStarterForTests,
  type PreviewBuildRequest,
} from "../pages/api/preview/build";
import quoteHandler from "../pages/api/preview/quote";
import buildHandler from "../pages/api/preview/build";
import { setSpeechProviderForTests } from "./speech-provider";
import { makeTestProject, seedDraftTake, type TestProject } from "./test-project";

const NOW = new Date("2026-11-30T10:00:00.000Z");
const MODEL = "speech-2.8-hd";
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  setSpeechProviderForTests(null);
  setPreviewBuildStarterForTests(null);
  vi.unstubAllEnvs();
});

function giveVoice(project: TestProject): void {
  const db = project.open();
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => NOW);
  } finally {
    db.close();
  }
}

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

function saveEditor(
  project: TestProject,
  texts: readonly string[],
  settings: Record<string, unknown> = {},
) {
  const script = texts.join("\n");
  const snapshot = scriptSnapshot(script);
  const settingsJson = canonicalJson(settings);
  const settingsHash = createHash("sha256").update(settingsJson).digest("hex");
  const scriptRevision = hashScriptSnapshot(snapshot.snapshotJson);
  const db = project.open();
  try {
    db.saveEditorScript({
      scriptText: script,
      snapshotJson: snapshot.snapshotJson,
      scriptRevision,
      speechSettingsJson: settingsJson,
      settingsHash,
    });
  } finally {
    db.close();
  }
  return {
    scriptRevision,
    settingsHash,
    beats: snapshot.beats.map((beat) => ({ beatId: beat.id, text: beat.text })),
  };
}

function raw(project: TestProject): DatabaseSync {
  return new DatabaseSync(path.join(project.root, "project.db"));
}

function fakeRequest(body: unknown, method = "POST"): IncomingMessage {
  return { method, url: "/api/preview", headers: { host: "127.0.0.1" }, body } as unknown as IncomingMessage;
}

function fakeResponse() {
  let status = 200;
  let text = "";
  return {
    get statusCode() {
      return status;
    },
    set statusCode(value: number) {
      status = value;
    },
    setHeader() {
      return undefined;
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
  } as unknown as ServerResponse & { status: number; body: unknown };
}

type Spy = { provider: SpeechProvider; calls: SpeechRequest[] };

function spyProvider(
  options: { fail?: (index: number) => Error | null; id?: "fake" | "minimax" } = {},
): Spy {
  const base = createFakeSpeechProvider({ durationSeconds: 0.25 });
  const calls: SpeechRequest[] = [];
  const provider: SpeechProvider = {
    id: options.id ?? "fake",
    estimateCost: () => 0,
    async synthesize(request, providerOptions): Promise<SpeechResult> {
      const index = calls.length;
      calls.push(request);
      const failure = options.fail?.(index) ?? null;
      if (failure !== null) throw failure;
      const result = await base.synthesize(request, providerOptions);
      return {
        ...result,
        usageCharacters: 6,
        voiceFeeIncurred: false,
      };
    },
  };
  return { provider, calls };
}

function makeStore(project: TestProject, provider: SpeechProvider = createFakeSpeechProvider()) {
  return createSpeechStore({
    root: project.root,
    provider,
    model: MODEL,
    env: { SPEECH_LIVE: "1" },
    now: () => NOW,
  });
}

async function publishAllExcept(
  store: SpeechStore,
  project: TestProject,
  texts: readonly string[],
  skip: number,
  synthesizer: SpeechProvider = createFakeSpeechProvider({ durationSeconds: 0.25 }),
): Promise<{ keys: string[] }> {
  const saved = saveEditor(project, texts);
  const quote = store.quote({
    purpose: "preview",
    language: "en",
    scriptRevision: saved.scriptRevision,
    beats: saved.beats,
  });
  const confirmed = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: "c1",
    jobId: "job-1",
  });
  if (confirmed.status !== "job") throw new Error("expected a job");
  const db = raw(project);
  let textByKey: Record<string, string> = {};
  try {
    const rows = db.prepare("SELECT request_key, text FROM speech_requests").all() as {
      request_key: string;
      text: string;
    }[];
    textByKey = Object.fromEntries(rows.map((row) => [row.request_key, row.text]));
  } finally {
    db.close();
  }
  for (const [index, key] of confirmed.requestKeys.entries()) {
    if (index === skip) {
      store.failRequest({ requestKey: key, jobId: "job-1", chargeState: "none" });
      continue;
    }
    const result = await synthesizer.synthesize(
      { text: textByKey[key] ?? "Hello.", voiceId: "voice-1", language: "en" },
      {},
    );
    await store.publish({
      requestKey: key,
      jobId: "job-1",
      result: { ...result, usageCharacters: 6, voiceFeeIncurred: false },
    });
  }
  return { keys: confirmed.requestKeys };
}

describe("preview quote route", () => {
  it("quotes the current editor snapshot without a provider call", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello.", "Hello.", "World."]);
    const spy = spyProvider();
    setSpeechProviderForTests(spy.provider);

    const response = fakeResponse();
    await quoteHandler(
      fakeRequest({
        root: project.root,
        language: "en",
        scriptRevision: saved.scriptRevision,
        beats: saved.beats,
      }),
      response,
    );

    expect(response.status).toBe(200);
    const body = response.body as {
      quoteId: string;
      state: string;
      parts: { requestKey: string }[];
    };
    expect(body.quoteId).toBeTruthy();
    expect(body.state).toBe("quoted");
    expect(body.parts).toHaveLength(2);
    expect(spy.calls).toHaveLength(0);
    const db = raw(project);
    try {
      const beats = db
        .prepare("SELECT ordinal, beat_id, request_key FROM speech_quote_beats ORDER BY ordinal")
        .all() as { ordinal: number; beat_id: string; request_key: string }[];
      expect(beats.map((beat) => beat.beat_id)).toEqual(["b0", "b1", "b2"]);
      expect(beats[0]?.request_key).toBe(beats[1]?.request_key);
      const parts = db.prepare("SELECT text, characters, price_cents, cached FROM speech_quote_parts").all();
      expect(parts).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("keeps a per-beat speed override in the quoted request keys", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello.", "Hello."]);
    setSpeechProviderForTests(spyProvider().provider);

    const response = fakeResponse();
    await quoteHandler(
      fakeRequest({
        root: project.root,
        language: "en",
        scriptRevision: saved.scriptRevision,
        beats: saved.beats.map((beat, index) =>
          index === 1 ? { ...beat, settings: { speed: 1.25 } } : beat,
        ),
      }),
      response,
    );

    expect(response.status).toBe(200);
    const body = response.body as { parts: { requestKey: string; settingsJson?: string }[] };
    expect(body.parts).toHaveLength(2);
    expect(body.parts[0]?.requestKey).not.toBe(body.parts[1]?.requestKey);
    const db = raw(project);
    try {
      const settings = db
        .prepare("SELECT settings_json FROM speech_quote_parts ORDER BY first_ordinal")
        .all() as { settings_json: string }[];
      expect(JSON.parse(settings[1]!.settings_json)).toMatchObject({ speed: 1.25 });
    } finally {
      db.close();
    }
  });

  it("states that live is off and still gives a price with the fake provider", async () => {
    const project = projectWithVoice();
    saveEditor(project, ["Hello."]);
    setSpeechProviderForTests(spyProvider().provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const body = response.body as {
      priceCents: number;
      liveEnabled: boolean;
      liveNotice: string | null;
    };
    expect(typeof body.priceCents).toBe("number");
    expect(body.liveEnabled).toBe(false);
    expect(body.liveNotice).toMatch(/^Live speech is off\./);
  });

  it("answers an all-cached batch with no quote and no confirmation", async () => {
    const project = projectWithVoice();
    const store = makeStore(project);
    await publishAllExcept(store, project, ["Hello."], -1);
    setSpeechProviderForTests(spyProvider().provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const body = response.body as {
      quoteId: string | null;
      state: string;
      priceCents: number;
      parts: { cached: boolean }[];
    };
    expect(body.quoteId).toBeNull();
    expect(body.state).toBe("all-cached");
    expect(body.priceCents).toBe(0);
    expect(body.parts.every((part) => part.cached)).toBe(true);
    const db = raw(project);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM speech_quotes").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("prices each distinct missing part with its own first-use fee", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    const project = projectWithVoice();
    saveEditor(project, ["Hello.", "World."]);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const spy = spyProvider({ id: "minimax" });
    setSpeechProviderForTests(spy.provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const body = response.body as {
      parts: { characters: number; priceCents: number; cached: boolean }[];
      priceCents: number;
    };
    expect(body.parts).toHaveLength(2);
    for (const part of body.parts) {
      expect(part.cached).toBe(false);
      expect(part.priceCents).toBe(Math.ceil(part.characters * 0.0001 * 100 + 1));
    }
    expect(body.priceCents).toBe(body.parts.reduce((sum, part) => sum + part.priceCents, 0));
    expect(spy.calls).toHaveLength(0);
  });

  it("excludes cached beats from the price", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    const project = projectWithVoice();
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const spy = spyProvider({ id: "minimax" });
    const store = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "1" },
      now: () => NOW,
    });
    await publishAllExcept(store, project, ["Hello.", "World."], 1);
    setSpeechProviderForTests(spy.provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const body = response.body as {
      parts: { cached: boolean; priceCents: number }[];
      priceCents: number;
    };
    expect(body.parts.filter((part) => part.cached)).toHaveLength(1);
    expect(body.parts.find((part) => part.cached)?.priceCents).toBe(0);
    expect(body.parts.find((part) => !part.cached)?.priceCents).toBeGreaterThan(0);
    expect(body.priceCents).toBe(body.parts.find((part) => !part.cached)?.priceCents);
  });

  it("refuses a changed script revision", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello."]);
    setSpeechProviderForTests(spyProvider().provider);
    saveEditor(project, ["Goodbye."]);

    const response = fakeResponse();
    await quoteHandler(
      fakeRequest({
        root: project.root,
        language: "en",
        scriptRevision: saved.scriptRevision,
        beats: saved.beats,
      }),
      response,
    );

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "stale-preview-script" });
  });

  it("reads the current editor snapshot even when an earlier take exists", async () => {
    const take = seedDraftTake({ script: "Recorded words.", takes: [{ words: ["Recorded", "words"] }] });
    projects.push(take.project);
    giveVoice(take.project);
    saveEditor(take.project, ["Planned words."]);
    setSpeechProviderForTests(spyProvider().provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: take.project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const db = raw(take.project);
    try {
      const texts = db.prepare("SELECT text FROM speech_quote_parts").all() as { text: string }[];
      expect(texts).toEqual([{ text: "Planned words." }]);
    } finally {
      db.close();
    }
  });

  it("resumes with only the missing distinct part after one failed beat", async () => {
    const project = projectWithVoice();
    const store = makeStore(project);
    const registry = await JobRegistry.open(createMemoryJobStore(), () => NOW);
    const saved = saveEditor(project, ["Hello.", "World.", "Again."]);
    const spy = spyProvider({ fail: (index) => (index === 2 ? new Error("beat failed") : null) });
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    const job = await registry.create("speech");
    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: job.id,
    });
    if (confirmed.status !== "job") throw new Error("expected a job");
    await runSpeechJob({ registry, store, provider: spy.provider }, { jobId: job.id });
    setSpeechProviderForTests(spy.provider);

    const db = raw(project);
    try {
      const rows = db.prepare("SELECT request_key, status FROM speech_requests").all() as {
        request_key: string;
        status: string;
      }[];
      expect(rows.filter((row) => row.status === "ready")).toHaveLength(2);
      expect(rows.filter((row) => row.status === "failed")).toHaveLength(1);
    } finally {
      db.close();
    }

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const body = response.body as {
      parts: { cached: boolean; priceCents: number }[];
    };
    expect(body.parts).toHaveLength(3);
    expect(body.parts.filter((part) => !part.cached)).toHaveLength(1);
    expect(spy.calls).toHaveLength(3);
  });

  it("quotes 40 beats", async () => {
    const project = projectWithVoice();
    const texts = Array.from({ length: 40 }, (_, index) => `Beat ${index} speaks.`);
    saveEditor(project, texts);
    setSpeechProviderForTests(spyProvider().provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(200);
    const db = raw(project);
    try {
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM speech_quote_beats").get(),
      ).toEqual({ n: 40 });
    } finally {
      db.close();
    }
  });

  it("refuses a beat over 25 words before any quote", async () => {
    const project = projectWithVoice();
    saveEditor(project, [Array.from({ length: 26 }, (_, index) => `word${index}`).join(" ")]);
    setSpeechProviderForTests(spyProvider().provider);

    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: project.root, language: "en" }), response);

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "limit-words" });
  });

  it("refuses a request without an absolute root", async () => {
    const response = fakeResponse();
    await quoteHandler(fakeRequest({ root: "relative", language: "en" }), response);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("preview build route", () => {
  it("answers 503 with one sentence when no runner is installed", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello."]);
    const store = makeStore(project);
    await publishAllExcept(store, project, ["Hello."], -1);
    setSpeechProviderForTests(createFakeSpeechProvider({ durationSeconds: 0.25 }));

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: saved.scriptRevision,
        language: "en",
        beats: saved.beats,
      }),
      response,
    );

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: "preview-build-unavailable" });
    const body = response.body as { error: string };
    expect(body.error.split(". ").filter(Boolean)).toHaveLength(1);
  });

  it("starts a job through an injected starter and answers with the job id", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello.", "World."]);
    const store = makeStore(project);
    await publishAllExcept(store, project, ["Hello.", "World."], -1);
    setSpeechProviderForTests(createFakeSpeechProvider({ durationSeconds: 0.25 }));
    let seen: PreviewBuildRequest | null = null;
    setPreviewBuildStarterForTests(async (input) => {
      seen = input;
      return { jobId: "job-1", run: Promise.resolve() };
    });

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: saved.scriptRevision,
        language: "en",
        beats: saved.beats,
      }),
      response,
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ jobId: "job-1" });
    expect(seen).not.toBeNull();
    expect((seen as unknown as PreviewBuildRequest).requestKeys).toHaveLength(2);
  });

  it("builds from ready parts without a quote id", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello."]);
    const store = makeStore(project);
    await publishAllExcept(store, project, ["Hello."], -1);
    setSpeechProviderForTests(createFakeSpeechProvider({ durationSeconds: 0.25 }));
    let called = 0;
    setPreviewBuildStarterForTests(async () => {
      called += 1;
      return { jobId: "job-2", run: Promise.resolve() };
    });

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: saved.scriptRevision,
        language: "en",
        beats: saved.beats,
      }),
      response,
    );

    expect(response.status).toBe(202);
    expect(called).toBe(1);
  });

  it("refuses speech-not-ready and never starts a build", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello.", "World."]);
    const store = makeStore(project);
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    setSpeechProviderForTests(createFakeSpeechProvider({ durationSeconds: 0.25 }));
    let called = 0;
    setPreviewBuildStarterForTests(async () => {
      called += 1;
      return { jobId: "job-2", run: Promise.resolve() };
    });

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: saved.scriptRevision,
        language: "en",
        beats: saved.beats,
        quoteId: quote.quoteId,
      }),
      response,
    );

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "speech-not-ready" });
    expect((response.body as { error: string }).error).toContain("request");
    expect(called).toBe(0);
  });

  it("refuses a script save between the quote and the build", async () => {
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello."]);
    const store = makeStore(project);
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    saveEditor(project, ["Goodbye."]);
    setSpeechProviderForTests(createFakeSpeechProvider({ durationSeconds: 0.25 }));
    setPreviewBuildStarterForTests(async () => ({ jobId: "job-3", run: Promise.resolve() }));

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: saved.scriptRevision,
        language: "en",
        beats: saved.beats,
        quoteId: quote.quoteId,
      }),
      response,
    );

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "stale-preview-script" });
  });

  it("refuses a quote owned by another project", async () => {
    const first = projectWithVoice();
    const firstSaved = saveEditor(first, ["Hello."]);
    const store = makeStore(first);
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: firstSaved.scriptRevision,
      beats: firstSaved.beats,
    });
    const second = projectWithVoice();
    const secondSaved = saveEditor(second, ["Hello."]);
    setSpeechProviderForTests(createFakeSpeechProvider({ durationSeconds: 0.25 }));
    setPreviewBuildStarterForTests(async () => ({ jobId: "job-3", run: Promise.resolve() }));

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: second.root,
        scriptRevision: secondSaved.scriptRevision,
        language: "en",
        beats: secondSaved.beats,
        quoteId: quote.quoteId,
      }),
      response,
    );

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "quote-stale" });
  });

  it("refuses a changed pricing revision", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    const project = projectWithVoice();
    const saved = saveEditor(project, ["Hello."]);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const spy = spyProvider({ id: "minimax" });
    const store = createSpeechStore({
      root: project.root,
      provider: spy.provider,
      model: MODEL,
      env: { SPEECH_LIVE: "1" },
      now: () => NOW,
    });
    const quote = store.quote({
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      beats: saved.beats,
    });
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.0002,
      firstUseFeeUsd: 0,
      approvedBy: "owner",
    });
    setSpeechProviderForTests(spy.provider);
    setPreviewBuildStarterForTests(async () => ({ jobId: "job-3", run: Promise.resolve() }));

    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: saved.scriptRevision,
        language: "en",
        beats: saved.beats,
        quoteId: quote.quoteId,
      }),
      response,
    );

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "quote-stale" });
  });

  it("refuses an invalid language", async () => {
    const project = projectWithVoice();
    saveEditor(project, ["Hello."]);
    const response = fakeResponse();
    await buildHandler(
      fakeRequest({
        root: project.root,
        scriptRevision: "rev",
        language: "fr",
        beats: [{ beatId: "b0", text: "Hello." }],
      }),
      response,
    );
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "language-required" });
  });
});
