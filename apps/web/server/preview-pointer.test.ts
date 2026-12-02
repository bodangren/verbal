import { afterEach, describe, expect, it } from "vitest";
import { createPreviewPointerApi } from "./preview-pointer";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

const projects: TestProject[] = [];

afterEach(() => {
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

function seedPointer() {
  const project = makeTestProject({});
  projects.push(project);
  const db = project.open();
  try {
    const added = db.addPreviewSource({
      previewIdentity: "a".repeat(64),
      mediaHash: "b".repeat(64),
      path: "assets/speech/preview.wav",
      sizeBytes: 128,
      mtimeMs: 0,
      durationSeconds: 5,
    });
    db.addTranscriptVersion(added.source.id, {
      engine: "fake-t2a",
      language: "en",
      words: sampleWords(["Hello", "world"]),
    });
    const pointer = db.setPreviewPointer({
      sourceId: added.source.id,
      sequenceId: added.sequenceId,
      transcriptVersion: 1,
      scriptRevision: "rev-1",
      settingsHash: "c".repeat(64),
      orderedKeysHash: "d".repeat(64),
      beatKeysHash: "e".repeat(64),
      bytesHash: "f".repeat(64),
      timingHash: "a".repeat(64),
      previewIdentity: "a".repeat(64),
      snapshotJson: "[]",
    });
    const history = db.sequenceHistory(added.source.id);
    return { project, pointer, headRevision: history?.revision ?? 0 };
  } finally {
    db.close();
  }
}

describe("preview pointer read", () => {
  it("returns the published pointer with the head revision of its sequence", () => {
    const { project, pointer, headRevision } = seedPointer();
    const api = createPreviewPointerApi();

    const response = api.read({ root: project.root });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      sourceId: pointer.sourceId,
      sequenceId: pointer.sequenceId,
      revision: headRevision,
      transcriptVersion: 1,
      scriptRevision: "rev-1",
      previewIdentity: "a".repeat(64),
    });
    expect(typeof (response.body as { createdAt?: unknown }).createdAt).toBe("string");
  });

  it("answers 404 no-preview when no preview was published", () => {
    const project = makeTestProject({});
    projects.push(project);
    const api = createPreviewPointerApi();

    const response = api.read({ root: project.root });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: "no-preview" });
  });

  it("refuses a root that is not absolute", () => {
    const api = createPreviewPointerApi();

    const response = api.read({ root: "relative/path" });

    expect(response.status).toBe(400);
  });
});
