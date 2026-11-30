import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { OLD_PROJECT_MESSAGE, PROJECT_DB_FILE, ProjectDb } from "@verbal/core/project-db";
import { createProjectApi } from "./project-api";
import { recoverSpeechClaimsOnce, resetSpeechRecoveryForTests } from "./speech-db";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(SCRATCH, "verbal-project-api-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  resetSpeechRecoveryForTests();
});

function insertRunningClaim(root: string, projectId: string, key: string): void {
  const db = new DatabaseSync(path.join(root, PROJECT_DB_FILE));
  try {
    db.prepare(
      `INSERT INTO speech_requests
         (request_key, provider, project_id, voice_id, model, language, text,
          settings_json, characters, status, charge_state, created_at, updated_at)
       VALUES (?, 'fake', ?, 'voice-1', 'speech-2.8-hd', 'en', 'Hello.', '{}', 6,
               'running', 'none', ?, ?)`,
    ).run(key, projectId, "2026-11-29T00:00:00.000Z", "2026-11-29T00:00:00.000Z");
  } finally {
    db.close();
  }
}

function claimRow(root: string, key: string): Record<string, unknown> | undefined {
  const db = new DatabaseSync(path.join(root, PROJECT_DB_FILE));
  try {
    return db.prepare("SELECT * FROM speech_requests WHERE request_key = ?").get(key) as
      | Record<string, unknown>
      | undefined;
  } finally {
    db.close();
  }
}

function writeOldProject(parent: string): string {
  const root = path.join(parent, "old");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    path.join(root, "project.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "old-1",
      name: "Old",
      createdAt: "2026-11-20T00:00:00.000Z",
    }),
  );
  return root;
}

describe("project API", () => {
  it("creates a project", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");

    const response = await api.create({ root, name: "Demo" });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ name: "Demo" });
  });

  it("rejects a relative project root", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });

    expect((await api.create({ root: "demo", name: "Demo" })).status).toBe(400);
  });

  it("rejects a missing name", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");

    expect((await api.create({ root })).status).toBe(400);
  });

  it("refuses to overwrite an existing project", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    expect((await api.create({ root, name: "Other" })).status).toBe(409);
  });

  it("opens an existing project", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.open({ root });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ name: "Demo" });
  });

  it("returns 404 for a missing project", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });

    expect((await api.open({ root: path.join(tempRoot(), "none") })).status).toBe(404);
  });

  it("returns 410 with the old-version message for an old project", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = writeOldProject(tempRoot());

    const response = await api.open({ root });

    expect(response.status).toBe(410);
    expect(response.body).toEqual({ code: "old-project", error: OLD_PROJECT_MESSAGE });
  });

  it("opens a project with its stored language", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.open({ root });

    expect(response.body).toMatchObject({ language: "auto" });
  });

  it("stores the project language and returns it on the next open", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.setLanguage({ root, language: "th" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ language: "th" });
    expect((await api.open({ root })).body).toMatchObject({ language: "th" });
  });

  it("refuses an unknown project language", async () => {
    const api = createProjectApi(undefined, { recoverSpeech: async () => 0 });
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.setLanguage({ root, language: "fr" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "language must be th, en or auto" });
  });

  it("recovers interrupted speech claims on the first project open", async () => {
    const root = path.join(tempRoot(), "demo");
    const db = ProjectDb.create(root, { name: "Demo" });
    const projectId = db.project().id;
    db.close();
    insertRunningClaim(root, projectId, "k1");

    const api = createProjectApi(undefined, {
      recoverSpeech: async (projectRoot) => recoverSpeechClaimsOnce(projectRoot, []),
    });
    const response = await api.open({ root });

    expect(response.status).toBe(200);
    expect(claimRow(root, "k1")).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
      failure_revision: 1,
    });
  });

  it("retries recovery on the next open after a failed attempt", async () => {
    const root = path.join(tempRoot(), "demo");
    const db = ProjectDb.create(root, { name: "Demo" });
    const projectId = db.project().id;
    db.close();
    insertRunningClaim(root, projectId, "k1");

    let attempts = 0;
    const api = createProjectApi(undefined, {
      recoverSpeech: async (projectRoot) => {
        attempts += 1;
        if (attempts === 1) throw new Error("database busy");
        return recoverSpeechClaimsOnce(projectRoot, []);
      },
    });

    expect((await api.open({ root })).status).toBe(200);
    expect(claimRow(root, "k1")).toMatchObject({ status: "running" });

    expect((await api.open({ root })).status).toBe(200);
    expect(claimRow(root, "k1")).toMatchObject({
      status: "failed",
      charge_state: "none",
      error_code: "not-sent",
    });
  });

  it("marks a project recovered only after recovery succeeds", () => {
    const parent = tempRoot();
    const root = path.join(parent, "later");

    expect(() => recoverSpeechClaimsOnce(root, [])).toThrow();

    const db = ProjectDb.create(root, { name: "Later" });
    const projectId = db.project().id;
    db.close();
    insertRunningClaim(root, projectId, "k1");

    expect(recoverSpeechClaimsOnce(root, [])).toBe(1);
    expect(recoverSpeechClaimsOnce(root, [])).toBe(0);
    expect(claimRow(root, "k1")).toMatchObject({ status: "failed" });
  });
});
