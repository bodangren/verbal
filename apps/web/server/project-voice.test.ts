import { afterEach, describe, expect, it, vi } from "vitest";
import { VOICE_CONSENT_SENTENCE } from "@verbal/core/project-db";
import { createProjectVoiceApi } from "./project-voice";
import { makeTestProject, type TestProject } from "./test-project";

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  vi.useRealTimers();
});

function seed(): TestProject {
  const project = makeTestProject({});
  projects.push(project);
  return project;
}

describe("project voice setting", () => {
  it("saving the voice with consent records the voice and the consent time", () => {
    const project = seed();
    const api = createProjectVoiceApi({ now: () => new Date("2026-12-02T10:00:00.000Z") });

    const response = api.save({
      root: project.root,
      voiceId: "walkthrough-voice",
      consent: true,
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      voiceId: "walkthrough-voice",
      consentAt: "2026-12-02T10:00:00.000Z",
    });
    const db = project.open();
    try {
      expect(db.voice()).toEqual({
        voiceId: "walkthrough-voice",
        voiceConsentAt: "2026-12-02T10:00:00.000Z",
      });
    } finally {
      db.close();
    }
  });

  it("refuses a save without the accepted consent sentence", () => {
    const project = seed();
    const api = createProjectVoiceApi();

    for (const consent of [undefined, false, "yes"]) {
      const response = api.save({ root: project.root, voiceId: "walkthrough-voice", consent });
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ code: "voice-consent-required" });
    }

    const db = project.open();
    try {
      expect(db.voice()).toEqual({ voiceId: null, voiceConsentAt: null });
    } finally {
      db.close();
    }
  });

  it("refuses an empty, overlong, or control-character voice id", () => {
    const project = seed();
    const api = createProjectVoiceApi();

    for (const voiceId of ["", "   ", "a".repeat(201), "voice\x01id", "voice\x7Fid"]) {
      const response = api.save({ root: project.root, voiceId, consent: true });
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ code: "invalid-voice-id" });
    }
  });

  it("refuses a body that omits voiceId instead of clearing the voice", () => {
    const project = seed();
    const api = createProjectVoiceApi();
    api.save({ root: project.root, voiceId: "kept-voice", consent: true });

    const response = api.save({ root: project.root, consent: true });
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "invalid-voice-id" });
    expect(api.read({ root: project.root }).body).toMatchObject({ voiceId: "kept-voice" });
  });

  it("clears the voice and its consent without needing consent", () => {
    const project = seed();
    const api = createProjectVoiceApi({ now: () => new Date("2026-12-02T10:00:00.000Z") });
    expect(
      api.save({ root: project.root, voiceId: "walkthrough-voice", consent: true }).status,
    ).toBe(200);

    const cleared = api.save({ root: project.root, voiceId: null });

    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ voiceId: null, consentAt: null });
  });

  it("re-saving the same voice stamps a fresh consent time", () => {
    const project = seed();
    const first = createProjectVoiceApi({ now: () => new Date("2026-12-02T10:00:00.000Z") });
    expect(
      first.save({ root: project.root, voiceId: "walkthrough-voice", consent: true }).status,
    ).toBe(200);

    const second = createProjectVoiceApi({ now: () => new Date("2026-12-02T11:00:00.000Z") });
    const response = second.save({ root: project.root, voiceId: "walkthrough-voice", consent: true });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      voiceId: "walkthrough-voice",
      consentAt: "2026-12-02T11:00:00.000Z",
    });
  });

  it("reads the saved voice and an empty voice", () => {
    const project = seed();
    const api = createProjectVoiceApi({ now: () => new Date("2026-12-02T10:00:00.000Z") });

    expect(api.read({ root: project.root }).body).toEqual({ voiceId: null, consentAt: null });

    api.save({ root: project.root, voiceId: "walkthrough-voice", consent: true });
    expect(api.read({ root: project.root }).body).toEqual({
      voiceId: "walkthrough-voice",
      consentAt: "2026-12-02T10:00:00.000Z",
    });
  });

  it("requires the exact consent sentence on the store", () => {
    expect(VOICE_CONSENT_SENTENCE).toBe("Use only your own voice. This app does not clone voices.");
  });

  it("refuses a root that is not absolute", () => {
    const api = createProjectVoiceApi();

    expect(api.read({ root: "relative/path" }).status).toBe(400);
    expect(
      api.save({ root: "relative/path", voiceId: "walkthrough-voice", consent: true }).status,
    ).toBe(400);
  });
});
