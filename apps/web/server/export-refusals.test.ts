/**
 * The destinations that no export may replace, the limit of a path field and
 * the longest output name (spec FR9), through the two real route handlers.
 * Only the two media processes (ffprobe and FFmpeg) are replaced.
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, readFile, readdir, readlink, rename, symlink, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRegistry, createMemoryJobStore } from "@verbal/core";
import { destinationSignature, lstatEntry, partialPathFor, type Spawner } from "@verbal/media";
import { STORYBOARD_SCHEMA_VERSION, serializeStoryboard } from "@verbal/storyboard";
import { makeTestProject, sampleWords, type TestProject } from "./test-project";
import { setJobRegistry } from "./registry";

const media = vi.hoisted(() => ({
  runCommand: vi.fn(),
  spawnProcess: vi.fn<Spawner>(),
  readSoundFrames: vi.fn(),
}));

vi.mock("@verbal/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@verbal/media")>();
  return {
    ...actual,
    ...media,
    runExport: (input: Parameters<typeof actual.runExport>[0]) =>
      actual.runExport({ ...input, spawner: media.spawnProcess }),
  };
});

import plainExport from "../pages/api/export";
import storyboardExport from "../pages/api/storyboard/export";

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
type Answer = { status: number; body: Record<string, unknown> };

const PROBE_JSON = JSON.stringify({
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", width: 1280, height: 720, r_frame_rate: "30/1", duration: "10.000000" },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
  ],
  format: { duration: "10.000000", size: "1000", format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
});

const ROUTES = [
  { name: "plain", handler: plainExport as Handler },
  { name: "storyboard", handler: storyboardExport as Handler },
] as const;

type Route = (typeof ROUTES)[number];

async function call(handler: Handler, body: unknown): Promise<Answer> {
  const incoming = new EventEmitter() as IncomingMessage;
  incoming.method = "POST";
  incoming.headers = { host: "127.0.0.1" };
  (incoming as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(JSON.stringify(body));
  };
  const answer: Answer = { status: 0, body: {} };
  const response = {
    statusCode: 0,
    writeHead(status: number) {
      response.statusCode = status;
      return response;
    },
    setHeader: () => response,
    end(text: string) {
      answer.body = JSON.parse(text) as Record<string, unknown>;
    },
  };
  await handler(incoming, response as unknown as ServerResponse);
  answer.status = response.statusCode;
  return answer;
}

const projects: TestProject[] = [];
let registry: JobRegistry;

beforeEach(async () => {
  registry = await JobRegistry.open(createMemoryJobStore());
  setJobRegistry(registry);
  media.runCommand.mockResolvedValue({ stdout: PROBE_JSON, stderr: "" });
  media.readSoundFrames.mockResolvedValue([{ time: 0, samples: 480_000 }]);
  // FFmpeg writes a marker; ffprobe lists one packet for each planned frame.
  let frames = 0;
  media.spawnProcess.mockImplementation(async (file, args, options) => {
    if (file === "ffprobe") {
      for (let index = 0; index < frames; index += 1) {
        options.onStdout?.(
          `packet|codec_type=video|pts_time=${(index / 30).toFixed(6)}|duration_time=0.033333\n`,
        );
      }
      options.onStdout?.(`format|duration=${(frames / 30).toFixed(6)}\n`);
      return;
    }
    const count = args.indexOf("-frames:v");
    if (count !== -1) frames += Number(args[count + 1]);
    const target = args.at(-1);
    if (target !== undefined && path.isAbsolute(target)) await writeFile(target, "new-bytes");
  });
});

afterEach(() => {
  setJobRegistry(undefined);
  media.runCommand.mockReset();
  media.spawnProcess.mockReset();
  while (projects.length > 0) projects.pop()?.cleanup();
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
          anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w1" },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    }),
  );
  return project;
}

function bodyFor(route: Route, project: TestProject, outputPath: string): Record<string, unknown> {
  const db = project.open();
  const { sequenceId, revision } = db.view();
  db.close();
  return {
    sequenceId,
    revision,
    outputPath,
    ...(route.name === "plain"
      ? { projectRoot: project.root }
      : {
          root: project.root,
          brand: { title: { text: "Export" }, outro: { text: "" }, contact: { name: "" }, lowerThird: { name: "" }, loudnessLufs: -16 },
          includeBrand: false,
          geometry: { fps: 30, width: 1280, height: 720 },
        }),
  };
}

async function finished(answer: Answer) {
  const { id } = answer.body as { id: string };
  return vi.waitFor(
    () => {
      const job = registry.get(id);
      expect(["done", "failed", "cancelled"]).toContain(job?.status);
      return job!;
    },
    { timeout: 4_000 },
  );
}

const RECORDINGS = "Verbal keeps your recordings in this folder. Choose another folder.";

describe.each(ROUTES)("$name export destinations", (route) => {
  it.each(["a folder", "a special file"])("refuses %s with 400 and offers no token", async (kind) => {
    const project = makeProject();
    const outputPath = path.join(project.root, "exports", "out.mp4");
    await mkdir(path.dirname(outputPath), { recursive: true });
    if (kind === "a folder") await mkdir(outputPath);
    else await promisify(execFile)("mkfifo", [outputPath]);

    const answer = await call(route.handler, bodyFor(route, project, outputPath));

    expect(answer).toEqual({
      status: 400,
      body: {
        error: `Verbal cannot save the export as "out.mp4", because that name is ${
          kind === "a folder" ? "a folder" : "not an ordinary file"
        }.`,
      },
    });
    expect(registry.list()).toEqual([]);
  });

  it.each(["takes", "assets"])("refuses a path inside %s, also through a link", async (folder) => {
    const project = makeProject();
    const inside = path.join(project.root, folder, "deeper");
    await mkdir(inside, { recursive: true });
    await writeFile(path.join(inside, "take.mp4"), "a recording");
    await symlink(inside, path.join(project.root, "shortcut"));
    await symlink(path.join(inside, "take.mp4"), path.join(project.root, "take-link.mp4"));

    for (const outputPath of [
      path.join(inside, "take.mp4"),
      path.join(project.root, folder, "new.mp4"),
      path.join(project.root, folder, "not-yet", "new.mp4"),
      path.join(project.root, "shortcut", "new.mp4"),
      path.join(project.root, "take-link.mp4"),
    ]) {
      const answer = await call(route.handler, bodyFor(route, project, outputPath));
      expect(answer, outputPath).toEqual({ status: 400, body: { error: RECORDINGS } });
    }
    expect(registry.list()).toEqual([]);
    expect(await readFile(path.join(inside, "take.mp4"), "utf8")).toBe("a recording");
  });

  it("refuses the folder of the recordings through a link to it from outside", async () => {
    const project = makeProject();
    const other = makeProject();
    await mkdir(path.join(project.root, "takes"), { recursive: true });
    await symlink(path.join(project.root, "takes"), path.join(other.root, "away"));

    const answer = await call(
      route.handler,
      bodyFor(route, project, path.join(other.root, "away", "new.mp4")),
    );

    expect(answer).toEqual({ status: 400, body: { error: RECORDINGS } });
  });

  it("refuses recording paths through a linked project root and normalized parent segments", async () => {
    const project = makeProject();
    const other = makeProject();
    const linked = path.join(other.root, "linked-project");
    await symlink(project.root, linked);
    await mkdir(path.join(project.root, "exports"), { recursive: true });
    await mkdir(path.join(project.root, "takes"), { recursive: true });
    const aliasedProject = { ...project, root: linked };

    for (const folder of ["takes", "assets"]) {
      const outputPath = `${linked}/exports/../${folder}/new.mp4`;
      expect(await call(route.handler, bodyFor(route, aliasedProject, outputPath))).toEqual({
        status: 400,
        body: { error: RECORDINGS },
      });
    }
    expect(registry.list()).toEqual([]);
  });

  it("permits an actual takes folder outside the project", async () => {
    const project = makeProject();
    const other = makeProject();
    const folder = path.join(other.root, "takes");
    await mkdir(folder);
    const outputPath = path.join(folder, "out.mp4");
    const answer = await call(route.handler, bodyFor(route, project, outputPath));

    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(await finished(answer)).toMatchObject({ status: "done", result: { outputPath } });
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
  });

  it("permits Takes when the file system gives it a different entry from takes", async () => {
    const project = makeProject();
    const folder = path.join(project.root, "Takes");
    await mkdir(path.join(project.root, "takes"));
    await mkdir(folder).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const entries = await readdir(project.root);
    const distinct = entries.includes("Takes") && entries.includes("takes");
    const outputPath = path.join(folder, "out.mp4");
    const answer = await call(route.handler, bodyFor(route, project, outputPath));

    if (distinct) {
      expect(answer.status, JSON.stringify(answer.body)).toBe(202);
      expect(await finished(answer)).toMatchObject({ status: "done", result: { outputPath } });
      expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    } else {
      expect(answer).toEqual({ status: 400, body: { error: RECORDINGS } });
      expect(registry.list()).toEqual([]);
    }
  });

  it.each(["new.mp4", "exports/new.mp4", "takes-of-friday/new.mp4", "my/takes/new.mp4"])(
    "accepts %s without a token",
    async (name) => {
      const project = makeProject();
      const outputPath = path.join(project.root, name);
      await mkdir(path.dirname(outputPath), { recursive: true });

      const answer = await call(route.handler, bodyFor(route, project, outputPath));

      expect(answer.status, JSON.stringify(answer.body)).toBe(202);
      expect(await finished(answer)).toMatchObject({ status: "done" });
    },
  );

  const rootField = route.name === "plain" ? "projectRoot" : "root";

  it.each(["outputPath", rootField])("refuses a %s of more than 4096 characters", async (field) => {
    const project = makeProject();
    const long = `/${"a".repeat(4096)}`;
    const body = bodyFor(route, project, path.join(project.root, "out.mp4"));

    const answer = await call(route.handler, { ...body, [field]: long });

    expect(answer).toEqual({
      status: 400,
      body: { error: `${field} must be at most 4096 characters` },
    });
    expect(registry.list()).toEqual([]);
  });

  it.each([7, null])("refuses the replaceToken %s", async (replaceToken) => {
    const project = makeProject();
    const body = bodyFor(route, project, path.join(project.root, "out.mp4"));

    expect(await call(route.handler, { ...body, replaceToken })).toEqual({
      status: 400,
      body: { error: "replaceToken must be a string" },
    });
    expect(registry.list()).toEqual([]);
  });

  it("publishes a name whose media partial has 255 bytes", async () => {
    const project = makeProject();
    // 255 less the job identifier (37 bytes) and ".partial" (8 bytes).
    const outputPath = path.join(project.root, `${"a".repeat(206)}.mp4`);
    const partial = partialPathFor(outputPath, "c2684628-34fd-463c-afa6-6bfcfc21d59e");
    expect(Buffer.byteLength(path.basename(partial))).toBe(255);

    const answer = await call(route.handler, bodyFor(route, project, outputPath));

    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    const job = await finished(answer);
    expect(job, job.error ?? "").toMatchObject({ status: "done" });
    expect(job.result).not.toHaveProperty("warnings");
    expect(await readFile(outputPath, "utf8")).toBe("new-bytes");
    if (route.name === "storyboard") {
      const manifest = JSON.parse(await readFile(`${outputPath}.provenance.json`, "utf8")) as object;
      expect(manifest).toMatchObject({ outputPath });
    }
    expect((await readdir(project.root)).filter((file) => file.includes(".partial"))).toEqual([]);
  });
});

const RECORDING = "This file is a recording of this project. Choose another name.";

/** A provenance file in the first form that Verbal wrote, from a folder that moved since. */
const FIRST_PROVENANCE = {
  schemaVersion: 1,
  createdAt: "2026-11-20T00:00:00.000Z",
  outputPath: "/old/place/film.mp4",
  brandKitHash: "a".repeat(64),
  scenes: [{ sceneId: "talk-1", template: "title" }],
};

