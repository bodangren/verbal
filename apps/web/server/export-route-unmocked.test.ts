/**
 * The two export routes without the mocks of `export-route.test.ts`.
 *
 * The real route handlers run with the real error mapper, presets, alias
 * check, validation and job registry. Only the probe, the FFmpeg spawn and the
 * plain-export runner are spies, so that a test can assert that no job starts.
 * `apps/web/server/request-schema.ts` is loaded by the parser proof only, so a
 * missing module fails that one test with an assertion, not the whole file.
 */
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { link, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { publishAtomically } from "@verbal/media";
import { STORYBOARD_SCHEMA_VERSION, serializeStoryboard } from "@verbal/storyboard";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";
import { setJobRegistry } from "./registry";

const media = vi.hoisted(() => ({
  runCommand: vi.fn(),
  spawnProcess: vi.fn(),
  runExport: vi.fn(),
}));

vi.mock("@verbal/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@verbal/media")>();
  return {
    ...actual,
    runCommand: media.runCommand,
    spawnProcess: media.spawnProcess,
    runExport: media.runExport,
  };
});

const { parseRequestSpy } = vi.hoisted(() => ({ parseRequestSpy: vi.fn() }));

// The factory runs only when request-schema is imported. At HEAD the module is
// absent, so the parser proof gets a rejected import and fails its assertion.
vi.mock("./request-schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./request-schema")>();
  parseRequestSpy.mockImplementation(actual.parseRequest);
  return { ...actual, parseRequest: parseRequestSpy };
});

import plainExport from "../pages/api/export";
import storyboardExport from "../pages/api/storyboard/export";

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

