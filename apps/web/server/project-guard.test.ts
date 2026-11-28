import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectError } from "@verbal/core";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import { assertCurrentProject, requireCurrentProject } from "./project-guard";
import { makeTestProject, type TestProject } from "./test-project";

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

function currentProject(): TestProject {
  const made = makeTestProject({ parent: mkdtempSync(path.join(tmpdir(), "verbal-guard-")) });
  projects.push(made);
  return made;
}

/** A folder with `project.json` only. */
function oldFolder(): string {
  const parent = mkdtempSync(path.join(tmpdir(), "verbal-guard-old-"));
  roots.push(parent);
  const root = path.join(parent, "old");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    path.join(root, "project.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "old-1",
      name: "Old",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  return root;
}

describe("requireCurrentProject", () => {
  it("returns null for a folder with a current project.db", async () => {
    const made = currentProject();

    await expect(requireCurrentProject(made.root)).resolves.toBeNull();
  });

  it("answers 410 for a folder with project.json only", async () => {
    await expect(requireCurrentProject(oldFolder())).resolves.toEqual({
      status: 410,
      body: { code: "old-project", error: OLD_PROJECT_MESSAGE },
    });
  });

  it("answers 404 for a folder with no project", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "verbal-guard-missing-"));
    roots.push(parent);

    const answer = await requireCurrentProject(path.join(parent, "nope"));

    expect(answer?.status).toBe(404);
    expect((answer?.body as { error?: unknown }).error).toMatch(/no project/);
  });
});

describe("assertCurrentProject", () => {
  it("resolves for a folder with a current project.db", async () => {
    const made = currentProject();

    await expect(assertCurrentProject(made.root)).resolves.toBeUndefined();
  });

  it("throws old-project for a folder with project.json only", async () => {
    await expect(assertCurrentProject(oldFolder())).rejects.toMatchObject({
      code: "old-project",
      message: OLD_PROJECT_MESSAGE,
    });
  });

  it("throws not-found for a folder with no project", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "verbal-guard-missing-"));
    roots.push(parent);

    await expect(assertCurrentProject(path.join(parent, "nope"))).rejects.toBeInstanceOf(
      ProjectError,
    );
  });
});
