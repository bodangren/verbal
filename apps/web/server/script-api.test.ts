import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptApi } from "./script-api";
import { makeTestProject, type TestProject } from "./test-project";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

function tempRootSync(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "verbal-script-"));
  roots.push(root);
  return root;
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "verbal-script-"));
  roots.push(root);
  return root;
}

describe("script api", () => {
  const projects: TestProject[] = [];

  afterEach(() => {
    while (projects.length > 0) {
      projects.pop()?.cleanup();
    }
  });

  /** A real project folder: the write guard only opens current projects. */
  function projectRoot(): string {
    const made = makeTestProject({ parent: tempRootSync() });
    projects.push(made);
    return made.root;
  }

  it("reads an empty script when the file is missing", async () => {
    expect(await createScriptApi().read(await tempRoot())).toBe("");
  });

  it("writes and reads a script", async () => {
    const root = projectRoot();
    const api = createScriptApi();

    await api.write({ root, script: "Hello.\nWorld." });

    expect(await api.read(root)).toBe("Hello.\nWorld.");
    expect(await readFile(path.join(root, "script.md"), "utf8")).toBe("Hello.\nWorld.");
  });
  it("rejects a relative root", async () => {
    await expect(
      createScriptApi().write({ root: "relative/path", script: "x" }),
    ).rejects.toThrow(/absolute/);
  });

  it("rejects a non-string script", async () => {
    await expect(
      createScriptApi().write({ root: projectRoot(), script: 3 }),
    ).rejects.toThrow(/script/);
  });

  it("rejects a script over the cap", async () => {
    await expect(
      createScriptApi().write({
        root: projectRoot(),
        script: "x".repeat(200_001),
      }),
    ).rejects.toThrow(/200000/);
  });

  it("refuses an old folder and writes nothing", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "verbal-script-old-"));
    const root = path.join(parent, "old");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "project.json"), "{}");
    try {
      await expect(
        createScriptApi().write({ root, script: "Hello." }),
      ).rejects.toMatchObject({ code: "old-project" });
      await expect(readFile(path.join(root, "script.md"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("refuses a folder with no project", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "verbal-script-missing-"));
    const root = path.join(parent, "empty");
    await mkdir(root, { recursive: true });
    try {
      await expect(
        createScriptApi().write({ root, script: "Hello." }),
      ).rejects.toMatchObject({ code: "not-found" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
