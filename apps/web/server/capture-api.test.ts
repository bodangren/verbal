import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JobRegistry,
  createMemoryJobStore,
  nodeFileSystem,
  openProject,
} from "@verbal/core";
import { startCapture } from "./capture-api";
import { runCaptureJob, type CaptureJobInput, type CaptureSpawner } from "./capture-job";
import { registerProjectMedia, type RegisterProjectMediaOptions } from "./project-sources";
import { makeTestProject, type TestProject } from "./test-project";

const now = () => new Date("2026-11-20T00:00:00.000Z");
const probe = async () => ({ durationSeconds: 5, hasVideo: true, hasAudio: true });
const SCRATCH = process.env.TMPDIR ?? os.tmpdir();

const projects: TestProject[] = [];
const parents: string[] = [];

async function createSetup(): Promise<{ project: TestProject; registry: JobRegistry }> {
  const parent = mkdtempSync(path.join(SCRATCH, "verbal-capture-"));
  parents.push(parent);
  const project = makeTestProject({ parent });
  projects.push(project);
  const registry = await JobRegistry.open(createMemoryJobStore(), now);
  return { project, registry };
}

function emptyDirectory(): string {
  const parent = mkdtempSync(path.join(SCRATCH, "verbal-capture-empty-"));
  parents.push(parent);
  return parent;
}

/** A spawner that writes bytes to the partial path FFmpeg would fill. */
function writingSpawn(bytes = "capture bytes"): CaptureSpawner {
  return vi.fn(async (_file: string, args: readonly string[]) => {
    const output = args[args.length - 1];
    if (output === undefined) throw new Error("no output path in the capture args");
    writeFileSync(output, bytes);
  });
}

function jobRunner(registry: JobRegistry, spawn: CaptureSpawner) {
  return (_jobId: string, input: CaptureJobInput): Promise<void> =>
    runCaptureJob(
      {
        registry,
        spawn,
        unlink: async (file) => {
          await rm(file, { force: true });
        },
        rename,
      },
      input,
    );
}

function draftFiles(root: string): string[] {
  try {
    return readdirSync(path.join(root, "assets")).filter((name) => name.endsWith(".mp4"));
  } catch {
    return [];
  }
}

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
  for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
});

describe("startCapture", () => {
  it("starts a capture job", async () => {
    const { project, registry } = await createSetup();

    const response = await startCapture(
      { fs: nodeFileSystem, registry, now, probe, runCapture: jobRunner(registry, writingSpawn()) },
      { projectRoot: project.root, durationSeconds: 5 },
    );

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ kind: "capture" });

    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"));
  });

  it("records the captured file as a new active source", async () => {
    const { project, registry } = await createSetup();

    const response = await startCapture(
      {
        fs: nodeFileSystem,
        registry,
        now,
        probe,
        runCapture: jobRunner(registry, writingSpawn("captured bytes")),
      },
      { projectRoot: project.root, durationSeconds: 5 },
    );

    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"));

    const opened = await openProject(nodeFileSystem, project.root);
    expect(opened.media?.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mp4$/);

    const db = project.open();
    try {
      const active = db.activeSource();
      expect(active?.mode).toBe("copy");
      expect(active?.durationSeconds).toBe(5);
      expect(db.view().items).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("marks the job done only after the source registration completed", async () => {
    const { project, registry } = await createSetup();

    let releaseRegistration!: () => void;
    let registrationStarted = false;
    const gate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    const gatedRegister = async (
      root: string,
      mediaPath: string,
      options: RegisterProjectMediaOptions,
    ) => {
      registrationStarted = true;
      await gate;
      return registerProjectMedia(root, mediaPath, options);
    };

    const response = await startCapture(
      {
        fs: nodeFileSystem,
        registry,
        now,
        probe,
        register: gatedRegister,
        runCapture: jobRunner(registry, writingSpawn()),
      },
      { projectRoot: project.root, durationSeconds: 5 },
    );

    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => expect(registrationStarted).toBe(true));
    expect(registry.get(jobId)?.status).toBe("running");

    releaseRegistration();
    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"));

    const opened = await openProject(nodeFileSystem, project.root);
    expect(opened.media?.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mp4$/);
  });

  it("a cancel during the source registration is rejected and the job ends done", async () => {
    const { project, registry } = await createSetup();

    let releaseRegistration!: () => void;
    let registrationStarted = false;
    const gate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    const gatedRegister = async (
      root: string,
      mediaPath: string,
      options: RegisterProjectMediaOptions,
    ) => {
      registrationStarted = true;
      await gate;
      return registerProjectMedia(root, mediaPath, options);
    };

    const response = await startCapture(
      {
        fs: nodeFileSystem,
        registry,
        now,
        probe,
        register: gatedRegister,
        runCapture: jobRunner(registry, writingSpawn()),
      },
      { projectRoot: project.root, durationSeconds: 5 },
    );

    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => expect(registrationStarted).toBe(true));

    await expect(registry.cancel(jobId)).rejects.toMatchObject({ code: "publishing" });
    expect(registry.get(jobId)?.status).toBe("running");

    releaseRegistration();
    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("done"));
  });

  it("fails the job when the source registration fails and removes the published file", async () => {
    const { project, registry } = await createSetup();

    const response = await startCapture(
      {
        fs: nodeFileSystem,
        registry,
        now,
        probe,
        register: async () => {
          throw new Error("disk full");
        },
        runCapture: jobRunner(registry, writingSpawn()),
      },
      { projectRoot: project.root, durationSeconds: 5 },
    );

    const jobId = (response.body as { id: string }).id;
    await vi.waitFor(() => expect(registry.get(jobId)?.status).toBe("failed"));
    expect(registry.get(jobId)?.error).toContain("disk full");
    expect(registry.get(jobId)?.error).toContain("removed");
    expect(draftFiles(project.root)).toEqual([]);

    const opened = await openProject(nodeFileSystem, project.root);
    expect(opened.media).toBeUndefined();
  });

  it("passes a plain-JSON capture request with no onOutput callback", async () => {
    const { project, registry } = await createSetup();
    const requests: unknown[] = [];
    const runCapture = vi.fn(async (jobId: string, input: CaptureJobInput) => {
      requests.push(input.request);
      await registry.start(jobId);
      await registry.complete(jobId, { outputPath: input.request.outputPath });
    });

    await startCapture(
      { fs: nodeFileSystem, registry, now, probe, runCapture },
      { projectRoot: project.root, durationSeconds: 5 },
    );

    expect(requests).toHaveLength(1);
    const request = requests[0] as Record<string, unknown>;
    expect("onOutput" in request).toBe(false);
    expect(typeof request.outputPath).toBe("string");
    expect(JSON.parse(JSON.stringify(request))).toEqual(request);
  });

  it("rejects a missing duration", async () => {
    const { project, registry } = await createSetup();
    const runCapture = vi.fn(async () => undefined);

    const response = await startCapture(
      { fs: nodeFileSystem, registry, now, probe, runCapture },
      { projectRoot: project.root },
    );

    expect(response.status).toBe(400);
  });

  it("rejects an unknown project", async () => {
    const { registry } = await createSetup();
    const runCapture = vi.fn(async () => undefined);

    const response = await startCapture(
      { fs: nodeFileSystem, registry, now, probe, runCapture },
      { projectRoot: emptyDirectory(), durationSeconds: 5 },
    );

    expect(response.status).toBe(404);
  });
});
