// The behaviour of a `verbal` run under faults (spec C1): limits, signals, pipes,
// proxies and paths. Every case runs the real CLI against a fake server on a
// loopback port.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as client from "./lib/client.mjs";

const cli = fileURLToPath(new URL("./verbal.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** A limit that ends a case quickly. The CLI reads it, and it can only shorten a limit. */
const SHORT_MS = "500";

/** The environment of a run, without the settings of the machine that change it. */
function cleanEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(https?|no)_proxy$/i.test(name) || name === "NODE_USE_ENV_PROXY" || name.startsWith("VERBAL_")) {
      delete env[name];
    }
  }
  return { ...env, ...extra };
}

/** Starts the CLI. `done` resolves with the exit status and the text of both streams. */
function startCli(args, { env = {}, nodeArgs = [], collect = true, killAfterMs = 20_000 } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, cli, ...args], {
    env: cleanEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = [];
  const stderr = [];
  if (collect) child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  const done = new Promise((resolve) => {
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
  return { child, done };
}

const runCli = (args, options) => startCli(args, options).done;

function reply(response, status, body) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}

/** Runs a case with a fake server. `received(n)` resolves when the server has n requests. */
async function withServer(handler, run, host = "127.0.0.1") {
  const requests = [];
  const waiting = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const record = {
        method: request.method,
        url: request.url,
        body: text === "" ? null : JSON.parse(text),
      };
      requests.push(record);
      handler(record, response);
      for (const entry of waiting.splice(0)) {
        if (requests.length >= entry.count) entry.resolve();
        else waiting.push(entry);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, host, resolve));
  const { port } = server.address();
  const received = (count) =>
    requests.length >= count
      ? Promise.resolve()
      : new Promise((resolve) => waiting.push({ count, resolve }));
  try {
    return await run({ url: `http://127.0.0.1:${port}`, port, requests, received });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** A server that never answers. */
const silent = () => {};

/** The one JSON line of a run that writes nothing to stderr. */
function oneLine(result) {
  expect(result.stderr).toBe("");
  expect(result.stdout.endsWith("\n"), "stdout must end with a newline").toBe(true);
  expect(result.stdout.indexOf("\n"), "stdout must hold one line").toBe(result.stdout.length - 1);
  return JSON.parse(result.stdout);
}

/** The error of a failed run with its exit status. */
function failureOf(result, status) {
  expect(result.status, result.stdout || result.stderr).toBe(status);
  const output = oneLine(result);
  expect(output.ok).toBe(false);
  return output.error;
}

describe("verbal limits", () => {
  it("ends a request that gets no answer", async () => {
    await withServer(silent, async ({ url }) => {
      const result = await runCli(["status"], {
        env: { VERBAL_URL: url, VERBAL_TEST_REQUEST_MS: SHORT_MS },
      });
      expect(failureOf(result, 2)).toMatchObject({ code: "timeout", status: null });
    });
  });

  it("ends a request that gets half an answer", async () => {
    const half = (request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"node":');
    };
    await withServer(half, async ({ url }) => {
      const result = await runCli(["status"], {
        env: { VERBAL_URL: url, VERBAL_TEST_REQUEST_MS: SHORT_MS },
      });
      expect(failureOf(result, 2)).toMatchObject({ code: "timeout", status: null });
    });
  });

  it("reports an answer that the server cuts off", async () => {
    const cut = (request, response) => {
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
      response.write('{"node":', () => response.destroy());
    };
    await withServer(cut, async ({ url }) => {
      const result = await runCli(["status"], { env: { VERBAL_URL: url } });
      expect(failureOf(result, 3)).toMatchObject({ code: "unreachable", status: null });
    });
  });

  it("says that the server can still complete a request that changes something", async () => {
    await withServer(silent, async ({ url }) => {
      const result = await runCli(["project", "create", "/tmp/talk", "--name", "Talk"], {
        env: { VERBAL_URL: url, VERBAL_TEST_REQUEST_MS: SHORT_MS },
      });
      expect(failureOf(result, 2).message).toContain("can still complete");
    });
  });

  it("refuses a redirect that has a body without an end", async () => {
    const endless = (request, response) => {
      response.writeHead(302, { Location: "/target" });
      response.write("x");
    };
    await withServer(endless, async ({ url }) => {
      const result = await runCli(["status"], { env: { VERBAL_URL: url } });
      expect(failureOf(result, 1).code).toBe("redirect-refused");
    });
  });

  it("refuses a body above the limit", async () => {
    await withServer(
      (request, response) => reply(response, 200, { text: "x".repeat(2000) }),
      async ({ url }) => {
        const result = await runCli(["status"], {
          env: { VERBAL_URL: url, VERBAL_TEST_MAX_BYTES: "1000" },
        });
        expect(failureOf(result, 2)).toMatchObject({
          code: "response-too-large",
          status: null,
          details: { limitBytes: 1000 },
        });
      },
    );
  });

  it("refuses a body above 64 MiB", async () => {
    const megabyte = Buffer.alloc(1024 * 1024, "x");
    const huge = (request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      for (let count = 0; count < 65; count += 1) response.write(megabyte);
      response.end();
    };
    await withServer(huge, async ({ url }) => {
      const result = await runCli(["status"], { env: { VERBAL_URL: url } });
      expect(failureOf(result, 2)).toMatchObject({
        code: "response-too-large",
        details: { limitBytes: 64 * 1024 * 1024 },
      });
    });
  });

  /** An answer of exactly `bytes` bytes. */
  const sized = (bytes) => {
    const body = JSON.stringify({ a: "x".repeat(bytes - JSON.stringify({ a: "" }).length) });
    return (request, response) => response.end(body);
  };

  it("reads an answer of exactly the limit, and not one byte more", async () => {
    await withServer(sized(1000), async ({ url }) => {
      const env = { VERBAL_URL: url };
      const at = await runCli(["status"], { env: { ...env, VERBAL_TEST_MAX_BYTES: "1000" } });
      expect(at.status, at.stdout).toBe(0);
      const above = await runCli(["status"], { env: { ...env, VERBAL_TEST_MAX_BYTES: "999" } });
      expect(failureOf(above, 2).code).toBe("response-too-large");
    });
  });

  it("reads an answer of exactly 64 MiB", { timeout: 30_000 }, async () => {
    const limit = 64 * 1024 * 1024;
    await withServer(sized(limit), async ({ url }) => {
      const result = await runCli(["status"], { env: { VERBAL_URL: url } });
      expect(result.status, result.stdout.slice(0, 200)).toBe(0);
      expect(result.stdout.length).toBe(`{"ok":true,"data":}\n`.length + limit);
    });
  });

  it("has these limits, and a test value can only shorten one", () => {
    const limits = { requestMs: 60_000, importMs: 3_600_000, waitMs: 3_600_000, maxBytes: 67_108_864 };
    expect(client.resolveLimits({})).toEqual(limits);
    expect(client.resolveLimits({ VERBAL_TEST_REQUEST_MS: "500" })).toEqual({ ...limits, requestMs: 500 });
    for (const value of ["999999999999", "0", "-1", "x", ""]) {
      expect(
        client.resolveLimits({
          VERBAL_TEST_REQUEST_MS: value,
          VERBAL_TEST_IMPORT_MS: value,
          VERBAL_TEST_WAIT_MS: value,
          VERBAL_TEST_MAX_BYTES: value,
        }),
        value,
      ).toEqual(limits);
    }
  });

  it.each([[[]], [["--link"]]])("gives an import %j more time than an ordinary request", async (flags) => {
    const slow = (request, response) => setTimeout(() => reply(response, 200, { done: true }), 900);
    await withServer(slow, async ({ url }) => {
      const result = await runCli(["import", "/tmp/talk", "/tmp/clip.mp4", ...flags], {
        env: { VERBAL_URL: url, VERBAL_TEST_REQUEST_MS: "300" },
      });
      expect(result.status, result.stdout).toBe(0);
    });
  });

  it("ends an import at its own limit", async () => {
    await withServer(silent, async ({ url }) => {
      const result = await runCli(["import", "/tmp/talk", "/tmp/clip.mp4"], {
        env: { VERBAL_URL: url, VERBAL_TEST_IMPORT_MS: SHORT_MS },
      });
      expect(failureOf(result, 2).code).toBe("timeout");
    });
  });
});

describe("verbal wait limits", () => {
  it("gives a poll the deadline of the wait, not of an ordinary request", async () => {
    const slow = (request, response) =>
      setTimeout(() => reply(response, 200, { id: "job1", status: "done" }), 600);
    await withServer(slow, async ({ url }) => {
      const result = await runCli(["wait", "job1", "--timeout", "5"], {
        env: { VERBAL_URL: url, VERBAL_TEST_REQUEST_MS: "200" },
      });
      expect(result.status, result.stdout).toBe(0);
    });
  });

  it("ends a job that never finishes at the default limit", async () => {
    const running = (request, response) =>
      reply(response, request.method === "POST" ? 202 : 200, { id: "job1", status: "running" });
    await withServer(running, async ({ url }) => {
      const result = await runCli(["transcribe", "/tmp/talk"], {
        env: { VERBAL_URL: url, VERBAL_TEST_WAIT_MS: "1500" },
      });
      expect(failureOf(result, 2)).toMatchObject({ code: "timeout", details: { jobId: "job1" } });
    });
  });
});

describe("verbal options", () => {
  it.each([
    [["transcribe", "/tmp/talk", "--timeout", "no"]],
    [["transcribe", "/tmp/talk", "--timeout", "0"]],
    [["transcribe", "/tmp/talk", "--no-wait", "--timeout", "no"]],
    [["wait", "job1", "--timeout", "-3"]],
    [["wait", "job1", "--timeout", "1e308"]],
    [["transcribe", "/tmp/talk", "--timeout", "604801"]],
    [["project", "show", "/tmp/talk", "--name", "Talk"]],
    [["project", "language", "/tmp/talk", "th", "--name", "Talk"]],
  ])("refuses %j before the first request", async (args) => {
    await withServer(
      (request, response) => reply(response, 200, { id: "job1", status: "done" }),
      async ({ url, requests }) => {
        const result = await runCli(args, { env: { VERBAL_URL: url } });
        expect(failureOf(result, 1).code).toBe("invalid-arguments");
        expect(requests).toEqual([]);
      },
    );
  });

  it("accepts a wait of 7 days", async () => {
    await withServer(
      (request, response) => reply(response, 200, { id: "job1", status: "done" }),
      async ({ url }) => {
        const result = await runCli(["wait", "job1", "--timeout", "604800"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.stdout).toBe(0);
      },
    );
  });
});

describe("verbal protocol", () => {
  /** A server that writes these bytes for a request, and then does `after`. */
  async function withRawServer(text, after, run) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("data", () => socket.write(text, () => after(socket)));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await run(`http://127.0.0.1:${server.address().port}`);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const upgrade = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n";

  it.each([
    ["keeps the connection open", () => {}],
    ["closes the connection", (socket) => socket.end()],
  ])("gives one line when the server upgrades and %s", async (_name, after) => {
    await withRawServer(upgrade, after, async (url) => {
      const result = await runCli(["status"], { env: { VERBAL_URL: url } });
      expect(failureOf(result, 2)).toMatchObject({ code: "http-error", status: 101 });
    });
  });

  it("gives one line when the connection closes before an answer", async () => {
    await withRawServer("", (socket) => socket.end(), async (url) => {
      const result = await runCli(["status"], { env: { VERBAL_URL: url } });
      expect(failureOf(result, 3).code).toBe("unreachable");
    });
  });

  it("reads an answer that ends when the connection closes", async () => {
    await withRawServer(
      'HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{"node":"v24"}',
      (socket) => socket.end(),
      async (url) => {
        const result = await runCli(["status"], { env: { VERBAL_URL: url } });
        expect(result.status, result.stdout || result.stderr).toBe(0);
        expect(oneLine(result).data).toEqual({ node: "v24" });
      },
    );
  });
});

describe("verbal interrupt", () => {
  /** Sends the signal when the server has `count` requests, and reads the error line. */
  async function interrupt({ args, handler, signal, count = 1 }) {
    return withServer(handler, async ({ url, received }) => {
      const run = startCli(args, { env: { VERBAL_URL: url } });
      await Promise.race([received(count), run.done]);
      run.child.kill(signal);
      return run.done;
    });
  }

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])("ends a request on %s with one line and exit %i", async (signal, status) => {
    const result = await interrupt({ args: ["status"], handler: silent, signal });
    const error = failureOf(result, status);
    expect(error).toMatchObject({ code: "interrupted", status: null });
    expect(error.message).toContain(signal);
    expect(error.message).not.toContain("verbal cancel");
  });

  it("names the cancel command when it stops a wait", async () => {
    const running = (request, response) => reply(response, 200, { id: "job1", status: "running" });
    const result = await interrupt({ args: ["wait", "job1"], handler: running, signal: "SIGINT" });
    const error = failureOf(result, 130);
    expect(error.details).toEqual({ jobId: "job1" });
    expect(error.message).toContain("verbal cancel job1");
  });

  it("names the job that it started when it stops a transcription", async () => {
    const running = (request, response) => {
      if (request.method === "POST") reply(response, 202, { id: "job1", status: "queued" });
    };
    const result = await interrupt({
      args: ["transcribe", "/tmp/talk"],
      handler: running,
      signal: "SIGINT",
      count: 2,
    });
    expect(failureOf(result, 130).message).toContain("verbal cancel job1");
  });

  /** A preload that sends SIGINT when the program loads its commands. */
  const signalAtLoad = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, nextLoad) {
        if (url.endsWith("/commands/index.mjs")) process.kill(process.pid, "SIGINT");
        return nextLoad(url, context);
      },
    });
  `)}`;

  it("handles a signal that arrives while the program loads", async () => {
    await withServer(silent, async ({ url }) => {
      const result = await runCli(["status"], {
        env: { VERBAL_URL: url },
        nodeArgs: ["--import", signalAtLoad],
      });
      expect(failureOf(result, 130).code).toBe("interrupted");
    });
  });

  /** Runs `status` until it writes a line that is far larger than the pipe, which nothing reads. */
  async function whileItWrites(run) {
    const text = "x".repeat(8 * 1024 * 1024);
    await withServer(
      (request, response) => reply(response, 200, { text }),
      async ({ url }) => {
        const child = startCli(["status"], { env: { VERBAL_URL: url }, collect: false });
        // The first bytes show that the write runs.
        await once(child.child.stdout, "readable");
        await run(child, text);
      },
    );
  }

  /** The exit of a process whose output nothing reads, so "close" does not come. */
  async function exitOf(child) {
    const [status, signal] = await once(child, "exit");
    child.stdout.destroy();
    return { status, signal };
  }

  it("keeps the whole line when one signal arrives while the reader still reads", async () => {
    await whileItWrites(async (run, text) => {
      run.child.kill("SIGTERM");
      await sleep(300);
      const chunks = [];
      for await (const chunk of run.child.stdout) chunks.push(chunk);
      const result = await run.done;
      expect(result).toMatchObject({ status: 0, signal: null, stderr: "" });
      const output = Buffer.concat(chunks).toString("utf8");
      expect(output.endsWith("\n")).toBe(true);
      expect(JSON.parse(output).data.text).toBe(text);
    });
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])("ends 2 seconds after %s when nothing reads stdout", async (signal, status) => {
    await whileItWrites(async (run) => {
      const exit = exitOf(run.child);
      const sent = performance.now();
      run.child.kill(signal);

      expect(await exit).toEqual({ status, signal: null });
      expect(performance.now() - sent).toBeGreaterThan(1500);
    });
  });

  it("ends at once on a second signal, with the exit code of the first", async () => {
    await whileItWrites(async (run) => {
      const exit = exitOf(run.child);
      run.child.kill("SIGINT");
      await sleep(200);
      const sent = performance.now();
      run.child.kill("SIGTERM");

      expect(await exit).toEqual({ status: 130, signal: null });
      expect(performance.now() - sent).toBeLessThan(1000);
    });
  });

  it("exits with the code of one of two signals at once, and names it in a line", async () => {
    await withServer(silent, async ({ url, received }) => {
      const run = startCli(["status"], { env: { VERBAL_URL: url } });
      await Promise.race([received(1), run.done]);
      run.child.kill("SIGINT");
      run.child.kill("SIGTERM");
      // The system does not fix which of two signals arrives first.
      const result = await run.done;
      expect([130, 143], result.stdout || result.stderr).toContain(result.status);
      // The second signal ends the run at once, which can be before the line.
      if (result.stdout === "") return;
      const error = failureOf(result, result.status);
      expect(error.code).toBe("interrupted");
      expect(error.message).toContain(result.status === 130 ? "SIGINT" : "SIGTERM");
    });
  });

  it("says that the server work goes on when it stops the start of a job", async () => {
    const result = await interrupt({ args: ["transcribe", "/tmp/talk"], handler: silent, signal: "SIGINT" });
    const error = failureOf(result, 130);
    expect(error.message).toContain("goes on");
    expect(error.details).toEqual({});
  });
});

