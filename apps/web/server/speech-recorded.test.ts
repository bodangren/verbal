import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { createFakeSpeechProvider } from "@verbal/ai";
import { VOICE_CONSENT_SENTENCE, ProjectDb, hashScriptSnapshot } from "@verbal/core/project-db";
import { canonicalJson } from "@verbal/storyboard/hash";
import { createHash } from "node:crypto";
import { scriptSnapshot } from "@verbal/takes";
import { approveSpeechLanguage, setSpeechPricing } from "./speech-pricing";
import { createSpeechRuntime, setSpeechProviderForTests } from "./speech-provider";
import { createSpeechRecordedApi } from "./speech-recorded";
import { makeTestProject, type TestProject } from "./test-project";

const MODEL = "speech-2.8-hd";
const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) projects.pop()?.cleanup();
  setSpeechProviderForTests(null);
  vi.unstubAllEnvs();
});

async function publishPriced(
  root: string,
  jobId: string,
): Promise<void> {
  const script = "Hello world. This is a preview.";
  const snapshot = scriptSnapshot(script);
  const store = createSpeechRuntime(root).store;
  const snapshotJson = snapshot.snapshotJson;
  const settingsJson = canonicalJson({});
  const db = ProjectDb.open(root);
  try {
    db.saveEditorScript({
      scriptText: script,
      snapshotJson,
      scriptRevision: hashScriptSnapshot(snapshotJson),
      speechSettingsJson: settingsJson,
      settingsHash: createHash("sha256").update(settingsJson).digest("hex"),
    });
  } finally {
    db.close();
  }
  const quote = store.quoteFromEditor({ language: "en" });
  const confirmed = store.confirm({
    quoteId: quote.quoteId!,
    confirmationId: "c1",
    jobId,
  });
  if (confirmed.status !== "job") throw new Error("expected a job");
  const fake = createFakeSpeechProvider({ durationSeconds: 0.25 });
  const result = await fake.synthesize(
    { text: "Hello.", voiceId: "voice-1", language: "en" },
    {},
  );
  await store.publish({
    requestKey: confirmed.requestKeys[0]!,
    jobId,
    result: { ...result, usageCharacters: 6, voiceFeeIncurred: false },
  });
}

function seedVoice(root: string): void {
  const db = ProjectDb.open(root);
  try {
    db.setVoiceId("voice-1");
    db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, () => new Date("2026-12-02T10:00:00.000Z"));
  } finally {
    db.close();
  }
}

describe("speech recorded cost route", () => {
  it("reports zero for the free fake path and null for unknown jobs", async () => {
    vi.stubEnv("SPEECH_PROVIDER", "fake");
    vi.stubEnv("SPEECH_LIVE", "1");
    const project = makeTestProject();
    projects.push(project);
    seedVoice(project.root);
    await publishPriced(project.root, "job-9");

    const api = createSpeechRecordedApi();
    expect(api.read({ root: project.root, jobId: "job-9" })).toEqual({
      status: 200,
      body: { recordedPriceCents: 0 },
    });
    expect(api.read({ root: project.root, jobId: "job-unknown" })).toEqual({
      status: 200,
      body: { recordedPriceCents: null },
    });
    expect(api.read({ root: "relative/path", jobId: "job-9" }).status).toBe(400);
  });

  it("reports null when a sent row has no reported cost", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    vi.stubEnv("MINIMAX_API_KEY", "route-fake-key");
    const project = makeTestProject();
    projects.push(project);
    seedVoice(project.root);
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
    await publishPriced(project.root, "job-9");
    const db = new DatabaseSync(path.join(project.root, "project.db"));
    try {
      db.prepare("UPDATE speech_requests SET sent_at = ?, cost_usd = NULL WHERE job_id = 'job-9'").run(
        new Date("2026-12-02T10:00:00.000Z").toISOString(),
      );
    } finally {
      db.close();
    }

    expect(createSpeechRecordedApi().read({ root: project.root, jobId: "job-9" })).toEqual({
      status: 200,
      body: { recordedPriceCents: null },
    });
  });

  it("reports the priced usage of one job in cents", async () => {
    vi.stubEnv("SPEECH_LIVE", "1");
    vi.stubEnv("MINIMAX_API_KEY", "route-fake-key");
    const project = makeTestProject();
    projects.push(project);
    seedVoice(project.root);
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
    await publishPriced(project.root, "job-9");

    expect(createSpeechRecordedApi().read({ root: project.root, jobId: "job-9" })).toEqual({
      status: 200,
      body: { recordedPriceCents: 300 },
    });
  });
});
