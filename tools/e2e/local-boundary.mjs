#!/usr/bin/env node
// The local boundary on real servers (spec FR6): the dev server, `npm run
// start` and the standalone bundle listen on loopback only, and they answer
// requests of this machine only.
//
// Usage: npm run e2e:boundary. E2E_SKIP_BUILD=1 uses the build that exists.
// It reads /proc, so it runs on Linux. It needs ffprobe on PATH.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const LISTEN = "0A";
const MIB = 1024 * 1024;
/** The limit of the storyboard save. */
const STORYBOARD_LIMIT = 10 * MIB;
/** The body of the refused take, and the most that the server may grow for it. */
const REFUSED_TAKE_BYTES = 100 * MIB;
const REFUSED_GROWTH_LIMIT = 30 * MIB;

/** The address of one `/proc/net/tcp` or `tcp6` column: little-endian 32-bit words. */
function address(hex) {
  const bytes = [];
  for (let word = 0; word < hex.length; word += 8) {
    const part = hex.slice(word, word + 8);
    for (let at = 6; at >= 0; at -= 2) bytes.push(parseInt(part.slice(at, at + 2), 16));
  }
  if (bytes.length === 4) return { text: bytes.join("."), loopback: bytes[0] === 127 };
  const groups = [];
  for (let at = 0; at < 16; at += 2) groups.push(((bytes[at] << 8) | bytes[at + 1]).toString(16));
  const text = new URL(`http://[${groups.join(":")}]/`).hostname;
  // `::1`, and an IPv4 loopback address in its IPv6 form.
  return { text, loopback: text === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:/.test(text) };
}

/** Each LISTEN row of one table, with its address, its port and its socket. */
function listenRows(text) {
  return text
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[3] === LISTEN)
    .map((fields) => {
      const [hex, port] = fields[1].split(":");
      return { ...address(hex), port: parseInt(port, 16), inode: fields[9] };
    });
}

/** The LISTEN rows of one table that do not stay on this machine, as `address:port`. */
export function loopbackViolations(text) {
  return listenRows(text)
    .filter((row) => !row.loopback)
    .map((row) => `${row.text}:${row.port}`);
}

/** The LISTEN rows of each process in one process group, each with its pid. */
function groupListeners(group) {
  const sockets = new Map();
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // After the name in parentheses: state, parent, process group.
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) !== group) continue;
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        const socket = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (socket !== null) sockets.set(socket[1], Number(pid));
      }
    } catch {
      // The process or the descriptor is gone.
    }
  }
  return ["/proc/net/tcp", "/proc/net/tcp6"]
    .flatMap((file) => listenRows(readFileSync(file, "utf8")))
    .filter((row) => sockets.has(row.inode))
    .map((row) => ({ ...row, pid: sockets.get(row.inode) }));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** One request to 127.0.0.1 with exactly the headers given, also a hostile Host. */
function send(port, { method = "GET", route = "/api/system", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: route,
      agent: false,
      setHost: false,
      headers: {
        ...(body === undefined
          ? {}
          : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
        ...headers,
      },
      signal: AbortSignal.timeout(120_000),
    });
    request.on("error", reject);
    request.on("response", (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    request.end(body);
  });
}

/** The status of a GET with two Host lines, which `node:http` cannot send. */
function sendTwoHosts(port, first, second) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let answer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(120_000, () => socket.destroy(new Error("no answer to two Host lines")));
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("error", reject);
    socket.on("close", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1])));
    socket.write(
      `GET /api/system HTTP/1.1\r\nHost: ${first}\r\nHost: ${second}\r\nConnection: close\r\n\r\n`,
    );
  });
}

/**
 * One upload on a kept connection, as a browser sends it. With `chunked`, the
 * request declares no length. It ends when the answer is complete and the body
 * is sent, so a server that stops reading the body fails it. `cut` says that the
 * server closed the connection before the whole body was sent.
 *
 * The body goes in one `end` call: after an early answer, the client of
 * `node:http` gives no more "drain" events.
 */
