// The HTTP side of the CLI: the loopback rule, one request with its limits, and
// the wait for a job (spec C1).
import http, { STATUS_CODES } from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { CliError } from "./output.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const POLL_INTERVAL_MS = 1000;
/** The longest wait that `--timeout` accepts: 7 days. */
const MAX_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

/** Each limit of a run, with the environment name that a test uses to shorten it. */
const LIMITS = {
  // An ordinary request, from the connection to the last byte.
  requestMs: ["VERBAL_TEST_REQUEST_MS", 60_000],
  // The server reads the whole media file before it answers an import, also with --link.
  importMs: ["VERBAL_TEST_IMPORT_MS", 3_600_000],
  waitMs: ["VERBAL_TEST_WAIT_MS", 3_600_000],
  maxBytes: ["VERBAL_TEST_MAX_BYTES", 64 * 1024 * 1024],
};

/** The limits of one run. A test value can make a limit shorter, never longer. */
export function resolveLimits(env) {
  return Object.fromEntries(
    Object.entries(LIMITS).map(([key, [name, limit]]) => {
      const value = Number(env[name]);
      return [key, value > 0 && value < limit ? value : limit];
    }),
  );
}

/** The options of every command that waits for a job it starts. */
export const WAIT_OPTIONS = { "no-wait": { type: "boolean" }, timeout: { type: "string" } };

/** The server origin from `--url`, `VERBAL_URL` or `VERBAL_PORT`. Only loopback passes. */
export function resolveServerUrl(option, env) {
  const text = option ?? (env.VERBAL_URL || `http://127.0.0.1:${env.VERBAL_PORT || 3000}`);
  const url = URL.canParse(text) ? new URL(text) : null;
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    !LOOPBACK_HOSTS.has(url.hostname)
  ) {
    // The message does not repeat the URL, which can hold a password.
    throw new CliError(
      "non-local-url",
      "the server URL must use http or https, the host 127.0.0.1, localhost or [::1], and no user name or password",
    );
  }
  return url.origin;
}

/** The error of a run that a signal stops. The server does not stop with it. */
function interrupted(signalName, jobId) {
  const rest =
    jobId === undefined
      ? "Work that the server started goes on."
      : `Job ${jobId} goes on. To stop it, run: verbal cancel ${jobId}`;
  return new CliError("interrupted", `stopped by ${signalName}. ${rest}`, {
    details: jobId === undefined ? {} : { jobId },
    exitCode: SIGNAL_EXIT_CODES[signalName],
  });
}

/**
 * Sends one request and reads at most `maxBytes` of the answer. It follows no
 * redirect. It has its own agent, because the global one follows the proxy
 * settings of the environment, and the server is on this machine.
 */