describe("verbal pipe", () => {
  it.each([
    ["a result", 200],
    ["an error", 404],
  ])("exits 141 without a stack when the reader of %s has closed stdout", async (_name, status) => {
    const large = (request, response) => reply(response, status, { error: "x".repeat(1024 * 1024) });
    await withServer(large, async ({ url }) => {
      const run = startCli(["status"], { env: { VERBAL_URL: url }, collect: false });
      run.child.stdout.destroy();
      const result = await run.done;
      expect(result).toMatchObject({ status: 141, signal: null, stderr: "" });
    });
  });

  it("gives a slow reader the whole line of a long answer", async () => {
    const text = "ก".repeat(2 * 1024 * 1024);
    await withServer(
      (request, response) => reply(response, 200, { text }),
      async ({ url }) => {
        const run = startCli(["status"], { env: { VERBAL_URL: url }, collect: false });
        await sleep(500);
        const chunks = [];
        for await (const chunk of run.child.stdout) {
          chunks.push(chunk);
          await sleep(2);
        }
        const result = await run.done;
        const output = Buffer.concat(chunks).toString("utf8");
        expect(Buffer.byteLength(output)).toBeGreaterThan(5 * 1024 * 1024);
        expect(result.status, result.stderr).toBe(0);
        expect(output.endsWith("\n")).toBe(true);
        expect(JSON.parse(output).data.text).toBe(text);
      },
    );
  });
});

