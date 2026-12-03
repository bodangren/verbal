import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFakeSpeechProvider,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechResult,
} from "@verbal/ai";
import { planAssetPrune } from "@verbal/compose";
import { VOICE_CONSENT_SENTENCE, hashScriptSnapshot } from "@verbal/core/project-db";
import { canonicalJson } from "@verbal/storyboard/hash";
import { scriptSnapshot } from "@verbal/takes";
import {
  createSpeechStore,
  speechRequestKey,
  SpeechStoreError,
  type SpeechQuoteInput,
  type SpeechQuotePreviewInput,
} from "./speech-store";
import { approveSpeechLanguage, approveSpeechText, setSpeechPricing } from "./speech-pricing";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const NOW = new Date("2026-11-30T10:00:00.000Z");
const MODEL = "speech-2.8-hd";
const roots: string[] = [];
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const fake = createFakeSpeechProvider({ durationSeconds: 0.25 });
const minimax: SpeechProvider = {
  id: "minimax",
  estimateCost: () => 0,
  synthesize: async () => {
    throw new Error("the store must never synthesize");
  },
};

function setup(
  provider: SpeechProvider = fake,
  options: { consent?: boolean; voice?: string; media?: boolean; durationSeconds?: number } = {},
) {
  const project = makeTestProject(
    options.media === true
      ? {
          media: { durationSeconds: options.durationSeconds ?? 10 },
          words: sampleWords(["Hello", "World"]),
        }
      : {},
  );
  projects.push(project);
  const db = project.open();
  try {
    db.setVoiceId(options.voice ?? "voice-1");
    if (options.consent !== false) {
      db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => NOW);
    }
  } finally {
    db.close();
  }
  let clock = NOW;
  const store = createSpeechStore({
    root: project.root,
    provider,
    model: MODEL,
    env: { SPEECH_LIVE: "1" },
    now: () => clock,
  });
  return {
    project,
    store,
    sourceId: project.sourceId,
    sequenceId: project.sequenceId,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
  };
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
    settingsHash,
    snapshot,
  };
}

function preview(
  project: TestProject,
  texts: readonly string[],
  settings?: Record<string, unknown>,
): SpeechQuotePreviewInput {
  const saved = saveEditor(project, texts, settings ?? {});
  return {
    purpose: "preview",
    language: "en",
    scriptRevision: saved.scriptRevision,
    ...(settings === undefined ? {} : { settings }),
    beats: saved.snapshot.beats.map((beat) => ({ beatId: beat.id, text: beat.text })),
  };
}

function punch(
  sequenceId: string,
  text = "Hello.",
  overrides: Record<string, unknown> = {},
): SpeechQuoteInput {
  return {
    purpose: "punch-in",
    language: "en",
    text,
    sequenceId,
    expectedRevision: 0,
    transcriptVersion: 1,
    targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 2 }],
    ...overrides,
  };
}

function asError(fn: () => unknown): SpeechStoreError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SpeechStoreError);
    return error as SpeechStoreError;
  }
  throw new Error("expected a SpeechStoreError");
}

function raw(project: TestProject): DatabaseSync {
  return new DatabaseSync(path.join(project.root, "project.db"));
}

function requestRow(project: TestProject, requestKey: string) {
  const db = raw(project);
  try {
    return db.prepare("SELECT * FROM speech_requests WHERE request_key = ?").get(requestKey) as
      Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function audioFile(project: TestProject, assetId: string): string {
  return path.join(project.root, "assets", "speech", `${assetId}.wav`);
}

async function fakeResult(
  text: string,
  usageCharacters: number | null = 6,
  voiceFeeIncurred = false,
): Promise<SpeechResult> {
  const result = await fake.synthesize(
    { text, voiceId: "voice-1", language: "en", settings: { model: MODEL } },
    {},
  );
  return { ...result, usageCharacters, voiceFeeIncurred };
}

async function publishFake(
  store: ReturnType<typeof setup>["store"],
  project: TestProject,
  text: string,
  usageCharacters: number | null = 6,
): Promise<string> {
  const quote = store.quote(preview(project, [text]));
  const confirmation = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: `c-${Math.random()}`,
    jobId: "job-1",
  });
  if (confirmation.status !== "job") throw new Error("expected a job");
  const key = confirmation.requestKeys[0]!;
  await store.publish({
    requestKey: key,
    jobId: "job-1",
    result: await fakeResult(text, usageCharacters),
  });
  return key;
}