/** The form that `master` writes for a preview export. */
const MASTER_PROVENANCE = {
  ...FIRST_PROVENANCE,
  preview: true,
  previewLabel: "PREVIEW",
  previewContext: { sourceId: "src_1", scriptRevision: "1", pointerIdentity: "p" },
  droppedCues: [{ path: ".items[0].cueWordId", reason: "unknown-cue-word", sceneId: "talk-1" }],
  coverWarnings: ["The cover picture is small."],
};

const manifestText = (manifest: object) => `${JSON.stringify(manifest, null, 2)}\n`;

/** Adds a source row that is not the active one. */
function addRecording(project: TestProject, file: string, mode: "copy" | "external" = "external"): void {
  const db = project.open();
  try {
    db.addSource(
      {
        contentHash: createHash("sha256").update(file).digest("hex"),
        path: file,
        mode,
        sizeBytes: 1,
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
}

/** A folder beside the project, with one linked recording that is not active. */
async function linkedRecording(project: TestProject) {
  const outside = path.join(path.dirname(project.root), "elsewhere");
  await mkdir(path.join(outside, "sub"), { recursive: true });
  const file = path.join(outside, "other.mp4");
  await writeFile(file, "the second recording");
  return { outside, file };
}

/** The name of a path that reaches the linked recording, and the row that names it. */
const WAYS: [string, (outside: string, file: string) => Promise<{ row: string; sent: string }>][] = [
  ["its own path", async (_outside, file) => ({ row: file, sent: file })],
  ["a symbolic link", async (outside, file) => {
    await symlink(file, path.join(outside, "alias.mp4"));
    return { row: file, sent: path.join(outside, "alias.mp4") };
  }],
  ["a linked folder", async (outside, file) => {
    await symlink(outside, path.join(outside, "sub", "back"));
    return { row: file, sent: path.join(outside, "sub", "back", "other.mp4") };
  }],
  ["a hard link", async (outside, file) => {
    await link(file, path.join(outside, "hard.mp4"));
    return { row: file, sent: path.join(outside, "hard.mp4") };
  }],
  ["a parent segment", async (outside, file) => ({ row: file, sent: `${outside}/sub/../other.mp4` })],
  ["the file behind a row that is a link", async (outside, file) => {
    await symlink(file, path.join(outside, "row-link.mp4"));
    return { row: path.join(outside, "row-link.mp4"), sent: file };
  }],
  ["the link that the row names", async (outside, file) => {
    await symlink(file, path.join(outside, "row-link.mp4"));
    return { row: path.join(outside, "row-link.mp4"), sent: path.join(outside, "row-link.mp4") };
  }],
];

describe.each(ROUTES)("$name route: the recordings that the source rows name", (route) => {
  const refused = { status: 400, body: { error: RECORDING } };

  it.each(WAYS)("refuses a recording that is not active, by %s, also with its token", async (_way, make) => {
    const project = makeProject();
    const { outside, file } = await linkedRecording(project);
    const { row, sent } = await make(outside, file);
    addRecording(project, row);
    const body = bodyFor(route, project, sent);

    expect(await call(route.handler, body)).toEqual(refused);
    const replaceToken = await destinationSignature(path.resolve(sent), lstatEntry);
    expect(replaceToken).not.toBeNull();
    expect(await call(route.handler, { ...body, replaceToken })).toEqual(refused);

    expect(registry.list()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("the second recording");
    expect((await readdir(outside)).filter((name) => name.includes(".partial"))).toEqual([]);
  });

  it("refuses the sent path when the export writes another path", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const file = path.join(outside, "screen.mov");
    await writeFile(file, "a screen recording");
    addRecording(project, file);

    expect(await call(route.handler, bodyFor(route, project, file))).toEqual(refused);
    expect(registry.list()).toEqual([]);
  });

  it("refuses a second recording that the project holds as a copy, by a hard link", async () => {
    const project = makeProject();
    const relative = "assets/sources/second.mp4";
    await writeFile(path.join(project.root, relative), "a copied recording");
    addRecording(project, relative, "copy");
    await mkdir(path.join(project.root, "exports"), { recursive: true });
    const sent = path.join(project.root, "exports", "second.mp4");
    await link(path.join(project.root, relative), sent);

    expect(await call(route.handler, bodyFor(route, project, sent))).toEqual(refused);
    expect(registry.list()).toEqual([]);
  });

  it("keeps the path of a missing recording refused, and lets other exports run", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const gone = path.join(outside, "gone.mp4");
    addRecording(project, gone);
    await symlink(outside, path.join(outside, "sub", "back"));
    addRecording(project, path.join(outside, "sub", "back", "also-gone.mp4"));

    for (const sent of [gone, path.join(outside, "also-gone.mp4")]) {
      expect(await call(route.handler, bodyFor(route, project, sent)), sent).toEqual(refused);
    }
    const answer = await call(route.handler, bodyFor(route, project, path.join(outside, "new.mp4")));
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(await finished(answer)).toMatchObject({ status: "done" });
  });

  it.each(["its folder is a file", "its folder cannot be searched"])(
    "lets an export run when a recording cannot be read, because %s",
    async (reason) => {
      if (reason === "its folder cannot be searched" && process.getuid?.() === 0) return;
      const project = makeProject();
      const { outside, file } = await linkedRecording(project);
      const closed = path.join(outside, "closed");
      await mkdir(closed);
      addRecording(project, path.join(reason === "its folder is a file" ? file : closed, "take.mp4"));
      if (reason === "its folder cannot be searched") await chmod(closed, 0o000);
      try {
        const answer = await call(route.handler, bodyFor(route, project, path.join(outside, "new.mp4")));
        expect(answer.status, JSON.stringify(answer.body)).toBe(202);
        expect(await finished(answer)).toMatchObject({ status: "done" });
      } finally {
        await chmod(closed, 0o755);
      }
    },
  );

  it("still replaces an old export, and keeps the answer for the active source", async () => {
    const project = makeProject();
    const { outside, file } = await linkedRecording(project);
    addRecording(project, file);
    const old = path.join(outside, "old-export.mp4");
    await writeFile(old, "an old export");
    const body = bodyFor(route, project, old);

    const asked = await call(route.handler, body);
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    const answer = await call(route.handler, { ...body, replaceToken: asked.body["token"] });
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(await finished(answer)).toMatchObject({ status: "done" });
    expect(await readFile(old, "utf8")).toBe("new-bytes");
    expect(await readFile(file, "utf8")).toBe("the second recording");

    expect(await call(route.handler, bodyFor(route, project, project.mediaPath!))).toEqual({
      status: 400,
      body: { error: "outputPath must not be the source video" },
    });
  });
});

describe("storyboard route: the provenance file beside the output", () => {
  const route = ROUTES[1];
  const refused = { status: 400, body: { error: RECORDING } };

  it.each(["external", "copy"] as const)(
    "is never a recording of the project, held as %s and not active",
    async (mode) => {
      const project = makeProject();
      const folder =
        mode === "copy" ? path.join(project.root, "exports") : (await linkedRecording(project)).outside;
      await mkdir(folder, { recursive: true });
      const file = path.join(folder, "film.mp4.provenance.json");
      await writeFile(file, "a recording");
      addRecording(project, mode === "copy" ? "exports/film.mp4.provenance.json" : file, mode);
      const output = path.join(folder, "film.mp4");
      const body = bodyFor(route, project, output);

      // A new output: no file is there to ask about.
      expect(await call(route.handler, body)).toEqual(refused);
      await writeFile(output, "an old video");
      expect(await call(route.handler, body)).toEqual(refused);
      const replaceToken = await destinationSignature(output, lstatEntry);
      expect(await call(route.handler, { ...body, replaceToken })).toEqual(refused);

      expect(registry.list()).toEqual([]);
      expect(await readFile(file, "utf8")).toBe("a recording");
      expect(await readFile(output, "utf8")).toBe("an old video");
    },
  );

  // FR9: a link that cannot be resolved can lead to a recording, so no job starts.
  it("cannot be a link to itself: the export is refused and changes nothing", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    const sidecar = `${output}.provenance.json`;
    await writeFile(output, "an old video");
    await symlink(sidecar, sidecar);
    const names = await readdir(outside);
    const replaceToken = await destinationSignature(output, lstatEntry);

    expect(
      await call(route.handler, { ...bodyFor(route, project, output), replaceToken }),
    ).toEqual({ status: 400, body: { error: "cannot check the export destination: ELOOP" } });

    expect(registry.list()).toEqual([]);
    expect(await readlink(sidecar)).toBe(sidecar);
    expect(await readFile(output, "utf8")).toBe("an old video");
    expect(await readdir(outside)).toEqual(names);
  });

  it("is the one of the written path, not of the sent path", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const written = path.join(outside, "film.mp4.provenance.json");
    await writeFile(written, "a recording");
    addRecording(project, written);

    expect(await call(route.handler, bodyFor(route, project, path.join(outside, "film.mov")))).toEqual(
      refused,
    );
    expect(registry.list()).toEqual([]);

    // The export writes `take.mp4`, so it does not write `take.mov.provenance.json`.
    const other = path.join(outside, "take.mov.provenance.json");
    await writeFile(other, "another recording");
    addRecording(project, other);
    const answer = await call(route.handler, bodyFor(route, project, path.join(outside, "take.mov")));
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    expect(await finished(answer)).toMatchObject({ status: "done" });
    expect(await readFile(other, "utf8")).toBe("another recording");
  });

  it.each(["a new output", "a Replace"])(
    "is replaced without a question when an earlier export left it, for %s",
    async (state) => {
      const project = makeProject();
      const { outside, file } = await linkedRecording(project);
      addRecording(project, file);
      const output = path.join(outside, "film.mp4");
      await writeFile(`${output}.provenance.json`, manifestText(MASTER_PROVENANCE));
      if (state === "a Replace") await writeFile(output, "an old video");
      const replaceToken = await destinationSignature(output, lstatEntry);

      const answer = await call(route.handler, {
        ...bodyFor(route, project, output),
        ...(replaceToken === null ? {} : { replaceToken }),
      });

      expect(answer.status, JSON.stringify(answer.body)).toBe(202);
      expect(await finished(answer)).toMatchObject({ status: "done" });
      expect(await readFile(output, "utf8")).toBe("new-bytes");
      expect(JSON.parse(await readFile(`${output}.provenance.json`, "utf8"))).toMatchObject({
        outputPath: output,
      });
    },
  );

  const kept = (name: string) =>
    `The export was saved. Verbal did not write the provenance file ${name}, because something else has that name, or Verbal could not check it. Move it, or export with another name.`;

  /** Exports once to `output` and expects its provenance path to stay as it is. */
  async function exportBeside(project: TestProject, output: string): Promise<void> {
    const answer = await call(route.handler, bodyFor(route, project, output));
    expect(answer.status, JSON.stringify(answer.body)).toBe(202);
    const job = await finished(answer);

    expect(job, job.error ?? "").toMatchObject({ status: "done" });
    expect(job.result).toMatchObject({ warnings: [kept("film.mp4.provenance.json")] });
    expect(job.result).not.toHaveProperty("manifestPath");
    expect(await readFile(output, "utf8")).toBe("new-bytes");
    expect((await readdir(path.dirname(output))).filter((file) => file.includes(".partial"))).toEqual(
      [],
    );
  }

  it("is replaced when it has the first form that Verbal wrote", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    await writeFile(`${output}.provenance.json`, manifestText(FIRST_PROVENANCE));

    const answer = await call(route.handler, bodyFor(route, project, output));

    expect(await finished(answer)).toMatchObject({
      status: "done",
      result: { manifestPath: `${output}.provenance.json` },
    });
    expect(JSON.parse(await readFile(`${output}.provenance.json`, "utf8"))).toMatchObject({
      outputPath: output,
    });
  });

  it.each([
    ["a JSON file of the person", '{ "title": "my notes" }'],
    ["a file that is not JSON", "my notes"],
    ["an empty file", ""],
    ["the JSON value null", "null"],
    ["a manifest without its scenes", manifestText({ ...FIRST_PROVENANCE, scenes: undefined })],
    [
      "a manifest too large to read",
      manifestText({ ...FIRST_PROVENANCE, coverWarnings: ["x".repeat(10 * 1024 * 1024)] }),
    ],
    ["a manifest with a note of the person", manifestText({ ...FIRST_PROVENANCE, note: "keep" })],
    [
      "a manifest with a note in a scene",
      manifestText({ ...FIRST_PROVENANCE, scenes: [{ sceneId: "talk-1", note: "keep" }] }),
    ],
    ["a manifest in another layout", JSON.stringify(FIRST_PROVENANCE)],
    [
      "a manifest with one key two times",
      manifestText(FIRST_PROVENANCE).replace("{\n", '{\n  "createdAt": "my note",\n'),
    ],
    [
      "a manifest with a wrong type",
      manifestText({ ...FIRST_PROVENANCE, scenes: [{ sceneId: "talk-1", template: 5 }] }),
    ],
  ])("stays when it is %s", async (_name, text) => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    await writeFile(`${output}.provenance.json`, text);

    await exportBeside(project, output);

    expect((await readFile(`${output}.provenance.json`, "utf8")) === text).toBe(true);
  });

  it("stays when it cannot be read", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    const sidecar = `${output}.provenance.json`;
    await writeFile(sidecar, manifestText(FIRST_PROVENANCE));
    await chmod(sidecar, 0o000);

    await exportBeside(project, output);

    await chmod(sidecar, 0o600);
    expect(await readFile(sidecar, "utf8")).toBe(manifestText(FIRST_PROVENANCE));
  });

  it.each(["a provenance file", "nothing"])("stays when it is a link to %s", async (to) => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    const target = path.join(outside, "sub", "target.json");
    if (to === "a provenance file") await writeFile(target, manifestText(FIRST_PROVENANCE));
    await symlink(target, `${output}.provenance.json`);

    await exportBeside(project, output);

    expect(await readlink(`${output}.provenance.json`)).toBe(target);
    if (to === "a provenance file") {
      expect(await readFile(target, "utf8")).toBe(manifestText(FIRST_PROVENANCE));
    } else {
      await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("stays when it is a folder", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    await mkdir(`${output}.provenance.json`);
    await writeFile(path.join(`${output}.provenance.json`, "keep.txt"), "keep this file");

    await exportBeside(project, output);

    expect(await readFile(path.join(`${output}.provenance.json`, "keep.txt"), "utf8")).toBe(
      "keep this file",
    );
  });

  it("stays when the storyboard of the project is a link to it", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    const storyboard = path.join(project.root, "storyboard.json");
    await rename(storyboard, `${output}.provenance.json`);
    await symlink(`${output}.provenance.json`, storyboard);
    const document = await readFile(storyboard, "utf8");

    await exportBeside(project, output);

    expect(await readFile(storyboard, "utf8")).toBe(document);
  });

  it("stays when the storyboard with export fields is a link to it", async () => {
    const project = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    const storyboard = path.join(project.root, "storyboard.json");
    const { scenes } = JSON.parse(await readFile(storyboard, "utf8")) as { scenes: { id: string }[] };
    // It passes the storyboard parser, and it has each field of a manifest.
    const document = manifestText({
      ...FIRST_PROVENANCE,
      scenes: scenes.map((scene) => ({ ...scene, sceneId: scene.id })),
    });
    await writeFile(`${output}.provenance.json`, document);
    await unlink(storyboard);
    await symlink(`${output}.provenance.json`, storyboard);

    await exportBeside(project, output);

    expect(await readFile(storyboard, "utf8")).toBe(document);
  });

  it("stays when the empty storyboard of another project is a link to it", async () => {
    const project = makeProject();
    const other = makeProject();
    const { outside } = await linkedRecording(project);
    const output = path.join(outside, "film.mp4");
    // It passes the storyboard parser, and it has each field of a manifest.
    const document = manifestText({ ...FIRST_PROVENANCE, scenes: [] });
    await writeFile(`${output}.provenance.json`, document);
    const storyboard = path.join(other.root, "storyboard.json");
    await unlink(storyboard);
    await symlink(`${output}.provenance.json`, storyboard);

    await exportBeside(project, output);

    expect(await readFile(storyboard, "utf8")).toBe(document);
  });
});

