// @vitest-environment node
// FR11: the reference names what the handlers answer. Each case runs a real route
// handler and reads the entry of that route in docs/agent-api.md.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { projectPaths } from "@verbal/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import waveform from "../pages/api/media/waveform";
import playback from "../pages/api/media/playback";
import cleanup from "../pages/api/cleanup";
import freeze from "../pages/api/cleanup/freeze";
import pointer from "../pages/api/preview/pointer";
import previewQuote from "../pages/api/preview/quote";
import projects from "../pages/api/projects";
import voice from "../pages/api/projects/voice";
import recorded from "../pages/api/speech/recorded";
import search from "../pages/api/search";
import sequenceEdit from "../pages/api/sequence/edit";
import sequenceWords from "../pages/api/sequence/words";
import storyboard from "../pages/api/storyboard/index";
import prune from "../pages/api/storyboard/prune";
import takeCards from "../pages/api/takes/cards";

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

const ROUTES: Record<string, Handler> = {
  "/api/cleanup": cleanup,
  "/api/cleanup/freeze": freeze,
  "/api/media/playback": playback,
  "/api/media/waveform": waveform,
  "/api/preview/pointer": pointer,
  "/api/preview/quote": previewQuote,
  "/api/projects": projects,
  "/api/projects/voice": voice,
  "/api/search": search,
  "/api/sequence/edit": sequenceEdit,
  "/api/sequence/words": sequenceWords,
  "/api/speech/recorded": recorded,
  "/api/storyboard": storyboard,
  "/api/storyboard/prune": prune,
  "/api/takes/cards": takeCards,
};

const docPath = fileURLToPath(new URL("../../../docs/agent-api.md", import.meta.url));
const savedDataHome = process.env.XDG_DATA_HOME;

let base = "";
let url = "";
let doc = "";
let server: http.Server;
/** A project of this build, one of an old version, and one with a newer storyboard. */
const roots = { current: "", old: "", newer: "", none: "" };

async function call(method: string, route: string, input: Record<string, unknown>) {
  const inQuery = method === "GET";
  const query = inQuery ? `?${new URLSearchParams(input as Record<string, string>)}` : "";
  const response = await fetch(`${url}${route}${query}`, {
    method,
    ...(inQuery
      ? {}
      : { body: JSON.stringify(input), headers: { "Content-Type": "application/json" } }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** The entry of one route, from its heading to the next heading. */
function entry(method: string, route: string): string {
  const part = doc.split(/^(?=##)/m).find((text) => text.startsWith(`### ${method} ${route}\n`));
  return part ?? "";
}

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "verbal-reference-"));
  process.env.XDG_DATA_HOME = path.join(base, "data");
  for (const name of Object.keys(roots) as (keyof typeof roots)[]) {
    roots[name] = path.join(base, name);
    await mkdir(roots[name]);
  }
  await writeFile(projectPaths(roots.old).project, "{}");
  server = http.createServer((request, response) => {
    const handler = ROUTES[(request.url ?? "").split("?")[0] ?? ""];
    void handler?.(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const root of [roots.current, roots.newer]) {
    await call("POST", "/api/projects", { root, name: "Talk" });
  }
  await writeFile(
    projectPaths(roots.newer).storyboard,
    JSON.stringify({ schemaVersion: 99, scenes: [] }),
  );
  doc = await readFile(docPath, "utf8");
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (savedDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedDataHome;
  await rm(base, { recursive: true, force: true });
});

type Case = {
  method: string;
  route: string;
  input: () => Record<string, unknown>;
  status: number;
  code?: string;
  /** The texts that the entry of the route must hold. */
  names: string[];
};

const inOld = () => ({ root: roots.old });

const CASES: Case[] = [
  { method: "GET", route: "/api/storyboard", input: () => ({ root: roots.newer }), status: 409, names: ["409"] },
  { method: "GET", route: "/api/storyboard", input: () => ({ root: roots.current }), status: 200, names: ["empty"] },
  { method: "POST", route: "/api/storyboard/prune", input: () => ({ root: roots.newer }), status: 409, names: ["409"] },
  { method: "POST", route: "/api/storyboard/prune", input: inOld, status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/preview/pointer", input: inOld, status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/preview/pointer", input: () => ({ root: roots.none }), status: 404, names: ["404"] },
  { method: "GET", route: "/api/speech/recorded", input: () => ({ ...inOld(), jobId: "job1" }), status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/takes/cards", input: () => ({ ...inOld(), takeId: "take-1" }), status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/cleanup", input: inOld, status: 410, code: "old-project", names: ["410"] },
  { method: "POST", route: "/api/cleanup/freeze", input: inOld, status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/media/waveform", input: inOld, status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/media/playback", input: () => ({ ...inOld(), id: "a" }), status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/media/playback", input: () => ({ root: roots.current }), status: 400, names: ["400"] },
  { method: "GET", route: "/api/sequence/words", input: inOld, status: 410, code: "old-project", names: ["410"] },
  { method: "GET", route: "/api/search", input: () => ({ root: roots.current, q: " " }), status: 400, code: "invalid-query", names: ["invalid-query"] },
  { method: "POST", route: "/api/sequence/edit", input: () => ({ root: roots.current }), status: 400, code: "invalid-request", names: ["invalid-request"] },
  { method: "PUT", route: "/api/projects/voice", input: () => ({ root: roots.current, voiceId: "" }), status: 422, code: "invalid-voice-id", names: ["invalid-voice-id", "200 characters"] },
  { method: "POST", route: "/api/preview/quote", input: () => ({ root: roots.current, language: "th" }), status: 422, code: "empty-script", names: ["empty-script"] },
];

describe("api reference contract", () => {
  it.each(CASES)("$method $route answers $status and the entry says so", async (row) => {
    const answer = await call(row.method, row.route, row.input());
    expect(answer.status, JSON.stringify(answer.body)).toBe(row.status);
    if (row.code !== undefined) expect(answer.body.code).toBe(row.code);
    const text = entry(row.method, row.route);
    for (const name of row.names) expect(text, `${row.method} ${row.route}`).toContain(name);
  });

  it("a new project has the language auto, and the entry says so", async () => {
    const root = path.join(base, "fresh");
    const answer = await call("POST", "/api/projects", { root, name: "Talk" });
    expect(answer.body.language).toBe("auto");
    expect(entry("POST", "/api/projects")).toContain("`auto`");
  });

  it("an explicit null clears the voice without consent, and the entry says so", async () => {
    const answer = await call("PUT", "/api/projects/voice", { root: roots.current, voiceId: null });
    expect(answer.status).toBe(200);
    expect(entry("PUT", "/api/projects/voice")).toContain("without `consent`");
  });
});