function upload(port, { method, route, headers, body, chunked = false, agent }) {
  const own = agent ?? new http.Agent({ keepAlive: true });
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: route,
      agent: own,
      setHost: false,
      headers: {
        "Content-Type": "application/json",
        ...(chunked ? { "Transfer-Encoding": "chunked" } : { "Content-Length": body.length }),
        ...headers,
      },
      signal: AbortSignal.timeout(120_000),
    });
    let answered = false;
    let answer;
    let sent = false;
    let cut = false;
    const finish = () => {
      if (answer === undefined || !(sent || cut)) return;
      // After the answer is read, the agent can take the connection back.
      setImmediate(() => {
        if (agent === undefined) own.destroy();
        resolve({ ...answer, cut });
      });
    };
    // A closed connection fails the send, also after the answer has arrived.
    request.on("error", (error) => {
      if (!answered) return reject(error);
      cut = !sent;
      finish();
    });
    request.on("finish", () => {
      sent = true;
      finish();
    });
    request.on("response", (response) => {
      answered = true;
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("error", reject);
      response.on("end", () => {
        const { reusedSocket } = request;
        answer = { status: response.statusCode, headers: response.headers, text, reusedSocket };
        finish();
      });
    });
    request.end(body);
  });
}

/** One field of `/proc/<pid>/status`, in bytes. */
function memory(pid, field) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(status)[1]) * 1024;
}

/**
 * A take of 100 MiB from a foreign Host, and how much the server grew for it.
 * The server closes that connection; the next request gets its answer too.
 *
 * The close leaves a body unread, so the reset can reach a client that still
 * sends before it has read the answer. Such a try is counted and made again;
 * the memory of the server covers each try.
 */
export async function refusedTake(port, pid) {
  const head = '{"dataBase64":"';
  const body = Buffer.alloc(REFUSED_TAKE_BYTES, "A");
  body.write(head, 0);
  body.write('"}', body.length - 2);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    // "5" sets the peak (VmHWM) back to the present size.
    writeFileSync(`/proc/${pid}/clear_refs`, "5");
    const before = memory(pid, "VmRSS");
    const refused = { method: "POST", route: "/api/takes", headers: { Host: "evil.example" } };
    let answer;
    let lost = 0;
    while (answer === undefined) {
      try {
        answer = await upload(port, { ...refused, body, agent });
      } catch (error) {
        if (!["EPIPE", "ECONNRESET"].includes(error.code) || lost === 9) throw error;
        lost += 1;
      }
    }
    const next = await upload(port, {
      method: "POST",
      route: "/api/jobs",
      headers: { Host: "evil.example" },
      body: Buffer.from("{}"),
      agent,
    });
    return { answer, lost, next, before, peak: memory(pid, "VmHWM") };
  } finally {
    agent.destroy();
  }
}

const inMiB = (bytes) => `${(bytes / MIB).toFixed(1)} MiB`;

/** The two routes that read their own body: a refusal, a limit, and a good take. */
async function checkOwnBodies(port, form, pid, projectRoot) {
  const host = `127.0.0.1:${port}`;

  // Only the built server is measured: the dev server has a memory of its own.
  if (form !== "dev") {
    const { answer, lost, next, before, peak } = await refusedTake(port, pid);
    console.log(
      `boundary: ${form}: refused take of ${REFUSED_TAKE_BYTES} bytes -> ${answer.status} ` +
        `(answers lost to a reset: ${lost}), ` +
        `connection ${answer.headers.connection}, next request -> ${next.status}, server ${inMiB(before)} -> ` +
        `peak ${inMiB(peak)} (+${inMiB(peak - before)})`,
    );
    assert(answer.status === 403, `${form}: the refused take: ${answer.status}`);
    assert(answer.headers.connection === "close", `${form}: the refused take kept the connection`);
    assert(next.status === 403, `${form}: after the refused take: ${next.status}`);
    assert(peak - before < REFUSED_GROWTH_LIMIT, `${form}: the refused take grew the server`);
  }

  // One byte above the limit of the storyboard, with and without a declared length.
  const above = Buffer.alloc(STORYBOARD_LIMIT + 1, "x");
  // The server reads the rest of each body, so the connection serves again.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (const chunked of [false, true]) {
      const name = `storyboard of ${above.length} bytes${chunked ? ", chunked" : ""}`;
      const request = { method: "PUT", route: "/api/storyboard", headers: { Host: host } };
      const answer = await upload(port, { ...request, body: above, chunked, agent });
      console.log(`boundary: ${form}: ${name} -> ${answer.status} ${answer.text.slice(0, 80)}`);
      assert(answer.status === 413, `${form}: ${name}: ${answer.status}`);
      assert(typeof JSON.parse(answer.text).error === "string", `${form}: ${name}: not an API error`);
      assert(!answer.cut, `${form}: ${name}: the server cut the body`);
      const next = await upload(port, { ...request, body: Buffer.from("{}"), agent });
      assert(next.status === 400 && next.reusedSocket, `${form}: ${name}: the connection is lost`);
    }
  } finally {
    agent.destroy();
  }

  // A small good take: the stored recording holds the bytes that were sent.
  const recording = silentWav();
  const take = await send(port, {
    method: "POST",
    route: "/api/takes",
    headers: { Host: host },
    body: JSON.stringify({
      root: projectRoot,
      takeId: "take-boundary",
      durationSeconds: 1,
      recordedSeconds: 1,
      script: "A short line.",
      language: "en",
      markers: [],
      dataBase64: recording.toString("base64"),
    }),
  });
  console.log(`boundary: ${form}: a small take -> ${take.status}`);
  assert(take.status === 202, `${form}: the take: ${take.status} ${take.text.slice(0, 120)}`);
  const takes = path.join(projectRoot, "takes");
  const names = readdirSync(takes).filter((name) => name.startsWith("take-boundary"));
  const stored = await Promise.all(names.map((name) => readFile(path.join(takes, name))));
  assert(stored.some((bytes) => bytes.equals(recording)), `${form}: the take is not stored`);
}