describe("verbal proxy", () => {
  /** A proxy that records each request and tunnel, and forwards none. */
  async function withProxy(run) {
    const seen = [];
    const proxy = http.createServer((request, response) => {
      seen.push(request.url);
      reply(response, 502, { error: "proxy" });
    });
    proxy.on("connect", (request, socket) => {
      seen.push(request.url);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${proxy.address().port}`;
    const env = {
      HTTP_PROXY: url,
      http_proxy: url,
      HTTPS_PROXY: url,
      https_proxy: url,
      NO_PROXY: "",
      no_proxy: "",
    };
    try {
      return await run({ env, seen });
    } finally {
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
    }
  }

  const modes = [
    ["NODE_USE_ENV_PROXY=1", { env: { NODE_USE_ENV_PROXY: "1" }, nodeArgs: [] }],
    ["--use-env-proxy", { env: {}, nodeArgs: ["--use-env-proxy"] }],
  ];
  const hosts = [
    ["127.0.0.1", "127.0.0.1"],
    ["localhost", "127.0.0.1"],
    ["[::1]", "::1"],
  ];

  it.each(modes.flatMap((mode) => hosts.map((host) => [host[0], mode[0], host[1], mode[1]])))(
    "connects to %s directly with %s",
    async (host, _mode, listen, { env, nodeArgs }) => {
      await withProxy(async (proxy) => {
        await withServer(
          (request, response) => reply(response, 200, { node: "v24" }),
          async ({ port, requests }) => {
            const result = await runCli(["status", "--url", `http://${host}:${port}`], {
              env: { ...proxy.env, ...env },
              nodeArgs,
            });
            expect(proxy.seen, "requests that the proxy got").toEqual([]);
            expect(result.status, result.stdout || result.stderr).toBe(0);
            expect(requests).toHaveLength(1);
          },
          listen,
        );
      });
    },
  );
});

