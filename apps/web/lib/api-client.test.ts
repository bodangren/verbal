import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api-client";
import type { SequenceOperationRequest } from "./api-client";

function reply(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

const fetchMock = vi.fn();

function lastCall() {
  const call = fetchMock.mock.calls.at(-1);
  return {
    url: String(call?.[0] ?? ""),
    method: (call?.[1] as RequestInit | undefined)?.method ?? "GET",
    body: (call?.[1] as RequestInit | undefined)?.body,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(reply({}));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET endpoints", () => {
  it("reads the project, transcript, cleanup, storyboard, script and takes", async () => {
    fetchMock.mockResolvedValue(reply({ language: "en" }));
    const project = await api.getProject("/p/x");
    expect(lastCall()).toMatchObject({ url: "/api/projects?root=%2Fp%2Fx", method: "GET" });
    expect(project.language).toBe("en");

    fetchMock.mockResolvedValue(
      reply({
        sequenceId: "seq_1",
        revision: 0,
        transcriptVersion: 1,
        proposals: [],
        audioFixes: [],
      }),
    );
    await api.getCleanup("/p/x");
    expect(lastCall().url).toBe("/api/cleanup?root=%2Fp%2Fx");

    fetchMock.mockResolvedValue(
      reply({ document: { schemaVersion: 1, scenes: [] }, version: "a".repeat(64) }),
    );
    const storyboard = await api.getStoryboard("/p/x");
    expect(lastCall().url).toBe("/api/storyboard?root=%2Fp%2Fx");
    expect(storyboard).toEqual({
      document: { schemaVersion: 1, scenes: [] },
      version: "a".repeat(64),
    });

    await api.getScript("/p/x");
    expect(lastCall().url).toBe("/api/script?root=%2Fp%2Fx");

    await api.listTakes("/p/x");
    expect(lastCall().url).toBe("/api/takes?root=%2Fp%2Fx");
  });

  it("reads the job and system", async () => {
    await api.getJob("job-1");
    expect(lastCall()).toMatchObject({ url: "/api/jobs/job-1", method: "GET" });

    await api.getSystem();
    expect(lastCall().url).toBe("/api/system");
  });

  it("lists folders with and without media files", async () => {
    await api.listFolder();
    expect(lastCall().url).toBe("/api/fs/list");

    await api.listFolder("/p");
    expect(lastCall().url).toBe("/api/fs/list?path=%2Fp");

    await api.listFolder("/p", { includeFiles: true });
    expect(lastCall().url).toBe("/api/fs/list?includeFiles=1&path=%2Fp");

    await api.listFolder(undefined, { includeFiles: true });
    expect(lastCall().url).toBe("/api/fs/list?includeFiles=1");
  });
});

describe("take cards", () => {
  it("reads the cards of a take and posts a Keep", async () => {
    const body = {
      takeId: "take-1",
      sourceId: "src_1",
      sequenceId: "seq-1",
      revision: 4,
      cards: [],
    };
    fetchMock.mockResolvedValue(reply(body));

    expect(await api.getTakeCards("/p/x", "take-1")).toEqual(body);
    expect(lastCall()).toMatchObject({
      url: "/api/takes/cards?root=%2Fp%2Fx&takeId=take-1",
      method: "GET",
    });

    fetchMock.mockResolvedValue(reply(body));
    expect(
      await api.keepCard("/p/x", {
        takeId: "take-1",
        scriptRevision: "rev-1",
        beatId: "b0",
        sequenceId: "seq-1",
        expectedRevision: 4,
      }),
    ).toEqual(body);
    expect(lastCall()).toMatchObject({ url: "/api/takes/cards", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p/x",
      takeId: "take-1",
      scriptRevision: "rev-1",
      beatId: "b0",
      sequenceId: "seq-1",
      expectedRevision: 4,
    });
  });
});

describe("POST and PUT endpoints", () => {
  it("creates a project", async () => {
    await api.createProject("/p/new", "New");
    expect(lastCall()).toMatchObject({ url: "/api/projects", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p/new", name: "New" });
  });

  it("retries a draft and opens a take source", async () => {
    fetchMock.mockResolvedValue(reply({ id: "job-2" }, 202));

    const job = await api.retryTakeDraft("/p/x", "take-1");

    expect(lastCall()).toMatchObject({ url: "/api/takes/retry", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p/x",
      takeId: "take-1",
      action: "retry",
    });
    expect(job.id).toBe("job-2");

    fetchMock.mockResolvedValue(reply({ sourceId: "src_1" }));
    const opened = await api.openTakeDraft("/p/x", "take-1", "src_old");

    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p/x",
      takeId: "take-1",
      action: "open",
      expectedActiveSourceId: "src_old",
    });
    expect(opened.sourceId).toBe("src_1");

    await api.openTakeDraft("/p/x", "take-1", null);
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p/x",
      takeId: "take-1",
      action: "open",
      expectedActiveSourceId: null,
    });

    // A user asked for the open, so the source is activated without a check.
    await api.openTakeDraft("/p/x", "take-1");
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p/x",
      takeId: "take-1",
      action: "open",
    });
  });

  it("sets the project language with PATCH", async () => {
    fetchMock.mockResolvedValue(reply({ language: "th" }));

    const result = await api.setProjectLanguage("/p/x", "th");

    expect(lastCall()).toMatchObject({ url: "/api/projects", method: "PATCH" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p/x", language: "th" });
    expect(result).toEqual({ language: "th" });
  });

  it("reads, saves, and clears the project voice", async () => {
    const saved = { voiceId: "walkthrough-voice", consentAt: "2026-12-02T10:00:00.000Z" };
    fetchMock.mockResolvedValue(reply(saved));

    expect(await api.getProjectVoice("/p/x")).toEqual(saved);
    expect(lastCall()).toMatchObject({
      url: "/api/projects/voice?root=%2Fp%2Fx",
      method: "GET",
    });

    fetchMock.mockResolvedValue(reply(saved));
    expect(await api.saveProjectVoice("/p/x", "walkthrough-voice", true)).toEqual(saved);
    expect(lastCall()).toMatchObject({ url: "/api/projects/voice", method: "PUT" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p/x",
      voiceId: "walkthrough-voice",
      consent: true,
    });

    const cleared = { voiceId: null, consentAt: null };
    fetchMock.mockResolvedValue(reply(cleared));
    expect(await api.clearProjectVoice("/p/x")).toEqual(cleared);
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p/x", voiceId: null });
  });

  it("imports and probes media", async () => {
    await api.importMedia("/p", "/src/a.mp4");
    expect(lastCall()).toMatchObject({ url: "/api/media/import", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      projectRoot: "/p",
      sourcePath: "/src/a.mp4",
      mode: "copy",
    });

    await api.probeMedia("/p/a.mp4");
    expect(lastCall()).toMatchObject({ url: "/api/media/probe", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ path: "/p/a.mp4" });
  });

  it("saves the script and storyboard", async () => {
    await api.saveScript("/p", "hello");
    expect(lastCall()).toMatchObject({ url: "/api/script", method: "PUT" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p", script: "hello" });

    fetchMock.mockResolvedValue(
      reply({ document: { schemaVersion: 1, scenes: [] }, version: "b".repeat(64) }),
    );
    const saved = await api.saveStoryboard(
      "/p",
      { schemaVersion: 1, scenes: [] },
      "a".repeat(64),
    );
    expect(lastCall()).toMatchObject({ url: "/api/storyboard", method: "PUT" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      document: { schemaVersion: 1, scenes: [] },
      expectedVersion: "a".repeat(64),
    });
    expect(saved.version).toBe("b".repeat(64));
  });

  it("freezes the master and previews the storyboard", async () => {
    await api.freezeMaster("/p");
    expect(lastCall()).toMatchObject({ url: "/api/cleanup/freeze", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p" });

    await api.previewStoryboard({ root: "/p", tier: "full", version: 2, geometry: { fps: 30, width: 1280, height: 720 } });
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/preview", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      tier: "full",
      version: 2,
      geometry: { fps: 30, width: 1280, height: 720 },
    });
  });

  it("sends the creator brand with the preview request", async () => {
    const brand = {
      title: { text: "My Title" },
      outro: { text: "See you" },
      contact: { name: "" },
      lowerThird: { name: "" },
      loudnessLufs: -16,
    };
    await api.previewStoryboard(
      { root: "/p", tier: "fast", version: 1, geometry: { fps: 30, width: 1280, height: 720 }, brand, includeBrand: false },
      { kind: "preview", sourceId: "s", sequenceId: "q", revision: 0, transcriptVersion: 1, scriptRevision: "r", storyboardVersion: "v" },
    );
    expect(JSON.parse(String(lastCall().body))).toMatchObject({ brand, includeBrand: false });
  });

  it("requests the animatic render and reads its media url", async () => {
    fetchMock.mockResolvedValue(reply({ jobId: "anim-1", animaticId: "a".repeat(64) }));
    const started = await api.requestAnimatic({
      root: "/p",
      context: { kind: "preview", sourceId: "s", sequenceId: "q", revision: 0, transcriptVersion: 1, scriptRevision: "r", storyboardVersion: "v" },
      includeBrand: true,
    });
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/animatic", method: "POST" });
    expect(started).toEqual({ jobId: "anim-1", animaticId: "a".repeat(64) });

    expect(api.animaticUrl("/p", "a".repeat(64))).toBe(
      `/api/media/animatic?root=%2Fp&id=${"a".repeat(64)}`,
    );
  });

  it("reads the recorded cost of a speech job", async () => {
    fetchMock.mockResolvedValue(reply({ recordedPriceCents: 5 }));
    expect(await api.getRecordedSpeechCost("/p", "speech-1")).toEqual({ recordedPriceCents: 5 });
    expect(lastCall()).toMatchObject({
      url: "/api/speech/recorded?root=%2Fp&jobId=speech-1",
      method: "GET",
    });
  });

  it("quotes, confirms and builds a synthetic-voice preview", async () => {
    fetchMock.mockResolvedValue(
      reply({ quoteId: "quote-1", state: "quoted", priceCents: 60 }),
    );
    await api.quotePreview({ root: "/p", language: "th" });
    expect(lastCall()).toMatchObject({ url: "/api/preview/quote", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p", language: "th" });

    fetchMock.mockResolvedValue(reply({ jobId: "speech-1", requestKeys: ["k"], confirmedPriceCents: 60 }));
    const confirmed = await api.confirmSpeech("/p", "quote-1", "confirm-1");
    expect(lastCall()).toMatchObject({ url: "/api/speech/confirm", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      quoteId: "quote-1",
      confirmationId: "confirm-1",
    });
    expect(confirmed).toEqual({ jobId: "speech-1", requestKeys: ["k"], confirmedPriceCents: 60 });

    fetchMock.mockResolvedValue(reply({ jobId: "preview-1" }, 202));
    const built = await api.buildPreview({
      root: "/p",
      quoteId: "quote-1",
      language: "th",
      scriptRevision: "rev-1",
      beats: [{ beatId: "b0", text: "Hello." }],
    });
    expect(lastCall()).toMatchObject({ url: "/api/preview/build", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      quoteId: "quote-1",
      language: "th",
      scriptRevision: "rev-1",
      beats: [{ beatId: "b0", text: "Hello." }],
    });
    expect(built).toEqual({ jobId: "preview-1" });

    await api.previewStoryboard(
      { root: "/p", tier: "fast", version: 2, geometry: { fps: 30, width: 1280, height: 720 } },
      {
        kind: "preview",
        sourceId: "src-1",
        sequenceId: "seq-1",
        revision: 1,
        transcriptVersion: 2,
        scriptRevision: "rev-1",
        storyboardVersion: "v".repeat(64),
      },
    );
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/preview", method: "POST" });
    const previewBody = JSON.parse(String(lastCall().body)) as { context?: { kind?: string } };
    expect(previewBody.context?.kind).toBe("preview");
  });

  it("reads the published preview pointer", async () => {
    const pointer = {
      sourceId: "src_1",
      sequenceId: "seq_1",
      revision: 1,
      transcriptVersion: 2,
      scriptRevision: "rev-1",
      previewIdentity: "a".repeat(64),
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    fetchMock.mockResolvedValue(reply(pointer));

    expect(await api.getPreviewPointer("/p/x")).toEqual(pointer);
    expect(lastCall()).toMatchObject({
      url: "/api/preview/pointer?root=%2Fp%2Fx",
      method: "GET",
    });
  });

  it("checks and deletes prunable assets", async () => {    await api.checkPrunableAssets("/p");
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/prune", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p" });

    await api.deletePrunableAssets("/p");
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/prune", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ root: "/p", apply: true });
  });

  it("exports the storyboard with the shown revision", async () => {
    const body = {
      root: "/p",
      sequenceId: "seq-1",
      revision: 3,
      outputPath: "/p/exports/final.mp4",
      preset: "web-h264" as const,
      includeBrand: true,
      brand: {
        title: { text: "Demo" },
        outro: { text: "Thanks" },
        contact: { name: "Team" },
        lowerThird: { name: "Team" },
        loudnessLufs: -16,
      },
      geometry: { fps: 30, width: 1280, height: 720 },
    };
    await api.exportStoryboard(body);
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/export", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual(body);
  });

  it("estimates and generates image and video assets", async () => {
    await api.estimateImage("/p", "g1", "a diagram");
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/generate-image", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      sceneId: "g1",
      prompt: "a diagram",
      dryRun: true,
    });

    await api.generateImage("/p", "g1", "a diagram");
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      sceneId: "g1",
      prompt: "a diagram",
    });

    await api.estimateVideo("/p", "v1", "a clip", 4);
    expect(lastCall()).toMatchObject({ url: "/api/storyboard/generate-video", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      sceneId: "v1",
      prompt: "a clip",
      durationSeconds: 4,
      dryRun: true,
    });

    await api.generateVideo("/p", "v1", "a clip", 4);
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      sceneId: "v1",
      prompt: "a clip",
      durationSeconds: 4,
    });
  });

  it("transcribes one project and a batch", async () => {
    await api.transcribe("/p");
    expect(lastCall()).toMatchObject({ url: "/api/transcribe", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ projectRoot: "/p" });

    await api.transcribeBatch(["/p", "/q"]);
    expect(lastCall()).toMatchObject({ url: "/api/transcribe/batch", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({ roots: ["/p", "/q"] });
  });

  it("uploads a take as a JSON body", async () => {
    fetchMock.mockResolvedValue(
      reply({ id: "job-1", kind: "capture", status: "queued", progress: 0 }),
    );
    const markers = [
      { kind: "start" as const, beatId: "b0", attempt: 1, recordedSeconds: 0 },
    ];
    await api.uploadTake({
      root: "/p",
      takeId: "take-1",
      durationSeconds: 1.5,
      recordedSeconds: 1.4,
      script: "Hello.",
      language: "th",
      markers,
      dataBase64: "abc",
    });
    expect(lastCall()).toMatchObject({ url: "/api/takes", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual({
      root: "/p",
      takeId: "take-1",
      durationSeconds: 1.5,
      recordedSeconds: 1.4,
      script: "Hello.",
      language: "th",
      markers,
      dataBase64: "abc",
    });
  });
});

describe("error mapping", () => {
  it("maps a JSON error field to an Error message", async () => {
    fetchMock.mockResolvedValue(reply({ error: "no folder at /x" }, 404));
    await expect(api.getProject("/x")).rejects.toThrow("no folder at /x");
  });

  it("falls back to the HTTP status when no error field is present", async () => {
    fetchMock.mockResolvedValue(reply({}, 500));
    await expect(api.getProject("/x")).rejects.toThrow("HTTP 500");
  });

  it("maps an upload failure to its error or the upload status", async () => {
    fetchMock.mockResolvedValue(reply({ error: "too large" }, 413));
    await expect(
      api.uploadTake({ root: "/p", takeId: "t", durationSeconds: 1, recordedSeconds: 1, script: "Hi.", language: "auto", markers: [], dataBase64: "x" }),
    ).rejects.toThrow("too large");

    fetchMock.mockResolvedValue(reply(null, 500));
    await expect(
      api.uploadTake({ root: "/p", takeId: "t", durationSeconds: 1, recordedSeconds: 1, script: "Hi.", language: "auto", markers: [], dataBase64: "x" }),
    ).rejects.toThrow("upload 500");
  });
});

describe("storyboard versions", () => {
  it("refuses a storyboard answer without a versioned snapshot", async () => {
    fetchMock.mockResolvedValue(reply({ schemaVersion: 1, scenes: [] }));
    await expect(api.getStoryboard("/p")).rejects.toThrow(/document or version/);

    fetchMock.mockResolvedValue(
      reply({ document: { schemaVersion: 1, scenes: [] }, version: "" }),
    );
    await expect(api.getStoryboard("/p")).rejects.toThrow(/document or version/);
  });

  it("maps a stale save to the current snapshot", async () => {
    const current = {
      document: { schemaVersion: 1, scenes: [] },
      version: "c".repeat(64),
    };
    fetchMock.mockResolvedValue(reply(current, 409));

    const attempt = api.saveStoryboard(
      "/p",
      { schemaVersion: 1, scenes: [] },
      "a".repeat(64),
    );

    await expect(attempt).rejects.toBeInstanceOf(api.StoryboardConflictError);
    await expect(attempt).rejects.toMatchObject({ current });
  });
});

describe("sequence endpoints", () => {
  const operationBody: SequenceOperationRequest = {
    root: "/p/x",
    opId: "0b9e6c1e-7f2a-4c3d-9e8f-1a2b3c4d5e6f",
    sequenceId: "seq_1",
    expectedRevision: 2,
    op: { kind: "cut", targets: [{ itemId: "seq_1:c0", inSeconds: 0, outSeconds: 1 }] },
  };

  it("reads the sequence view", async () => {
    fetchMock.mockResolvedValue(reply({ sequenceId: "seq_1", revision: 2 }));
    const view = await api.getSequence("/p/x");
    expect(lastCall()).toMatchObject({ url: "/api/sequence?root=%2Fp%2Fx", method: "GET" });
    expect(view).toEqual({ sequenceId: "seq_1", revision: 2 });
  });

  it("posts an operation and returns the view on success", async () => {
    fetchMock.mockResolvedValue(reply({ sequenceId: "seq_1", revision: 3 }));
    const result = await api.postSequenceOperation(operationBody);
    expect(lastCall()).toMatchObject({ url: "/api/sequence/ops", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual(operationBody);
    expect(result).toEqual({ ok: true, view: { sequenceId: "seq_1", revision: 3 } });
  });

  it("posts a swap with its card identity", async () => {
    fetchMock.mockResolvedValue(reply({ sequenceId: "seq_1", revision: 3 }));
    const swap: SequenceOperationRequest = {
      ...operationBody,
      expectedRevision: 1,
      op: {
        kind: "swap",
        restore: [{ itemId: "seq_1:r1", inSeconds: 2, outSeconds: 3 }],
        cut: [{ itemId: "seq_1:c0", inSeconds: 4, outSeconds: 5 }],
        card: { takeId: "take-1", scriptRevision: "rev-1", beatId: "b2" },
      },
    };

    await api.postSequenceOperation(swap);

    expect(lastCall()).toMatchObject({ url: "/api/sequence/ops", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual(swap);
  });

  it("returns a stale revision as a value", async () => {
    fetchMock.mockResolvedValue(reply({ code: "stale-revision", revision: 4 }, 409));
    const result = await api.postSequenceOperation(operationBody);
    expect(result).toEqual({ ok: false, status: 409, code: "stale-revision", revision: 4 });
  });

  it("returns a heard refusal as a value", async () => {
    fetchMock.mockResolvedValue(
      reply({ code: "heard-mismatch", message: "The Hear text changed. Make a new Hear." }, 409),
    );
    const result = await api.postSequenceOperation(operationBody);
    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "heard-mismatch",
      message: "The Hear text changed. Make a new Hear.",
    });
  });

  it("returns a refused operation as a value", async () => {
    fetchMock.mockResolvedValue(
      reply({ code: "nothing-to-undo", message: "No edit is left to undo." }, 422),
    );
    const result = await api.postSequenceOperation(operationBody);
    expect(result).toEqual({
      ok: false,
      status: 422,
      code: "nothing-to-undo",
      message: "No edit is left to undo.",
    });
  });

  it("returns other server answers as a value with the server text", async () => {
    fetchMock.mockResolvedValue(reply({ error: "disk full" }, 500));
    const result = await api.postSequenceOperation(operationBody);
    expect(result).toEqual({ ok: false, status: 500, message: "disk full" });
  });

  it("returns the old-project answer with its server text", async () => {
    const message = "This project was made with an older version of Verbal and cannot be opened.";
    fetchMock.mockResolvedValue(reply({ code: "old-project", error: message }, 410));
    const result = await api.postSequenceOperation(operationBody);
    expect(result).toEqual({ ok: false, status: 410, message });
  });

  it("throws when no answer reaches the client", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(api.postSequenceOperation(operationBody)).rejects.toThrow("Failed to fetch");
  });
});

describe("cleanup endpoints (F3)", () => {
  const tuple = { sequenceId: "seq_1", revision: 2, transcriptVersion: 3 };
  const proposal = {
    id: "p1",
    category: "filler",
    fromIndex: 1,
    toIndex: 1,
    confidence: 0.95,
    reason: 'filler word "um"',
    cover: "punch-in",
  };

  it("reads the bound tuple with the proposals and audio fixes of one view", async () => {
    fetchMock.mockResolvedValue(reply({ ...tuple, proposals: [proposal], audioFixes: [] }));

    const result = await api.getCleanup("/p/x");

    expect(lastCall()).toMatchObject({ url: "/api/cleanup?root=%2Fp%2Fx", method: "GET" });
    expect(result).toEqual({ ...tuple, proposals: [proposal], audioFixes: [] });
  });

  it("rejects an answer that lacks the revision or the transcript version", async () => {
    fetchMock.mockResolvedValue(reply({ proposals: [proposal], audioFixes: [] }));
    await expect(api.getCleanup("/p/x")).rejects.toThrow();

    fetchMock.mockResolvedValue(
      reply({ sequenceId: "seq_1", revision: 2, proposals: [], audioFixes: [] }),
    );
    await expect(api.getCleanup("/p/x")).rejects.toThrow();

    fetchMock.mockResolvedValue(
      reply({ ...tuple, revision: "2", proposals: [], audioFixes: [] }),
    );
    await expect(api.getCleanup("/p/x")).rejects.toThrow();
  });

  it("keeps a missing transcript as a rejection with the server text", async () => {
    fetchMock.mockResolvedValue(reply({ error: "no transcript at /p/x" }, 404));

    await expect(api.getCleanup("/p/x")).rejects.toThrow(/no transcript/);
  });

  it("posts a cleanup cut with its binding unchanged", async () => {
    fetchMock.mockResolvedValue(reply({ sequenceId: "seq_1", revision: 3 }));
    const body: SequenceOperationRequest = {
      root: "/p/x",
      opId: "0b9e6c1e-7f2a-4c3d-9e8f-1a2b3c4d5e6f",
      sequenceId: "seq_1",
      expectedRevision: 2,
      op: {
        kind: "cut",
        targets: [{ itemId: "seq_1:c0", inSeconds: 0.45, outSeconds: 0.95 }],
        cleanup: { transcriptVersion: 3, proposalIds: ["p1"] },
      },
    };

    const result = await api.postSequenceOperation(body);

    expect(JSON.parse(String(lastCall().body))).toEqual(body);
    expect(result).toEqual({ ok: true, view: { sequenceId: "seq_1", revision: 3 } });
  });

  it("returns a stale transcript as a value with the server text", async () => {
    fetchMock.mockResolvedValue(
      reply({ code: "stale-transcript", message: "The transcript changed. Refresh Cleanup." }, 409),
    );

    const result = await api.postSequenceOperation({
      root: "/p/x",
      opId: "0b9e6c1e-7f2a-4c3d-9e8f-1a2b3c4d5e6f",
      sequenceId: "seq_1",
      expectedRevision: 2,
      op: {
        kind: "cut",
        targets: [{ itemId: "seq_1:c0", inSeconds: 0, outSeconds: 1 }],
        cleanup: { transcriptVersion: 1, proposalIds: ["p1"] },
      },
    });

    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "stale-transcript",
      message: "The transcript changed. Refresh Cleanup.",
    });
  });
});

describe("export replacement refusals (S8c)", () => {
  const serverError =
    "A file is at the output path. Choose a different name, or confirm that you want to replace it.";

  type ApiRefusalErrorClass = new (...args: never[]) => Error;

  /** The new error class, or a failed assertion while it is missing. */
  function apiRefusalErrorClass(): ApiRefusalErrorClass {
    const exported = (api as unknown as Record<string, unknown>).ApiRefusalError;
    expect(exported, "ApiRefusalError export").toEqual(expect.any(Function));
    return exported as ApiRefusalErrorClass;
  }

  function exportBody() {
    return {
      root: "/p",
      sequenceId: "seq-1",
      revision: 3,
      outputPath: "/p/exports/talk.mov",
      preset: "web-h264" as const,
      includeBrand: true,
      brand: {
        title: { text: "Demo" },
        outro: { text: "Thanks" },
        contact: { name: "Team" },
        lowerThird: { name: "Team" },
        loudnessLufs: -16,
      },
      geometry: { fps: 30, width: 1280, height: 720 },
    };
  }

  it("keeps the code, token and output path of a coded 409", async () => {
    fetchMock.mockResolvedValue(
      reply(
        {
          code: "destination-exists",
          error: serverError,
          token: "tok-1",
          outputPath: "/p/exports/talk.mp4",
        },
        409,
      ),
    );

    const error = await api.exportStoryboard(exportBody()).then(
      () => null,
      (cause: unknown) => cause,
    );

    expect(JSON.parse(String(lastCall().body))).toEqual(exportBody());
    expect((error as Error).message).toBe(serverError);
    expect(error).toHaveProperty("status", 409);
    expect(error).toHaveProperty("code", "destination-exists");
    expect(error).toHaveProperty("token", "tok-1");
    expect(error).toHaveProperty("outputPath", "/p/exports/talk.mp4");
    expect(error).toBeInstanceOf(apiRefusalErrorClass());
  });

  it("keeps an uncoded error a plain Error with its message", async () => {
    fetchMock.mockResolvedValue(reply({ error: "disk full" }, 500));

    const error = await api.getProject("/p").then(
      () => null,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("disk full");
    expect((error as { code?: unknown }).code).toBeUndefined();
  });

  it("sends the replaceToken of a consented export", async () => {
    const consented: ReturnType<typeof exportBody> & { replaceToken: string } = {
      ...exportBody(),
      replaceToken: "tok-1",
    };

    await api.exportStoryboard(consented);

    expect(JSON.parse(String(lastCall().body))).toEqual({
      ...exportBody(),
      replaceToken: "tok-1",
    });
  });
});

describe("play edit", () => {
  const request = { root: "/p/x", sequenceId: "seq_1", revision: 3 };

  it("starts a play-edit render and returns the job", async () => {
    fetchMock.mockResolvedValue(
      reply({ jobId: "job-1", playbackId: "a".repeat(64) }, 202),
    );
    const result = await api.startPlayback(request);

    expect(lastCall()).toMatchObject({ url: "/api/media/playback", method: "POST" });
    expect(JSON.parse(String(lastCall().body))).toEqual(request);
    expect(result).toEqual({ ok: true, started: true, jobId: "job-1", playbackId: "a".repeat(64) });
  });

  it("returns a cached play-edit without a job", async () => {
    fetchMock.mockResolvedValue(reply({ ready: true, playbackId: "a".repeat(64) }));
    const result = await api.startPlayback(request);

    expect(result).toEqual({ ok: true, started: false, playbackId: "a".repeat(64) });
  });

  it("returns a missing asset as a value with the sentence", async () => {
    fetchMock.mockResolvedValue(
      reply(
        {
          code: "asset-missing",
          error: "The generated clip in op-1:2 is missing. Undo the punch-in.",
          itemId: "op-1:2",
        },
        409,
      ),
    );
    const result = await api.startPlayback(request);

    expect(result).toEqual({
      ok: false,
      status: 409,
      code: "asset-missing",
      message: "The generated clip in op-1:2 is missing. Undo the punch-in.",
      itemId: "op-1:2",
    });
  });

  it("builds the playback file url", () => {
    expect(api.playbackFileUrl("/p/x", "a".repeat(64))).toBe(
      `/api/media/playback?root=%2Fp%2Fx&id=${"a".repeat(64)}`,
    );
  });
});