/** A TCP forwarder on another local port: what an SSH tunnel does to a request. */
async function openTunnel(target) {
  const open = new Set();
  const server = net.createServer((near) => {
    const far = net.connect(target, "127.0.0.1");
    for (const socket of [near, far]) {
      open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => open.delete(socket));
    }
    near.pipe(far).pipe(near);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    async close() {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A second of silence as a PCM WAV file. */
function silentWav() {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** A valid storyboard of about 2 MiB, above the default body limit of the server. */
function largeStoryboard(document) {
  const scenes = Array.from({ length: 2000 }, (_, at) => ({
    id: `scene-${at}`,
    anchor: {
      kind: "words",
      sourceId: "",
      transcriptVersion: 0,
      startWordId: `w${at}`,
      endWordId: `w${at}`,
    },
    visual: "slide",
    layer: "full-frame",
    template: "title",
    props: { title: "x".repeat(850) },
  }));
  return { ...document, scenes };
}

const script = (name, ...options) => [
  "npm",
  ["run", name, "--workspace", "@verbal/web", ...(options.length > 0 ? ["--", ...options] : [])],
];

/**
 * The start forms. Each one gives the settings that a user or a unit could add,
 * and none of them may move the server away from loopback.
 */
function startForms(port, otherPort) {
  return [
    { name: "dev", command: script("dev", "--port", String(port), "--strictPort"), env: {} },
    { name: "start", command: script("start", "-p", String(port)), env: {} },
    // The line of a service unit: the script has the host already.
    {
      name: "start with a second -H, and PORT",
      command: script("start", "-H", "127.0.0.1"),
      env: { PORT: String(port) },
    },
    {
      name: "start with -p two times",
      command: script("start", "-p", String(otherPort), "-p", String(port)),
      env: { PORT: String(otherPort) },
    },
    {
      name: "start:standalone",
      command: script("start:standalone"),
      env: { PORT: String(port), HOST: "0.0.0.0" },
    },
  ];
}

/** The hostile requests. `port` is the port of the server. */
function hostileRequests(port) {
  const host = `127.0.0.1:${port}`;
  const create = { method: "POST", route: "/api/jobs", body: JSON.stringify({ kind: "probe" }) };
  return [
    ["a Host of another name", { headers: { Host: `evil.example:${port}` } }],
    ["a Host with a local prefix", { headers: { Host: `localhost.evil.example:${port}` } }],
    ["a job with a hostile Host", { ...create, headers: { Host: "evil.example" } }],
    ["a job with a hostile Origin", { ...create, headers: { Host: host, Origin: "http://evil.example" } }],
    ["a job with Origin null", { ...create, headers: { Host: host, Origin: "null" } }],
    [
      "a job from another local port",
      { ...create, headers: { Host: host, Origin: `http://127.0.0.1:${port + 1}` } },
    ],
    ["a cross-site job", { ...create, headers: { Host: host, "Sec-Fetch-Site": "cross-site" } }],
    [
      "a file list with a hostile Host",
      { route: "/api/fs/list", headers: { Host: "evil.example" } },
    ],
  ];
}

async function waitForServer(port, server, log) {
  const host = `127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 480; attempt += 1) {
    assert(server.exitCode === null, `the server ended before it was ready:\n${log.join("")}`);
    try {
      if ((await send(port, { headers: { Host: host } })).status === 200) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the server did not become ready:\n${log.join("")}`);
}

/** Stops the whole process group of a start command. */
async function stop(server) {
  const signal = (name) => {
    try {
      process.kill(-server.pid, name);
      return true;
    } catch {
      return false;
    }
  };
  if (!signal("SIGTERM")) return;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!signal(0)) return;
  }
  signal("SIGKILL");
}

async function checkRequests(port, form, pid, projectRoot) {
  const host = `127.0.0.1:${port}`;
  const local = (extra = {}) => ({ Host: host, ...extra });
  const jobs = async () =>
    JSON.parse((await send(port, { route: "/api/jobs", headers: local() })).text).jobs.length;
  const expect = async (name, request, status) => {
    const answer = await send(port, request);
    console.log(`boundary: ${form}: ${name} -> ${answer.status} ${answer.text.slice(0, 60)}`);
    assert(answer.status === status, `${form}: ${name}: expected ${status}, got ${answer.status}`);
    return answer;
  };

  const before = await jobs();
  for (const [name, request] of hostileRequests(port)) {
    const answer = await expect(name, request, 403);
    // A 403 lets no page of another origin read it. The dev server is the one
    // exception: vinext sets the CORS rule of Vite for each localhost port.
    const allowed = answer.headers["access-control-allow-origin"];
    const devLocal = form === "dev" && /^http:\/\/127\.0\.0\.1:\d+$/.test(allowed ?? "");
    assert(allowed === undefined || devLocal, `${form}: ${name}: the 403 allows ${allowed}`);
    // The dev server of Vite refuses an unknown host name itself, in its own words.
    if (form !== "dev") {
      assert(typeof JSON.parse(answer.text).error === "string", `${form}: ${name}: not an API error`);
    }
  }
  assert((await jobs()) === before, `${form}: a refused request made a job`);

  // Requests with no Origin, as the CLI and a media element send them.
  await expect("no Origin", { headers: local() }, 200);
  await expect("localhost, no Origin", { headers: { Host: `localhost:${port}` } }, 200);

  // The SSH tunnel: another local port in the Host and in the Origin.
  const tunnel = await openTunnel(port);
  try {
    const near = `localhost:${tunnel.port}`;
    const browser = { Host: near, Origin: `http://${near}`, "Sec-Fetch-Site": "same-origin" };
    const media = { Host: near, "Sec-Fetch-Site": "same-origin", Range: "bytes=0-99" };
    const root = encodeURIComponent(projectRoot);
    const file = path.join(projectRoot, "..", "clip.wav");
    const page = await expect("tunnel: the page", { route: "/", headers: { Host: near } }, 200);
    assert(page.text.includes("<html"), `${form}: the tunnel gave no page`);
    const made = await send(tunnel.port, {
      method: "POST",
      route: "/api/projects",
      headers: browser,
      body: JSON.stringify({ root: projectRoot, name: "Boundary" }),
    });
    assert(made.status === 201, `${form}: project: ${made.status} ${made.text}`);
    const imported = await send(tunnel.port, {
      method: "POST",
      route: "/api/media/import",
      headers: browser,
      body: JSON.stringify({ projectRoot, sourcePath: file }),
    });
    assert(imported.status < 300, `${form}: import: ${imported.status} ${imported.text}`);
    // The storyboard save declares its own body limit.
    const read = await send(tunnel.port, { route: `/api/storyboard?root=${root}`, headers: { Host: near } });
    const { document, version } = JSON.parse(read.text);
    const large = JSON.stringify({
      root: projectRoot,
      document: largeStoryboard(document),
      expectedVersion: version,
    });
    const saved = await send(tunnel.port, {
      method: "PUT",
      route: "/api/storyboard",
      headers: browser,
      body: large,
    });
    console.log(`boundary: ${form}: tunnel: storyboard save of ${large.length} bytes -> ${saved.status}`);
    assert(saved.status === 200, `${form}: the storyboard save: ${saved.status} ${saved.text.slice(0, 120)}`);
    const part = await send(tunnel.port, { route: `/api/media/file?root=${root}`, headers: media });
    console.log(
      `boundary: ${form}: tunnel: media range -> ${part.status} ${part.headers["content-range"]}`,
    );
    assert(part.status === 206, `${form}: the media range: ${part.status}`);
    const job = await send(tunnel.port, {
      method: "POST",
      route: "/api/jobs",
      headers: browser,
      body: JSON.stringify({ kind: "probe" }),
    });
    assert(job.status === 201, `${form}: a job through the tunnel: ${job.status} ${job.text}`);
    const event = await send(tunnel.port, {
      route: `/api/jobs/${JSON.parse(job.text).id}`,
      headers: { Host: near, "Sec-Fetch-Site": "same-origin" },
    });
    console.log(`boundary: ${form}: tunnel: job created ${job.status}, job read ${event.status}`);
    assert(event.status === 200, `${form}: the job through the tunnel: ${event.status}`);
  } finally {
    await tunnel.close();
  }

  // After the tunnel made the project.
  await checkOwnBodies(port, form, pid, projectRoot);

  // The CLI: VERBAL_PORT, a localhost URL, and an IPv6 URL that finds no server.
  const verbal = (args, env) => {
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("VERBAL_")),
    );
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO, "tools/cli/verbal.mjs"), ...args], {
        env: { ...clean, ...env },
        stdio: ["ignore", "pipe", "inherit"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("close", () => resolve(JSON.parse(out)));
    });
  };
  const byPort = await verbal(["status"], { VERBAL_PORT: String(port) });
  const byName = await verbal(["status", "--url", `http://localhost:${port}`], {});
  const byIpv6 = await verbal(["status", "--url", `http://[::1]:${port}`], {});
  console.log(
    `boundary: ${form}: CLI VERBAL_PORT ok=${byPort.ok}, localhost ok=${byName.ok}, ` +
      `[::1] ${byIpv6.ok ? "ok" : byIpv6.error.message}`,
  );
  assert(byPort.ok && byName.ok, `${form}: the CLI got no answer`);
  assert(!byIpv6.ok && byIpv6.error.message.includes("127.0.0.1"), `${form}: the [::1] answer`);

  // What a page gets with a hostile Host: the app shell, with no user data.
  const shell = await send(port, { route: "/", headers: { Host: "evil.example" } });
  console.log(`boundary: ${form}: the page with a hostile Host -> ${shell.status}`);
  assert(!shell.text.includes(projectRoot), `${form}: the page names a project`);

  // Two Host lines. Only the dev server gives a route the lines as they arrived.
  const twice = await sendTwoHosts(port, host, "evil.example");
  console.log(`boundary: ${form}: two Host lines, the first one local -> ${twice}`);
  if (form === "dev") assert(twice === 403, `${form}: two Host lines: ${twice}`);
  const reversed = await sendTwoHosts(port, "evil.example", host);
  console.log(`boundary: ${form}: two Host lines, the first one foreign -> ${reversed}`);
  assert(reversed === 403, `${form}: a foreign first Host line: ${reversed}`);
}