/** An ffprobe answer for a 10 s, 30 fps source with sound. */
const PROBE_JSON = JSON.stringify({
  streams: [
    {
      index: 0,
      codec_type: "video",
      codec_name: "h264",
      width: 1280,
      height: 720,
      r_frame_rate: "30/1",
      duration: "10.000000",
    },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
  ],
  format: { duration: "10.000000", size: "1000", format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
});

/** A path that no check reaches, because every bad body stops before a read. */
const UNUSED_ROOT = "/tmp/opencode/verbal-unmocked-project";

const GEOMETRY = { fps: 30, width: 1280, height: 720 };

const BRAND = {
  title: { text: "Export" },
  outro: { text: "" },
  contact: { name: "" },
  lowerThird: { name: "" },
  loudnessLufs: -16,
};

type TestResponse = ServerResponse & { statusCode?: number; body?: unknown };

function request(body: unknown): IncomingMessage {
  const incoming = new EventEmitter() as IncomingMessage;
  incoming.method = "POST";
  incoming.headers = { host: "127.0.0.1" };
  (incoming as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  return incoming;
}

function response(): TestResponse {
  const result: {
    statusCode?: number;
    body?: unknown;
    writeHead(status: number): unknown;
    setHeader(): unknown;
    end(body: string): void;
  } = {
    writeHead(status: number) {
      result.statusCode = status;
      return result;
    },
    setHeader() {
      return result;
    },
    end(body: string) {
      result.body = JSON.parse(body);
    },
  };
  return result as unknown as TestResponse;
}

async function call(handler: Handler, body: unknown): Promise<TestResponse> {
  const result = response();
  await handler(request(body), result);
  return result;
}

type RouteCase = {
  name: string;
  handler: Handler;
  /** The field that names the project: `projectRoot` on /api/export, `root` on the storyboard route. */
  rootField: "projectRoot" | "root";
  /** Fields of the web page's storyboard export body, absent on the plain route. */
  extra: Record<string, unknown>;
  /** True when the route reads `storyboard.json`. */
  storyboard: boolean;
};

const ROUTES: RouteCase[] = [
  {
    name: "POST /api/export",
    handler: plainExport,
    rootField: "projectRoot",
    extra: {},
    storyboard: false,
  },
  {
    name: "POST /api/storyboard/export",
    handler: storyboardExport,
    rootField: "root",
    extra: {
      preset: "web-h264",
      includeBrand: false,
      brand: BRAND,
      geometry: GEOMETRY,
    },
    storyboard: true,
  },
];

function validBody(route: RouteCase, root: string, name = "out.mp4"): Record<string, unknown> {
  return {
    [route.rootField]: root,
    outputPath: path.join(root, "exports", name),
    sequenceId: "seq-1",
    revision: 0,
    ...route.extra,
  };
}

/** One bad body and the exact text that the route answers for it today. */
const BAD_BODIES: {
  name: string;
  body: (base: Record<string, unknown>, rootField: RouteCase["rootField"]) => unknown;
  text: (rootField: RouteCase["rootField"]) => string;
}[] = [
  {
    name: "a missing <root>",
    body: (base, rootField) => {
      const copy = { ...base };
      delete copy[rootField];
      return copy;
    },
    text: (rootField) => `${rootField} is required`,
  },
  {
    name: "a <root> of a wrong type",
    body: (base, rootField) => ({ ...base, [rootField]: 42 }),
    text: (rootField) => `${rootField} is required`,
  },
  {
    name: "a relative outputPath",
    body: (base) => ({ ...base, outputPath: "exports/out.mp4" }),
    text: () => "outputPath must be an absolute path",
  },
  {
    name: "a NUL byte in outputPath",
    body: (base) => ({ ...base, outputPath: `${String(base.outputPath)}\u0000.mp4` }),
    text: () => "outputPath contains a null byte",
  },
  {
    name: "revision -1",
    body: (base) => ({ ...base, revision: -1 }),
    text: () => "revision must be a non-negative integer",
  },
  {
    name: "revision 1.5",
    body: (base) => ({ ...base, revision: 1.5 }),
    text: () => "revision must be a non-negative integer",
  },
  {
    name: 'revision "1"',
    body: (base) => ({ ...base, revision: "1" }),
    text: () => "revision must be a non-negative integer",
  },
  {
    name: "a body that is not an object",
    body: () => "not a body",
    text: (rootField) => `${rootField} is required`,
  },
];

const projects: TestProject[] = [];
let registry: JobRegistry;
let createSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  registry = await JobRegistry.open(createMemoryJobStore(), () => new Date("2026-12-23T00:00:00.000Z"));
  setJobRegistry(registry);
  createSpy = vi.spyOn(registry, "create");
  media.runCommand.mockResolvedValue({ stdout: PROBE_JSON, stderr: "" });
  media.spawnProcess.mockRejectedValue(new Error("FFmpeg start replaced by the test"));
  media.runExport.mockImplementation(runExportChanging(async () => undefined));
});

afterEach(() => {
  createSpy.mockRestore();
  setJobRegistry(undefined);
  media.runCommand.mockReset();
  media.spawnProcess.mockReset();
  media.runExport.mockReset();
  parseRequestSpy.mockClear();
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
});

/**
 * Replaces the FFmpeg run of the plain export with the real publication: the
 * partial is written through `publishAtomically` itself, `change` runs on the
 * destination after the write, and the publish check runs before the rename.
 * A refused check removes the partial, as in the product.
 */
function runExportChanging(change: (destination: string) => Promise<void>) {
  return async (input: Record<string, unknown>): Promise<void> => {
    const out = input.outputPath as string;
    await publishAtomically({
      outputPath: out,
      jobId: (input.jobId as string | undefined) ?? "job",
      write: async (partialPath) => {
        await mkdir(path.dirname(partialPath), { recursive: true });
        await writeFile(partialPath, "new-bytes");
        await change(out);
      },
      beforeRename: input.beforeRename as (() => boolean | Promise<boolean>) | undefined,
    });
  };
}

/** Waits for the job of a 202 answer and gives its final state. */
async function waitForJob(result: TestResponse) {
  const jobId = (result.body as { id: string }).id;
  await vi.waitFor(
    () => {
      expect(["done", "failed", "cancelled"]).toContain(registry.get(jobId)?.status);
    },
    { timeout: 10_000 },
  );
  const job = registry.get(jobId);
  if (job === undefined) throw new Error(`job ${jobId} is missing`);
  return job;
}

