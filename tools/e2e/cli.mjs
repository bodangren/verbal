// The CLI journey: `tools/cli/verbal.mjs` against the built server, from a folder
// outside the repository, as an agent runs it. Run with `npm run e2e:cli`.
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeAsr } from "./fake-asr.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const CLI = path.join(repo, "tools", "cli", "verbal.mjs");
const HOST = "127.0.0.1";

// One word each second. "um" and "uh" are fillers, so cleanup has two proposals.
const WORDS = ["alpha", "bravo", "um", "charlie", "delta", "echo", "uh", "foxtrot", "golf", "hotel"];
const asrWords = WORDS.map((word, index) => ({ word, start: index, end: index + 0.8 }));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, what) {
  const [got, wanted] = [actual, expected].map((value) => JSON.stringify(value));
  assert(got === wanted, `${what}: expected ${wanted}, got ${got}`);
}

/** Runs one step and prints its one summary line. */
async function step(name, run) {
  try {
    const summary = await run();
    console.log(`cli e2e: ok   ${name}: ${summary}`);
  } catch (error) {
    console.log(`cli e2e: FAIL ${name}`);
    throw error;
  }
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, HOST, resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForServer(base, server) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    assert(server.exitCode === null, "the server ended before it was ready");
    try {
      const response = await fetch(`${base}/api/system`);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("server did not become ready");
}

/** Stops the server and waits until its process has ended. */
async function stop(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const ended = new Promise((resolve) => server.once("exit", resolve));
  const force = setTimeout(() => server.kill("SIGKILL"), 10_000);
  server.kill("SIGTERM");
  await ended;
  clearTimeout(force);
}

/** The environment of an agent: the port of the server, and no other setting of the CLI. */
function agentEnv(port) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(https?|no)_proxy$/i.test(name) && !name.startsWith("VERBAL_"),
    ),
  );
  return { ...env, VERBAL_PORT: String(port) };
}

if (process.env.E2E_SKIP_BUILD !== "1") {
  execFileSync("npm", ["run", "build"], { cwd: repo, stdio: "inherit" });
}

const temp = await mkdtemp(path.join(os.tmpdir(), "verbal-cli-e2e-"));
// The names hold Thai letters and spaces, as a user's files can.
const workDir = path.join(temp, "agent work");
const root = path.join(temp, "โปรเจกต์ ทดสอบ");
const clip = path.join(temp, "คลิป เสียง ทดสอบ.webm");
const home = path.join(temp, "home");
const serverLog = [];
let asr;
let server;