async function main() {
  if (process.env.E2E_SKIP_BUILD !== "1") {
    execFileSync("npm", ["run", "build"], { cwd: REPO, stdio: "inherit" });
  }
  const temp = await mkdtemp(path.join(os.tmpdir(), "verbal-boundary-"));
  try {
    await writeFile(path.join(temp, "clip.wav"), silentWav());
    const [port, otherPort] = [await freePort(), await freePort()];
    let number = 0;
    for (const form of startForms(port, otherPort)) {
      number += 1;
      const home = path.join(temp, `home-${number}`);
      const projectRoot = path.join(temp, `project-${number}`);
      await mkdir(home);
      await mkdir(projectRoot);
      const log = [];
      const [file, args] = form.command;
      const server = spawn(file, args, {
        cwd: REPO,
        detached: true,
        env: {
          ...process.env,
          HOME: home,
          XDG_DATA_HOME: path.join(home, "data"),
          OPENAI_API_KEY: "",
          MINIMAX_API_KEY: "",
          ...form.env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      server.stdout.on("data", (chunk) => log.push(String(chunk)));
      server.stderr.on("data", (chunk) => log.push(String(chunk)));
      // A stop of this script must not leave a server.
      const interrupt = () => void stop(server).then(() => process.exit(130));
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      try {
        await waitForServer(port, server, log);
        const rows = groupListeners(server.pid);
        for (const row of rows) {
          console.log(`boundary: ${form.name}: LISTEN ${row.text}:${row.port}`);
        }
        assert(rows.some((row) => row.port === port), `${form.name}: no LISTEN row for ${port}`);
        const outside = rows.filter((row) => !row.loopback);
        assert(outside.length === 0, `${form.name}: listens outside this machine`);
        assert(!rows.some((row) => row.port === otherPort), `${form.name}: the first -p won`);
        const { pid } = rows.find((row) => row.port === port);
        await checkRequests(port, form.name, pid, projectRoot);
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
        await stop(server);
      }
    }
    console.log("boundary: ok");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