/** Asserts the exact 409 body of a replacement refusal. */
function expectDestinationExistsBody(answer: unknown, outputPath: string): void {
  const body = answer as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(["code", "error", "outputPath", "token"]);
  expect(body.code).toBe("destination-exists");
  expect(typeof body.error).toBe("string");
  expect((body.error as string).length).toBeGreaterThan(0);
  expect(String(body.error).toLowerCase()).not.toContain("already exists");
  expect(typeof body.token).toBe("string");
  expect((body.token as string).length).toBeGreaterThan(0);
  expect(body.outputPath).toBe(outputPath);
}

/** Asserts that the publish folder holds no partial file. */
async function expectNoPartial(destination: string): Promise<void> {
  const files = await readdir(path.dirname(destination));
  expect(files.filter((file) => file.includes(".partial"))).toEqual([]);
}

function useProject(options: Parameters<typeof makeTestProject>[0] = {}): TestProject {
  const project = makeTestProject({
    media: { fileName: "take.mp4", durationSeconds: 10 },
    words: sampleWords(["one", "two", "three"]),
    ...options,
  });
  projects.push(project);
  return project;
}

function currentRevision(project: TestProject): { sequenceId: string; revision: number } {
  const db = project.open();
  try {
    const view = db.view();
    if (view.sequenceId === null) throw new Error("no sequence");
    return { sequenceId: view.sequenceId, revision: view.revision };
  } finally {
    db.close();
  }
}