try {
  for (const folder of [workDir, root, home]) await mkdir(folder);

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f", "lavfi",
      "-i", "testsrc=size=320x180:rate=30",
      "-f", "lavfi",
      "-i", "sine=frequency=440",
      "-t", String(WORDS.length),
      "-c:v", "libvpx-vp9",
      "-b:v", "200k",
      "-c:a", "libopus",
      clip,
    ],
    { stdio: "ignore" },
  );

  asr = await startFakeAsr(() => ({ words: asrWords, language: "en" }));
  const port = await freePort();
  server = spawn(process.execPath, ["dist/standalone/server.js"], {
    cwd: path.join(repo, "apps", "web"),
    env: {
      ...process.env,
      HOST,
      PORT: String(port),
      HOME: home,
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      OPENAI_API_KEY: "e2e-fake-key",
      OPENAI_BASE_URL: asr.url,
      VERBAL_ASR: "cloud",
      MINIMAX_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
  server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));
  await waitForServer(`http://${HOST}:${port}`, server);

  const env = agentEnv(port);
  const run = (file, args) =>
    new Promise((resolve) => {
      execFile(
        file,
        args,
        { cwd: workDir, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) =>
          resolve({ status: error === null ? 0 : (error.code ?? error.signal), stdout, stderr }),
      );
    });

  /** One `verbal` run: its exit status and its one JSON line. */
  const verbal = async (...args) => {
    const result = await run(process.execPath, [CLI, ...args]);
    const lines = result.stdout.split("\n");
    assert(
      lines.length === 2 && lines[1] === "",
      `verbal ${args.join(" ")}: not one line: ${result.stdout}${result.stderr}`,
    );
    return { status: result.status, ...JSON.parse(lines[0]) };
  };

  /** The data of a `verbal` run that succeeds. */
  const data = async (...args) => {
    const result = await verbal(...args);
    assert(
      result.status === 0 && result.ok === true,
      `verbal ${args.join(" ")}: exit ${result.status}: ${JSON.stringify(result.error)}`,
    );
    return result.data;
  };

  const snapshotFlags = (snapshot) => [
    "--sequence-id", snapshot.sequenceId,
    "--revision", String(snapshot.revision),
    "--transcript-version", String(snapshot.transcriptVersion),
  ];
  const textOf = (words) => words.map((word) => word.text).join(" ");
  const wordIn = (words, text) => {
    const found = words.filter((word) => word.text === text);
    assert(found.length === 1, `expected one word "${text}", got ${found.length}`);
    return found[0];
  };
  const keyIn = (words, text) => wordIn(words, text).key;
  const keptWords = () => data("words", root, "--state", "kept");

  /**
   * Reads the words again after an edit: the exact kept text, and the snapshot
   * values that the answer of the edit printed.
   */
  const afterEdit = async (answer, expected) => {
    const view = await keptWords();
    assertEqual(textOf(view.words), expected, "kept text");
    for (const name of ["sequenceId", "revision", "transcriptVersion"]) {
      assertEqual(answer[name], view[name], `${name} of the edit answer`);
    }
    return view;
  };

  await step("status", async () => {
    const status = await data("status");
    assertEqual(status.transcription.mode, "cloud", "transcription mode");
    return `the server answers, transcription ${status.transcription.mode}`;
  });

  await step("project create", async () => {
    await data("project", "create", root, "--name", "CLI journey");
    await data("project", "language", root, "en");
    await data("project", "show", root);
    return "project created, language en";
  });

  await step("import", async () => {
    const { import: imported } = await data("import", root, clip);
    assertEqual(imported.mode, "copy", "import mode");
    assert(existsSync(imported.absolutePath), `no copy at ${imported.absolutePath}`);
    return "a clip with Thai letters and spaces in its name";
  });

  let transcribeJobId;
  await step("transcribe", async () => {
    const job = await data("transcribe", root);
    assertEqual(job.status, "done", "job status");
    assertEqual(job.result, { words: WORDS.length }, "job result");
    assert(asr.calls() === 1, `the fake ASR got ${asr.calls()} calls`);
    transcribeJobId = job.id;
    return `job done, ${job.result.words} words`;
  });

  let first;
  await step("words", async () => {
    first = await keptWords();
    assertEqual(textOf(first.words), WORDS.join(" "), "kept text");
    return `${first.words.length} kept words`;
  });

  await step("find", async () => {
    const { matches } = await data("find", root, "charlie delta");
    assertEqual(matches.length, 1, "matches");
    assertEqual(matches[0].fromKey, keyIn(first.words, "charlie"), "fromKey");
    assertEqual(matches[0].toKey, keyIn(first.words, "delta"), "toKey");
    assertEqual(matches[0].startSeconds, wordIn(first.words, "charlie").outputSeconds, "start");
    return `"charlie delta" at ${matches[0].startSeconds} s`;
  });

  let answer;
  let view;
  await step("cut with a reason", async () => {
    const bravo = keyIn(first.words, "bravo");
    answer = await data("cut", root, bravo, bravo, "--reason", "drop bravo", ...snapshotFlags(first));
    view = await afterEdit(answer, "alpha um charlie delta echo uh foxtrot golf hotel");
    return `revision ${view.revision}, "bravo" removed`;
  });

  await step("cut with the snapshot of the first answer", async () => {
    const golf = keyIn(
      answer.projection.filter((word) => word.state === "kept"),
      "golf",
    );
    answer = await data("cut", root, golf, golf, ...snapshotFlags(answer));
    view = await afterEdit(answer, "alpha um charlie delta echo uh foxtrot hotel");
    return `revision ${view.revision}, "golf" removed`;
  });

  await step("cut with the old snapshot", async () => {
    const alpha = keyIn(first.words, "alpha");
    const refused = await verbal("cut", root, alpha, alpha, ...snapshotFlags(first));
    assertEqual(refused.status, 1, "exit status");
    assertEqual(refused.ok, false, "ok");
    assertEqual([refused.error.code, refused.error.status], ["stale-revision", 409], "error");
    assertEqual(await keptWords(), view, "the view after the refusal");
    return "409 stale-revision, nothing changed";
  });

  await step("restore", async () => {
    const all = await data("words", root, "--state", "removed");
    assertEqual(textOf(all.words), "bravo golf", "removed text");
    const bravo = keyIn(all.words, "bravo");
    answer = await data("restore", root, bravo, bravo, ...snapshotFlags(all));
    view = await afterEdit(answer, "alpha bravo um charlie delta echo uh foxtrot hotel");
    return '"bravo" is back';
  });

  await step("move", async () => {
    const hotel = keyIn(view.words, "hotel");
    const before = keyIn(view.words, "alpha");
    answer = await data("move", root, hotel, hotel, "--before", before, ...snapshotFlags(view));
    view = await afterEdit(answer, "hotel alpha bravo um charlie delta echo uh foxtrot");
    return '"hotel" is first';
  });

  await step("gap", async () => {
    const outputOf = (words, text) => wordIn(words, text).outputSeconds;
    const before = view;
    const charlie = keyIn(view.words, "charlie");
    answer = await data("gap", root, charlie, "1.5", ...snapshotFlags(view));
    view = await afterEdit(answer, "hotel alpha bravo um charlie delta echo uh foxtrot");
    assertEqual(outputOf(view.words, "charlie"), outputOf(before.words, "charlie"), "charlie");
    const moved = outputOf(view.words, "delta") - outputOf(before.words, "delta");
    assert(Math.abs(moved - 1.5) < 0.001, `"delta" moved ${moved} s, not 1.5`);
    return '1.5 s of silence after "charlie"';
  });

  await step("paragraph", async () => {
    assertEqual(wordIn(view.words, "delta").paragraphStart, false, "paragraphStart before");
    const delta = keyIn(view.words, "delta");
    answer = await data("paragraph", root, delta, "--on", ...snapshotFlags(view));
    view = await afterEdit(answer, "hotel alpha bravo um charlie delta echo uh foxtrot");
    assertEqual(wordIn(view.words, "delta").paragraphStart, true, "paragraphStart after");
    return 'a paragraph starts at "delta"';
  });

  await step("cleanup list", async () => {
    const list = await data("cleanup", "list", root);
    assertEqual(
      list.proposals.map((proposal) => proposal.category),
      ["filler", "filler"],
      "proposals",
    );
    for (const name of ["sequenceId", "revision", "transcriptVersion"]) {
      assertEqual(list[name], view[name], name);
    }
    return `${list.proposals.length} filler proposals`;
  });

  const cleaned = "hotel alpha bravo charlie delta echo foxtrot";
  await step("cleanup apply", async () => {
    answer = await data(
      "cleanup", "apply", root, "--categories", "filler", "--reason", "remove fillers",
    );
    view = await afterEdit(answer, cleaned);
    return '"um" and "uh" removed';
  });

  await step("history", async () => {
    const { history, revision } = await data("history", root);
    assertEqual(revision, view.revision, "revision");
    assertEqual([history[0].state, history[0].reason], ["current", "remove fillers"], "newest edit");
    const reasons = history.map((entry) => entry.reason).filter((reason) => reason !== undefined);
    assertEqual(reasons, ["remove fillers", "drop bravo"], "reasons");
    return `${history.length} edits, reasons: ${reasons.join(", ")}`;
  });

  await step("undo", async () => {
    answer = await data("undo", root);
    view = await afterEdit(answer, "hotel alpha bravo um charlie delta echo uh foxtrot");
    return "the fillers are back";
  });

  await step("redo", async () => {
    answer = await data("redo", root);
    view = await afterEdit(answer, cleaned);
    return "the fillers are gone again";
  });

  await step("jobs", async () => {
    const { jobs } = await data("jobs");
    const job = jobs.find((entry) => entry.id === transcribeJobId);
    assertEqual([job?.kind, job?.status], ["transcribe", "done"], "the transcribe job");
    return `${jobs.length} jobs, the transcription is done`;
  });

  await step("pipe", async () => {
    const direct = await run(process.execPath, [CLI, "words", root]);
    // A shell pipe with a reader. The paths are arguments, not parts of the text.
    const piped = await run("bash", [
      "-o", "pipefail", "-c", '"$0" "$1" words "$2" | cat',
      process.execPath, CLI, root,
    ]);
    assertEqual(piped.status, 0, "exit status of the pipe");
    assertEqual(piped.stdout, direct.stdout, "the line through the pipe");
    assertEqual(JSON.parse(piped.stdout).ok, true, "ok");
    return `${Buffer.byteLength(piped.stdout)} bytes through a pipe`;
  });
} catch (error) {
  console.error("cli e2e: FAIL");
  console.error(error instanceof Error ? error.message : error);
  if (serverLog.length > 0) {
    console.error("--- server log ---");
    console.error(serverLog.join(""));
  }
  process.exitCode = 1;
} finally {
  if (server) await stop(server);
  await asr?.close();
  console.log("cli e2e: server stopped");
  await rm(temp, { recursive: true, force: true });
  assert(!existsSync(temp), `the temporary folder stays: ${temp}`);
  console.log("cli e2e: temporary folder removed");
}
if (process.exitCode === undefined) console.log("cli e2e: PASS");
