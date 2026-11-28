import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import handler from "../pages/api/transcribe/batch";
import { setJobRegistry } from "./registry";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";

describe("POST /api/transcribe/batch", () => {
  let mediaFree: TestProject;
  let withTranscript: TestProject;
  let server: ReturnType<typeof createServer>;
  let base = "";
  let registry: JobRegistry;

  beforeAll(async () => {
    mediaFree = makeTestProject({ name: "no-media" });
    // The transcribed project also needs media, or "no-media" would win over
    // "transcribed" and hide the reason this test exists for.
    withTranscript = makeTestProject({
      name: "transcribed",
      media: { fileName: "take.mp4" },
      words: sampleWords(["hi"]),
    });

    server = createServer((request, response) => {
      void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mediaFree.cleanup();
    withTranscript.cleanup();
    setJobRegistry(undefined);
  });

  beforeEach(async () => {
    registry = await JobRegistry.open(createMemoryJobStore());
    setJobRegistry(registry);
  });

  afterEach(() => {
    setJobRegistry(undefined);
  });

  async function waitForJob(id: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const record = registry.get(id);
      if (record !== undefined && record.status !== "queued" && record.status !== "running") {
        return record;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("batch job did not finish");
  }

  it("plans skips with their reasons and completes the job", async () => {
    const response = await fetch(`${base}/api/transcribe/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [mediaFree.root, withTranscript.root] }),
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      plan: { items: { root: string; action: string; reason?: string }[] };
      job: { id: string };
    };

    expect(body.plan.items).toEqual([
      { root: mediaFree.root, action: "skip", reason: "no-media" },
      { root: withTranscript.root, action: "skip", reason: "transcribed" },
    ]);

    const finished = await waitForJob(body.job.id);
    expect(finished.status).toBe("done");
  });

  it("collapses a duplicated root", async () => {
    const response = await fetch(`${base}/api/transcribe/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [withTranscript.root, withTranscript.root] }),
    });

    const body = (await response.json()) as { plan: { items: unknown[] } };
    expect(body.plan.items).toHaveLength(1);
  });

  it("rejects malformed input and another method", async () => {
    const notArray = await fetch(`${base}/api/transcribe/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots: "nope" }),
    });
    expect(notArray.status).toBe(400);

    const relative = await fetch(`${base}/api/transcribe/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots: ["relative/path"] }),
    });
    expect(relative.status).toBe(400);

    const get = await fetch(`${base}/api/transcribe/batch`);
    expect(get.status).toBe(405);
  });
});