describe("speech request key", () => {
  it("changes for every request field", () => {
    const base: SpeechRequest = {
      text: "Hello.",
      voiceId: "voice-1",
      language: "en",
      settings: { model: MODEL, speed: 1, volume: 1, pitch: 0 },
    };
    const keys = new Set([
      speechRequestKey("minimax", base),
      speechRequestKey("fake", base),
      speechRequestKey("minimax", { ...base, text: "Hello!" }),
      speechRequestKey("minimax", { ...base, voiceId: "voice-2" }),
      speechRequestKey("minimax", { ...base, language: "th" }),
      speechRequestKey("minimax", {
        ...base,
        settings: { ...base.settings, model: "speech-2.6-hd" },
      }),
      speechRequestKey("minimax", { ...base, settings: { ...base.settings, speed: 1.1 } }),
      speechRequestKey("minimax", { ...base, settings: { ...base.settings, volume: 2 } }),
      speechRequestKey("minimax", { ...base, settings: { ...base.settings, pitch: 1 } }),
      speechRequestKey("minimax", {
        ...base,
        settings: { ...base.settings, emotion: "calm" },
      }),
    ]);
    expect(keys.size).toBe(10);
  });
});

describe("speech quote", () => {
  it("quotes distinct parts and keeps the ordered beat map", () => {
    const { project, store } = setup(fake);

    const quote = store.quote(preview(project, ["Hello.", "Hello.", "World."]));

    expect(quote.quoteId).not.toBeNull();
    expect(quote.cached).toBe(false);
    expect(quote.model).toBe(MODEL);
    expect(quote.voiceId).toBe("voice-1");
    expect(quote.parts).toHaveLength(2);
    expect(quote.parts[0]).toMatchObject({ characters: 6, priceCents: 0, cached: false });
    expect(quote.priceCents).toBe(0);
    expect(quote.currency).toBe("USD");

    const db = raw(project);
    try {
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM speech_quote_beats WHERE quote_id = ?")
          .get(quote.quoteId),
      ).toEqual({ n: 3 });
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM speech_quote_parts WHERE quote_id = ?")
          .get(quote.quoteId),
      ).toEqual({ n: 2 });
      const beats = db
        .prepare(
          "SELECT ordinal, beat_id, request_key FROM speech_quote_beats WHERE quote_id = ? ORDER BY ordinal",
        )
        .all(quote.quoteId) as { ordinal: number; beat_id: string; request_key: string }[];
      expect(beats.map((row) => row.beat_id)).toEqual(["b0", "b1", "b2"]);
      expect(beats[0]?.request_key).toBe(beats[1]?.request_key);
      expect(beats[2]?.request_key).toBe(quote.parts[1]?.requestKey);
    } finally {
      db.close();
    }
  });

  it("quotes a punch-in with its own context", () => {
    const { project, store, sequenceId } = setup(fake, { media: true });

    const quote = store.quote(punch(sequenceId!, "Hello."));

    expect(quote.parts).toHaveLength(1);
    const db = raw(project);
    try {
      const row = db
        .prepare("SELECT purpose, kind, context_json, beat_count FROM speech_quotes WHERE id = ?")
        .get(quote.quoteId) as Record<string, unknown>;
      expect(row["purpose"]).toBe("punch-in");
      expect(row["kind"]).toBe("single");
      expect(row["beat_count"]).toBe(0);
      expect(JSON.parse(String(row["context_json"]))).toMatchObject({
        projectId: db.prepare("SELECT id FROM project").get()?.id,
        sequenceId,
        expectedRevision: 0,
        transcriptVersion: 1,
      });
    } finally {
      db.close();
    }
  });

  it("returns the all-cached path without creating a quote", async () => {
    const { project, store } = setup(fake);
    await publishFake(store, project, "Hello.");

    const quote = store.quote(preview(project, ["Hello."]));

    expect(quote.quoteId).toBeNull();
    expect(quote.cached).toBe(true);
    expect(quote.parts[0]?.cached).toBe(true);
    const db = raw(project);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM speech_quotes").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("echoes the quoted script revision and beats for a preview build", () => {
    const { project, store } = setup(fake);
    saveEditor(project, ["Hello.", "World."]);

    const result = store.quoteFromEditor({ language: "en" });

    expect(result.scriptRevision).toBe(
      hashScriptSnapshot(scriptSnapshot("Hello.\nWorld.").snapshotJson),
    );
    expect(result.beats).toEqual([
      { beatId: "b0", text: "Hello." },
      { beatId: "b1", text: "World." },
    ]);
  });

  it("leaves the build echo empty for a punch-in quote", () => {
    const { store, sequenceId } = setup(fake, { media: true });

    const quote = store.quote(punch(sequenceId!, "Hello."));

    expect(quote.scriptRevision).toBeNull();
    expect(quote.beats).toBeNull();
  });

  it("enforces the live gate in order", () => {
    const noLive = setup(minimax, { consent: true });
    noLive.store = createSpeechStore({
      root: noLive.project.root,
      provider: minimax,
      model: MODEL,
      env: {},
      now: () => NOW,
    });
    expect(asError(() => noLive.store.quote(preview(noLive.project, ["Hello."]))).code).toBe(
      "live-disabled",
    );

    const noPricing = setup(minimax);
    expect(asError(() => noPricing.store.quote(preview(noPricing.project, ["Hello."]))).code).toBe(
      "pricing-missing",
    );

    setSpeechPricing(noPricing.project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    expect(asError(() => noPricing.store.quote(preview(noPricing.project, ["Hello."]))).code).toBe(
      "language-not-approved",
    );

    approveSpeechLanguage(noPricing.project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    approveSpeechLanguage(noPricing.project.root, {
      language: "th",
      model: MODEL,
      probeId: "probe-th",
      approvedBy: "owner",
    });
    const thai = asError(() =>
      noPricing.store.quote({ ...preview(noPricing.project, ["สวัสดีครับ"]), language: "th" }),
    );
    expect(thai.code).toBe("text-not-approved");

    approveSpeechText(noPricing.project.root, {
      language: "th",
      text: "สวัสดีครับ",
      approvedBy: "owner",
    });
    const quote = noPricing.store.quote(preview(noPricing.project, ["Hello."]));
    expect(quote.quoteId).not.toBeNull();
    expect(quote.parts[0]?.priceCents).toBe(2);
  });

  it("expires a quote after 15 minutes", () => {
    const { project, store, advance } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    advance(15 * 60 * 1000 + 1);

    expect(
      asError(() =>
        store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" }),
      ).code,
    ).toBe("quote-expired");
  });

  it("reserves a request key once and shares it with a second quote", () => {
    const { project, store } = setup(fake);
    const first = store.quote(preview(project, ["Hello."]));
    const second = store.quote(preview(project, ["Hello."]));

    expect(first.quoteId).not.toBe(second.quoteId);
    const db = raw(project);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM speech_requests").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});

describe("speech recorded cost", () => {
  it("sums the recorded usage of one job in cents", async () => {
    const { project, store } = setup(minimax);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.5,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    await publishFake(store, project, "Hello.");

    expect(store.recordedJobCents("job-1")).toBe(300);
  });

  it("reports null for a job the store never saw", async () => {
    const { store } = setup(fake);

    expect(store.recordedJobCents("job-unknown")).toBeNull();
  });

  it("reports zero for the free fake path", async () => {
    const { project, store } = setup(fake);
    await publishFake(store, project, "Hello.");

    expect(store.recordedJobCents("job-1")).toBe(0);
  });

  it("reports null when a sent row has no reported cost", async () => {
    const { project, store } = setup(minimax);
    setSpeechPricing(project.root, {
      model: MODEL,
      usdPerCharacter: 0.5,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    approveSpeechLanguage(project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const quote = store.quote(preview(project, ["Hello."]));
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    const db = raw(project);
    try {
      db.prepare("UPDATE speech_requests SET sent_at = ? WHERE request_key = ?").run(
        NOW.toISOString(),
        confirmation.requestKeys[0]!,
      );
    } finally {
      db.close();
    }

    expect(store.recordedJobCents("job-1")).toBeNull();
  });

  it("sums exact costs before rounding once", () => {
    const { project, store } = setup(fake);
    const db = raw(project);
    try {
      for (const [key, cost] of [["k1", 0.005], ["k2", 0.005]] as const) {
        db.prepare(
          "INSERT INTO speech_requests (request_key, provider, project_id, voice_id, model, language, text, settings_json, characters, status, charge_state, job_id, sent_at, cost_usd, created_at, updated_at) VALUES (?, 'fake', (SELECT id FROM project), 'voice-1', ?, 'en', 'Hello.', '{}', 6, 'ready', 'charged', 'job-1', ?, ?, ?, ?)",
        ).run(key, MODEL, NOW.toISOString(), cost, NOW.toISOString(), NOW.toISOString());
      }
    } finally {
      db.close();
    }

    expect(store.recordedJobCents("job-1")).toBe(1);
  });
});

describe("speech confirmation", () => {
  it("is idempotent for one confirmation id and refuses a second id", () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));

    const first = store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" });
    const again = store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" });

    expect(again).toEqual(first);
    expect(
      asError(() =>
        store.confirm({ quoteId: quote.quoteId!, confirmationId: "c2", jobId: "job-2" }),
      ).code,
    ).toBe("quote-used");
  });

  it("rejects a second confirmation while the key runs", () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" });

    expect(asError(() => store.quote(preview(project, ["Hello."]))).code).toBe(
      "request-in-progress",
    );
  });

  it("charges zero for a part that became ready after the quote", async () => {
    const { project, store } = setup(minimax);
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
    const quote = store.quote(preview(project, ["Hello."]));
    const key = quote.parts[0]!.requestKey;

    const result = await fakeResult("Hello.");
    const assetId = createHash("sha256").update(result.data).digest("hex");
    mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
    const db = raw(project);
    try {
      writeFileSync(audioFile(project, assetId), result.data);
      db.prepare(
        "INSERT INTO speech_assets (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate, channels, created_at) VALUES (?, 'minimax', 'provider', ?, 'audio/wav', 0.25, 44100, 1, ?)",
      ).run(assetId, `assets/speech/${assetId}.wav`, NOW.toISOString());
      db.prepare(
        "UPDATE speech_requests SET status = 'ready', asset_id = ?, duration_seconds = 0.25, updated_at = ? WHERE request_key = ?",
      ).run(assetId, NOW.toISOString(), key);
    } finally {
      db.close();
    }

    const confirmed = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });

    expect(confirmed).toMatchObject({ status: "ready", confirmedPriceCents: 0 });
  });

  it("refuses a part that failed with an unknown charge after the quote", () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    const key = quote.parts[0]!.requestKey;
    const db = raw(project);
    try {
      db.prepare(
        "UPDATE speech_requests SET status = 'failed', charge_state = 'unknown', failure_revision = failure_revision + 1, updated_at = ? WHERE request_key = ?",
      ).run(new Date(NOW.getTime() + 1000).toISOString(), key);
    } finally {
      db.close();
    }

    expect(
      asError(() =>
        store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" }),
      ).code,
    ).toBe("quote-stale");
  });

  it("refuses a cached part that became missing", async () => {
    const { project, store } = setup(fake);
    const key = await publishFake(store, project, "Hello.");
    const quote = store.quote(preview(project, ["Hello.", "World."]));
    expect(quote.quoteId).not.toBeNull();
    expect(quote.parts[0]?.cached).toBe(true);

    const db = raw(project);
    let assetId: string;
    try {
      assetId = String(
        (
          db.prepare("SELECT asset_id FROM speech_requests WHERE request_key = ?").get(key) as
            { asset_id: string } | undefined
        )?.asset_id,
      );
    } finally {
      db.close();
    }
    rmSync(audioFile(project, assetId));

    expect(
      asError(() =>
        store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" }),
      ).code,
    ).toBe("quote-stale");
  });
});

