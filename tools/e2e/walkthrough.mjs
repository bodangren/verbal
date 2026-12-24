import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";
import {
  assertFrameCloserToCorrect,
  assertFrameDiffersFromReference,
  assertFrameMatchesReference,
  assertRerunKeepsReadyParts,
  assertSameSequence,
  cachedRerunCheck,
  checkPunchInLoudness,
  checkRetainedLevel,
  checkSilentPreview,
  checkVerify,
  compareFramesPsnr,
  expectedPlainFrames,
  extractFrameAt,
  firstJobResults,
  generatedCoverCheck,
  generatedExportSpan,
  parseVolumeDb,
  plainExportTime,
  previewCardCheck,
  previewCardSpec,
  previewProvenanceCheck,
  previewStillSpans,
  readSpeechRequests,
  renderTitleStill,
  retainedSourceWindow,
  runResumeJourney,
  runVerifySh,
  runVolumedetect,
  slug,
  sourceProbeWindow,
  transcriptWords,
  wordsEqual,
  writeBlackFrame,
} from "./voice-clone.mjs";
import { checkBodyLimits } from "./body-limit.mjs";
import { startFakeAsr } from "./fake-asr.mjs";

// The verbal-video skill's export check; VERBAL_VERIFY_SH overrides the path.
const VERIFY_SH =
  process.env.VERBAL_VERIFY_SH ?? "/home/daniebo/.agents/skills/verbal-video/scripts/verify.sh";
// The fake speech provider fails these request texts once each, so the resume
// journey can rehearse a partial failure without touching the product.
const RESUME_FAIL_TEXTS = "xylophone,ขอบคุณที่รับชม";
// verify.sh targets collected along the journey: { name, file, expectedFrames }.
const verifyTargets = [];
// Every storyboard export the UI sends, in order, so a journey can replay its
// own export request for an earlier revision through the identical chain.
const exportPosts = [];
// Each "a file is at the output path" refusal the server sent. The Replace
// journey causes two; any other one fails the walkthrough.
const replaceRefusals = [];

/**
 * Browser walkthrough for the storyboard page.
 *
 * Starts the standalone server, drives the real UI in Chromium, and fails on
 * any page error or console error. Run with `npm run e2e`.
 */

const PORT = Number(process.env.E2E_PORT ?? 3220);
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.E2E_CHROME ?? "/usr/bin/google-chrome";

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function waitForServer() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/system`);
      if (response.ok) {
        return;
      }
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("server did not become ready");
}

/** A page of another origin gets 403, and no header that lets it read the answer. */
async function checkRefusal() {
  const response = await fetch(`${BASE}/api/system`, { headers: { Origin: "http://evil.example" } });
  assert(response.status === 403, `a foreign Origin: ${response.status}`);
  const allowed = response.headers.get("access-control-allow-origin");
  assert(allowed === null, `the 403 allows ${allowed}`);
  console.log("refusal: a foreign Origin -> 403, no Access-Control-Allow-Origin");
}

async function api(method, path, body) {
  const response = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function waitForJob(id) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const job = await api("GET", `/api/jobs/${id}`);
    if (job.status === "done") {
      return job;
    }
    if (job.status === "failed" || job.status === "cancelled") {
      throw new Error(`job ${id} ${job.status}: ${job.error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`job ${id} did not finish`);
}