/** Writes the one-scene talk storyboard that the storyboard export reads. */
function saveTalkStoryboard(project: TestProject): void {
  writeFileSync(
    path.join(project.root, "storyboard.json"),
    serializeStoryboard({
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      scenes: [
        {
          id: "talk-1",
          anchor: {
            kind: "words",
            sourceId: "",
            transcriptVersion: 0,
            startWordId: "w0",
            endWordId: "w1",
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    }),
  );
}

/** Waits until every job that the route started has ended. */
async function settleJobs(): Promise<void> {
  const started = await Promise.all(
    (createSpy.mock.results as { value: unknown }[]).map(
      (result) => result.value as Promise<{ id: string }>,
    ),
  );
  await vi.waitFor(
    () => {
      for (const job of started) {
        expect(["done", "failed", "cancelled"]).toContain(registry.get(job.id)?.status);
      }
    },
    { timeout: 10_000 },
  );
}

describe.each(ROUTES)("$name schema cases", (route) => {
  it.each(BAD_BODIES)("refuses $name with 400 and no job", async (bad) => {
    const body = bad.body(validBody(route, UNUSED_ROOT), route.rootField);

    const result = await call(route.handler, body);

    expect(result.statusCode, JSON.stringify(result.body)).toBe(400);
    expect(result.body).toEqual({ error: bad.text(route.rootField) });
    expect(createSpy).not.toHaveBeenCalled();
    expect(registry.list()).toEqual([]);
  });

  it("accepts a valid body, an unknown key and an unknown preset", async () => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);

    const bodies = [
      { ...validBody(route, project.root, "out-a.mp4"), sequenceId, revision },
      { ...validBody(route, project.root, "out-b.mp4"), sequenceId, revision, unknownKey: "ignored" },
      { ...validBody(route, project.root, "out-c.mp4"), sequenceId, revision, preset: "no-such-preset" },
    ];
    for (const body of bodies) {
      createSpy.mockClear();
      const result = await call(route.handler, body);
      expect(result.statusCode, JSON.stringify(result.body)).toBe(202);
      expect(result.body).toMatchObject({ id: expect.any(String) });
      expect(createSpy).toHaveBeenCalledTimes(1);
      await settleJobs();
    }
  });
});

describe("parser proof", () => {
  it("parses each export request once through the real parseRequest", async () => {
    const module = await import("./request-schema").catch(() => null);
    expect(module, "apps/web/server/request-schema.ts must exist").not.toBeNull();

    parseRequestSpy.mockClear();
    await call(plainExport, {});
    expect(parseRequestSpy).toHaveBeenCalledTimes(1);

    parseRequestSpy.mockClear();
    await call(storyboardExport, {});
    expect(parseRequestSpy).toHaveBeenCalledTimes(1);
  });
});

describe.each(ROUTES)("$name replacement consent (S8a)", (route) => {
  it("proceeds when the destination is absent and ignores a replaceToken", async () => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const base = { ...validBody(route, project.root), sequenceId, revision };

    const result = await call(route.handler, { ...base, replaceToken: "stale-token" });
    expect(result.statusCode, JSON.stringify(result.body)).toBe(202);
    expect(createSpy).toHaveBeenCalledTimes(1);
    await settleJobs();
  });

  it("returns 409 with token and effective outputPath when destination exists (no/stale/wrong token)", async () => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const body = { ...validBody(route, project.root), sequenceId, revision } as Record<string, unknown>;
    const destination = body.outputPath as string;
    await mkdir(path.dirname(destination), { recursive: true });
    writeFileSync(destination, "old-bytes");
    const before = await stat(destination);

    for (const token of [undefined, "wrong-token", "stale-token"]) {
      createSpy.mockClear();
      const payload = token === undefined ? body : { ...body, replaceToken: token };
      const result = await call(route.handler, payload);
      expect(result.statusCode, JSON.stringify(result.body)).toBe(409);
      expectDestinationExistsBody(result.body, destination);
      expect(createSpy).not.toHaveBeenCalled();
      expect(registry.list()).toEqual([]);
    }

    const after = await stat(destination);
    expect(await readFile(destination, "utf8")).toBe("old-bytes");
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);

    // the token of that 409 then proceeds
    createSpy.mockClear();
    const first = await call(route.handler, body);
    expect(first.statusCode).toBe(409);
    const token = (first.body as { token?: string }).token;
    expect(typeof token).toBe("string");
    const second = await call(route.handler, { ...body, replaceToken: token });
    expect(second.statusCode, JSON.stringify(second.body)).toBe(202);
    expect(createSpy).toHaveBeenCalledTimes(1);
    await settleJobs();
  });

  it("refuses a replaceToken that is not a string with 400 and no job", async () => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const body = { ...validBody(route, project.root), sequenceId, revision };

    const result = await call(route.handler, { ...body, replaceToken: 123 });
    expect(result.statusCode, JSON.stringify(result.body)).toBe(400);
    expect(result.body).toEqual({ error: "replaceToken must be a string" });
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("gives a new token after destination changes and keeps symlink target bytes (S8a)", async () => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const base = { ...validBody(route, project.root), sequenceId, revision } as Record<string, unknown>;
    const destination = base.outputPath as string;
    await mkdir(path.dirname(destination), { recursive: true });
    writeFileSync(destination, "old");
    const first = await call(route.handler, base);
    expect(first.statusCode).toBe(409);
    const token1 = (first.body as { token?: string }).token;
    expect(typeof token1).toBe("string");

    // change file -> old token stale, new token differs
    writeFileSync(destination, "changed");
    const second = await call(route.handler, { ...base, replaceToken: token1 });
    expect(second.statusCode, JSON.stringify(second.body)).toBe(409);
    const token2 = (second.body as { token?: string }).token;
    expect(typeof token2).toBe("string");
    expect(token2).not.toBe(token1);

    // symlink as destination: token is for the link, target bytes stay
    const target = path.join(path.dirname(destination), "target.mp4");
    writeFileSync(target, "target-bytes");
    await rm(destination);
    await symlink(target, destination);
    const sym = await call(route.handler, base);
    expect(sym.statusCode).toBe(409);
    const symToken = (sym.body as { token?: string }).token;
    expect(typeof symToken).toBe("string");
    // token differs from target file token (link is seen as itself)
    const targetReq = { ...base, outputPath: target };
    const targetRes = await call(route.handler, targetReq);
    expect(targetRes.statusCode, JSON.stringify(targetRes.body)).toBe(409);
    expect((targetRes.body as { token?: string }).token).not.toBe(symToken);
    expect(await readFile(target, "utf8")).toBe("target-bytes");
  });

  it("keeps earlier refusals ahead of destination-exists (S8a guard)", async () => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const base = { ...validBody(route, project.root), sequenceId, revision } as Record<string, unknown>;
    const destination = base.outputPath as string;
    await mkdir(path.dirname(destination), { recursive: true });
    writeFileSync(destination, "existing");

    // bad body / schema refusal stays 400 (not 409)
    const bad = await call(route.handler, { ...base, revision: -1 });
    expect(bad.statusCode).toBe(400);
    expect((bad.body as { code?: string }).code).not.toBe("destination-exists");

    // source alias stays 400
    const mediaPath = project.mediaPath;
    if (mediaPath === null) throw new Error("the project has no media");
    const alias = await call(route.handler, { ...base, outputPath: mediaPath });
    expect(alias.statusCode, JSON.stringify(alias.body)).toBe(400);
    expect((alias.body as { error?: string }).error).toContain("must not be");
    expect((alias.body as { code?: string }).code).not.toBe("destination-exists");

    // unknown revision stays 422
    const unknown = await call(route.handler, { ...base, revision: revision + 99 });
    expect(unknown.statusCode, JSON.stringify(unknown.body)).toBe(422);
    expect((unknown.body as { code?: string }).code).toBe("unknown-revision");
  });
});

