/**
 * The order of the consent check among the other refusals, and the wiring of
 * the publish check through the real routes (spec FR9).
 *
 * The route handlers, the job registry, the exporters and the publication run
 * unchanged. Only the two media processes (ffprobe and FFmpeg) are replaced.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, promises as nodeFs, writeFileSync } from "node:fs";
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink,
  unlink, utimes, writeFile,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createFileJobStore, nodeFileSystem, type FileSystem } from "@verbal/core";
import { ExportError, partialPathFor, type Spawner } from "@verbal/media";
import { ProjectDb } from "@verbal/core/project-db";
import { STORYBOARD_SCHEMA_VERSION, serializeStoryboard } from "@verbal/storyboard";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";
import { setJobRegistry } from "./registry";
import { createJobApi } from "./jobs-api";
import { openSpeechDatabase } from "./speech-db";
import { startStoryboardExport, type StartStoryboardExportDeps } from "./storyboard-api";
import { checkRenderedVideo, probeRenderedVideo } from "./render-probe";
import { playbackFileFor, startPlaybackRender } from "./playback";

const media = vi.hoisted(() => ({
  runCommand: vi.fn(),
  spawnProcess: vi.fn<Spawner>(),
  readSoundFrames: vi.fn(),
}));

// runExport binds its own default spawner in the media package. Pass the test
// spawner to the real runner so that its argv and publication code both run.
vi.mock("@verbal/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@verbal/media")>();
  return {
    ...actual,
    ...media,
    runExport: (input: Parameters<typeof actual.runExport>[0]) =>
      actual.runExport({ ...input, spawner: media.spawnProcess }),
  };
});

/** Runs with each file that the export makes new, before the export gets its handle. */
const made = vi.hoisted(() => ({
  run: undefined as
    | undefined
    | ((file: string, handle: import("node:fs/promises").FileHandle) => void),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (args[1] === "wx") made.run?.(String(args[0]), handle);
      return handle;
    },
  };
});

import plainExport from "../pages/api/export";
import storyboardExport from "../pages/api/storyboard/export";

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
type Answer = ServerResponse & { statusCode?: number; body?: unknown };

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

const BRAND = {
  title: { text: "Export" },
  outro: { text: "" },
  contact: { name: "" },
  lowerThird: { name: "" },
  loudnessLufs: -16,
};