describe("speech publication", () => {
  it("writes the asset, then publishes the request ready", async () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    const key = confirmation.requestKeys[0]!;

    const result = await fakeResult("Hello.");
    await store.publish({ requestKey: key, jobId: "job-1", result });

    const assetId = createHash("sha256").update(result.data).digest("hex");
    expect(existsSync(audioFile(project, assetId))).toBe(true);
    expect(existsSync(path.join(project.root, "assets", "speech", `.${assetId}.part`))).toBe(false);
    expect(requestRow(project, key)).toMatchObject({
      status: "ready",
      asset_id: assetId,
      duration_seconds: 0.25,
      charge_state: "none",
    });
    const db = raw(project);
    try {
      expect(
        db.prepare("SELECT provider, kind FROM speech_assets WHERE asset_id = ?").get(assetId),
      ).toEqual({ provider: "fake", kind: "provider" });
    } finally {
      db.close();
    }
  });

  it("marks a missing usage count unknown and stops the batch", async () => {
    const { project, store } = setup(minimax);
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
    const quote = store.quote(preview(project, ["Hello."]));
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    const key = confirmation.requestKeys[0]!;

    const outcome = await store.publish({
      requestKey: key,
      jobId: "job-1",
      result: await fakeResult("Hello.", null),
    });

    expect(outcome).toMatchObject({ stopBatch: true, reason: "usage-missing" });
    expect(requestRow(project, key)).toMatchObject({
      status: "ready",
      charge_state: "unknown",
      cost_usd: null,
    });
  });

  it("records the confirmed cost and refuses usage above the confirmed part", async () => {
    const { project, store } = setup(minimax);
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
    const quote = store.quote(preview(project, ["Hello."]));
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    const key = confirmation.requestKeys[0]!;

    const within = await store.publish({
      requestKey: key,
      jobId: "job-1",
      result: await fakeResult("Hello.", 6, true),
    });
    expect(within.stopBatch).toBe(false);
    expect(requestRow(project, key)).toMatchObject({ charge_state: "charged", cost_usd: 0.02 });

    const second = setup(minimax);
    setSpeechPricing(second.project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    approveSpeechLanguage(second.project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const secondQuote = second.store.quote(preview(second.project, ["Hello."]));
    const secondConfirmation = second.store.confirm({
      quoteId: secondQuote.quoteId!,
      confirmationId: "c2",
      jobId: "job-2",
    });
    if (secondConfirmation.status !== "job") throw new Error("expected job");
    const over = await second.store.publish({
      requestKey: secondConfirmation.requestKeys[0]!,
      jobId: "job-2",
      result: await fakeResult("Hello.", 1000),
    });
    expect(over).toMatchObject({ stopBatch: true, reason: "unexpected-usage" });
    expect(requestRow(second.project, secondConfirmation.requestKeys[0]!)).toMatchObject({
      charge_state: "charged",
      error_code: "unexpected-usage",
    });
  });

  it("marks a corrupt cache asset missing", async () => {
    const { project, store } = setup(fake);
    const key = await publishFake(store, project, "Hello.");
    const db = raw(project);
    let assetId: string;
    try {
      assetId = String(
        (
          db.prepare("SELECT asset_id FROM speech_requests WHERE request_key = ?").get(key) as
            { asset_id: string } | undefined
        )?.asset_id,
      );
    } finally {
      db.close();
    }
    writeFileSync(audioFile(project, assetId), "corrupt");

    const quote = store.quote(preview(project, ["Hello."]));

    expect(quote.parts[0]?.cached).toBe(false);
    expect(requestRow(project, key)).toMatchObject({
      status: "failed",
      error_code: "asset-missing",
    });
  });

  it("recovers an unsent stale request with no charge and a sent one as unknown", () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    const key = quote.parts[0]!.requestKey;
    const stale = new Date(NOW.getTime() - 6 * 60 * 1000).toISOString();
    const db = raw(project);
    try {
      db.prepare(
        "UPDATE speech_requests SET status = 'running', updated_at = ? WHERE request_key = ?",
      ).run(stale, key);
    } finally {
      db.close();
    }

    expect(store.recoverStaleRunning()).toBe(1);
    expect(requestRow(project, key)).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
    });

    const again = raw(project);
    try {
      again
        .prepare(
          "UPDATE speech_requests SET status = 'running', sent_at = ?, updated_at = ? WHERE request_key = ?",
        )
        .run(NOW.toISOString(), stale, key);
    } finally {
      again.close();
    }
    expect(store.recoverStaleRunning()).toBe(1);
    expect(requestRow(project, key)).toMatchObject({
      status: "failed",
      charge_state: "unknown",
      error_code: "interrupted",
    });
  });

  it("never serves a fake cache row to the live provider", async () => {
    const { project, store } = setup(fake);
    await publishFake(store, project, "Hello.");

    const live = setup(minimax);
    setSpeechPricing(live.project.root, {
      model: MODEL,
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    approveSpeechLanguage(live.project.root, {
      language: "en",
      model: MODEL,
      probeId: "probe-en",
      approvedBy: "owner",
    });
    const quote = live.store.quote(preview(live.project, ["Hello."]));

    expect(quote.cached).toBe(false);
    expect(quote.parts[0]?.cached).toBe(false);
  });

  it("keeps the file as an orphan when the database commit fails", async () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    const key = confirmation.requestKeys[0]!;
    const result = await fakeResult("Hello.");
    const assetId = createHash("sha256").update(result.data).digest("hex");

    const db = raw(project);
    try {
      db.exec(
        "CREATE TRIGGER fail_publish BEFORE UPDATE OF status ON speech_requests WHEN NEW.status = 'ready' BEGIN SELECT RAISE(ABORT, 'injected publish failure'); END;",
      );
    } finally {
      db.close();
    }

    await expect(store.publish({ requestKey: key, jobId: "job-1", result })).rejects.toThrow(
      /injected publish failure/,
    );
    expect(existsSync(audioFile(project, assetId))).toBe(true);
    expect(store.listOrphans()).toContain(`assets/speech/${assetId}.wav`);
    expect(requestRow(project, key)).toMatchObject({ status: "running" });
  });

  it("reports and keeps an orphan speech file", async () => {
    const { project, store } = setup(fake);
    const directory = path.join(project.root, "assets", "speech");
    mkdirSync(directory, { recursive: true });
    const orphan = path.join(directory, "orphan.wav");
    writeFileSync(orphan, "orphan");

    expect(store.listOrphans()).toEqual(["assets/speech/orphan.wav"]);
    expect(existsSync(orphan)).toBe(true);
  });
});

