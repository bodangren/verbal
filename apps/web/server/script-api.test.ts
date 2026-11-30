import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROJECT_DB_FILE,
  ProjectDb,
  hashScriptSnapshot,
} from "@verbal/core/project-db";
import { canonicalJson } from "@verbal/storyboard/hash";
import { scriptSnapshot } from "@verbal/takes";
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
  it("stores the editor row and the legacy script.md mirror", async () => {
    const root = projectRoot();
    const api = createScriptApi();
    const settings = { speed: 1.1, model: "speech-2.8-hd" };
    const snapshot = scriptSnapshot("Hello.\nWorld.");
    const settingsJson = canonicalJson(settings);
    const settingsHash = createHash("sha256").update(settingsJson).digest("hex");

    const result = await api.write({ root, script: "Hello.\nWorld.", settings });

    expect(result).toEqual({
      script: "Hello.\nWorld.",
      scriptRevision: hashScriptSnapshot(snapshot.snapshotJson),
      settingsHash,
    });
    expect(await readFile(path.join(root, "script.md"), "utf8")).toBe("Hello.\nWorld.");

    const db = ProjectDb.open(root);
    try {
      const row = db.editorScript();
      expect(row).toMatchObject({
        projectId: db.project().id,
        scriptText: "Hello.\nWorld.",
        snapshotJson: snapshot.snapshotJson,
        scriptRevision: hashScriptSnapshot(snapshot.snapshotJson),
        speechSettingsJson: settingsJson,
        settingsHash,
      });
    } finally {
      db.close();
    }
  });

  it("uses one revision for the editor row and a take of the same text", async () => {
    const root = projectRoot();
    const script = "First beat.\nSecond beat.";

    await createScriptApi().write({ root, script });

    const db = ProjectDb.open(root);
    try {
      const row = db.editorScript();
      const take = db.recordTakeUpload({
        take: {
          id: "take-parity",
          uploadPath: "assets/takes/take-parity.webm",
          scriptJson: row?.snapshotJson ?? "",
          language: "en",
          recordedSeconds: 1,
        },
        markers: [{ seq: 0, kind: "start", beatId: "b0", attempt: 1, recordedSeconds: 0 }],
      });
      expect(take.scriptJson).toBe(row?.snapshotJson);
      expect(take.scriptRevision).toBe(row?.scriptRevision);
    } finally {
      db.close();
    }
  });

  it("reads script.md once into the editor row when the row is missing", async () => {
    const root = projectRoot();
    await writeFile(path.join(root, "script.md"), "Legacy script.");

    expect(await createScriptApi().read(root)).toBe("Legacy script.");

    const db = ProjectDb.open(root);
    try {
      expect(db.editorScript()).toMatchObject({
        scriptText: "Legacy script.",
        snapshotJson: scriptSnapshot("Legacy script.").snapshotJson,
      });
    } finally {
      db.close();
    }

    await writeFile(path.join(root, "script.md"), "Changed on disk.");
    expect(await createScriptApi().read(root)).toBe("Legacy script.");
  });

  it("stores an empty legacy snapshot on the first read of an initialized project", async () => {
    const root = projectRoot();
    await writeFile(path.join(root, "script.md"), "   \n");

    expect(await createScriptApi().read(root)).toBe("   \n");

    const db = ProjectDb.open(root);
    try {
      expect(db.editorScript()).toMatchObject({
        scriptText: "   \n",
        snapshotJson: "[]",
      });
    } finally {
      db.close();
    }
  });

  it("keeps existing speech settings when a save sends only text", async () => {
    const root = projectRoot();
    const api = createScriptApi();
    await api.write({
      root,
      script: "First.",
      settings: { model: "speech-2.6-hd", speed: 1.2 },
    });

    const first = ProjectDb.open(root);
    let before: ReturnType<ProjectDb["editorScript"]>;
    try {
      before = first.editorScript();
    } finally {
      first.close();
    }

    await api.write({ root, script: "Second." });

    const second = ProjectDb.open(root);
    try {
      const after = second.editorScript();
      expect(after?.scriptText).toBe("Second.");
      expect(after?.speechSettingsJson).toBe(before?.speechSettingsJson);
      expect(after?.settingsHash).toBe(before?.settingsHash);
    } finally {
      second.close();
    }
  });

  it("clears the script and keeps the empty snapshot after reopening", async () => {
    const root = projectRoot();
    const api = createScriptApi();
    await api.write({ root, script: "Hello.", settings: { speed: 1.1 } });

    const settings = ProjectDb.open(root);
    let settingsJson: string | null = null;
    let settingsHash: string | null = null;
    try {
      settingsJson = settings.editorScript()?.speechSettingsJson ?? null;
      settingsHash = settings.editorScript()?.settingsHash ?? null;
    } finally {
      settings.close();
    }

    const result = await api.write({ root, script: "" });

    expect(result.script).toBe("");
    expect(await api.read(root)).toBe("");
    expect(await readFile(path.join(root, "script.md"), "utf8")).toBe("");
    const db = ProjectDb.open(root);
    try {
      expect(db.editorScript()).toMatchObject({
        scriptText: "",
        snapshotJson: "[]",
        speechSettingsJson: settingsJson,
        settingsHash,
      });
    } finally {
      db.close();
    }

    const reopened = ProjectDb.open(root);
    try {
      expect(reopened.editorScript()).toMatchObject({ scriptText: "", snapshotJson: "[]" });
    } finally {
      reopened.close();
    }
    expect(await createScriptApi().read(root)).toBe("");
  });

  it("refuses to read an initialized project database it cannot open", async () => {
    const root = projectRoot();
    await createScriptApi().write({ root, script: "Hello." });

    const raw = new DatabaseSync(path.join(root, PROJECT_DB_FILE));
    try {
      raw.exec("PRAGMA user_version = 6");
    } finally {
      raw.close();
    }

    await expect(createScriptApi().read(root)).rejects.toMatchObject({
      code: "invalid-document",
    });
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