async function call(handler: Handler, body: unknown): Promise<Answer> {
  const incoming = new EventEmitter() as IncomingMessage;
  incoming.method = "POST";
  incoming.headers = { host: "127.0.0.1" };
  (incoming as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  const answer = {
    statusCode: undefined as number | undefined,
    body: undefined as unknown,
    writeHead(status: number) {
      answer.statusCode = status;
      return answer;
    },
    setHeader() {
      return answer;
    },
    end(text: string) {
      answer.body = JSON.parse(text);
    },
  };
  await handler(incoming, answer as unknown as ServerResponse);
  return answer as unknown as Answer;
}

const projects: TestProject[] = [];
let registry: JobRegistry;
let storeFolder: string;
/** A provenance file that an earlier export wrote: the export may replace it. */
const OLD_PROVENANCE = `${JSON.stringify(
  {
    schemaVersion: 1,
    createdAt: "2026-11-20T00:00:00.000Z",
    outputPath: "/old/film.mp4",
    brandKitHash: "0".repeat(64),
    scenes: [{ sceneId: "s1" }],
  },
  null,
  2,
)}\n`;

const store = () => createFileJobStore(nodeFileSystem, path.join(storeFolder, "jobs.json"));

/** The packet list of a 30 fps video of `frames` frames, as ffprobe prints it. */
function packetLines(frames: number): string {
  const packets = Array.from(
    { length: frames },
    (_, index) =>
      `packet|codec_type=video|pts_time=${(index / 30).toFixed(6)}|duration_time=0.033333\n`,
  );
  return `${packets.join("")}format|duration=${(frames / 30).toFixed(6)}\n`;
}

/** The provenance partial: a short name beside the output, without its name. */
function isSidecarPartial(file: string): boolean {
  return path.basename(file).startsWith("provenance.") && file.endsWith(".partial");
}

/** Runs inside the fake FFmpeg, before it writes its output. */
let duringJob: () => Promise<void>;
let atPartial: (target: string, frameCount: number) => Promise<void>;
let makeJoinedFile: (target: string, frameCount: number) => Promise<void>;
let actualOutputProbe: boolean;
const runLocal = promisify(execFile);

beforeEach(async () => {
  storeFolder = await mkdtemp(path.join(tmpdir(), "verbal-consent-jobs-"));
  registry = await JobRegistry.open(store());
  setJobRegistry(registry);
  duringJob = async () => undefined;
  atPartial = async () => undefined;
  makeJoinedFile = (target) => writeFile(target, "new-bytes");
  actualOutputProbe = false;
  media.runCommand.mockImplementation(async (file: string, args: readonly string[]) => {
    if (actualOutputProbe && args.at(-1)?.includes(".partial.")) {
      return runLocal("timeout", ["60", file, ...args]);
    }
    return { stdout: PROBE_JSON, stderr: "" };
  });
  media.readSoundFrames.mockResolvedValue([{ time: 0, samples: 480_000 }]);
  // The check of the joined video reads the frames that the steps asked for.
  let frames = 0;
  media.spawnProcess.mockImplementation(async (file: string, args: readonly string[], options) => {
    if (file === "ffprobe") {
      if (actualOutputProbe) {
        const result = await runLocal("timeout", ["60", file, ...args], { signal: options.signal });
        options.onStdout?.(result.stdout);
        options.onStderr?.(result.stderr);
        return;
      }
      options.onStdout?.(packetLines(frames));
      return;
    }
    const count = args.indexOf("-frames:v");
    if (count !== -1) frames += Number(args[count + 1]);
    await duringJob();
    const target = args.at(-1);
    if (target !== undefined && path.isAbsolute(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      if (path.basename(target).includes(".partial.")) {
        await makeJoinedFile(target, frames);
        await atPartial(target, frames);
      } else {
        await writeFile(target, "new-bytes");
      }
    }
  });
});

afterEach(async () => {
  setJobRegistry(undefined);
  made.run = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (projects.length > 0) {
    projects.pop()?.cleanup();
  }
  await rm(storeFolder, { recursive: true, force: true });
});

function makeProject(): TestProject {
  const project = makeTestProject({
    media: { fileName: "take.mp4", durationSeconds: 10 },
    words: sampleWords(["one", "two", "three"]),
  });
  projects.push(project);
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
  return project;
}

/** Replaces one second of the clip with a generated item. */
function punchIn(project: TestProject, options: { matched: boolean; cover: "auto" | "keep-picture" }): void {
  vi.stubEnv("SPEECH_PROVIDER", "fake");
  const bytes = Buffer.from("matched-bytes");
  const assetId = createHash("sha256").update(bytes).digest("hex");
  if (options.matched) {
    const file = path.join("assets", "speech", `${assetId}.wav`);
    mkdirSync(path.join(project.root, "assets", "speech"), { recursive: true });
    writeFileSync(path.join(project.root, file), bytes);
    const raw = openSpeechDatabase(project.root);
    try {
      raw
        .prepare(
          `INSERT INTO speech_assets
             (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
              channels, created_at)
           VALUES (?, 'fake', 'matched', ?, 'audio/wav', 1, 48000, 2, ?)`,
        )
        .run(assetId, file, new Date().toISOString());
    } finally {
      raw.close();
    }
  }
  const db = project.open();
  try {
    const view = db.view();
    const clip = view.items[0];
    if (clip?.kind !== "clip") throw new Error("no clip");
    const outcome = db.applyOperation(
      {
        opId: randomUUID(),
        sequenceId: view.sequenceId!,
        expectedRevision: view.revision,
        op: {
          kind: "punchIn",
          targets: [{ itemId: clip.id, inSeconds: 1, outSeconds: 2 }],
          assetId,
          heardId: "heard-1",
          transcriptVersion: 1,
          heardSettingsHash: "hash",
          text: "fixed",
          cover: options.cover,
          assetDurationSeconds: 1,
          words: [{ id: "x", text: "fixed", start: 0.1, end: 0.9 }],
          coverSourceSeconds: 1,
          providerAssetId: "p".repeat(64),
        },
      },
      "test edit",
    );
    if (outcome.status !== 200) throw new Error(`edit refused: ${outcome.code}`);
  } finally {
    db.close();
  }
}

/** Makes a linked file the active source, then changes the file. */
async function changeLinkedSource(project: TestProject): Promise<void> {
  const file = path.join(project.root, "linked-take.mp4");
  await writeFile(file, "linked-media-bytes");
  const info = await stat(file);
  const db = project.open();
  try {
    const added = db.addSource({
      contentHash: createHash("sha256").update("linked-media-bytes").digest("hex"),
      path: file,
      mode: "external",
      sizeBytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      durationSeconds: 10,
      hasVideo: true,
      hasAudio: true,
    });
    db.addTranscriptVersion(added.source.id, {
      engine: "test",
      language: "en",
      words: sampleWords(["one", "two", "three"]),
    });
  } finally {
    db.close();
  }
  await utimes(file, new Date(), new Date(1_700_000_100_000));
}

/** A body for the current revision, with the destination already present and no token. */
async function bodyWithExistingDestination(
  route: "plain" | "storyboard",
  project: TestProject,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown> & { outputPath: string }> {
  const db = project.open();
  let sequenceId: string | null;
  let revision: number;
  try {
    ({ sequenceId, revision } = db.view());
  } finally {
    db.close();
  }
  const outputPath = path.join(project.root, "exports", "out.mp4");
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, "old-bytes");
  return {
    sequenceId,
    revision,
    outputPath,
    ...(route === "plain"
      ? { projectRoot: project.root }
      : { root: project.root, brand: BRAND, includeBrand: false, geometry: { fps: 30, width: 1280, height: 720 } }),
    ...extra,
  };
}

const ROUTES = [
  { name: "plain" as const, handler: plainExport as Handler },
  { name: "storyboard" as const, handler: storyboardExport as Handler },
];

describe.each(ROUTES)("$name route: a refusal comes before destination-exists", (route) => {
  it("answers source-changed for a changed linked source", async () => {
    const project = makeProject();
    await changeLinkedSource(project);
    const body = await bodyWithExistingDestination(route.name, project);

    const answer = await call(route.handler, body);

    expect(answer.statusCode, JSON.stringify(answer.body)).toBe(409);
    expect((answer.body as { code?: string }).code).toBe("source-changed");
    expect(registry.list()).toEqual([]);
  });

  it("answers asset-missing for a generated item without its asset", async () => {
    const project = makeProject();
    punchIn(project, { matched: false, cover: "keep-picture" });
    const body = await bodyWithExistingDestination(route.name, project);

    const answer = await call(route.handler, body);

    expect(answer.statusCode, JSON.stringify(answer.body)).toBe(409);
    expect((answer.body as { code?: string }).code).toBe("asset-missing");
    expect(registry.list()).toEqual([]);
  });

  it("answers 503 without the slide renderer", async () => {
    const project = makeProject();
    // The plain route needs the renderer for the text cover of a generated item.
    if (route.name === "plain") punchIn(project, { matched: true, cover: "auto" });
    vi.stubEnv("VERBAL_REMOTION_RENDERER", path.join(project.root, "no-renderer", "render.mjs"));
    const body = await bodyWithExistingDestination(route.name, project, { includeBrand: true });

    const answer = await call(route.handler, body);

    expect(answer.statusCode, JSON.stringify(answer.body)).toBe(503);
    expect(registry.list()).toEqual([]);
  });
});

it("answers 400 and starts no job when the destination cannot be read", async () => {
  const project = makeProject();
  const body = await bodyWithExistingDestination("storyboard", project);

  const answer = await startStoryboardExport(
    {
      fs: nodeFileSystem,
      registry,
      renderer: { render: vi.fn() },
      run: vi.fn(),
      now: () => new Date(),
      lstat: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    },
    body,
  );

  expect(answer).toEqual({
    status: 400,
    body: { error: "cannot check the export destination: EACCES" },
  });
  expect(registry.list()).toEqual([]);
  expect(await readFile(body.outputPath, "utf8")).toBe("old-bytes");
});

describe.each([
  { name: "storyboard export", route: ROUTES[1]!, generated: false },
  { name: "plain export with a generated clip", route: ROUTES[0]!, generated: true },
])("$name: the publish check of a real job", ({ route, generated }) => {
  /** Gets the consent for the present file, then starts the job with it. */
  async function startWithConsent(changeDuringJob: (outputPath: string) => Promise<void>) {
    const project = makeProject();
    if (generated) punchIn(project, { matched: true, cover: "keep-picture" });
    const body = await bodyWithExistingDestination(route.name, project);
    const refused = await call(route.handler, body);
    expect(refused.statusCode, JSON.stringify(refused.body)).toBe(409);
    const replaceToken = (refused.body as { token: string }).token;
    let changed = false;
    duringJob = async () => {
      if (changed) return;
      changed = true;
      await changeDuringJob(body.outputPath);
    };
    const beginPublish = vi.spyOn(registry, "beginPublish");
    const started = await call(route.handler, { ...body, replaceToken });
    expect(started.statusCode, JSON.stringify(started.body)).toBe(202);
    return { job: await finished(started), beginPublish, outputPath: body.outputPath };
  }

  async function partials(outputPath: string): Promise<string[]> {
    return (await readdir(path.dirname(outputPath))).filter((file) => file.includes(".partial"));
  }

  it("replaces the file that the consent names", async () => {
    const { job, beginPublish, outputPath } = await startWithConsent(async () => undefined);

    expect(job.status, job.error ?? "").toBe("done");
    expect(beginPublish).toHaveBeenCalledTimes(1);
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
  });

  it("fails and keeps the bytes of a file that changed during the job", async () => {
    const { job, beginPublish, outputPath } = await startWithConsent((target) =>
      writeFile(target, "the user's new bytes"),
    );

    expect(job.status).toBe("failed");
    expect(job.error).toBe(
      "The destination changed while the export ran. The export did not replace it.",
    );
    expect(beginPublish).not.toHaveBeenCalled();
    expect(await readFile(outputPath, "utf8")).toBe("the user's new bytes");
    expect(await partials(outputPath)).toEqual([]);
  });
});

const PATHS = [
  { kind: "single pass", route: ROUTES[0]!, generated: false },
  { kind: "segments", route: ROUTES[0]!, generated: true },
  { kind: "storyboard", route: ROUTES[1]!, generated: false },
];
const CHANGED = "The destination changed while the export ran. The export did not replace it.";

async function finished(started: { body?: unknown }) {
  const { id } = started.body as { id: string };
  return vi.waitFor(async () => {
    const job = (await store().load()).find((item) => item.id === id);
    expect(["done", "failed", "cancelled"]).toContain(job?.status);
    if (job === undefined) throw new Error("The job is missing from disk.");
    return job;
  }, { timeout: 4_000 });
}

async function targetFor(entry: (typeof PATHS)[number], name = "out.mp4") {
  const project = makeProject();
  if (entry.generated) punchIn(project, { matched: true, cover: "keep-picture" });
  const base = await bodyWithExistingDestination(entry.route.name, project);
  await unlink(base.outputPath);
  const outputPath = path.join(path.dirname(base.outputPath), name);
  return { project, body: { ...base, outputPath }, outputPath, sidecar: `${outputPath}.provenance.json` };
}

async function noPartials(output: string): Promise<void> {
  expect((await readdir(path.dirname(output))).filter((name) => name.includes(".partial"))).toEqual([]);
}

async function tokenFor(send: (body: unknown) => Promise<{ status: number | undefined; body?: unknown }>, body: unknown, output: string) {
  const refused = await send(body);
  expect(refused.status, JSON.stringify(refused.body)).toBe(409);
  expect(refused.body).toMatchObject({ code: "destination-exists", outputPath: output, token: expect.any(String) });
  return (refused.body as { token: string }).token;
}

function sendTo(entry: (typeof PATHS)[number]) {
  return async (body: unknown) => {
    const reply = await call(entry.route.handler, body);
    return { status: reply.statusCode, body: reply.body };
  };
}

describe.each(PATHS)("$kind: destination entry through the real handler and publisher", (entry) => {
  const send = sendTo(entry);

  it.each(["appears", "same size", "same size and time with new inode", "disappears", "lstat fails"])(
    "keeps the file system state when the destination %s after the render",
    async (state) => {
      const { body, outputPath, sidecar } = await targetFor(entry);
      await writeFile(sidecar, OLD_PROVENANCE);
      if (state !== "appears") {
        await writeFile(outputPath, "old!");
        await utimes(outputPath, 1_700_000_000, 1_700_000_000);
      }
      const replaceToken = state === "appears" ? undefined : await tokenFor(send, body, outputPath);
      let injected = false;
      const originalLstat = nodeFs.lstat.bind(nodeFs);
      let failedStats = 0;
      if (state === "lstat fails") {
        vi.spyOn(nodeFs, "lstat").mockImplementation(async (file, options) => {
          if (injected && file === outputPath) {
            failedStats += 1;
            throw Object.assign(new Error("Permission denied checking the output (EACCES)"), { code: "EACCES" });
          }
          return originalLstat(file, options);
        });
      }
      const prepared = vi.fn(async (partial: string) => {
        expect(await readFile(partial, "utf8")).toBe("new-bytes");
        if (state === "disappears") await unlink(outputPath);
        else if (state === "appears") await writeFile(outputPath, "new!");
        else if (state === "same size") {
          await writeFile(outputPath, "new!");
          await utimes(outputPath, 1_700_000_001, 1_700_000_001);
        } else if (state === "same size and time with new inode") {
          const other = `${outputPath}.other`;
          await writeFile(other, "new!");
          await utimes(other, 1_700_000_000, 1_700_000_000);
          await rename(other, outputPath);
        }
        injected = true;
      });
      atPartial = prepared;
      const begin = vi.spyOn(registry, "beginPublish");

      const started = await send({ ...body, replaceToken });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const job = await finished(started);
      expect(prepared).toHaveBeenCalledTimes(1);
      expect(job).toMatchObject({
        status: "failed",
        error: state === "lstat fails" ? "Permission denied checking the output (EACCES)" : CHANGED,
      });
      expect(failedStats).toBe(state === "lstat fails" ? 1 : 0);
      expect(begin).not.toHaveBeenCalled();
      if (state === "disappears") {
        await expect(lstat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(await readFile(outputPath, "utf8")).toBe(state === "lstat fails" ? "old!" : "new!");
      }
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      await noPartials(outputPath);
    },
  );

  it("does not replace a file that became a recording during the job", async () => {
    const { project, body, outputPath, sidecar } = await targetFor(entry);
    await writeFile(outputPath, "old!");
    await writeFile(sidecar, OLD_PROVENANCE);
    const replaceToken = await tokenFor(send, body, outputPath);
    const linkIt = vi.fn(async () => {
      const db = project.open();
      try {
        db.addSource(
          {
            contentHash: createHash("sha256").update("old!").digest("hex"),
            path: outputPath,
            mode: "external",
            sizeBytes: 4,
            mtimeMs: 0,
            durationSeconds: 10,
            hasVideo: true,
            hasAudio: true,
          },
          undefined,
          { activate: false },
        );
      } finally {
        db.close();
      }
    });
    atPartial = linkIt;
    const begin = vi.spyOn(registry, "beginPublish");

    const started = await send({ ...body, replaceToken });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const job = await finished(started);

    expect(linkIt).toHaveBeenCalledTimes(1);
    expect(job).toMatchObject({
      status: "failed",
      error: "This file is a recording of this project. Choose another name.",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(await readFile(outputPath, "utf8")).toBe("old!");
    expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
    await noPartials(outputPath);
  });

  it.each(["new", "changed"])(
    "does not replace a %s file that arrives while the recordings are read",
    async (state) => {
      const { body, outputPath, sidecar } = await targetFor(entry);
      await writeFile(sidecar, OLD_PROVENANCE);
      if (state === "changed") await writeFile(outputPath, "old!");
      const replaceToken = state === "new" ? undefined : await tokenFor(send, body, outputPath);
      let rendered = false;
      atPartial = async () => {
        rendered = true;
      };
      const read = ProjectDb.prototype.sources;
      vi.spyOn(ProjectDb.prototype, "sources").mockImplementation(function (this: ProjectDb) {
        // The scan of the job: it has begun, and it still has the files to read.
        if (rendered) writeFileSync(outputPath, "arrived meanwhile");
        return read.call(this);
      });
      const begin = vi.spyOn(registry, "beginPublish");

      const started = await send({ ...body, replaceToken });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const job = await finished(started);

      expect(job).toMatchObject({ status: "failed", error: CHANGED });
      expect(begin).not.toHaveBeenCalled();
      expect(await readFile(outputPath, "utf8")).toBe("arrived meanwhile");
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      await noPartials(outputPath);
    },
  );

  it.each([false, true])("replaces the link entry with consent (dangling: %s)", async (dangling) => {
    const { body, outputPath, sidecar } = await targetFor(entry);
    const target = `${outputPath}.target`;
    if (!dangling) await writeFile(target, "keep-target");
    await symlink(target, outputPath);
    const replaceToken = await tokenFor(send, body, outputPath);
    expect(await readlink(outputPath)).toBe(target);
    expect(await store().load()).toEqual([]);

    const started = await send({ ...body, replaceToken });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect(await finished(started)).toMatchObject({ status: "done", error: null });
    expect((await lstat(outputPath)).isFile()).toBe(true);
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    if (dangling) await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(target, "utf8")).toBe("keep-target");
    if (entry.kind === "storyboard") {
      expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ outputPath });
    } else {
      await expect(lstat(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await noPartials(outputPath);
  });

  it("refuses a directory selected as the destination before it offers Replace", async () => {
    const { body, outputPath, sidecar } = await targetFor(entry);
    await mkdir(outputPath);
    const member = path.join(outputPath, "keep.txt");
    await writeFile(member, "folder bytes");
    await writeFile(sidecar, OLD_PROVENANCE);
    expect(await send(body)).toEqual({
      status: 400,
      body: { error: 'Verbal cannot save the export as "out.mp4", because that name is a folder.' },
    });
    expect(registry.list()).toEqual([]);
    expect(await readFile(member, "utf8")).toBe("folder bytes");
    expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
    await noPartials(outputPath);
  });

  it.skipIf(process.getuid?.() === 0)("keeps files in a read-only output folder", async () => {
    const { body, outputPath, sidecar } = await targetFor(entry);
    await writeFile(outputPath, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const folder = path.dirname(outputPath);
    await chmod(folder, 0o555);
    try {
      const replaceToken = await tokenFor(send, body, outputPath);
      const started = await send({ ...body, replaceToken });
      expect(started.status).toBe(202);
      expect(await finished(started)).toMatchObject({ status: "failed", error: expect.stringMatching(/EACCES|permission/i) });
      expect(await readFile(outputPath, "utf8")).toBe("old-media");
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      await noPartials(outputPath);
    } finally {
      await chmod(folder, 0o755);
    }
  });

  it("refuses an lstat error before creating a job", async () => {
    const { body, outputPath } = await targetFor(entry);
    const originalLstat = nodeFs.lstat.bind(nodeFs);
    vi.spyOn(nodeFs, "lstat").mockImplementation(async (file, options) => {
      if (file === outputPath) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return originalLstat(file, options);
    });
    expect(await send(body)).toEqual({ status: 400, body: { error: "cannot check the export destination: EACCES" } });
    expect(registry.list()).toEqual([]);
    await noPartials(outputPath);
  });
});

async function encodeJoined(
  target: string,
  frames: number,
  kind: "video" | "truncated" | "damaged last packet" | "audio",
) {
  expect(frames).toBeGreaterThan(3);
  const input = kind === "audio"
    ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", String(frames / 30), "-c:a", "aac"]
    : ["-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30", "-frames:v", String(frames), "-c:v", "mpeg4", "-g", "1"];
  await runLocal("timeout", ["60", "ffmpeg", "-v", "error", ...input, "-threads", "1", "-movflags", "+faststart", target]);
  if (kind === "damaged last packet") {
    const complete = await readFile(target);
    await writeFile(target, complete.subarray(0, -32));
    const packets = await runLocal("timeout", [
      "60", "ffprobe", "-v", "error", "-show_entries", "packet=flags", "-of", "compact", target,
    ]);
    expect(packets.stdout).toMatch(/packet\|flags=[^\n|]*C/);
  } else if (kind === "truncated") {
    const complete = await readFile(target);
    const data = complete.indexOf("mdat") + 4;
    expect(data).toBeGreaterThan(4);
    expect(data).toBeLessThan(complete.length);
    await writeFile(target, complete.subarray(0, data + Math.floor((complete.length - data) / 2)));
    const decoded = await runLocal("timeout", [
      "60", "ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames",
      "-show_entries", "stream=nb_read_frames", "-of", "default=nw=1:nk=1", target,
    ]);
    const decodedFrames = Number(decoded.stdout.trim());
    expect(decodedFrames).toBeGreaterThan(0);
    expect(decodedFrames).toBeLessThan(frames);
  }
}

/** The cases below encode real files. The CI job `media` runs them; `check` has no FFmpeg. */
const ffmpegAvailable = ["ffmpeg", "ffprobe"].every((name) => {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

describe.skipIf(!ffmpegAvailable).each(PATHS.slice(1))("$kind: verify the actual contents of the joined file", (entry) => {
  const send = sendTo(entry);
  it.each([
    { kind: "good", delta: 0 },
    { kind: "one frame less", delta: -1 },
    { kind: "one frame more", delta: 1 },
    { kind: "truncated", delta: 0 },
    { kind: "damaged last packet", delta: 0 },
    { kind: "audio only", delta: 0 },
    { kind: "probe fails on unreadable bytes", delta: 0 },
  ])("$kind", async ({ kind, delta }) => {
    const { body, outputPath, sidecar } = await targetFor(entry);
    await writeFile(outputPath, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const replaceToken = await tokenFor(send, body, outputPath);
    actualOutputProbe = true;
    const fixture = vi.fn(async (target: string, frames: number) => {
      if (kind === "probe fails on unreadable bytes") await writeFile(target, "not a media file");
      else await encodeJoined(
        target,
        frames + delta,
        kind === "audio only" ? "audio" : kind === "truncated" || kind === "damaged last packet" ? kind : "video",
      );
    });
    makeJoinedFile = fixture;

    const started = await send({ ...body, replaceToken });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const job = await finished(started);
    expect(fixture).toHaveBeenCalledTimes(1);
    const [joinedPath] = fixture.mock.calls[0]!;
    const reachedProbe = media.spawnProcess.mock.calls.some(
      ([file, args]) => file === "ffprobe" && args.at(-1) === joinedPath,
    );
    expect(reachedProbe).toBe(true);
    if (kind === "good" || kind.startsWith("one frame")) {
      expect(job).toMatchObject({ status: "done", error: null });
      expect((job.result as { warnings?: string[] }).warnings ?? []).toEqual([]);
      expect((await readFile(outputPath)).subarray(4, 8).toString()).toBe("ftyp");
      if (entry.kind === "storyboard") {
        expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ outputPath });
      } else {
        expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      }
    } else {
      // Check bytes even when the job reports the wrong state.
      expect.soft(createHash("sha256").update(await readFile(outputPath)).digest("hex"))
        .toBe(createHash("sha256").update("old-media").digest("hex"));
      expect.soft(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      await noPartials(outputPath);
      expect(job).toMatchObject({ status: "failed", error: expect.stringMatching(/check|planned|ffprobe/i) });
    }
    await noPartials(outputPath);
  });
});

describe.skipIf(!ffmpegAvailable)("packet probe on WebM and MOV", () => {
  const realProbe: Spawner = async (file, args, options) => {
    const result = await runLocal("timeout", ["60", file, ...args], { signal: options.signal });
    options.onStdout?.(result.stdout);
    options.onStderr?.(result.stderr);
  };

  it("measures an intact WebM, then observes the missing duration after a cut", async () => {
    const { outputPath } = await targetFor(STORYBOARD, "fixture.webm");
    await runLocal("timeout", [
      "60", "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30",
      "-frames:v", "120", "-c:v", "libvpx-vp9", "-threads", "1", outputPath,
    ]);
    const intact = await probeRenderedVideo(outputPath, undefined, { spawner: realProbe });
    expect(intact.frameCount).toBe(120);
    expect(intact.durationSeconds).toBeCloseTo(4, 2);

    const complete = await readFile(outputPath);
    await writeFile(outputPath, complete.subarray(0, Math.floor(complete.length / 2)));

    const verifying = probeRenderedVideo(outputPath, undefined, { spawner: realProbe }).then((cut) => {
      expect(cut.frameCount).toBeGreaterThan(0);
      expect(cut.frameCount).toBeLessThan(120);
      expect(cut.durationSeconds).toBeLessThan(3);
      expect(cut.containerSeconds).toBeCloseTo(4, 2);
      return checkRenderedVideo(cut, 120, 30);
    });
    await expect(verifying).rejects.toBeInstanceOf(ExportError);
  });

  it("counts the MOV picture packets but measures the sound through the end", async () => {
    const { outputPath } = await targetFor(STORYBOARD, "fixture.mov");
    await runLocal("timeout", [
      "60", "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=1",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=4", "-c:v", "libx264", "-c:a", "pcm_s16le",
      "-threads", "1", outputPath,
    ]);
    const rendered = await probeRenderedVideo(outputPath, undefined, { spawner: realProbe });
    expect(rendered.frameCount).toBe(30);
    expect(rendered.durationSeconds).toBeCloseTo(4, 2);
    expect(checkRenderedVideo(rendered, 120, 30)).toBe(
      "The picture has 90 fewer frames than planned. Look at the cuts before you publish.",
    );
  });
});

const STORYBOARD = PATHS[2]!;
const sendStoryboard = sendTo(STORYBOARD);

function storyboardDeps(overrides: Partial<StartStoryboardExportDeps> = {}): StartStoryboardExportDeps {
  return {
    fs: nodeFileSystem,
    registry,
    renderer: { render: vi.fn() },
    run: media.spawnProcess,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    ...overrides,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Waits on the job worker as well as the registry, including after cancel. */
function watchWorker() {
  const cleaned = deferred();
  return {
    cleaned: cleaned.promise,
    removeDirectory: async (directory: string) => {
      await rm(directory, { recursive: true, force: true });
      cleaned.resolve();
    },
  };
}

describe("storyboard: faults after the joined media was written", () => {
  it.each(["no duration", "silent probe", "cancel during probe"])(
    "keeps both old files with %s",
    async (fault) => {
      const { body, outputPath, sidecar } = await targetFor(STORYBOARD);
      await writeFile(outputPath, "old-media");
      await writeFile(sidecar, OLD_PROVENANCE);
      const replaceToken = await tokenFor(sendStoryboard, body, outputPath);
      const probing = deferred();
      let probeCalls = 0;
      let sawAbort = false;
      let plannedFrames = 0;
      atPartial = async (_file, frames) => { plannedFrames = frames; };
      const spawner: Spawner = async (_file, args, options) => {
        probeCalls += 1;
        probing.resolve();
        if (fault === "no duration") {
          options.onStdout?.(
            "packet|codec_type=video|pts_time=N/A|duration_time=N/A\n".repeat(plannedFrames) +
              "format|duration=N/A\n",
          );
          return;
        }
        await new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => {
            sawAbort = true;
            reject(new Error("stopped"));
          }, { once: true });
        });
      };
      const worker = watchWorker();
      const begin = vi.spyOn(registry, "beginPublish");
      const started = await startStoryboardExport(storyboardDeps({
        probeOutput: (file, signal) => probeRenderedVideo(file, signal, { spawner, stallMs: fault === "silent probe" ? 20 : 2_000 }),
        removeDirectory: worker.removeDirectory,
      }), { ...body, replaceToken });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      await probing.promise;
      if (fault === "cancel during probe") {
        await registry.cancel((started.body as { id: string }).id);
      }
      const job = await finished(started);
      await worker.cleaned;
      expect(begin).not.toHaveBeenCalled();
      expect(probeCalls).toBe(1);
      expect(sawAbort).toBe(fault !== "no duration");
      if (fault === "cancel during probe") expect(job).toMatchObject({ status: "cancelled", error: null });
      else expect(job).toMatchObject({
        status: "failed",
        error: fault === "no duration"
          ? "The check of the export found no length to compare with the planned length, so Verbal did not replace any file. Try again."
          : "Verbal could not check the export, so it did not replace any file. Try again. ffprobe: it made no progress, so Verbal stopped it",
      });
      expect(await readFile(outputPath, "utf8")).toBe("old-media");
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      await noPartials(outputPath);
    },
  );

  it.each(["write", "beginPublish", "media rename", "sidecar rename"])(
    "reports a fault at %s and leaves no partial or wrongly replaced file",
    async (fault) => {
      const { body, outputPath, sidecar } = await targetFor(STORYBOARD);
      await writeFile(outputPath, "old-media");
      await writeFile(sidecar, OLD_PROVENANCE);
      const replaceToken = await tokenFor(sendStoryboard, body, outputPath);
      const events: string[] = [];
      made.run = (file, handle) => {
        if (!isSidecarPartial(file)) return;
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (text) => {
          events.push("write");
          if (fault === "write") {
            await write(String(text).slice(0, 3), "utf8");
            throw Object.assign(new Error("The disk is full (ENOSPC)."), { code: "ENOSPC" });
          }
          await write(text, "utf8");
        };
      };
      const fs: FileSystem = {
        ...nodeFileSystem,
        async rename(from, to) {
          if (to === outputPath || to === sidecar) {
            const step = to === outputPath ? "media rename" : "sidecar rename";
            events.push(step);
            if (fault === step) {
              throw new Error(`The ${step} failed.`);
            }
          }
          await nodeFileSystem.rename(from, to);
        },
      };
      const begin = registry.beginPublish.bind(registry);
      vi.spyOn(registry, "beginPublish").mockImplementation((id) => {
        events.push("beginPublish");
        if (fault === "beginPublish") throw new Error("The job could not start publication.");
        return begin(id);
      });
      const started = await startStoryboardExport(storyboardDeps({ fs }), { ...body, replaceToken });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const job = await finished(started);
      expect(events).toContain(fault);
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      if (fault === "sidecar rename") {
        expect(job).toMatchObject({ status: "done", error: null, result: { outputPath, warnings: [
          "The export was saved, but Verbal could not update the provenance file out.mp4.provenance.json. It can describe an earlier file.",
        ] } });
        expect(job.result).not.toHaveProperty("manifestPath");
        expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
      } else {
        expect(job).toMatchObject({
          status: "failed",
          error: fault === "write"
            ? "The disk is full (ENOSPC)."
            : fault === "beginPublish" ? "The job could not start publication." : "The media rename failed.",
        });
        expect(await readFile(outputPath, "utf8")).toBe("old-media");
      }
      await noPartials(outputPath);
    },
  );
});

describe("storyboard: provenance entries on disk", () => {
  it("replaces no file when the provenance path becomes a recording during the job", async () => {
    const { project, body, outputPath, sidecar } = await targetFor(STORYBOARD);
    await writeFile(outputPath, "old!");
    await writeFile(sidecar, "a recording");
    const replaceToken = await tokenFor(sendStoryboard, body, outputPath);
    const linkIt = vi.fn(async () => {
      const db = project.open();
      try {
        db.addSource(
          {
            contentHash: createHash("sha256").update("a recording").digest("hex"),
            path: sidecar,
            mode: "external",
            sizeBytes: 11,
            mtimeMs: 0,
            durationSeconds: 10,
            hasVideo: true,
            hasAudio: true,
          },
          undefined,
          { activate: false },
        );
      } finally {
        db.close();
      }
    });
    atPartial = linkIt;
    const begin = vi.spyOn(registry, "beginPublish");

    const started = await sendStoryboard({ ...body, replaceToken });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const job = await finished(started);

    expect(linkIt).toHaveBeenCalledTimes(1);
    expect(job).toMatchObject({
      status: "failed",
      error: "This file is a recording of this project. Choose another name.",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(await readFile(outputPath, "utf8")).toBe("old!");
    expect(await readFile(sidecar, "utf8")).toBe("a recording");
    const left = await readdir(path.dirname(outputPath));
    expect(left.filter((file) => file.includes(".partial"))).toEqual([]);
  });

  it.each(["link", "dangling link", "directory", "appears as another file", "appears", "changes", "disappears"])(
    "writes the sidecar only over nothing or a provenance file when the sidecar %s",
    async (state) => {
      const { body, outputPath, sidecar } = await targetFor(STORYBOARD);
      const unrelated = `${outputPath}.unrelated`;
      await writeFile(outputPath, "old-media");
      if (state === "link") await writeFile(unrelated, "keep the link target");
      if (state === "link" || state === "dangling link") await symlink(unrelated, sidecar);
      if (state === "changes" || state === "disappears") await writeFile(sidecar, OLD_PROVENANCE);
      if (state === "directory") {
        await mkdir(sidecar);
        await writeFile(path.join(sidecar, "keep.txt"), "keep this file");
      }
      const replaceToken = await tokenFor(sendStoryboard, body, outputPath);
      atPartial = async () => {
        if (state === "appears" || state === "changes") await writeFile(sidecar, OLD_PROVENANCE);
        if (state === "appears as another file") await writeFile(sidecar, "not a provenance file");
        if (state === "disappears") await unlink(sidecar);
      };
      const started = await sendStoryboard({ ...body, replaceToken });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const job = await finished(started);
      expect(job).toMatchObject({ status: "done", error: null });
      expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
      if (["link", "dangling link", "directory", "appears as another file"].includes(state)) {
        expect(job.result).not.toHaveProperty("manifestPath");
        expect(job.result).toMatchObject({ warnings: [expect.stringContaining(path.basename(sidecar))] });
        if (state === "directory") {
          expect(await readFile(path.join(sidecar, "keep.txt"), "utf8")).toBe("keep this file");
        } else if (state === "appears as another file") {
          expect(await readFile(sidecar, "utf8")).toBe("not a provenance file");
        } else {
          expect(await readlink(sidecar)).toBe(unrelated);
        }
      } else {
        expect(job.result).toMatchObject({ manifestPath: sidecar });
        expect((await lstat(sidecar)).isFile()).toBe(true);
        expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ outputPath });
      }
      if (state === "link") expect(await readFile(unrelated, "utf8")).toBe("keep the link target");
      if (state === "dangling link") await expect(lstat(unrelated)).rejects.toMatchObject({ code: "ENOENT" });
      await noPartials(outputPath);
    },
  );

  it("fails safely if an existing folder blocks the provenance partial", async () => {
    const { body, outputPath, sidecar } = await targetFor(STORYBOARD);
    await writeFile(outputPath, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const replaceToken = await tokenFor(sendStoryboard, body, outputPath);
    let directory: string | undefined;
    const started = await startStoryboardExport(storyboardDeps({
      // The check of the joined video runs before the export makes its provenance partial.
      probeOutput: async (file, signal) => {
        const jobId = path.basename(file).split(".").at(-3);
        directory = path.join(path.dirname(file), `provenance.${jobId}.partial`);
        await mkdir(directory);
        await writeFile(path.join(directory, "keep.txt"), "not a job file");
        return probeRenderedVideo(file, signal);
      },
    }), { ...body, replaceToken });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect(await finished(started)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^The export was not saved, because something else has the name provenance\./),
    });
    expect(await readFile(outputPath, "utf8")).toBe("old-media");
    expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
    expect(directory).toEqual(expect.any(String));
    expect(await readFile(path.join(directory!, "keep.txt"), "utf8")).toBe("not a job file");
    expect((await readdir(path.dirname(outputPath))).filter((name) => name.includes(".partial"))).toEqual([
      path.basename(directory!),
    ]);
  });
});

describe("export names through each publisher", () => {
  it.each(PATHS)("publishes spaces, quotes, percent signs and Thai letters via $kind", async (entry) => {
    const { body, outputPath, sidecar } = await targetFor(entry, `ความรู้ 50% "ต้นฉบับ's".mp4`);
    const started = await sendTo(entry)({ ...body, replaceToken: "not needed" });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect(await finished(started)).toMatchObject({ status: "done", result: { outputPath } });
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    if (entry.kind === "storyboard") {
      expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ outputPath });
    }
    await noPartials(outputPath);
  });

  it.each(PATHS)("publishes a legal 207-byte basename via $kind", async (entry) => {
    const { body, outputPath, sidecar } = await targetFor(entry, `${"ก".repeat(67)}xx.mp4`);
    expect(Buffer.byteLength(path.basename(outputPath))).toBe(207);
    const exampleId = "c2684628-34fd-463c-afa6-6bfcfc21d59e";
    expect(Buffer.byteLength(path.basename(partialPathFor(outputPath, exampleId)))).toBeLessThanOrEqual(255);
    expect(Buffer.byteLength(path.basename(sidecar))).toBeLessThanOrEqual(255);
    const started = await sendTo(entry)(body);
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const job = await finished(started);
    await noPartials(outputPath);
    expect(job, job.error ?? "").toMatchObject({ status: "done", result: { outputPath } });
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    if (entry.kind === "storyboard") {
      expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ outputPath });
    }
    await noPartials(outputPath);
  });
});

describe("export request bodies at the route boundary", () => {
  it.each([PATHS[0]!, STORYBOARD])("$kind: refuses invalid sequenceId and accepts a large integer as an unknown revision", async (entry) => {
    const { body, outputPath } = await targetFor(entry);
    const send = sendTo(entry);
    expect(await send({ ...body, sequenceId: [] })).toEqual({ status: 400, body: { error: "sequenceId is required" } });
    expect(await send({ ...body, revision: Number.MAX_SAFE_INTEGER })).toMatchObject({
      status: 422, body: { code: "unknown-revision" },
    });
    expect(await store().load()).toEqual([]);
    await expect(lstat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts the previous Deliver body unchanged, even with an unknown key", async () => {
    const { body, outputPath, sidecar } = await targetFor(STORYBOARD);
    const started = await sendStoryboard({
      ...body, preset: "web-h264", keepOutputName: { ignored: true }, futureField: ["ignored"],
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect(await finished(started)).toMatchObject({ status: "done", result: { outputPath, manifestPath: sidecar } });
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    await noPartials(outputPath);
  });
});

function storyboardWithPlan(overrides: Partial<StartStoryboardExportDeps> = {}) {
  let duration = 0;
  return {
    deps: storyboardDeps({
      probeOutput: async () => ({
        frameCount: Math.round(duration * 30),
        videoSeconds: duration,
        durationSeconds: duration,
      }),
      ...overrides,
    }),
    options: { onPlanned: (seconds: number) => { duration = seconds; } },
  };
}

describe("concurrent export publication", () => {
  it("lets the third export publish after a sidecar rename fails and a queued export is cancelled", async () => {
    const { project, body, outputPath, sidecar } = await targetFor(STORYBOARD);
    const alias = path.join(project.root, "export-alias");
    const linked = path.join(alias, path.basename(outputPath));
    await symlink(path.dirname(outputPath), alias);
    await writeFile(outputPath, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const token = await tokenFor(sendStoryboard, body, outputPath);
    const held = deferred();
    const release = deferred();
    const queued = [deferred(), deferred()];
    const api = createJobApi(registry);
    const first = storyboardWithPlan({
      fs: {
        ...nodeFileSystem,
        async rename(from, to) {
          if (to === sidecar) {
            held.resolve();
            await release.promise;
            throw new Error("The sidecar could not be renamed.");
          }
          await rename(from, to);
        },
      },
    });
    makeJoinedFile = (file) => writeFile(file, "first media");
    const a = await startStoryboardExport(first.deps, { ...body, replaceToken: token }, first.options);
    expect(a.status).toBe(202);
    let b;
    let c;
    try {
      await held.promise;
      // The two jobs that start now write their partials one after the other.
      let written = 0;
      made.run = (file, handle) => {
        if (!isSidecarPartial(file)) return;
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          queued[written++]!.resolve();
        };
      };
      expect(await api.cancel((a.body as { id: string }).id)).toEqual({
        status: 409,
        body: { error: "The job is already publishing its result." },
      });
      expect(await readFile(outputPath, "utf8")).toBe("first media");
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      const next = await tokenFor(sendStoryboard, { ...body, outputPath: linked }, linked);
      const second = storyboardWithPlan();
      makeJoinedFile = (file) => writeFile(file, "cancelled media");
      b = await startStoryboardExport(second.deps, { ...body, outputPath: linked, replaceToken: next }, second.options);
      expect(b.status).toBe(202);
      await queued[0]!.promise;

      const finalDate = "2026-12-24T03:00:00.000Z";
      const third = storyboardWithPlan({ now: () => new Date(finalDate) });
      makeJoinedFile = (file) => writeFile(file, "third media");
      c = await startStoryboardExport(third.deps, {
        ...body, outputPath: `${path.dirname(outputPath)}/./${path.basename(outputPath)}`, replaceToken: next,
      }, third.options);
      expect(c.status).toBe(202);
      await queued[1]!.promise;
      expect(await api.cancel((b.body as { id: string }).id)).toMatchObject({
        status: 200, body: { status: "cancelled" },
      });
      expect(await readFile(outputPath, "utf8")).toBe("first media");
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
    } finally {
      release.resolve();
    }
    expect(await finished(a)).toMatchObject({
      status: "done",
      result: { warnings: [expect.stringContaining(path.basename(sidecar))] },
    });
    expect(await finished(b!)).toMatchObject({ status: "cancelled" });
    expect(await finished(c!)).toMatchObject({ status: "done", result: { manifestPath: sidecar } });
    expect(await readFile(outputPath, "utf8")).toBe("third media");
    expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({
      outputPath, createdAt: "2026-12-24T03:00:00.000Z",
    });
    await noPartials(outputPath);
  });

  it("publishes to the same destination while an earlier render is stalled", async () => {
    const { body, outputPath } = await targetFor(STORYBOARD);
    const stalled = deferred();
    const release = deferred();
    let reached = false;
    atPartial = async () => {
      if (reached) return;
      reached = true;
      stalled.resolve();
      await release.promise;
    };
    const first = storyboardWithPlan();
    const second = storyboardWithPlan();
    makeJoinedFile = (file) => writeFile(file, "earlier media");
    const a = await startStoryboardExport(first.deps, body, first.options);
    expect(a.status).toBe(202);
    try {
      await stalled.promise;
      makeJoinedFile = (file) => writeFile(file, "later media");
      const b = await startStoryboardExport(second.deps, body, second.options);
      expect(b.status).toBe(202);
      expect(await finished(b)).toMatchObject({ status: "done" });
    } finally {
      release.resolve();
    }
    expect(await finished(a)).toMatchObject({ status: "failed", error: CHANGED });
    expect(await readFile(outputPath, "utf8")).toBe("later media");
    await noPartials(outputPath);
  });

  it("rejects a second job for the same destination through a linked folder", async () => {
    const { project, body, outputPath, sidecar } = await targetFor(STORYBOARD);
    const linkedFolder = path.join(project.root, "linked");
    await symlink(path.dirname(outputPath), linkedFolder);
    const linkedOutput = path.join(linkedFolder, path.basename(outputPath));
    const firstGate = deferred();
    const secondGate = deferred();
    const bothWaiting = deferred();
    let joins = 0;
    atPartial = async (target) => {
      joins += 1;
      if (joins === 2) bothWaiting.resolve();
      await (path.dirname(target) === linkedFolder ? secondGate.promise : firstGate.promise);
    };
    const one = storyboardWithPlan();
    const two = storyboardWithPlan();
    const first = await startStoryboardExport(one.deps, body, one.options);
    const second = await startStoryboardExport(two.deps, { ...body, outputPath: linkedOutput }, two.options);
    try {
      expect(first.status).toBe(202);
      expect(second.status).toBe(202);
      await bothWaiting.promise;
      firstGate.resolve();
      expect(await finished(first)).toMatchObject({ status: "done" });
    } finally {
      firstGate.resolve();
      secondGate.resolve();
    }
    expect(await finished(second)).toMatchObject({ status: "failed", error: CHANGED });
    expect(joins).toBe(2);
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ outputPath });
    await noPartials(outputPath);
  });

  it("keeps the sidecar of the last published video when two confirmed exports overlap", async () => {
    const { body, outputPath, sidecar } = await targetFor(STORYBOARD);
    const firstDate = "2026-12-24T01:00:00.000Z";
    const secondDate = "2026-12-24T02:00:00.000Z";
    await writeFile(outputPath, "old-media");
    await writeFile(sidecar, OLD_PROVENANCE);
    const firstToken = await tokenFor(sendStoryboard, body, outputPath);
    let joins = 0;
    atPartial = async () => {
      joins += 1;
    };
    const firstWaiting = deferred();
    const release = deferred();
    const one = storyboardWithPlan({
      now: () => new Date(firstDate),
      fs: {
        ...nodeFileSystem,
        async rename(from, to) {
          if (to === sidecar) {
            firstWaiting.resolve();
            await release.promise;
          }
          await rename(from, to);
        },
      },
    });
    makeJoinedFile = (file) => writeFile(file, "first media");
    const first = await startStoryboardExport(one.deps, { ...body, replaceToken: firstToken }, one.options);
    expect(first.status).toBe(202);
    try {
      await firstWaiting.promise;
      expect(await readFile(outputPath, "utf8")).toBe("first media");
      expect(await readFile(sidecar, "utf8")).toBe(OLD_PROVENANCE);
      const secondToken = await tokenFor(sendStoryboard, body, outputPath);
      expect(secondToken).not.toBe(firstToken);
      const two = storyboardWithPlan({ now: () => new Date(secondDate) });
      makeJoinedFile = (file) => writeFile(file, "second media");
      const second = await startStoryboardExport(two.deps, { ...body, replaceToken: secondToken }, two.options);
      expect(second.status).toBe(202);
      // The second job waits: the first one still holds the destination.
      await vi.waitFor(() => expect(joins).toBe(2));
      await new Promise((done) => setTimeout(done, 100));
      expect(await readFile(outputPath, "utf8")).toBe("first media");
      release.resolve();
      expect(await finished(second)).toMatchObject({ status: "done" });
      expect(await readFile(outputPath, "utf8")).toBe("second media");
      expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ createdAt: secondDate });
    } finally {
      release.resolve();
    }
    const firstJob = await finished(first);
    expect(await readFile(outputPath, "utf8")).toBe("second media");
    await noPartials(outputPath);
    const finalManifest = JSON.parse(await readFile(sidecar, "utf8")) as { createdAt: string };
    expect(finalManifest.createdAt, `First job: ${JSON.stringify(firstJob.result)}`).toBe(secondDate);
  });

  it("finishes Play Edit beside a held export without sharing the publish files", async () => {
    const { project, body, outputPath } = await targetFor(STORYBOARD);
    const joined = deferred();
    const release = deferred();
    atPartial = async (file) => {
      if (path.dirname(file) === path.dirname(outputPath)) {
        joined.resolve();
        await release.promise;
      }
    };
    const exporting = storyboardWithPlan();
    const first = await startStoryboardExport(exporting.deps, body, exporting.options);
    expect(first.status).toBe(202);
    try {
      await joined.promise;
      const playback = await startPlaybackRender({ registry, run: media.spawnProcess }, {
        ...body, root: project.root, replaceToken: 123, keepOutputName: true,
      });
      expect(playback.status, JSON.stringify(playback.body)).toBe(202);
      const { jobId, playbackId } = playback.body as { jobId: string; playbackId: string };
      expect(await finished({ body: { id: jobId } })).toMatchObject({ status: "done" });
      expect(await readFile(playbackFileFor(project.root, playbackId), "utf8")).toBe("new-bytes");
      await expect(lstat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release.resolve();
    }
    expect(await finished(first)).toMatchObject({ status: "done" });
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    await noPartials(outputPath);
  });
});
