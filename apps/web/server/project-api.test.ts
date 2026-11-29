import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import { createProjectApi } from "./project-api";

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
});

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
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");

    const response = await api.create({ root, name: "Demo" });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ name: "Demo" });
  });

  it("rejects a relative project root", async () => {
    const api = createProjectApi();

    expect((await api.create({ root: "demo", name: "Demo" })).status).toBe(400);
  });

  it("rejects a missing name", async () => {
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");

    expect((await api.create({ root })).status).toBe(400);
  });

  it("refuses to overwrite an existing project", async () => {
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    expect((await api.create({ root, name: "Other" })).status).toBe(409);
  });

  it("opens an existing project", async () => {
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.open({ root });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ name: "Demo" });
  });

  it("returns 404 for a missing project", async () => {
    const api = createProjectApi();

    expect((await api.open({ root: path.join(tempRoot(), "none") })).status).toBe(404);
  });

  it("returns 410 with the old-version message for an old project", async () => {
    const api = createProjectApi();
    const root = writeOldProject(tempRoot());

    const response = await api.open({ root });

    expect(response.status).toBe(410);
    expect(response.body).toEqual({ code: "old-project", error: OLD_PROJECT_MESSAGE });
  });

  it("opens a project with its stored language", async () => {
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.open({ root });

    expect(response.body).toMatchObject({ language: "auto" });
  });

  it("stores the project language and returns it on the next open", async () => {
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.setLanguage({ root, language: "th" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ language: "th" });
    expect((await api.open({ root })).body).toMatchObject({ language: "th" });
  });

  it("refuses an unknown project language", async () => {
    const api = createProjectApi();
    const root = path.join(tempRoot(), "demo");
    await api.create({ root, name: "Demo" });

    const response = await api.setLanguage({ root, language: "fr" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "language must be th, en or auto" });
  });
});