describe("effective outputPath in 409 (S8a)", () => {
  it("plain export: a request for talk.mov with the web preset names talk.mp4", async () => {
    const project = useProject();
    const { sequenceId, revision } = currentRevision(project);
    const body = {
      ...validBody(ROUTES[0]!, project.root, "talk.mov"),
      sequenceId,
      revision,
      preset: "web-h264",
    } as Record<string, unknown>;
    const effective = path.join(project.root, "exports", "talk.mp4");
    await mkdir(path.dirname(effective), { recursive: true });
    writeFileSync(effective, "old");

    const result = await call(plainExport, body);
    expect(result.statusCode, JSON.stringify(result.body)).toBe(409);
    expectDestinationExistsBody(result.body, effective);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("storyboard export: a request for talk.mov with the web preset names talk.mp4", async () => {
    const project = useProject();
    saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const body = { ...validBody(ROUTES[1]!, project.root, "talk.mov"), sequenceId, revision } as Record<string, unknown>;
    const effective = path.join(project.root, "exports", "talk.mp4");
    await mkdir(path.dirname(effective), { recursive: true });
    writeFileSync(effective, "old");

    const result = await call(storyboardExport, body);
    expect(result.statusCode, JSON.stringify(result.body)).toBe(409);
    expectDestinationExistsBody(result.body, effective);
    expect(createSpy).not.toHaveBeenCalled();
  });
});

describe.each(ROUTES)("$name document destinations (S8b)", (route) => {
  type DocumentCase = {
    name: string;
    prepare: (project: TestProject, root: string) => Promise<{ requested: string; document: string }>;
    status: 400 | 202;
  };

  /** The hash of a document, or null when it does not exist. */
  async function documentHash(target: string): Promise<string | null> {
    try {
      return createHash("sha256").update(await readFile(target)).digest("hex");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return null;
      throw error;
    }
  }

  const DOCUMENT_CASES: DocumentCase[] = [
    {
      name: "refuses a requested project.json",
      prepare: async (_project, root) => {
        await writeFile(path.join(root, "project.json"), "{}");
        return { requested: path.join(root, "project.json"), document: path.join(root, "project.json") };
      },
      status: 400,
    },
    {
      name: "refuses a requested storyboard.json",
      prepare: async (_project, root) => {
        if (!route.storyboard) await writeFile(path.join(root, "storyboard.json"), "{}");
        return {
          requested: path.join(root, "storyboard.json"),
          document: path.join(root, "storyboard.json"),
        };
      },
      status: 400,
    },
    {
      name: "refuses a requested project.db",
      prepare: async (_project, root) => ({
        requested: path.join(root, "project.db"),
        document: path.join(root, "project.db"),
      }),
      status: 400,
    },
    {
      name: "refuses a requested project.db-wal, also when it is absent",
      prepare: async (_project, root) => ({
        requested: path.join(root, "project.db-wal"),
        document: path.join(root, "project.db-wal"),
      }),
      status: 400,
    },
    {
      name: "refuses a requested project.db-shm, also when it is absent",
      prepare: async (_project, root) => ({
        requested: path.join(root, "project.db-shm"),
        document: path.join(root, "project.db-shm"),
      }),
      status: 400,
    },
    {
      name: "refuses a requested path that resolves to project.db",
      prepare: async (_project, root) => ({
        requested: path.join(root, "exports", "..", "project.db"),
        document: path.join(root, "project.db"),
      }),
      status: 400,
    },
    {
      name: "refuses a requested path in a symlinked project folder",
      prepare: async (_project, root) => {
        const linkRoot = path.join(path.dirname(root), "linked-project");
        await symlink(root, linkRoot);
        return { requested: path.join(linkRoot, "project.db"), document: path.join(root, "project.db") };
      },
      status: 400,
    },
    {
      name: "refuses a final path that is a symlink to project.db",
      prepare: async (_project, root) => {
        const exports = path.join(root, "exports");
        await mkdir(exports, { recursive: true });
        await symlink(path.join(root, "project.db"), path.join(exports, "a.mp4"));
        return { requested: path.join(exports, "a.mov"), document: path.join(root, "project.db") };
      },
      status: 400,
    },
    {
      name: "refuses a final path that is a hardlink to project.db",
      prepare: async (_project, root) => {
        const exports = path.join(root, "exports");
        await mkdir(exports, { recursive: true });
        await link(path.join(root, "project.db"), path.join(exports, "b.mp4"));
        return { requested: path.join(exports, "b.mov"), document: path.join(root, "project.db") };
      },
      status: 400,
    },
    {
      name: "proceeds for a project.json of another folder",
      prepare: async (_project, root) => {
        const other = path.join(path.dirname(root), "other-project");
        await mkdir(other, { recursive: true });
        return {
          requested: path.join(other, "project.json"),
          document: path.join(root, "project.db"),
        };
      },
      status: 202,
    },
    {
      name: "proceeds for a project.json in another folder of the project",
      prepare: async (_project, root) => {
        const exports = path.join(root, "exports");
        await mkdir(exports, { recursive: true });
        return {
          requested: path.join(exports, "project.json"),
          document: path.join(root, "project.db"),
        };
      },
      status: 202,
    },
    {
      name: "proceeds for a project.mp4",
      prepare: async (_project, root) => ({
        requested: path.join(root, "project.mp4"),
        document: path.join(root, "project.db"),
      }),
      status: 202,
    },
  ];

  it.each(DOCUMENT_CASES)("$name", async (testCase) => {
    const project = useProject();
    if (route.storyboard) saveTalkStoryboard(project);
    const { sequenceId, revision } = currentRevision(project);
    const { requested, document } = await testCase.prepare(project, project.root);
    const before = await documentHash(document);
    createSpy.mockClear();

    const result = await call(route.handler, {
      ...validBody(route, project.root),
      outputPath: requested,
      sequenceId,
      revision,
    });

    expect(result.statusCode, JSON.stringify(result.body)).toBe(testCase.status);
    if (testCase.status === 400) {
      expect(createSpy).not.toHaveBeenCalled();
      expect(registry.list()).toEqual([]);
    } else {
      await settleJobs();
    }
    expect(await documentHash(document)).toBe(before);
  });
});

describe("POST /api/export single-pass publish destination (S8a)", () => {
  /** Starts one plain export and gives its body and destination. */
  function plainBody(project: TestProject): Record<string, unknown> {
    const { sequenceId, revision } = currentRevision(project);
    return { ...validBody(ROUTES[0]!, project.root), sequenceId, revision } as Record<string, unknown>;
  }

  it("fails when destination appears during the job (absent -> exists) and keeps user bytes; beginPublish not called", async () => {
    const project = useProject();
    const body = plainBody(project);
    const destination = body.outputPath as string;
    await mkdir(path.dirname(destination), { recursive: true });
    const beginPublish = vi.spyOn(registry, "beginPublish");
    media.runExport.mockImplementation(
      runExportChanging(async (out) => {
        await writeFile(out, "someone-else");
      }),
    );

    const result = await call(plainExport, body);
    expect(result.statusCode, JSON.stringify(result.body)).toBe(202);
    const job = await waitForJob(result);
    expect(job.status).toBe("failed");
    expect(String(job.error)).toMatch(/destination changed/i);
    expect(String(job.error)).toMatch(/did not replace/i);
    expect(await readFile(destination, "utf8")).toBe("someone-else");
    expect(beginPublish).not.toHaveBeenCalled();
    await expectNoPartial(destination);
  });

  it("fails when destination changes during the job (present + token case) and keeps user bytes; beginPublish not called", async () => {
    const project = useProject();
    const body = plainBody(project);
    const destination = body.outputPath as string;
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, "old-bytes");
    const beginPublish = vi.spyOn(registry, "beginPublish");
    media.runExport.mockImplementation(
      runExportChanging(async (out) => {
        await writeFile(out, "changed-mid-job");
      }),
    );

    const first = await call(plainExport, body);
    expect(first.statusCode, JSON.stringify(first.body)).toBe(409);
    const token = (first.body as { token?: string }).token;
    expect(typeof token).toBe("string");
    const second = await call(plainExport, { ...body, replaceToken: token });
    expect(second.statusCode, JSON.stringify(second.body)).toBe(202);
    const job = await waitForJob(second);
    expect(job.status).toBe("failed");
    expect(String(job.error)).toMatch(/destination changed/i);
    expect(String(job.error)).toMatch(/did not replace/i);
    expect(await readFile(destination, "utf8")).toBe("changed-mid-job");
    expect(beginPublish).not.toHaveBeenCalled();
    await expectNoPartial(destination);
  });

  it("fails when destination disappears during the job (present + token case) and path stays absent; beginPublish not called", async () => {
    const project = useProject();
    const body = plainBody(project);
    const destination = body.outputPath as string;
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, "old-bytes");
    const beginPublish = vi.spyOn(registry, "beginPublish");
    media.runExport.mockImplementation(
      runExportChanging(async (out) => {
        await rm(out, { force: true });
      }),
    );

    const first = await call(plainExport, body);
    expect(first.statusCode, JSON.stringify(first.body)).toBe(409);
    const token = (first.body as { token?: string }).token;
    expect(typeof token).toBe("string");
    const second = await call(plainExport, { ...body, replaceToken: token });
    expect(second.statusCode, JSON.stringify(second.body)).toBe(202);
    const job = await waitForJob(second);
    expect(job.status).toBe("failed");
    expect(String(job.error)).toMatch(/destination changed/i);
    expect(String(job.error)).toMatch(/did not replace/i);
    await expect(readFile(destination, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(beginPublish).not.toHaveBeenCalled();
    await expectNoPartial(destination);
  });

  it("fails on a stat error other than ENOENT at publish (the destination folder becomes a file); beginPublish not called", async () => {
    const project = useProject();
    const body = plainBody(project);
    const destination = body.outputPath as string;
    const folder = path.dirname(destination);
    const beginPublish = vi.spyOn(registry, "beginPublish");
    media.runExport.mockImplementation(
      runExportChanging(async () => {
        // lstat(destination) now answers ENOTDIR: an ancestor is a file.
        await rm(folder, { recursive: true, force: true });
        await writeFile(folder, "not a folder");
      }),
    );

    const result = await call(plainExport, body);
    expect(result.statusCode, JSON.stringify(result.body)).toBe(202);
    const job = await waitForJob(result);
    expect(job.status).toBe("failed");
    expect(String(job.error)).toMatch(/ENOTDIR/);
    expect(beginPublish).not.toHaveBeenCalled();
    expect(await readFile(folder, "utf8")).toBe("not a folder");
  });
});