describe("speech context validation", () => {
  it("refuses a stale preview script and settings", () => {
    const { project, store } = setup(fake);
    const input = preview(project, ["Hello."]);
    saveEditor(project, ["Changed."]);

    expect(asError(() => store.quote(input)).code).toBe("stale-preview-script");
  });

  it("refuses preview beats that do not match the editor snapshot", () => {
    const { project, store } = setup(fake);
    const input = preview(project, ["Hello."]);
    input.beats[0]!.text = "Wrong.";

    expect(asError(() => store.quote(input)).code).toBe("stale-preview-script");
  });

  it("refuses preview settings that do not match the editor row", () => {
    const { project, store } = setup(fake);
    const saved = saveEditor(project, ["Hello."], { speed: 1.1 });
    const input: SpeechQuoteInput = {
      purpose: "preview",
      language: "en",
      scriptRevision: saved.scriptRevision,
      settings: { speed: 1.2 },
      beats: saved.snapshot.beats.map((beat) => ({ beatId: beat.id, text: beat.text })),
    };

    expect(asError(() => store.quote(input)).code).toBe("stale-preview-script");
  });

  it("refuses confirm after the editor changed", () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    saveEditor(project, ["Changed."]);

    expect(
      asError(() =>
        store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" }),
      ).code,
    ).toBe("quote-stale");
  });

  it("refuses a stale transcript at the same sequence revision", () => {
    const { project, store, sourceId, sequenceId } = setup(fake, { media: true });
    const quote = store.quote(punch(sequenceId!));
    const db = project.open();
    try {
      db.addTranscriptVersion(sourceId!, {
        engine: "test",
        language: "en",
        words: sampleWords(["Hello"]),
      });
    } finally {
      db.close();
    }

    expect(
      asError(() =>
        store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" }),
      ).code,
    ).toBe("quote-stale");
    expect(asError(() => store.quote(punch(sequenceId!))).code).toBe("stale-transcript");
  });

  it("refuses a foreign sequence", () => {
    const { project, store } = setup(fake, { media: true });
    const db = project.open();
    let foreignSequenceId = "";
    try {
      const added = db.addSource(
        {
          contentHash: "f".repeat(64),
          path: "assets/sources/f.mp4",
          mode: "copy",
          sizeBytes: 10,
          mtimeMs: 0,
          durationSeconds: 10,
          hasVideo: true,
          hasAudio: true,
        },
        () => NOW,
        { activate: false },
      );
      foreignSequenceId = added.sequenceId;
    } finally {
      db.close();
    }

    expect(asError(() => store.quote(punch(foreignSequenceId))).code).toBe("context-mismatch");
  });

  it("refuses a stale sequence revision", () => {
    const { store, sequenceId } = setup(fake, { media: true });

    expect(
      asError(() => store.quote(punch(sequenceId!, "Hello.", { expectedRevision: 1 }))).code,
    ).toBe("stale-revision");
  });

  it("refuses overlapping punch-in targets", () => {
    const { store, sequenceId } = setup(fake, { media: true });
    const input = punch(sequenceId!, "Hello.", {
      targets: [
        { itemId: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 3 },
        { itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 4 },
      ],
    });

    expect(asError(() => store.quote(input)).code).toBe("invalid-target");
  });

  it("refuses targets with kept source material between them", () => {
    const { store, sequenceId } = setup(fake, { media: true });
    const input = punch(sequenceId!, "Hello.", {
      targets: [
        { itemId: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 1 },
        { itemId: `${sequenceId}:c0`, inSeconds: 2, outSeconds: 3 },
      ],
    });
    const error = asError(() => store.quote(input));
    expect(error.code).toBe("invalid-target");
    expect(error.message).toBe("A punch-in replaces one passage, without a kept fragment.");
  });

  it("refuses a target with no recorded word midpoint", () => {
    const { store, sequenceId } = setup(fake, { media: true });
    const input = punch(sequenceId!, "Hello.", {
      targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 5, outSeconds: 6 }],
    });

    expect(asError(() => store.quote(input)).code).toBe("invalid-target");
  });

  it("enforces the punch-in word and sentence limits", () => {
    const { store, sequenceId } = setup(fake, { media: true });

    expect(
      asError(() =>
        store.quote(punch(sequenceId!, Array.from({ length: 26 }, () => "word").join(" "))),
      ).code,
    ).toBe("limit-words");
    expect(asError(() => store.quote(punch(sequenceId!, "First. Second."))).code).toBe(
      "limit-sentences",
    );
  });

  it("enforces the 30 second target limit", () => {
    const { store, sequenceId } = setup(fake, { media: true, durationSeconds: 40 });
    const input = punch(sequenceId!, "Hello.", {
      targets: [{ itemId: `${sequenceId}:c0`, inSeconds: 0, outSeconds: 31 }],
    });

    expect(asError(() => store.quote(input)).code).toBe("limit-duration");
  });

  it("refuses an unvalidated card", () => {
    const { store, sequenceId } = setup(fake, { media: true });
    const input = punch(sequenceId!, "Hello.", {
      card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b0" },
    });

    expect(asError(() => store.quote(input)).code).toBe("card-unvalidated");
  });
});