async function waitForRevision(root, changedFrom, what) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const view = await api("GET", `/api/sequence?root=${encodeURIComponent(root)}`);
    if (view.revision !== changedFrom) {
      return view;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what}: the sequence revision never advanced past ${changedFrom}`);
}

async function runSelectionPunchIn(
  page,
  openProject,
  name,
  root,
  targetText,
  correctionText,
  wrongCoverText,
) {
  const postsBeforeExport = exportPosts.length;
  await page.getByRole("button", { name: "Home" }).click();
  await openProject(name);
  await page.getByRole("button", { name: "Ingest", exact: true }).click();
  await page.getByLabel("Voice ID").fill(`walkthrough-${name.toLowerCase().replaceAll(" ", "-")}`);
  await page
    .getByRole("checkbox", { name: "Use only your own voice. This app does not clone voices." })
    .check();
  await page.getByRole("button", { name: "Save voice" }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();

  const editor = page.getByRole("region", { name: "Transcript editor", exact: true });
  const historyPanel = page.getByRole("region", { name: "Undo history", exact: true });
  await editor.getByRole("option", { name: targetText, exact: true }).click();
  await editor.getByRole("button", { name: "Punch in", exact: true }).click();
  const panel = page.getByRole("region", { name: "Punch in", exact: true });
  await panel.waitFor();
  await panel.getByRole("textbox", { name: "Correct text" }).fill(correctionText);
  const confirm = panel.getByRole("button", { name: /^Confirm/ });
  await confirm.click();
  await confirm.waitFor({ state: "hidden" });
  await confirm.waitFor({ state: "visible" });
  await confirm.click();
  try {
    await Promise.race([
      panel.getByRole("button", { name: "Hear it", exact: true }).waitFor({ timeout: 180000 }),
      panel.getByRole("alert").waitFor({ timeout: 180000 }),
    ]);
  } catch {
    throw new Error(
      `${name}: punch-in did not become ready; panel says ${await panel.innerText()}`,
    );
  }
  if (await panel.getByRole("alert").count()) {
    throw new Error(`${name}: punch-in failed; panel says ${await panel.innerText()}`);
  }
  await panel.getByRole("button", { name: "Hear it", exact: true }).click();
  await panel.locator('audio[aria-label="Heard clip"]').waitFor();
  const preWords = await transcriptWords(editor);
  const preView = await api("GET", `/api/sequence?root=${encodeURIComponent(root)}`);
  await panel.getByRole("button", { name: "Insert the fix", exact: true }).click();
  await panel.waitFor({ state: "detached" });

  const generated = await api("GET", `/api/sequence?root=${encodeURIComponent(root)}`);
  assert(
    generated.items.some(
      (item) => item.kind === "generated" && item.text?.includes(correctionText),
    ),
    `${name}: the inserted sequence should contain the generated transcript words`,
  );
  await page
    .getByRole("region", { name: "Transcript editor", exact: true })
    .locator('.transcript__word[data-word-id*=":w"]')
    .filter({ hasText: correctionText })
    .waitFor();
  const postWords = await transcriptWords(editor);

  // V5-1: exactly one generated item, and the D12 cover for a sceneless project.
  const board = await api("GET", `/api/storyboard?root=${encodeURIComponent(root)}`);
  const cover = generatedCoverCheck(name, generated, board, correctionText);
  console.log(`${name}: one generated item, D12 cover is ${cover}`);

  // V5-1: exact undo restores the transcript and the sequence; redo brings the fix back.
  await historyPanel.getByRole("button", { name: /^Undo/ }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.transcript__word[data-generated="true"]').length === 0,
  );
  const undoView = await waitForRevision(root, generated.revision, `${name}: undo`);
  const undoWords = await transcriptWords(editor);
  assert(wordsEqual(undoWords, preWords), `${name}: undo must restore the exact transcript words`);
  assertSameSequence(name, undoView, preView, "Undo");
  console.log(`${name}: undo restored the transcript and the sequence exactly`);

  await historyPanel.getByRole("button", { name: /^Redo/ }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.transcript__word[data-generated="true"]').length > 0,
  );
  const redoView = await waitForRevision(root, undoView.revision, `${name}: redo`);
  const redoWords = await transcriptWords(editor);
  assert(wordsEqual(redoWords, postWords), `${name}: redo must restore the inserted transcript words`);
  assertSameSequence(name, redoView, generated, "Redo");
  console.log(`${name}: redo brought the punch-in back exactly`);

  const playbackResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/media/playback",
    { timeout: 30000 },
  );
  await page.getByRole("button", { name: "Play edit", exact: true }).click();
  const playbackState = page.getByRole("region", { name: "Playback", exact: true });
  try {
    await Promise.race([
      playbackState.getByText("Playing the edit", { exact: false }).waitFor({ timeout: 30000 }),
      playbackState.getByRole("alert").waitFor({ timeout: 30000 }),
    ]);
  } catch {
    throw new Error(
      `${name}: Play edit did not finish; playback says ${await playbackState.innerText()}`,
    );
  }
  if (await playbackState.getByRole("alert").count()) {
    throw new Error(`${name}: Play edit failed; playback says ${await playbackState.innerText()}`);
  }
  const playbackVideo = page.locator("video").last();
  await playbackVideo.waitFor();
  const playbackSource = await playbackVideo.getAttribute("src");
  assert(
    playbackSource !== null && new URL(playbackSource, BASE).pathname === "/api/media/playback",
    `${name}: edited video source is ${playbackSource ?? "<empty>"}`,
  );
  const playbackFile = await playbackResponse;
  assert(playbackFile.ok(), `${name}: playback file returned ${playbackFile.status()}`);
  await page.getByRole("button", { name: "Back to source", exact: true }).click();

  const sequenceSeconds = generated.items.reduce((total, item) => {
    if (item.kind === "gap") return total + item.seconds;
    if (item.kind === "removed") return total;
    return total + item.outSeconds - item.inSeconds;
  }, 0);
  await page
    .getByRole("navigation", { name: "Workspace mode" })
    .getByRole("button", { name: "Export", exact: true })
    .click();
  const exportRegion = page.getByRole("region", { name: "Export", exact: true });
  const brandCards = page.getByLabel("Add Title And Outro Cards");
  if (await brandCards.isChecked()) {
    await brandCards.uncheck();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
  }
  const exportButton = page.getByRole("button", { name: "Export Video", exact: true });
  await page.waitForFunction(
    (button) => button instanceof HTMLButtonElement && !button.disabled,
    await exportButton.elementHandle(),
    { timeout: 180000 },
  );
  await exportButton.click();
  try {
    await Promise.race([
      exportRegion.locator(".export-done").waitFor({ timeout: 300000 }),
      exportRegion.getByRole("alert").waitFor({ timeout: 300000 }),
    ]);
  } catch {
    throw new Error(`${name}: export did not finish; panel says ${await exportRegion.innerText()}`);
  }
  if (await exportRegion.getByRole("alert").count()) {
    await exportRegion.getByText("Error detail", { exact: true }).click();
    const detail = await exportRegion.locator(".pane-alert__detail").innerText();
    throw new Error(
      `${name}: export failed; panel says ${await exportRegion.innerText()}; detail=${detail}`,
    );
  }
  const outputPath = (
    (await exportRegion.locator(".export-done__path").textContent()) ?? ""
  ).trim();
  assert(outputPath !== "" && existsSync(outputPath), `${name}: exported file is missing`);
  const probe = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,width,height,r_frame_rate",
        "-of",
        "json",
        outputPath,
      ],
      { encoding: "utf8" },
    ),
  );
  const kinds = (probe.streams ?? []).map((stream) => stream.codec_type);
  assert(
    kinds.filter((kind) => kind === "video").length === 1 &&
      kinds.filter((kind) => kind === "audio").length === 1,
    `${name}: export must have one video and one audio stream, got ${kinds.join("+")}`,
  );
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  assert(
    video?.width === 1280 && video?.height === 720,
    `${name}: the punch-in export must render at 1280x720, got ${video?.width}x${video?.height}`,
  );
  const [numerator, denominator] = String(video?.r_frame_rate ?? "30/1")
    .split("/")
    .map(Number);
  const frameSeconds = numerator > 0 && denominator > 0 ? denominator / numerator : 1 / 30;
  const exportedSeconds = Number(probe.format?.duration);
  assert(
    Math.abs(exportedSeconds - sequenceSeconds) <= frameSeconds,
    `${name}: export ${exportedSeconds}s differs from sequence ${sequenceSeconds}s by more than one frame (${frameSeconds}s)`,
  );
  const [frameNumerator, frameDenominator] = String(video?.r_frame_rate ?? "30/1").split("/").map(Number);
  const exportFps = frameNumerator > 0 && frameDenominator > 0 ? frameNumerator / frameDenominator : 30;
  const [genStart, genEnd] = generatedExportSpan(redoView.items);
  const [srcProbeStart, srcProbeEnd] = sourceProbeWindow(redoView.items, genStart, genEnd);
  const srcWindow = retainedSourceWindow(redoView.items, srcProbeStart, srcProbeEnd);
  // The plain pre-punch revision replays the journey's own storyboard export
  // request, so the retained comparison runs the identical chain instead of
  // judging absolute loudness.
  assert(
    typeof preView.sequenceId === "string" && Number.isInteger(preView.revision),
    `${name}: the pre-punch sequence view must name its sequence and revision`,
  );
  const ownPosts = exportPosts.slice(postsBeforeExport);
  assert(
    ownPosts.length >= 1,
    `${name}: the journey should have sent one storyboard export, got ${ownPosts.length}`,
  );
  const exportBody = JSON.parse(ownPosts[ownPosts.length - 1]);
  const plainPath = path.join(root, "exports", `plain-${slug(name)}.mp4`);
  const plainExport = await api("POST", "/api/storyboard/export", {
    ...exportBody,
    sequenceId: preView.sequenceId,
    revision: preView.revision,
    outputPath: plainPath,
  });
  const plainJobId = plainExport.id ?? plainExport.jobId;
  assert(
    typeof plainJobId === "string" && plainJobId !== "",
    `${name}: the plain export should start a job, got ${JSON.stringify(plainExport).slice(0, 200)}`,
  );
  await waitForJob(plainJobId);
  assert(existsSync(plainPath), `${name}: the plain export file is missing at ${plainPath}`);
  console.log(`punch-in ${name}: plain pre-punch export finished for the retained baseline`);
  const plainProbe = plainExportTime(preView.items, srcWindow.sourceStart, srcWindow.duration);
  verifyTargets.push({
    name: `punch-in ${name}`,
    kind: "punch",
    file: outputPath,
    expectedFrames: expectedPlainFrames(redoView.items, exportFps),
    stillSpans: [[genStart, genEnd]],
    genStart,
    genEnd,
    fps: exportFps,
    srcProbeStart,
    srcProbeEnd,
    srcWindow,
    plainFile: plainPath,
    plainProbe,
    correctText: correctionText,
    wrongText: wrongCoverText,
  });
  console.log(
    `punch-in ${name}: ${outputPath} (${kinds.join("+")}, ${exportedSeconds.toFixed(3)}s)`,
  );
}
/**
 * Exports again to the path that the last export wrote. "Keep existing" leaves
 * the file as it is, and "Replace" writes a new file.
 */
async function runReplaceConfirm(page) {
  const exportRegion = page.getByRole("region", { name: "Export", exact: true });
  const exportButton = page.getByRole("button", { name: "Export Video", exact: true });
  const dialog = page.getByRole("dialog", { name: "Replace existing file?", exact: true });
  const keep = dialog.getByRole("button", { name: "Keep existing", exact: true });
  const outputPath = (
    (await exportRegion.locator(".export-done__path").textContent()) ?? ""
  ).trim();
  const fileState = () => {
    const stat = statSync(outputPath, { bigint: true });
    return {
      inode: stat.ino,
      modified: stat.mtimeNs,
      sha256: createHash("sha256").update(readFileSync(outputPath)).digest("hex"),
    };
  };
  const openConfirm = async () => {
    await exportButton.click();
    await dialog.waitFor();
    await dialog
      .getByText(`${path.basename(outputPath)} already exists. Replace overwrites the file on disk.`)
      .waitFor();
    assert(
      await dialog.evaluate((element) => element.matches(":modal")),
      "the Replace confirm should be modal",
    );
    assert(
      await keep.evaluate((element) => element === document.activeElement),
      "the first focus of the Replace confirm should be on Keep existing",
    );
  };

  const before = fileState();
  const postsBefore = exportPosts.length;
  await openConfirm();
  await keep.click();
  await dialog.waitFor({ state: "detached" });
  await page.waitForFunction(
    (button) => button === document.activeElement,
    await exportButton.elementHandle(),
    { timeout: 5000 },
  );
  const kept = fileState();
  assert(
    kept.sha256 === before.sha256 && kept.inode === before.inode && kept.modified === before.modified,
    "Keep existing should leave the file as it is",
  );
  assert(
    exportPosts.length === postsBefore + 1,
    `Keep existing should send no request, got ${exportPosts.length - postsBefore} posts`,
  );
  console.log("replace: confirm named the file, Keep existing kept it, focus back on Export");

  await openConfirm();
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/storyboard/export" && response.status() === 202,
    { timeout: 30000 },
  );
  await dialog.getByRole("button", { name: "Replace", exact: true }).click();
  const job = await (await accepted).json();
  await dialog.waitFor({ state: "detached" });
  await waitForJob(job.id);
  await exportRegion.locator(".export-done").waitFor({ timeout: 300000 });
  // The job disabled Export; a browser drops the focus of a disabled button.
  await page.waitForFunction(
    (button) => button === document.activeElement,
    await exportButton.elementHandle(),
    { timeout: 5000 },
  );
  const replaced = fileState();
  assert(
    replaced.inode !== before.inode || replaced.modified !== before.modified,
    "Replace should write a new file at the output path",
  );
  console.log(
    `replace: ${path.basename(outputPath)} inode ${before.inode} -> ${replaced.inode}, ` +
      `sha256 ${replaced.sha256 === before.sha256 ? "equal" : "changed"}`,
  );
}

if (process.env.E2E_SKIP_BUILD !== "1") {
  execFileSync("npm", ["run", "build"], { stdio: "inherit" });
}

const englishAsrWords = [
  { word: "hello", start: 0, end: 0.6 },
  { word: "um", start: 0.6, end: 0.9 },
  { word: "world", start: 0.9, end: 2 },
];
const thaiAsrWords = [
  { word: "วันนี้อากาศดี", start: 0, end: 0.6 },
  { word: "พรุ่งนี้เราจะพบกัน", start: 0.6, end: 1.3 },
  { word: "ขอบคุณที่รับชม", start: 1.3, end: 2 },
];
let asrWords = englishAsrWords;
let asrLanguage = "en";

const asr = await startFakeAsr(() => ({ words: asrWords, language: asrLanguage }));

const home = await mkdtemp(path.join(os.tmpdir(), "verbal-home-"));
// Projects live under the server's home so the browser, which starts there,
// can reach them by clicking — the only way into the app.
const projectRoot = path.join(home, "walkthrough");
await mkdir(projectRoot, { recursive: true });
const serverLog = [];

// The voice preview runs on the fake speech provider. A leaked MiniMax key
// would hide a real provider call, so the walkthrough refuses to start with one.
assert(
  process.env.MINIMAX_API_KEY === undefined || process.env.MINIMAX_API_KEY === "",
  "the voice preview walkthrough must not see a MiniMax key",
);

const server = spawn(process.execPath, ["dist/standalone/server.js"], {
  cwd: path.resolve("apps/web"),
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(PORT),
    HOME: home,
    // The app honours XDG_DATA_HOME; pin it so a sandbox that fixes HOME does
    // not send the job registry to a read-only directory.
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    OPENAI_API_KEY: "e2e-fake-key",
    OPENAI_BASE_URL: asr.url,
    VERBAL_ASR: "cloud",
    SPEECH_PROVIDER: "fake",
    SPEECH_LIVE: "1",
    SPEECH_FAKE_FAIL_TEXT: RESUME_FAIL_TEXTS,
    MINIMAX_API_KEY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
console.log("speech: fake provider, no MiniMax key");

server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

const errors = [];
let browser;

try {
  await waitForServer();
  console.log("server: ready");
  await checkBodyLimits(BASE);
  await checkRefusal();

  await api("POST", "/api/projects", { root: projectRoot, name: "Walkthrough" });
  const emptyStoryboard = await api(
    "GET",
    `/api/storyboard?root=${encodeURIComponent(projectRoot)}`,
  );
  await api("PUT", "/api/storyboard", {
    root: projectRoot,
    expectedVersion: emptyStoryboard.version,
    document: {
      schemaVersion: 1,
      scenes: [
        {
          id: "s1",
          anchor: { startWordId: "w0", endWordId: "w1" },
          visual: "slide",
          layer: "speaker-inset",
          template: "title",
          props: { title: "Walkthrough" },
        },
        {
          id: "g1",
          anchor: { startWordId: "w0", endWordId: "w0" },
          visual: "generated-image",
          layer: "full-frame",
        },
        {
          id: "v1",
          anchor: { startWordId: "w1", endWordId: "w1" },
          visual: "generated-video",
          layer: "full-frame",
        },
      ],
    },
  });
  console.log("fixture: project + storyboard");

  // A real clip, so playback is exercised against real bytes and real ranges.
  // The transcript comes from transcribing this clip, so ffmpeg is required.
  const clips = await mkdtemp(path.join(os.tmpdir(), "verbal-clip-"));
  const clipPath = path.join(clips, "take.webm");

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f", "lavfi",
      "-i", "testsrc=size=320x180:rate=30",
      "-f", "lavfi",
      "-i", "sine=frequency=440",
      "-t", "2",
      "-c:v", "libvpx-vp9",
      "-b:v", "200k",
      "-c:a", "libopus",
      clipPath,
    ],
    { stdio: "ignore" },
  );
  await api("POST", "/api/media/import", {
    projectRoot,
    sourcePath: clipPath,
    mode: "copy",
  });
  await api("PATCH", "/api/projects", { root: projectRoot, language: "en" });
  const mediaImported = true;
  console.log("fixture: imported a 2s clip");

  // The fake ASR returns the three fixture words, so the transcript gets the
  // word ids w0 to w2 that the storyboard anchors use.
  const fixtureJob = await api("POST", "/api/transcribe", { projectRoot });
  await waitForJob(fixtureJob.id);
  console.log("fixture: transcribed the clip through the fake ASR");

  const englishRecordingRoot = path.join(home, "recording-en");
  await mkdir(englishRecordingRoot, { recursive: true });
  await api("POST", "/api/projects", { root: englishRecordingRoot, name: "English Recording" });
  await api("PATCH", "/api/projects", { root: englishRecordingRoot, language: "en" });
  await api("POST", "/api/media/import", {
    projectRoot: englishRecordingRoot,
    sourcePath: clipPath,
    mode: "copy",
  });
  const englishRecordingJob = await api("POST", "/api/transcribe", {
    projectRoot: englishRecordingRoot,
  });
  await waitForJob(englishRecordingJob.id);
  const englishStoryboard = await api(
    "GET",
    `/api/storyboard?root=${encodeURIComponent(englishRecordingRoot)}`,
  );
  await api("PUT", "/api/storyboard", {
    root: englishRecordingRoot,
    expectedVersion: englishStoryboard.version,
    document: {
      schemaVersion: 1,
      scenes: [
        {
          id: "english-recording",
          anchor: {
            kind: "words",
            sourceId: "",
            transcriptVersion: 0,
            startWordId: "w1",
            endWordId: "w2",
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    },
  });

  const thaiRecordingRoot = path.join(home, "recording-th");
  await mkdir(thaiRecordingRoot, { recursive: true });
  await api("POST", "/api/projects", { root: thaiRecordingRoot, name: "Thai Recording" });
  await api("PATCH", "/api/projects", { root: thaiRecordingRoot, language: "th" });
  await api("POST", "/api/media/import", {
    projectRoot: thaiRecordingRoot,
    sourcePath: clipPath,
    mode: "copy",
  });
  asrWords = thaiAsrWords;
  asrLanguage = "th";
  const thaiRecordingJob = await api("POST", "/api/transcribe", { projectRoot: thaiRecordingRoot });
  await waitForJob(thaiRecordingJob.id);
  const thaiRecordingStoryboard = await api(
    "GET",
    `/api/storyboard?root=${encodeURIComponent(thaiRecordingRoot)}`,
  );
  await api("PUT", "/api/storyboard", {
    root: thaiRecordingRoot,
    expectedVersion: thaiRecordingStoryboard.version,
    document: {
      schemaVersion: 1,
      scenes: [
        {
          id: "thai-recording",
          anchor: {
            kind: "words",
            sourceId: "",
            transcriptVersion: 0,
            startWordId: "w1",
            endWordId: "w2",
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    },
  });
  asrWords = englishAsrWords;
  asrLanguage = "en";
  console.log("recording: fake ASR transcribed Thai and English recordings");

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      "--no-sandbox",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
    ],
  });
  const page = await browser.newPage();

  const openProject = async (name) => {
    const row = page.locator(".entry--project", { hasText: name });
    await row.getByRole("button", { name: "Open", exact: true }).click();
    await page.getByText(`Opened ${name}`).waitFor();
  };

  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !message.text().includes("favicon") &&
      !message.text().startsWith("Failed to load resource")
    ) {
      errors.push(`console: ${message.text()}`);
    }
  });
  // A project without a transcript answers 404 for the cleanup probe; the page
  // reads that as "nothing transcribed yet", so it is not a browser error.
  const EXPECTED_MISSING = ["/api/cleanup"];
  // The voice project's beat anchors cannot resolve against a recording, so
  // its mount restore refuses 422 while the project opens. That refusal is the
  // expected empty state, not a regression; the flag scopes it to that window.
  let allowPreviewRefusal = false;

  page.on("response", async (response) => {
    if (response.status() < 400 || response.url().includes("favicon")) {
      return;
    }

    const { pathname } = new URL(response.url());
    if (response.status() === 404 && EXPECTED_MISSING.includes(pathname)) {
      return;
    }

    let body = "";
    try {
      body = (await response.text()).slice(0, 500);
    } catch {
      body = "<unreadable body>";
    }
    // The Replace journey asks for this refusal; its count is checked at the end.
    if (response.status() === 409 && body.includes('"code":"destination-exists"')) {
      replaceRefusals.push(response.url());
      return;
    }
    // A missing preview pointer is the choice UI's empty state, not an error.
    if (response.status() === 404 && body.includes('"code":"no-preview"')) {
      return;
    }
    if (
      allowPreviewRefusal &&
      response.status() === 422 &&
      response.url().endsWith("/api/storyboard/preview") &&
      body.includes('"code":"unresolved-anchor"')
    ) {
      return;
    }
    errors.push(`http ${response.status()}: ${response.url()} ${body}`);
  });
  // The walkthrough asserts the exact PREVIEW card from the app's own plan:
  // capture every successful storyboard preview response, keyed by project.
  const previewPlans = new Map();
  page.on("response", async (response) => {
    try {
      if (response.request().method() !== "POST") return;
      if (!new URL(response.url()).pathname.endsWith("/api/storyboard/preview")) return;
      if (!response.ok()) return;
      const sent = JSON.parse(response.request().postData() ?? "{}");
      const received = JSON.parse(await response.text());
      if (typeof sent.root === "string" && Array.isArray(received?.output?.steps)) {
        previewPlans.set(sent.root, received.output);
      }
    } catch {
      // Non-JSON bodies are covered by the error listener above.
    }
  });

  page.on("requestfailed", (request) => {
    if (!request.url().includes("favicon")) {
      const body = request.postData() ?? "";
      errors.push(`request failed: ${request.url()} ${request.failure()?.errorText ?? ""} ${body.slice(0, 200)}`);
    }
  });

  // A reload aborts each open request, and the listener above reports it. The
  // API reads that follow an edit can still be open, so wait for a quiet 500 ms.
  const openApiRequests = new Set();
  page.on("request", (request) => {
    if (request.resourceType() === "fetch" && new URL(request.url()).pathname.startsWith("/api/")) {
      openApiRequests.add(request);
    }
  });
  page.on("requestfinished", (request) => openApiRequests.delete(request));
  page.on("requestfailed", (request) => openApiRequests.delete(request));
  const waitForQuietApi = async () => {
    let quiet = 0;
    for (let attempt = 0; attempt < 100 && quiet < 5; attempt += 1) {
      await page.waitForTimeout(100);
      quiet = openApiRequests.size === 0 ? quiet + 1 : 0;
    }
    const open = [...openApiRequests].map((request) => request.url()).join(" ");
    assert(quiet === 5, `API requests stayed open: ${open}`);
  };

  await page.goto(BASE, { waitUntil: "networkidle" });
  console.log("page: loaded");

  const thaiTakesResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/takes" && url.searchParams.get("root") === thaiRecordingRoot;
  });
  await openProject("Thai Recording");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const thaiTranscript = page.getByRole("region", { name: "Transcript editor", exact: true });
  await thaiTranscript.getByRole("option", { name: thaiAsrWords[0].word }).waitFor();
  assert(
    (await thaiTranscript.locator(".transcript__word").allTextContents()).some((word) =>
      word.includes(thaiAsrWords[0].word),
    ),
    "the Thai recording should show the fake-ASR transcript",
  );
  await thaiTakesResponse;
  await page.getByRole("button", { name: "Home" }).click();
  console.log("recording th: fake-ASR transcript shown in Edit");

  await openProject("Walkthrough");
  console.log("project: opened from the browser");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  console.log("shell: switched to Edit");

  const editorPanel = page.getByRole("region", { name: "Transcript editor", exact: true });
  const historyPanel = page.getByRole("region", { name: "Undo history", exact: true });
  const waitForSaved = () =>
    page.waitForFunction(
      () => document.querySelector(".bar__save")?.textContent === "Saved",
      undefined,
      { timeout: 5000 },
    );
  // An edit shows in the editor only after the server acknowledges it, so a
  // state check polls until it holds.
  const until = async (check, message) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await check()) {
        return;
      }
      await page.waitForTimeout(100);
    }
    throw new Error(message);
  };
  const wordDisabled = (word) =>
    editorPanel.getByRole("option", { name: word }).isDisabled();
  await editorPanel.waitFor();
  await editorPanel.getByRole("option", { name: "hello" }).waitFor();
  console.log("transcript: rendered");

  // Search: find a word, see it highlighted, and step to the match.
  const search = editorPanel.getByLabel("Find");
  await search.fill("world");
  await editorPanel.getByText("1 of 1").waitFor();
  assert(
    (await editorPanel.getByRole("option", { name: "world" }).getAttribute("data-match")) ===
      "true",
    "a search match should be marked in the editor",
  );
  await editorPanel.getByRole("button", { name: "Next match" }).click();
  assert(
    (await editorPanel
      .getByRole("option", { name: "world" })
      .getAttribute("data-selected")) === "true",
    "stepping to a match should select it",
  );
  await search.fill("");
  console.log("search: found and stepped to a match");

  // Structural edits: split a segment at a word, insert silence, undo both.
  const editorSegments = page.locator('[aria-label="Transcript"] .transcript__segment');
  const segmentsBefore = await editorSegments.count();
  // "world" is mid-segment; splitting at a segment head is a no-op by design.
  await editorPanel.getByRole("option", { name: "world" }).click();

  await editorPanel.getByRole("button", { name: "Split" }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[aria-label="Transcript"] .transcript__segment').length ===
      expected,
    segmentsBefore + 1,
  );

  await editorPanel.getByRole("button", { name: "Insert Silence" }).click();
  await waitForSaved();

  await historyPanel.getByRole("button", { name: /^Undo/ }).click();
  await historyPanel.getByRole("button", { name: /^Undo/ }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('[aria-label="Transcript"] .transcript__segment').length ===
      expected,
    segmentsBefore,
  );
  console.log("structure: split a segment, inserted silence, and undid both");

  // Reorder: move a word earlier, check the order, then undo it.
  const words = () => editorPanel.locator(".transcript__word").allTextContents();
  await editorPanel.getByRole("option", { name: "world" }).click();
  await editorPanel.getByRole("button", { name: "Move Back" }).click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('[aria-label="Transcript"] .transcript__word')]
        .map((word) => word.textContent)
        .join(" ") === "hello world um",
  );
  await historyPanel.getByRole("button", { name: /^Undo/ }).click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('[aria-label="Transcript"] .transcript__word')]
        .map((word) => word.textContent)
        .join(" ") === "hello um world",
  );
  assert((await words()).join(" ") === "hello um world", "undo should restore the order");
  console.log("reorder: moved a word and undid it");

  // Selection card and edit summary: three words, then two separate cuts.
  const TIMECODE = /(\d+):(\d{2}):(\d{2})\.(\d{2})/g;
  const toCentiseconds = (timecode) => {
    const [hours, minutes, seconds, centiseconds] = timecode.split(/[:.]/).map(Number);
    return ((hours * 60 + minutes) * 60 + seconds) * 100 + centiseconds;
  };
  const selectionCard = page.getByRole("region", { name: "Selection", exact: true });
  const summaryCard = page.getByRole("region", { name: "Edit summary", exact: true });
  const summaryText = async () => (await summaryCard.textContent()) ?? "";
  const summaryTimes = async () => {
    const text = await summaryText();
    const removed = text.match(/Removed · Source time\s*(\d+:\d{2}:\d{2}\.\d{2})/);
    const kept = text.match(/Kept · Edit time\s*(\d+:\d{2}:\d{2}\.\d{2})/);
    assert(
      removed !== null && kept !== null,
      `the edit summary should show labeled Removed · Source time and Kept · Edit time timecodes, got ${JSON.stringify(text)}`,
    );
    return { removed: toCentiseconds(removed[1]), kept: toCentiseconds(kept[1]) };
  };

  await editorPanel.getByRole("option", { name: "hello", exact: true }).click();
  await editorPanel
    .getByRole("option", { name: "world", exact: true })
    .click({ modifiers: ["Shift"] });
  await selectionCard.waitFor({ timeout: 10000 });
  await until(
    async () => ((await selectionCard.textContent()) ?? "").includes("3 words"),
    "the selection card should count 3 words",
  );
  const selectionText = (await selectionCard.textContent()) ?? "";
  const selectionTimes = [...selectionText.matchAll(TIMECODE)].map((match) => match[0]);
  assert(
    selectionTimes[0] === "00:00:00.00",
    `the selection should start at 00:00:00.00, got ${JSON.stringify(selectionText)}`,
  );
  assert(
    selectionTimes.filter((time) => time === "00:00:02.00").length >= 2,
    `the selection should end at 00:00:02.00 and last 00:00:02.00, got ${JSON.stringify(selectionText)}`,
  );

  await summaryCard.waitFor({ timeout: 10000 });
  await until(
    async () => (await summaryText()).includes("0 Cuts"),
    "the edit summary should show 0 Cuts before any cut",
  );
  const summaryBefore = await summaryTimes();
  assert(
    summaryBefore.removed === 0,
    `nothing is removed yet, but the summary shows ${summaryBefore.removed} cs removed`,
  );

  // "um" stays between the two cuts, so they are two runs.
  await editorPanel.getByRole("option", { name: "hello", exact: true }).click();
  await editorPanel.press("Delete");
  await until(() => wordDisabled("hello"), "the first cut should disable hello");
  await waitForSaved();
  await editorPanel.getByRole("option", { name: "world", exact: true }).click();
  await editorPanel.press("Delete");
  await until(() => wordDisabled("world"), "the second cut should disable world");
  await waitForSaved();
  await until(
    async () => (await summaryText()).includes("2 Cuts"),
    "two separate cuts should show 2 Cuts in the edit summary",
  );
  const summaryCut = await summaryTimes();
  assert(
    summaryCut.removed > 0,
    `two cuts should remove time, but the summary shows ${summaryCut.removed} cs removed`,
  );
  assert(
    Math.abs(summaryBefore.kept - summaryCut.kept - summaryCut.removed) <= 1,
    `Kept should fall by the Removed time: ${summaryBefore.kept} cs to ${summaryCut.kept} cs with ${summaryCut.removed} cs removed`,
  );

  await historyPanel.getByRole("button", { name: /^Undo/ }).click();
  await until(
    async () => !(await wordDisabled("world")),
    "the first undo should restore world",
  );
  await historyPanel.getByRole("button", { name: /^Undo/ }).click();
  await until(
    async () => !(await wordDisabled("hello")),
    "the second undo should restore hello",
  );
  await waitForSaved();
  await until(
    async () => (await summaryText()).includes("0 Cuts"),
    "undoing both cuts should show 0 Cuts in the edit summary",
  );
  const summaryUndone = await summaryTimes();
  assert(
    summaryUndone.removed === 0 && summaryUndone.kept === summaryBefore.kept,
    `undo should restore Kept to ${summaryBefore.kept} cs with 0 removed, got ${summaryUndone.kept} cs and ${summaryUndone.removed} cs removed`,
  );
  console.log("selection: three words, two cuts, undone");

  // Undo history: three cuts, then a click on the third entry (newest first) shows the document
  // right after the first of them, in one request. Ordinary Undo still moves one step.
  const historyRegion = page.getByRole("region", { name: "Undo history", exact: true });
  for (const word of ["hello", "world", "um"]) {
    await editorPanel.getByRole("option", { name: word, exact: true }).click();
    await editorPanel.press("Delete");
    await until(() => wordDisabled(word), `the ${word} cut should disable ${word}`);
    await waitForSaved();
  }
  const historyItems = historyRegion.getByRole("listitem");
  assert(
    (await historyItems.count()) >= 3,
    `the history should list the three cuts, got ${await historyItems.count()} entries`,
  );
  const thirdEntry = historyItems.nth(2);
  const thirdText = await thirdEntry.innerText();
  assert(
    /hello/.test(thirdText),
    `the third entry should name the hello cut, got ${JSON.stringify(thirdText)}`,
  );
  assert(
    (await historyItems.nth(0).getAttribute("data-state")) === "current",
    "the newest history entry should be the current one",
  );
  const jumpBodies = [];
  const onJumpRequest = (request) => {
    if (request.method() === "POST" && request.url().includes("/api/sequence/ops")) {
      jumpBodies.push(request.postData() ?? "");
    }
  };
  page.on("request", onJumpRequest);
  await thirdEntry.getByRole("button").click();
  await until(
    async () =>
      (await wordDisabled("hello")) &&
      !(await wordDisabled("world")) &&
      !(await wordDisabled("um")),
    "the third entry should show the document right after the hello cut",
  );
  await waitForSaved();
  page.off("request", onJumpRequest);
  assert(
    jumpBodies.length === 1 && JSON.parse(jumpBodies[0]).op.kind === "jump",
    `the jump should be one jump request, got ${JSON.stringify(jumpBodies)}`,
  );
  assert(
    (await historyItems.nth(2).getAttribute("data-state")) === "current" &&
      (await historyItems.nth(2).getByRole("button").isDisabled()),
    "the clicked entry should become the disabled current entry",
  );
  assert(
    (await historyItems.nth(0).getAttribute("data-state")) === "redo",
    "the later entries should show as undone",
  );
  await historyRegion.getByRole("button", { name: /^Undo/ }).click();
  await until(
    async () => !(await wordDisabled("hello")),
    "Undo after a jump should still move one step and restore hello",
  );
  await waitForSaved();
  console.log("history: jumped to the third entry in one request");

  if (mediaImported) {
    const playback = page.getByRole("region", { name: "Playback", exact: true });
    await playback.waitFor();

    await page.waitForFunction(
      () => {
        const media = document.querySelector("video[aria-label='Media preview']");
        return media !== null && media.readyState >= 1 && media.duration > 0;
      },
      null,
      { timeout: 15000 },
    );

    const video = page.getByLabel("Media preview");
    const duration = await video.evaluate((media) => media.duration);
    assert(duration > 1.5, `expected a ~2s clip, got ${duration}s`);

    // The transport must sit inside the player card, not be clipped by it.
    const transportInsideCard = await page.evaluate(() => {
      const card = document.querySelector(".card--flush")?.getBoundingClientRect();
      const button = document.querySelector(".playback__button")?.getBoundingClientRect();
      return card !== undefined && button !== undefined && button.bottom <= card.bottom + 1;
    });
    assert(transportInsideCard, "the play control must not be clipped by the player card");

    await playback.getByRole("button", { name: "Play", exact: true }).click();
    await page.locator('[data-active="true"]').first().waitFor({ timeout: 5000 });
    console.log("playback: the active word follows playback");

    // One transcript: clicking a word in the editor is what seeks the player.
    await editorPanel.getByRole("option", { name: "world", exact: true }).click();
    const seeked = await video.evaluate((media) => media.currentTime);
    assert(seeked >= 0.6 && seeked <= 1.5, `clicking a word should seek to ~0.9s, got ${seeked}s`);
    await playback.getByRole("button", { name: "Pause", exact: true }).click();
    console.log("playback: click-to-seek");

    // The player starts collapsed on a short or narrow viewport; a user expands
    // it to reach the waveform, so the walkthrough does the same.
    const expand = playback.getByRole("button", { name: "Expand Player", exact: true });
    if ((await expand.count()) > 0) {
      await expand.click();
    }

    // The waveform is rendered from the real clip and seeks where it is clicked.
    const waveform = playback.locator(".playback__waveform");
    await waveform.waitFor({ timeout: 20000 });
    const box = await waveform.boundingBox();
    assert(box !== null && box.width > 0, "the waveform should have a size");
    await waveform.click({ position: { x: Math.floor(box.width * 0.75), y: 5 } });
    const sought = await video.evaluate((media) => media.currentTime);
    assert(
      sought > duration * 0.5 && sought <= duration,
      `a waveform click at 75% should seek past halfway, got ${sought}s of ${duration}s`,
    );
    console.log("playback: waveform seek");

    // The visible range scrubs with the keyboard, not just the mouse.
    const seek = playback.getByLabel("Seek");
    await seek.focus();
    await page.keyboard.press("End");
    const scrubbed = await video.evaluate((media) => media.currentTime);
    assert(
      scrubbed > duration * 0.9,
      `End on the scrubber should seek near the end, got ${scrubbed}s of ${duration}s`,
    );
    await page.keyboard.press("Home");
    const rewound = await video.evaluate((media) => media.currentTime);
    assert(rewound < 0.2, `Home on the scrubber should seek to the start, got ${rewound}s`);
    console.log("playback: keyboard scrub");
  }

  // The fixture's "um" is the only proposal the detector should find. Review
  // it as a card and a row: the row selects the word, scrolls to it and seeks.
  const cleanup = page.getByRole("region", { name: "Cleanup", exact: true });
  await cleanup.waitFor();
  await cleanup.getByRole("heading", { name: "Filler Words · 1 Found" }).waitFor();
  assert(
    (await cleanup.getByText(/proposals accepted/).count()) === 0 &&
      (await cleanup.getByRole("button", { name: "Remove Accepted" }).count()) === 0,
    "the old accepted-proposals count and button should be gone",
  );
  await cleanup.getByRole("button", { name: "Review Filler Words", exact: true }).click();

  const fillerName = "Remove “um” at 0:00";
  const fillerCheckbox = cleanup.getByRole("checkbox", { name: fillerName, exact: true });
  await fillerCheckbox.waitFor();
  assert(!(await fillerCheckbox.isChecked()), "the filler row should start unchecked");
  const fillerRow = fillerCheckbox.locator("xpath=ancestor::li");
  assert(
    /High/.test((await fillerRow.textContent()) ?? "") &&
      !/%/.test((await fillerRow.textContent()) ?? ""),
    "the filler row should show its confidence as a word",
  );
  const aggressiveness = cleanup.getByRole("slider", { name: /aggressiveness/i });
  assert(
    (await aggressiveness.getAttribute("aria-valuetext")) === "50%",
    "the aggressiveness slider should read 50%",
  );

  if (mediaImported) {
    // Click the filler while the edit plays: the player returns to the source.
    const playbackRegion = page.getByRole("region", { name: "Playback", exact: true });
    await playbackRegion.getByRole("button", { name: "Play edit", exact: true }).click();
    await playbackRegion.getByText("Playing the edit", { exact: false }).waitFor({ timeout: 30000 });
  }
  await fillerRow.getByText("um", { exact: true }).click();
  await until(
    async () =>
      (await editorPanel.getByRole("option", { name: "um" }).getAttribute("data-selected")) ===
      "true",
    "clicking the filler row should select its word in the transcript",
  );
  const fillerBox = await editorPanel.getByRole("option", { name: "um" }).boundingBox();
  const viewportHeight = page.viewportSize()?.height ?? 0;
  assert(
    fillerBox !== null && fillerBox.y >= 0 && fillerBox.y + fillerBox.height <= viewportHeight,
    "the selected filler should be scrolled into view",
  );
  if (mediaImported) {
    await until(
      async () => {
        const state = await page.evaluate(() => {
          const media = document.querySelector("video[aria-label='Media preview']");
          return media === null
            ? null
            : { time: media.currentTime, source: media.getAttribute("src") };
        });
        return (
          state !== null &&
          Math.abs(state.time - 0.6) < 0.1 &&
          state.source !== null &&
          new URL(state.source, BASE).pathname !== "/api/media/playback"
        );
      },
      "clicking the filler row should seek the source player to 0.6 s",
    );
  }
  console.log("cleanup: a row selected the filler and seeked the player");

  // Remove everything the category offers, then undo that one step.
  await cleanup.getByRole("checkbox", { name: /^select all filler words$/i }).check();
  await cleanup.getByRole("button", { name: "Remove 1", exact: true }).click();
  await page.getByText("Removed 1 word", { exact: true }).waitFor();
  assert(
    !(await page.locator("body").innerText()).includes("Save the transcript to keep it"),
    "no text should say to save the transcript",
  );
  await until(
    () => wordDisabled("um"),
    "the removed filler should be struck in the document",
  );
  await waitForSaved();

  await historyRegion.getByRole("button", { name: /^Undo/ }).click();
  await until(
    async () => !(await wordDisabled("um")),
    "one undo should bring every filler back",
  );
  await waitForSaved();
  console.log("cleanup: reviewed a filler, removed all, undone once");

  // Remove the filler again for the freeze and reload steps below.
  await cleanup.getByRole("heading", { name: "Filler Words · 1 Found" }).waitFor();
  if (!(await fillerCheckbox.isVisible())) {
    await cleanup.getByRole("button", { name: "Review Filler Words", exact: true }).click();
  }
  assert(
    !(await fillerCheckbox.isChecked()),
    "the refreshed review should list the filler unchecked",
  );
  await cleanup.getByRole("checkbox", { name: /^select all filler words$/i }).check();
  await cleanup.getByRole("button", { name: "Remove 1", exact: true }).click();
  await until(
    () => wordDisabled("um"),
    "the filler should be removed again before the freeze",
  );
  await waitForSaved();
  console.log("cleanup: removed the filler again");

  const advanced = page.locator("details.advanced");
  await advanced.locator("summary").click();
  await advanced.getByRole("button", { name: "Freeze Master" }).click();
  await advanced.getByText(/Frozen master: \d+\.\d{2}s · \d+ anchors/).waitFor();
  console.log("cleanup: froze the master");

  // Select a range, delete it with the keyboard, undo, redo, and save.
  // The playback panel renders its own transcript, so editor steps are scoped.
  const transcriptRegion = page.getByRole("region", { name: "Transcript editor", exact: true });

  await editorPanel.getByRole("option", { name: "hello" }).click();
  await editorPanel.getByRole("option", { name: "world" }).click({ modifiers: ["Shift"] });
  assert(
    (await editorPanel
      .getByRole("option", { name: "world" })
      .getAttribute("data-selected")) === "true",
    "shift-click should mark the range as selected",
  );

  await transcriptRegion.press("Delete");
  await until(
    () => wordDisabled("world"),
    "the deleted word should stay in the document, disabled",
  );
  await historyRegion.getByRole("button", { name: /^Undo cut .*world/ }).waitFor();
  console.log("transcript: deleted the selection with the keyboard");

  await historyRegion.getByRole("button", { name: /^Undo/ }).click();
  await until(
    async () => !(await wordDisabled("world")),
    "undo should restore the deleted word",
  );

  await historyRegion.getByRole("button", { name: /^Redo/ }).click();
  await until(() => wordDisabled("world"), "redo should re-apply the deletion");

  // No Save click: the settled edit must reach Saved on its own.
  await waitForSaved();
  console.log("transcript: undo, redo, and saved the result");

  // The unload guard fires while an operation is queued or in flight. The next
  // operation request is held, so the Undo below stays in flight during the check.
  let releaseOperation;
  const heldOperation = new Promise((resolve) => {
    releaseOperation = resolve;
  });
  await page.route("**/api/sequence/ops", async (route) => {
    await heldOperation;
    await route.continue();
  });
  await historyRegion.getByRole("button", { name: /^Undo/ }).click();
  await page.waitForFunction(
    () => document.querySelector(".bar__save")?.textContent === "Saving…",
    undefined,
    { timeout: 3000 },
  );
  await until(async () => {
    return page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
  }, "unsaved edits should warn before unload");
  releaseOperation();
  await waitForSaved();
  await page.unroute("**/api/sequence/ops");

  await historyRegion.getByRole("button", { name: /^Redo/ }).click();
  await waitForSaved();
  console.log("errors: an unsaved edit warns before unload");

  // Session memory reopens the project in Edit without a click.
  await waitForQuietApi();
  await page.reload({ waitUntil: "networkidle" });
  await page
    .locator(".bar__document-name")
    .filter({ hasText: "Walkthrough" })
    .waitFor();
  assert(
    (await page
      .getByRole("button", { name: "Edit", exact: true })
      .getAttribute("aria-current")) === "page",
    "the reload should reopen Edit from the session",
  );
  await page.getByRole("region", { name: "Transcript editor" }).waitFor();
  assert(
    (await editorPanel
      .getByRole("option", { name: "world" })
      .getAttribute("data-removed")) === "true",
    "the removal should survive a reload",
  );
  assert(
    (await editorPanel.getByRole("option", { name: "um" }).getAttribute("data-removed")) ===
      "true",
    "the removed filler should stay removed after a reload",
  );
  const reloadedCleanup = await api(
    "GET",
    `/api/cleanup?root=${encodeURIComponent(projectRoot)}`,
  );
  const reloadedView = await api("GET", `/api/sequence?root=${encodeURIComponent(projectRoot)}`);
  assert(
    reloadedCleanup.proposals.length === 0 &&
      reloadedCleanup.revision === reloadedView.revision &&
      reloadedCleanup.transcriptVersion === reloadedView.transcriptVersion &&
      reloadedCleanup.sequenceId === reloadedView.sequenceId,
    "after a reload the cleanup read should match the view and offer no filler",
  );
  assert(
    (await page
      .getByRole("region", { name: "Cleanup", exact: true })
      .getByRole("heading", { name: /Filler Words/ })
      .count()) === 0,
    "after a reload the review should show no Filler Words card",
  );
  console.log("transcript: saved edit survives a reload");

  page.getByRole("navigation", { name: "Workspace mode" }).getByRole("button", { name: "Export", exact: true }).click();
  await page.getByText("Advanced: Storyboard Document").click();
  const storyboardText = page.getByLabel("Storyboard JSON");
  assert((await storyboardText.inputValue()).includes("Walkthrough"), "storyboard should load");

  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByRole("region", { name: "Storyboard preview" }).waitFor();
  await page.getByText("Placeholder").first().waitFor();
  console.log("preview: fast tier planned a placeholder");

  await page.getByText("Review Feedback").click();
  await page.getByLabel("Patch JSON").fill(
    JSON.stringify({
      patches: [{ type: "update-props", sceneId: "s1", props: { title: "Changed" } }],
    }),
  );
  await page.getByRole("button", { name: "Parse Patches" }).click();
  await page.getByRole("region", { name: "Patch review" }).waitFor();
  await page.getByRole("button", { name: "Apply Selected" }).click();
  await page.getByText("Patches applied").waitFor();
  assert(
    (await storyboardText.inputValue()).includes("Changed"),
    "applied patch should update the storyboard",
  );
  console.log("feedback: parsed, reviewed, and applied");

  await page.getByText("Generate Assets").click();
  await page.getByLabel("Image Scene").fill("g1");
  await page.getByLabel("Image Prompt").fill("a diagram");
  await page.getByRole("button", { name: "Estimate Image" }).click();
  await page.getByText(/Estimated cost: \$0\.04/).waitFor();
  console.log("image: cost estimated before generation");

  await page.getByLabel("Video Scene").fill("v1");
  await page.getByLabel("Video Prompt").fill("a clip");
  await page.getByRole("button", { name: "Estimate Video" }).click();
  await page.getByText(/Estimated clip cost: \$0\.40/).waitFor();
  console.log("video: cost estimated before generation");

  // The export preset is a visible choice, not a hard-coded codec bundle.
  const preset = page.getByLabel("Preset");
  assert((await preset.inputValue()) === "web-h264", "the web preset should be the default");
  await preset.selectOption("webm-vp9");
  assert((await preset.inputValue()) === "webm-vp9", "the preset choice should stick");
  await preset.selectOption("web-h264");
  console.log("export: selected a preset");

  // Pruning reports before deleting; this project has no generated assets.
  await page.getByRole("button", { name: "Check Prunable Assets" }).click();
  await page.getByText("No generated assets are prunable").waitFor();
  console.log("assets: reported that nothing is prunable");

  // Transcription runs on a second project, so the hand-written fixture used by
  // the earlier checks stays untouched.
  const transcribedRoot = path.join(home, "transcribed");
  await mkdir(transcribedRoot, { recursive: true });
  await api("POST", "/api/projects", { root: transcribedRoot, name: "Transcribed" });

  if (mediaImported) {
    await api("POST", "/api/media/import", {
      projectRoot: transcribedRoot,
      sourcePath: clipPath,
      mode: "copy",
    });

    await page.getByRole("button", { name: "Ingest", exact: true }).click();
    // The project was created through the API after the page loaded, so
    // refresh the folder the browser is showing before clicking its row.
    await page.getByRole("button", { name: "Home" }).click();
    await openProject("Transcribed");
    await page.getByRole("button", { name: "Ingest", exact: true }).click();

    await page.getByRole("button", { name: "Transcribe", exact: true }).click();
    await page.getByText(/Transcribed 3 words/).waitFor();
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    const transcribedWords = page.getByRole("region", {
      name: "Transcript editor",
      exact: true,
    });
    await transcribedWords.getByRole("option", { name: "hello" }).waitFor();
    assert(asr.calls() >= 1, "the fake ASR server should have been called");

    // The fake transcript contains a filler, so cleanup offers a card for it.
    await page
      .getByRole("region", { name: "Cleanup", exact: true })
      .getByRole("heading", { name: "Filler Words · 1 Found" })
      .waitFor();
    console.log("transcription: transcribed the clip from the page");
  }

  if (mediaImported) {
    // A batch over an already-transcribed project and a fresh one: the plan
    // should skip the first and transcribe the second.
    const batchRoot = path.join(home, "batch");
    await mkdir(batchRoot, { recursive: true });
    await api("POST", "/api/projects", { root: batchRoot, name: "Batched" });
    await api("POST", "/api/media/import", {
      projectRoot: batchRoot,
      sourcePath: clipPath,
      mode: "copy",
    });

    // The batch project was created through the API after the page loaded, so
    // refresh the folder before the dialog lists it.
    await page.getByRole("button", { name: "Home" }).click();
    await page.getByRole("button", { name: "Ingest", exact: true }).click();
    await page.getByRole("button", { name: "Transcribe Several Projects" }).click();
    const batchDialog = page.getByRole("dialog", { name: "Transcribe Several Projects" });
    await batchDialog.waitFor();
    await batchDialog.getByRole("checkbox", { name: "Select Transcribed" }).check();
    await batchDialog.getByRole("checkbox", { name: "Select Batched" }).check();
    await batchDialog.getByRole("button", { name: "Start Transcribe" }).click();
    await page.getByText(/Batch done/).waitFor({ timeout: 30000 });

    const outcomes = page.getByLabel("Batch outcomes");
    await outcomes.waitFor();
    const rows = await outcomes.locator("li").allTextContents();
    assert(
      rows.some((row) => row.includes("transcribed")) &&
        rows.some((row) => row.includes("skipped")),
      `a batch should report both outcomes, got ${JSON.stringify(rows)}`,
    );
    await batchDialog.getByRole("button", { name: "Close" }).click();
    console.log("transcription: ran a batch across two projects");
  }

  // A failed import shows an inline alert in the Ingest stage, not only in the
  // status bar; Dismiss clears it.
  if (mediaImported) {
    // The picker can only reach folders under the served home; copy the clip
    // there so the forced failure happens through the real UI path.
    await mkdir(path.join(home, "media"), { recursive: true });
    await copyFile(clipPath, path.join(home, "media", "take.webm"));
    await page.getByRole("button", { name: "Home" }).click();
    await page.route("**/api/media/import", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "unknown", message: "forced import failure" },
        }),
      }),
    );
    await page.getByRole("button", { name: "Import Media" }).click();
    const importDialog = page.getByRole("dialog", { name: "Import Media" });
    await importDialog.waitFor();
    await importDialog.getByTitle("Enter media").click();
    await importDialog.getByTitle("Import take.webm").click();
    const ingestAlert = page
      .getByRole("region", { name: "ingest workspace" })
      .getByRole("alert");
    await ingestAlert.waitFor();
    assert(
      ((await ingestAlert.textContent()) ?? "").includes("Something went wrong"),
      "a failed import should show an inline alert in Ingest",
    );
    await ingestAlert.getByRole("button", { name: "Dismiss" }).click();
    await ingestAlert.waitFor({ state: "detached" });
    await page.unroute("**/api/media/import");
    // The forced 500 is deliberate; it must not trip the console-error check.
    for (let index = errors.length - 1; index >= 0; index -= 1) {
      if (errors[index].includes("/api/media/import")) {
        errors.splice(index, 1);
      }
    }
    console.log("errors: a failed import showed an inline alert and dismissed");
  }

  // Edit with no transcript offers Transcribe in place, with no mode change.
  if (mediaImported) {
    const emptyRoot = path.join(home, "empty");
    await mkdir(emptyRoot, { recursive: true });
    await api("POST", "/api/projects", { root: emptyRoot, name: "Empty" });
    await api("POST", "/api/media/import", {
      projectRoot: emptyRoot,
      sourcePath: clipPath,
      mode: "copy",
    });

    await page.getByRole("button", { name: "Home" }).click();
    await openProject("Empty");
    assert(
      (await page
        .getByRole("button", { name: "Edit", exact: true })
        .getAttribute("aria-current")) === "page",
      "a project with media should open in Edit",
    );

    const editWorkspace = page.getByRole("region", { name: "edit workspace" });
    await editWorkspace.getByText("No Transcript Yet").waitFor();
    await editWorkspace.getByRole("button", { name: "Transcribe", exact: true }).click();
    await page.getByText(/Transcribed 3 words/).waitFor({ timeout: 30000 });
    assert(
      (await page
        .getByRole("button", { name: "Edit", exact: true })
        .getAttribute("aria-current")) === "page",
      "transcribing in Edit should keep Edit active",
    );
    await page
      .getByRole("region", { name: "Transcript editor" })
      .getByRole("option", { name: "hello" })
      .waitFor();
    console.log("errors: transcribed in place from the Edit empty state");
  }

  // Creating lives in the browser: enter a folder, name a project, create it.
  const newFolder = "new-work";
  await mkdir(path.join(home, newFolder), { recursive: true });

  await page.getByRole("button", { name: "Ingest", exact: true }).click();
  await page.getByRole("button", { name: "Home" }).click();
  await page.getByTitle(`Enter ${newFolder}`).waitFor();
  await page.getByTitle(`Enter ${newFolder}`).click();
  await page.getByRole("button", { name: "+ New Project Here" }).click();
  await page.getByLabel("New Project Name").fill("Take One");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByText("Created Take One").waitFor();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await page.getByText("Opened Take One").waitFor();
  console.log("browser: created and opened a project in the served folder");

  // Studio: record a take with the fake camera.
  await page.getByRole("button", { name: "Ingest", exact: true }).click();
  await page.getByRole("button", { name: "Record", exact: true }).click();
  const studio = page.getByRole("dialog", { name: "Studio" });
  await studio.waitFor();
  await studio.getByRole("textbox", { name: "Script" }).fill("วันนี้อากาศดี. พรุ่งนี้เราจะพบกัน. ขอบคุณที่รับชม.");
  await studio.getByRole("button", { name: "Record", exact: true }).click();
  const stopTake = studio.getByRole("button", { name: "Stop", exact: true });
  await stopTake.waitFor({ timeout: 12000 });
  await page.waitForTimeout(1000);
  await stopTake.click();
  // The e2e server has no local speech engine, so the local-only draft fails at
  // transcription. Accept that result and check its recovery action.
  const takesList = studio.getByRole("list", { name: "Takes" });
  await takesList.getByText(/Draft failed\./).waitFor({ timeout: 60000 });
  const retryDraft = studio.getByRole("button", { name: /^Retry draft,/ });
  const editManually = studio.getByRole("button", { name: /^Edit take manually,/ });
  assert(
    (await retryDraft.count()) > 0 || (await editManually.count()) > 0,
    "a failed draft must offer Retry draft or Edit take manually",
  );
  console.log("studio: draft failed without a local engine and offers a recovery action");
  await studio.getByRole("button", { name: "Close", exact: true }).click();
  console.log("studio: recorded a take with the fake camera");

  // Voice preview with the fake speech provider: the quote shows before any
  // confirm, the synthetic preview plays the script, and the export carries
  // the preview label. No MiniMax key is ever read. The project has no
  // recording: everything the preview needs comes from the script, the
  // voice, and the published pointer.
  const voiceRoot = path.join(home, "voice");
  await mkdir(voiceRoot, { recursive: true });
  await api("POST", "/api/projects", { root: voiceRoot, name: "Voice Preview" });
  // The panel asks for a language only when the project language is auto.
  await api("PATCH", "/api/projects", { root: voiceRoot, language: "auto" });

  let confirmRequests = 0;
  const previewBodies = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/speech/confirm")) {
      confirmRequests += 1;
    }
    if (request.url().endsWith("/api/storyboard/preview") && request.method() === "POST") {
      previewBodies.push(request.postData() ?? "<no body>");
    }
    if (request.url().endsWith("/api/storyboard/export") && request.method() === "POST") {
      exportPosts.push(request.postData() ?? "<no body>");
    }
  });

  // The voice is the creator's own: set it in Ingest settings with the
  // consent sentence, the same control a creator uses. The fixtures land
  // first through the API so the project opens with its script and board.
  const savedScript = await api("PUT", "/api/script", {
    root: voiceRoot,
    script: "Hello world. This is a preview.",
  });
  const voiceStoryboard = await api(
    "GET",
    `/api/storyboard?root=${encodeURIComponent(voiceRoot)}`,
  );
  await api("PUT", "/api/storyboard", {
    root: voiceRoot,
    expectedVersion: voiceStoryboard.version,
    document: {
      schemaVersion: 2,
      scenes: [
        {
          id: "v1",
          anchor: {
            kind: "beats",
            scriptRevision: savedScript.scriptRevision,
            startBeatId: "b0",
            endBeatId: "b0",
          },
          visual: "talk",
          layer: "full-frame",
        },
        {
          id: "v2",
          anchor: {
            kind: "beats",
            scriptRevision: savedScript.scriptRevision,
            startBeatId: "b1",
            endBeatId: "b1",
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    },
  });

  await page.getByRole("button", { name: "Home" }).click();
  allowPreviewRefusal = true;
  await openProject("Voice Preview");
  await page.getByRole("button", { name: "Ingest", exact: true }).click();
  await page.getByLabel("Voice ID").fill("walkthrough-voice");
  await page
    .getByRole("checkbox", { name: "Use only your own voice. This app does not clone voices." })
    .check();
  await page.getByRole("button", { name: "Save voice" }).click();
  await page.getByText(/Voice walkthrough-voice saved/).waitFor();
  console.log("voice: voice set through the project settings");
  console.log("voice: script, voice, and storyboard ready");
  const cardSpec = previewCardSpec();
  console.log(`voice: product card contract is ${JSON.stringify(cardSpec.label)} for ${cardSpec.seconds} s`);
  const enFirstQuote = await api("POST", "/api/preview/quote", { root: voiceRoot, language: "en" });
  console.log(
    `voice en: first quote names ${(enFirstQuote.parts ?? []).length} parts before any confirm`,
  );

  await page.getByRole("button", { name: "Edit", exact: true }).click();

  await page.getByRole("button", { name: "Preview with my voice", exact: true }).click();
  await page.getByRole("button", { name: "English", exact: true }).click();
  const quoteRegion = page.getByRole("region", { name: "Preview quote" });
  await quoteRegion.waitFor();
  assert(confirmRequests === 0, "the quote must be shown before any confirm request");
  await quoteRegion.getByText(/Estimated/).waitFor();
  console.log("voice: quote shown before any confirm, estimate labeled");
  await quoteRegion.getByRole("button", { name: /^Confirm \$/ }).click();
  await page.getByText(/Confirmed/).waitFor({ timeout: 180000 });
  await page.getByText("Preview (synthetic voice) is ready.").waitFor({ timeout: 180000 });
  await page.getByText(/Recorded/).waitFor();
  assert(confirmRequests === 1, `expected one confirm request, got ${confirmRequests}`);
  console.log("voice: confirmed once and built to ready, recorded amount shown");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  const pointerCheck = await api(
    "GET",
    `/api/preview/pointer?root=${encodeURIComponent(voiceRoot)}`,
  );
  assert(
    pointerCheck.sourceId !== undefined && pointerCheck.sequenceId !== undefined,
    `the preview pointer should be published, got ${JSON.stringify(pointerCheck)}`,
  );
  console.log(`voice: pointer published for ${pointerCheck.sourceId}`);
  await page.getByRole("group", { name: "Preview source" }).waitFor();
  await page
    .getByRole("group", { name: "Preview source" })
    .getByRole("button", { name: "Preview (synthetic voice)", exact: true })
    .click();
  const previewRegion = page.getByRole("region", { name: "Storyboard preview" });
  await previewRegion.getByText("Preview (synthetic voice)").first().waitFor({ timeout: 30000 }).catch(async () => {
    const voiceStoryboardNow = await api(
      "GET",
      `/api/storyboard?root=${encodeURIComponent(voiceRoot)}`,
    );
    await page.getByText("Advanced: Storyboard Document").click();
    const loadedText = await page.getByLabel("Storyboard JSON").inputValue();
    console.error(`voice: preview posts count=${previewBodies.length}`);
    for (const [index, body] of previewBodies.entries()) {
      console.error(`voice: preview post ${index}: ${String(body).slice(0, 300)}`);
    }
    console.error(`voice: file version=${voiceStoryboardNow.version}`);
    console.error(`voice: loaded doc=${loadedText.slice(0, 600)}`);
    throw new Error("the synthetic preview label never appeared");
  });
  const previewCards = previewRegion.getByRole("list", { name: "Preview cards" });
  await previewCards.waitFor();
  const firstCard = await previewCards.getByRole("listitem").first().textContent();
  assert(
    (firstCard ?? "").includes("PREVIEW"),
    `the first preview step should be the PREVIEW card, got ${firstCard}`,
  );
  await previewRegion.getByText("Camera: Hello world.").waitFor();
  allowPreviewRefusal = false;
  console.log("voice: synthetic preview chosen, card first, talk scene shows the camera line");

  await previewRegion.getByRole("button", { name: "Play animatic" }).click();
  let animaticReady = false;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if ((await previewRegion.locator("video").count()) > 0) {
      animaticReady = true;
      break;
    }
    if ((await page.getByText("The animatic could not be rendered.").count()) > 0) {
      const detail = await page.locator(".pane-alert__detail").first().textContent().catch(() => "");
      assert(false, `the animatic should render, got a failure panel: ${detail ?? ""}`);
    }
    await page.waitForTimeout(2000);
  }
  assert(animaticReady, "the animatic player should appear once the cached render is ready");
  const animaticVideo = previewRegion.locator("video");
  await page.waitForFunction(
    () => {
      const video = document.querySelector(".preview video");
      return (
        video instanceof HTMLVideoElement && video.readyState >= 2 && video.duration > 2
      );
    },
    undefined,
    { timeout: 120000 },
  );
  const animaticDuration = await animaticVideo.evaluate((media) => ({
    readyState: media.readyState,
    duration: media.duration,
  }));
  assert(
    animaticDuration.readyState >= 2 && animaticDuration.duration > 2,
    `the animatic should load past 2 s, got readyState ${animaticDuration.readyState} and ${animaticDuration.duration} s`,
  );
  const animaticSrc = (await animaticVideo.getAttribute("src")) ?? "";
  const animaticId = new URL(animaticSrc, "http://localhost").searchParams.get("id") ?? "";
  assert(/^[0-9a-f]{64}$/.test(animaticId), `the animatic url should carry its id, got ${animaticSrc}`);
  const animaticProbe = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      path.join(voiceRoot, "cache", "animatic", `${animaticId}.mp4`),
    ],
    { encoding: "utf8" },
  ).trim();
  assert(
    Number(animaticProbe) > 2,
    `the rendered animatic should run past 2 s, got ${animaticProbe} s`,
  );
  console.log(`voice: animatic plays at ${animaticDuration.duration.toFixed(1)} s, file runs ${animaticProbe} s`);

  await page.getByRole("button", { name: "Export Video" }).click();
  // The job reports through the panel: finished names the file, a failure
  // names its cause. Waiting on both keeps a failed export diagnosable.
  let exportOutcome = "";
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if ((await page.getByText("Export finished").count()) > 0) {
      exportOutcome = "finished";
      break;
    }
    if ((await page.locator(".export-error .pane-alert__message").count()) > 0) {
      exportOutcome =
        (await page.locator(".export-error .pane-alert__message").first().textContent()) ??
        "unknown export failure";
      const detail = await page
        .locator(".export-error .export-error__detail")
        .first()
        .textContent()
        .catch(() => null);
      if (detail !== null && detail.trim() !== "") {
        const text = detail.trim();
        const head = text.slice(0, 600);
        const tail = text.slice(-3000);
        exportOutcome += ` | detail head: ${head} | detail tail: ${tail} | full length: ${text.length}`;
        console.error("voice: export failure detail:");
        console.error(text);
      }
      break;
    }
    await page.waitForTimeout(2000);
  }
  assert(exportOutcome === "finished", `the preview export should finish, got: ${exportOutcome}`);
  const outputName = ((await page.locator(".export-done strong").textContent()) ?? "").trim();
  assert(
    outputName.startsWith("preview-"),
    `the preview export should start with preview-, got ${outputName}`,
  );
  assert(outputName.endsWith(".mp4"), `the preview export should be an mp4, got ${outputName}`);
  const outputPath = path.join(voiceRoot, "exports", outputName);
  const provenance = JSON.parse(readFileSync(`${outputPath}.provenance.json`, "utf8"));
  assert(provenance.preview === true, "the provenance should mark the preview");
  assert(
    provenance.previewLabel === "PREVIEW — synthetic voice",
    `the provenance should carry the preview label, got ${provenance.previewLabel}`,
  );
  const probe = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=sample_rate,channels",
      "-of",
      "csv=p=0",
      outputPath,
    ],
    { encoding: "utf8" },
  ).trim();
  assert(probe === "48000,2", `the preview export should be 48 kHz stereo, got ${probe}`);
  console.log(`voice: exported ${outputName} at 48 kHz stereo, provenance carries the preview label`);

  const enPlan = previewPlans.get(voiceRoot);
  assert(enPlan !== undefined, "voice en: no preview plan was captured for the voice project");
  const enFrames = previewCardCheck("voice en", enPlan, cardSpec.label, cardSpec.seconds);
  console.log(
    `voice en: exactly one PREVIEW card first (${cardSpec.seconds.toFixed(1)} s), plan frames ${enFrames.totalFrames} at ${enFrames.fps} fps`,
  );
  const enStillSpans = previewStillSpans(enPlan);
  console.log(`voice en: intentional stills ${JSON.stringify(enStillSpans)}`);
  previewProvenanceCheck("voice en", provenance);
  console.log("voice en: provenance carries the preview label");
  const enSpeechRows = readSpeechRequests(voiceRoot);
  const enFirstResults = firstJobResults("voice en", enSpeechRows, enFirstQuote.parts);
  const enQuoteAgain = await api("POST", "/api/preview/quote", { root: voiceRoot, language: "en" });
  const enCachedCount = cachedRerunCheck("voice en", enQuoteAgain);
  assertRerunKeepsReadyParts("voice en", enFirstResults, enQuoteAgain);
  console.log(
    `voice en: cached rerun keeps the first job's asset ids and durations (${enCachedCount} cached parts, no confirm)`,
  );
  const enCachedBuild = await api("POST", "/api/preview/build", {
    root: voiceRoot,
    quoteId: "all-cached",
    language: "en",
    scriptRevision: enQuoteAgain.scriptRevision,
    beats: enQuoteAgain.beats,
  });
  await waitForJob(enCachedBuild.jobId);
  console.log("voice en: all-cached build finished with no confirmation");
  verifyTargets.push({
    name: "voice en",
    kind: "preview",
    file: outputPath,
    expectedFrames: enFrames.totalFrames,
    stillSpans: enStillSpans,
    fps: enFrames.fps,
    cardLabel: cardSpec.label,
  });

  const thaiVoiceRoot = path.join(home, "voice-th");
  await mkdir(thaiVoiceRoot, { recursive: true });
  await api("POST", "/api/projects", { root: thaiVoiceRoot, name: "Thai Voice Preview" });
  await api("PATCH", "/api/projects", { root: thaiVoiceRoot, language: "th" });
  const thaiScript = "วันนี้อากาศดี.";
  const thaiSavedScript = await api("PUT", "/api/script", {
    root: thaiVoiceRoot,
    script: thaiScript,
  });
  const thaiStoryboard = await api(
    "GET",
    `/api/storyboard?root=${encodeURIComponent(thaiVoiceRoot)}`,
  );
  await api("PUT", "/api/storyboard", {
    root: thaiVoiceRoot,
    expectedVersion: thaiStoryboard.version,
    document: {
      schemaVersion: 2,
      scenes: [
        {
          id: "thai-talk",
          anchor: {
            kind: "beats",
            scriptRevision: thaiSavedScript.scriptRevision,
            startBeatId: "b0",
            endBeatId: "b0",
          },
          visual: "talk",
          layer: "full-frame",
        },
      ],
    },
  });
  await page.getByRole("button", { name: "Home" }).click();
  await openProject("Thai Voice Preview");
  await page.getByRole("button", { name: "Ingest", exact: true }).click();
  await page.getByLabel("Voice ID").fill("walkthrough-thai-voice");
  await page
    .getByRole("checkbox", { name: "Use only your own voice. This app does not clone voices." })
    .check();
  await page.getByRole("button", { name: "Save voice" }).click();
  await page.getByText(/Voice walkthrough-thai-voice saved/).waitFor();
  const thaiFirstQuote = await api("POST", "/api/preview/quote", {
    root: thaiVoiceRoot,
    language: "th",
  });
  console.log(
    `voice th: first quote names ${(thaiFirstQuote.parts ?? []).length} parts before any confirm`,
  );
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Preview with my voice", exact: true }).click();
  const thaiQuote = page.getByRole("region", { name: "Preview quote" });
  await thaiQuote.waitFor();
  await thaiQuote.getByText(/Thai/).waitFor();
  await thaiQuote.getByRole("button", { name: /^Confirm \$/ }).click();
  await page.getByText("Preview (synthetic voice) is ready.").waitFor({ timeout: 180000 });
  console.log("voice th: quote, confirm, and synthetic preview completed");

  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page
    .getByRole("group", { name: "Preview source" })
    .getByRole("button", { name: "Preview (synthetic voice)", exact: true })
    .click();
  const thaiPreviewRegion = page.getByRole("region", { name: "Storyboard preview" });
  await thaiPreviewRegion.getByText("Preview (synthetic voice)").first().waitFor({
    timeout: 30000,
  });
  await thaiPreviewRegion.getByRole("button", { name: "Play animatic" }).click();
  await page.waitForFunction(
    () => {
      const video = document.querySelector(".preview video");
      return video instanceof HTMLVideoElement && video.readyState >= 2 && video.duration > 2;
    },
    undefined,
    { timeout: 120000 },
  );
  const thaiAnimaticUrl = (await thaiPreviewRegion.locator("video").getAttribute("src")) ?? "";
  const thaiAnimaticId = new URL(thaiAnimaticUrl, "http://localhost").searchParams.get("id") ?? "";
  assert(
    /^[0-9a-f]{64}$/.test(thaiAnimaticId),
    `Thai animatic URL has no cache id: ${thaiAnimaticUrl}`,
  );
  const thaiAnimaticPath = path.join(thaiVoiceRoot, "cache", "animatic", `${thaiAnimaticId}.mp4`);
  const thaiAnimaticProbe = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", thaiAnimaticPath],
    { encoding: "utf8" },
  ).trim();
  assert(Number(thaiAnimaticProbe) > 2, `Thai animatic is too short: ${thaiAnimaticProbe}s`);
  await page.getByRole("button", { name: "Export Video" }).click();
  await page.locator(".export-done").waitFor({ timeout: 300000 });
  const thaiOutputName = ((await page.locator(".export-done strong").textContent()) ?? "").trim();
  const thaiOutputPath = path.join(thaiVoiceRoot, "exports", thaiOutputName);
  assert(
    thaiOutputName.startsWith("preview-") && thaiOutputName.endsWith(".mp4"),
    "Thai preview export name is invalid",
  );
  const thaiExportProbe = JSON.parse(
    execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", thaiOutputPath],
      { encoding: "utf8" },
    ),
  );
  const thaiExportKinds = (thaiExportProbe.streams ?? []).map((stream) => stream.codec_type);
  assert(
    thaiExportKinds.filter((kind) => kind === "video").length === 1 &&
      thaiExportKinds.filter((kind) => kind === "audio").length === 1,
    `Thai preview export needs one video and one audio stream, got ${thaiExportKinds.join("+")}`,
  );
  console.log(
    `voice th: storyboard animatic ${thaiAnimaticProbe}s, exported ${thaiOutputName} (${thaiExportKinds.join("+")})`,
  );

  const thaiPlan = previewPlans.get(thaiVoiceRoot);
  assert(thaiPlan !== undefined, "voice th: no preview plan was captured for the Thai voice project");
  const thaiFrames = previewCardCheck("voice th", thaiPlan, cardSpec.label, cardSpec.seconds);
  console.log(
    `voice th: exactly one PREVIEW card first (${cardSpec.seconds.toFixed(1)} s), plan frames ${thaiFrames.totalFrames} at ${thaiFrames.fps} fps`,
  );
  const thaiStillSpans = previewStillSpans(thaiPlan);
  console.log(`voice th: intentional stills ${JSON.stringify(thaiStillSpans)}`);
  const thaiProvenance = JSON.parse(readFileSync(`${thaiOutputPath}.provenance.json`, "utf8"));
  previewProvenanceCheck("voice th", thaiProvenance);
  console.log("voice th: provenance carries the preview label");
  const thaiSpeechRows = readSpeechRequests(thaiVoiceRoot);
  const thaiFirstResults = firstJobResults("voice th", thaiSpeechRows, thaiFirstQuote.parts);
  const thaiQuoteAgain = await api("POST", "/api/preview/quote", { root: thaiVoiceRoot, language: "th" });
  const thaiCachedCount = cachedRerunCheck("voice th", thaiQuoteAgain);
  assertRerunKeepsReadyParts("voice th", thaiFirstResults, thaiQuoteAgain);
  console.log(
    `voice th: cached rerun keeps the first job's asset ids and durations (${thaiCachedCount} cached parts, no confirm)`,
  );
  const thaiCachedBuild = await api("POST", "/api/preview/build", {
    root: thaiVoiceRoot,
    quoteId: "all-cached",
    language: "th",
    scriptRevision: thaiQuoteAgain.scriptRevision,
    beats: thaiQuoteAgain.beats,
  });
  await waitForJob(thaiCachedBuild.jobId);
  console.log("voice th: all-cached build finished with no confirmation");
  verifyTargets.push({
    name: "voice th",
    kind: "preview",
    file: thaiOutputPath,
    expectedFrames: thaiFrames.totalFrames,
    stillSpans: thaiStillSpans,
    fps: thaiFrames.fps,
    cardLabel: cardSpec.label,
  });

  await runSelectionPunchIn(
    page,
    openProject,
    "English Recording",
    englishRecordingRoot,
    "hello",
    "hello again",
    "A completely unrelated cover line",
  );
  await runReplaceConfirm(page);
  await runSelectionPunchIn(
    page,
    openProject,
    "Thai Recording",
    thaiRecordingRoot,
    thaiAsrWords[0].word,
    "พรุ่งนี้เราจะพบกัน",
    // A different committed fixture sentence: the wrong-text reference.
    thaiAsrWords[0].word,
  );

  await runResumeJourney({
    base: BASE,
    name: "resume en",
    root: path.join(home, "resume-en"),
    projectName: "Resume EN",
    language: "en",
    voiceId: "walkthrough-resume-en",
    script: "The harbor bell rings at dawn.\nA xylophone answers from the pier.",
    failBeatText: "A xylophone answers from the pier.",
  });
  await runResumeJourney({
    base: BASE,
    name: "resume th",
    root: path.join(home, "resume-th"),
    projectName: "Resume TH",
    language: "th",
    voiceId: "walkthrough-resume-th",
    script: "วันนี้อากาศดี.\nขอบคุณที่รับชม",
    failBeatText: "ขอบคุณที่รับชม",
  });

  assert(existsSync(VERIFY_SH), `verify: no verify.sh at ${VERIFY_SH}; set VERBAL_VERIFY_SH`);
  const frameDir = path.join(home, "voice-clone-frames");
  await mkdir(frameDir, { recursive: true });
  const blackFrame = path.join(frameDir, "black.png");
  writeBlackFrame(blackFrame, 1280, 720);
  for (const target of verifyTargets) {
    const verified = runVerifySh(VERIFY_SH, target.file, target.expectedFrames);
    const checked = checkVerify(target.name, target.file, target.expectedFrames, verified, {
      stillSpans: target.stillSpans ?? [],
    });
    for (const line of checked.lines) console.log(line);
    if (target.kind === "preview") {
      console.log(checkSilentPreview(target.name, verified.report));
      const at = (seconds) => Math.round(seconds * target.fps);
      // The reference comes from the product slide renderer at the same
      // card-relative time as the 1.0 s probe; the card is static after its
      // intro, so the 1.9 s frame must match the same reference.
      const cardRefDir = path.join(frameDir, `${slug(target.name)}-cardref`);
      await mkdir(cardRefDir, { recursive: true });
      const cardRef = renderTitleStill({ title: target.cardLabel, outDir: cardRefDir, frame: at(1.0) });
      const cardFrame = path.join(frameDir, `${slug(target.name)}-card.png`);
      const edgeFrame = path.join(frameDir, `${slug(target.name)}-edge.png`);
      const afterFrame = path.join(frameDir, `${slug(target.name)}-after.png`);
      extractFrameAt(target.file, at(1.0), cardFrame);
      console.log(
        assertFrameMatchesReference(
          target.name,
          compareFramesPsnr(cardFrame, cardRef),
          "PREVIEW card",
        ),
      );
      extractFrameAt(target.file, at(1.9), edgeFrame);
      console.log(
        assertFrameMatchesReference(
          target.name,
          compareFramesPsnr(edgeFrame, cardRef),
          "PREVIEW card at 1.9 s",
        ),
      );
      extractFrameAt(target.file, at(2.1), afterFrame);
      console.log(
        assertFrameDiffersFromReference(
          target.name,
          compareFramesPsnr(afterFrame, cardRef),
          "PREVIEW card after 2.0 s",
        ),
      );
    } else {
      const outside = parseVolumeDb(
        runVolumedetect(target.file, target.srcProbeStart, target.srcProbeEnd - target.srcProbeStart),
      );
      const inside = parseVolumeDb(
        runVolumedetect(target.file, target.genStart + 0.1, Math.max(0.1, target.genEnd - target.genStart - 0.2)),
      );
      const plain = parseVolumeDb(
        runVolumedetect(target.plainFile, target.plainProbe.start, target.plainProbe.duration),
      );
      console.log(checkRetainedLevel(target.name, { exportDb: outside, sourceDb: plain }));
      console.log(checkPunchInLoudness(target.name, outside, inside));
      const midFrame = Math.round(((target.genStart + target.genEnd) / 2) * target.fps);
      const coverFrame = Math.round(((target.genEnd - target.genStart) / 2) * target.fps);
      const correctDir = path.join(frameDir, `${slug(target.name)}-correct`);
      const wrongDir = path.join(frameDir, `${slug(target.name)}-wrong`);
      await mkdir(correctDir, { recursive: true });
      await mkdir(wrongDir, { recursive: true });
      // The punch-in export renders at 1280x720, so the references render
      // at that size and every comparison is native.
      const correctRef = renderTitleStill({
        title: target.correctText,
        outDir: correctDir,
        frame: coverFrame,
      });
      const wrongRef = renderTitleStill({
        title: target.wrongText,
        outDir: wrongDir,
        frame: coverFrame,
      });
      const genFrame = path.join(frameDir, `${slug(target.name)}-generated.png`);
      extractFrameAt(target.file, midFrame, genFrame);
      const correctDb = compareFramesPsnr(genFrame, correctRef);
      const wrongDb = compareFramesPsnr(genFrame, wrongRef);
      const blankDb = compareFramesPsnr(genFrame, blackFrame);
      console.log(assertFrameMatchesReference(target.name, correctDb, "punch-in text card"));
      console.log(
        assertFrameCloserToCorrect(target.name, {
          correctDb,
          wrongDb,
          what: "punch-in text card",
        }),
      );
      console.log(assertFrameDiffersFromReference(target.name, blankDb, "blank frame"));
    }
  }
  console.log("verify: all walkthrough exports passed the mechanics checks");

  assert(
    replaceRefusals.length === 2,
    `expected the 2 refusals of the Replace journey, got ${replaceRefusals.join(" ")}`,
  );
  assert(errors.length === 0, `browser errors:\n${errors.join("\n")}`);
  console.log("browser: no console or page errors");
  console.log("walkthrough: PASS");
} catch (error) {
  console.error("walkthrough: FAIL");
  console.error(error instanceof Error ? error.message : error);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
  }
  if (serverLog.length > 0) {
    console.error("--- server log ---");
    console.error(serverLog.join(""));
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill("SIGTERM");
  await asr.close();
}