describe("verbal loopback address", () => {
  it("names 127.0.0.1 when no server listens on [::1]", async () => {
    await withServer(
      (request, response) => reply(response, 200, { node: "v24" }),
      async ({ port, requests }) => {
        const result = await runCli(["status", "--url", `http://[::1]:${port}`]);
        const failure = failureOf(result, 3);
        expect(failure.code).toBe("unreachable");
        expect(failure.message).toContain("listen on 127.0.0.1");
        expect(requests).toHaveLength(0);
      },
    );
  });
});

describe("verbal paths", () => {
  /** A project folder and a media file with Thai names and spaces. */
  async function withThaiPaths(run) {
    const base = mkdtempSync(path.join(os.tmpdir(), "verbal ทดสอบ "));
    const root = path.join(base, "โครงการ ของฉัน");
    const file = path.join(base, "คลิป ที่ 1.mp4");
    writeFileSync(file, "test media");
    try {
      return await run({ root, file });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  /** Runs the CLI as the documented npm script does. */
  const runNpm = (args, env) =>
    new Promise((resolve) => {
      execFile(
        "npm",
        ["run", "--silent", "verbal", "--", ...args],
        { cwd: repoRoot, encoding: "utf8", env: cleanEnv(env), timeout: 20_000 },
        (error, stdout, stderr) => resolve({ status: error === null ? 0 : error.code, stdout, stderr }),
      );
    });

  it.each([
    ["node", (args, env) => runCli(args, { env })],
    ["npm run --silent", runNpm],
  ])("keeps a Thai path with spaces through %s", async (_name, run) => {
    await withThaiPaths(async ({ root, file }) => {
      await withServer(
        (request, response) => reply(response, 200, { ok: true }),
        async ({ url, requests }) => {
          const imported = await run(["import", root, file], { VERBAL_URL: url });
          expect(imported.status, imported.stdout).toBe(0);
          const shown = await run(["project", "show", root], { VERBAL_URL: url });
          expect(shown.status, shown.stdout).toBe(0);
          oneLine(shown);
          expect(requests[0].body).toEqual({ projectRoot: root, sourcePath: file, mode: "copy" });
          expect(new URL(requests[1].url, url).searchParams.get("root")).toBe(root);
        },
      );
    });
  });
});