describe("speech job binding", () => {
  it("requires a job id when a confirmation has missing parts", () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));

    expect(
      asError(() => store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1" })).code,
    ).toBe("job-required");
  });

  it("keeps the original job keys after another quote uses the same keys", async () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    const first = store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" });
    if (first.status !== "job") throw new Error("expected job");
    await store.publish({
      requestKey: first.requestKeys[0]!,
      jobId: "job-1",
      result: await fakeResult("Hello."),
    });
    expect(store.quote(preview(project, ["Hello."])).cached).toBe(true);

    const again = store.confirm({ quoteId: quote.quoteId!, confirmationId: "c1", jobId: "job-1" });
    expect(again).toEqual(first);
  });

  it("binds publish and failure to the exact job", async () => {
    const { project, store } = setup(fake);
    const quote = store.quote(preview(project, ["Hello."]));
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    const key = confirmation.requestKeys[0]!;
    const result = await fakeResult("Hello.");

    await expect(store.publish({ requestKey: key, jobId: "job-2", result })).rejects.toMatchObject({
      code: "stale-job",
    });
    expect(store.claimConfirmedBatch("job-1").requestKeys).toEqual([key]);
    expect(store.claimRequest({ requestKey: key, jobId: "job-1" })).toMatchObject({
      requestKey: key,
      jobId: "job-1",
    });
    expect(
      asError(() => store.failRequest({ requestKey: key, jobId: "job-2", chargeState: "unknown" }))
        .code,
    ).toBe("stale-job");
    store.failRequest({ requestKey: key, jobId: "job-1", chargeState: "unknown" });
    expect(requestRow(project, key)).toMatchObject({ status: "failed", charge_state: "unknown" });
  });

  it("uses no fee when the provider reports no voice fee", async () => {
    const { project, store } = setup(minimax);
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
    const helloKey = store.requestKey({
      text: "Hello.",
      voiceId: "voice-1",
      language: "en",
      settings: { model: MODEL },
    });
    const hello = await fakeResult("Hello.");
    const helloAsset = createHash("sha256").update(hello.data).digest("hex");
    mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
    writeFileSync(audioFile(project, helloAsset), hello.data);
    const db = raw(project);
    try {
      db.prepare(
        "INSERT INTO speech_assets (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate, channels, created_at) VALUES (?, 'minimax', 'provider', ?, 'audio/wav', 0.25, 44100, 1, ?)",
      ).run(helloAsset, `assets/speech/${helloAsset}.wav`, NOW.toISOString());
      db.prepare(
        "INSERT INTO speech_requests (request_key, provider, project_id, voice_id, model, language, text, settings_json, characters, pricing_revision, status, charge_state, asset_id, duration_seconds, created_at, updated_at) VALUES (?, 'minimax', (SELECT id FROM project), 'voice-1', ?, 'en', 'Hello.', ?, 6, 1, 'ready', 'charged', ?, 0.25, ?, ?)",
      ).run(
        helloKey,
        MODEL,
        canonicalJson({ model: MODEL, speed: 1, volume: 1, pitch: 0 }),
        helloAsset,
        NOW.toISOString(),
        NOW.toISOString(),
      );
    } finally {
      db.close();
    }

    const quote = store.quote(preview(project, ["Hello.", "World."]));
    expect(quote.parts[0]?.cached).toBe(true);
    const confirmation = store.confirm({
      quoteId: quote.quoteId!,
      confirmationId: "c1",
      jobId: "job-1",
    });
    if (confirmation.status !== "job") throw new Error("expected job");
    expect(confirmation.confirmedPriceCents).toBe(2);

    const outcome = await store.publish({
      requestKey: confirmation.requestKeys[0]!,
      jobId: "job-1",
      result: await fakeResult("World.", 5, false),
    });
    expect(outcome.stopBatch).toBe(false);
    expect(requestRow(project, confirmation.requestKeys[0]!)).toMatchObject({
      charge_state: "charged",
      cost_usd: 0.01,
    });
  });
});

describe("speech prune keep list", () => {
  it("keeps speech assets named by a request", () => {
    const assets = [
      {
        id: "speech",
        mediaType: "audio/wav",
        source: "generated" as const,
        createdAt: "2026-10-01T00:00:00.000Z",
      },
      {
        id: "old",
        mediaType: "image/png",
        source: "generated" as const,
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    ];
    const plan = planAssetPrune({
      storyboard: { schemaVersion: 1, scenes: [] } as never,
      assets,
      keepIds: ["speech"],
      now: NOW,
    });

    expect(plan.keep).toEqual(["speech"]);
    expect(plan.prune).toEqual(["old"]);
  });
});