function exchange(url, { method, body, signal, maxBytes }) {
  const transport = url.protocol === "https:" ? https : http;
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      method,
      signal,
      agent: new transport.Agent(),
      headers:
        payload === undefined
          ? {}
          : { "Content-Type": "application/json", "Content-Length": payload.length },
    });
    /** Ends the exchange with one result and closes the connection. */
    const finish = (settle, value) => {
      settle(value);
      request.destroy();
    };
    let answer;
    request.on("error", reject);
    // An exchange must never stay open: each way it can end settles it. A
    // complete answer still gives its "end" after the close.
    request.on("close", () => {
      if (!answer?.complete) reject(new Error("closed before the answer ended"));
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      reject(
        new CliError("http-error", "the server asked to change the protocol", {
          status: response.statusCode,
          exitCode: 2,
        }),
      );
    });
    request.on("response", (response) => {
      answer = response;
      const status = response.statusCode;
      if (status >= 300 && status < 400) {
        finish(reject, new CliError("redirect-refused", `the server answered ${status} with a redirect`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size <= maxBytes) {
          chunks.push(chunk);
          return;
        }
        finish(
          reject,
          new CliError("response-too-large", `the answer is larger than ${maxBytes} bytes`, {
            details: { limitBytes: maxBytes },
          }),
        );
      });
      response.on("error", reject);
      response.on("end", () =>
        finish(resolve, {
          status,
          statusText: response.statusMessage,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    request.end(payload);
  });
}

/** Maps the four error shapes of the server to one. */
function httpError({ status, statusText }, body) {
  const details = typeof body === "object" && body !== null && !Array.isArray(body) ? { ...body } : {};
  let code = "http-error";
  if (typeof details.code === "string") {
    code = details.code;
    delete details.code;
  }
  let message = statusText || STATUS_CODES[status] || `HTTP ${status}`;
  const field = ["message", "error"].find((name) => typeof details[name] === "string");
  if (field !== undefined) {
    message = details[field];
    delete details[field];
  }
  return new CliError(code, message, { status, details });
}

/** `limits` comes from `resolveLimits`. An abort of `signal` gives the signal name as its reason. */
export function createClient(origin, { limits, signal }) {
  return {
    limits,
    signal,
    /** Sends one request and returns the parsed body of a 2xx answer. */
    async request(method, path, { body, timeoutMs = limits.requestMs } = {}) {
      if (signal.aborted) throw interrupted(signal.reason);
      const deadline = AbortSignal.timeout(Math.ceil(Math.max(1, timeoutMs)));
      let answer;
      try {
        answer = await exchange(new URL(path, origin), {
          method,
          body,
          signal: AbortSignal.any([signal, deadline]),
          maxBytes: limits.maxBytes,
        });
      } catch (error) {
        if (signal.aborted) throw interrupted(signal.reason);
        if (error instanceof CliError) throw error;
        if (deadline.aborted) {
          const note = method === "GET" ? "" : ". The server can still complete the request.";
          throw new CliError(
            "timeout",
            `${origin} did not complete its answer within ${timeoutMs / 1000} s${note}`,
          );
        }
        // The start commands listen on the IPv4 address only.
        const hint =
          error.code === "ECONNREFUSED" && new URL(origin).hostname === "[::1]"
            ? ". The Verbal start commands listen on 127.0.0.1: use that host"
            : "";
        throw new CliError(
          "unreachable",
          `the connection to ${origin} failed: ${error.code ?? error.message}${hint}`,
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(answer.text);
      } catch {
        parsed = undefined;
      }
      if (answer.status >= 400) throw httpError(answer, parsed);
      if (parsed === undefined) {
        throw new CliError("http-error", "the answer is not JSON", { status: answer.status, exitCode: 2 });
      }
      return parsed;
    },
  };
}

export function jobPath(jobId) {
  return `/api/jobs/${encodeURIComponent(jobId)}`;
}

/** The seconds of `--timeout`, or undefined without it. A command reads it before its first request. */
export function readTimeout(value) {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (!(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)) {
    throw new CliError(
      "invalid-arguments",
      `--timeout takes a number of seconds above 0, at most ${MAX_TIMEOUT_SECONDS}`,
    );
  }
  return seconds;
}

/**
 * Polls one job once a second until it ends. It returns the job on `done` and
 * throws on `failed`, `cancelled`, a signal and the time limit. `--progress`
 * writes one stderr line for each change.
 */
export async function waitForJob(client, jobId, values) {
  const timeoutSeconds = readTimeout(values.timeout) ?? client.limits.waitMs / 1000;
  // A monotonic clock: a change of the system time does not move the deadline.
  const deadline = performance.now() + timeoutSeconds * 1000;
  const timedOut = () =>
    new CliError("timeout", `job ${jobId} did not end within ${timeoutSeconds} s`, { details: { jobId } });
  let reported = "";

  try {
    for (;;) {
      let job;
      try {
        job = await client.request("GET", jobPath(jobId), { timeoutMs: deadline - performance.now() });
      } catch (error) {
        throw error.code === "timeout" && error.status === null ? timedOut() : error;
      }

      if (values.progress) {
        const percent = Math.round((job.progress ?? 0) * 100);
        const line = `${job.status} ${percent}% ${job.message ?? ""}`.replace(/\s+/g, " ").trim();
        if (line !== reported) process.stderr.write(`${line}\n`);
        reported = line;
      }

      if (job.status === "done") return job;
      if (job.status === "failed") {
        throw new CliError("job-failed", job.error || `job ${jobId} failed`, { details: { job } });
      }
      if (job.status === "cancelled") {
        throw new CliError("job-cancelled", `job ${jobId} was cancelled`, { details: { job } });
      }

      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - performance.now())), undefined, {
        signal: client.signal,
      });
      if (performance.now() >= deadline) throw timedOut();
    }
  } catch (error) {
    // A signal stops the wait, not the job. The error names the job to cancel.
    if (client.signal.aborted) throw interrupted(client.signal.reason, jobId);
    throw error;
  }
}

/** For a command that started a job: waits for it, or returns the answer with `--no-wait`. */
export async function finishJob(client, answer, values) {
  if (values["no-wait"]) return answer;
  if (typeof answer?.id !== "string") {
    throw new CliError("internal-error", "the answer holds no job id");
  }
  return waitForJob(client, answer.id, values);
}
