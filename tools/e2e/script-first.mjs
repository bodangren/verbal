import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import {
  alignEnvelopes,
  attemptEvidence,
  rmsEnvelope,
  speechRegions,
} from "./script-first-evidence.mjs";

/**
 * The real-engine acceptance walkthrough (spec track-level acceptance).
 *
 * A Thai and an English recording, each with one retry and one wrong number,
 * go from Record to an exported draft with at most 5 actions after Stop.
 * This needs the local engines; `npm run e2e` stays engine-free. Without the
 * engines the script prints `skipped: no local engine` and exits 0.
 */

const REPO = process.cwd();
const THAI_DIR = "/home/daniebo/.cache/verbal-s1/thai";
const ENGLISH_DIR = "/home/daniebo/.cache/verbal-crime";
const ENGINE_ROOT =
  process.env.E2E_ENGINE_ROOT ?? path.join(os.homedir(), ".local", "share", "verbal");
const CHROME = process.env.E2E_CHROME ?? "/usr/bin/google-chrome";
const SCREENSHOT_DIR = path.join(os.homedir(), ".cache", "verbal-e2e-media");
const PORT_BASE = Number(process.env.E2E_DRAFT_PORT ?? 3240);
const LEAD_SECONDS = 5;
const GAP_SECONDS = 1.5;
const MARKER_CENTER = 0.75;
const BUILD = process.env.E2E_SKIP_BUILD !== "1";

const ENGLISH_BEATS = [
  "October 19, 1998, 2.14 a.m.",
  "A security camera at the Port Ellery ferry terminal records twelve seconds of footage.",
  "A figure.",
  "A red umbrella.",
  "And then nothing.",
  "By sunrise, 2.4 million dollars had vanished from the Halloway Ferry Company.",
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepUntil(wallMs) {
  const remaining = wallMs - Date.now();
  if (remaining > 0) await sleep(remaining);
}

async function until(check, message, timeoutMs = 15000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await sleep(intervalMs);
  }
}

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
}

/** Mono 16 kHz PCM samples from any media file. */
function pcmSamples(file) {
  const buffer = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const samples = new Float32Array(Math.floor(buffer.byteLength / 2));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * 2, true) / 32768;
  }
  return samples;
}

function probeDuration(file) {
  const output = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
    { encoding: "utf8" },
  );
  return Number(output.trim());
}

function readLines(file) {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function readWords(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.words : raw;
  if (!Array.isArray(value)) throw new Error(`${file} has no words`);
  return value.map((entry) => {
    if (
      typeof entry.text !== "string" ||
      typeof entry.start !== "number" ||
      typeof entry.end !== "number"
    ) {
      throw new Error(`${file} has a malformed word`);
    }
    return { text: entry.text, start: entry.start, end: entry.end };
  });
}

function normalizeText(text) {
  let out = "";
  for (const char of text.toLowerCase()) {
    if (/[\p{L}\p{M}\p{N}]/u.test(char)) out += char;
  }
  return out;
}

function wordMatches(token, word) {
  if (token === word) return true;
  const shorter = token.length < word.length ? token : word;
  const longer = token.length < word.length ? word : token;
  return shorter.length >= 3 && longer.startsWith(shorter);
}

/** Locates one sentence in a word-timed transcript (a port of draft-fixtures.ts). */
function spanOfSentence(words, sentence, language, cursor = 0) {
  if (language === "th") {
    const target = normalizeText(sentence);
    let first = -1;
    let index = cursor;
    while (index < words.length) {
      const norm = normalizeText(words[index].text);
      if (norm !== "" && (target.startsWith(norm) || norm.startsWith(target.slice(0, 4)))) {
        first = index;
        break;
      }
      index += 1;
    }
    if (first < 0) throw new Error(`the Thai sentence is not in the transcript: ${sentence.slice(0, 30)}`);
    let consumed = 0;
    let last = first;
    for (let current = first; current < words.length && consumed < target.length; current += 1) {
      while (target[consumed] === "ๆ") consumed += 1;
      const norm = normalizeText(words[current].text);
      if (norm === "ๆ") continue;
      if (norm !== "" && target.startsWith(norm, consumed)) {
        consumed += norm.length;
        last = current;
      }
    }
    while (target[consumed] === "ๆ") consumed += 1;
    if (consumed < target.length * 0.9) {
      throw new Error(`the Thai sentence only matched ${consumed}/${target.length}`);
    }
    return { first, last };
  }

  const tokens = sentence
    .split(/\s+/)
    .map(normalizeText)
    .filter((token) => token !== "");
  let index = cursor;
  while (index < words.length && !wordMatches(tokens[0], normalizeText(words[index].text))) {
    index += 1;
  }
  if (index >= words.length) throw new Error(`the English sentence is not in the transcript`);
  const first = index;
  let last = index;
  let token = 0;
  while (index < words.length && token < tokens.length) {
    const word = normalizeText(words[index].text);
    if (wordMatches(tokens[token], word)) {
      last = index;
      token += 1;
      index += 1;
    } else if (token + 1 < tokens.length && wordMatches(tokens[token + 1], word)) {
      token += 1;
    } else if (index + 1 < words.length && wordMatches(tokens[token], normalizeText(words[index + 1].text))) {
      index += 1;
    } else {
      index += 1;
    }
  }
  if (token < Math.ceil(tokens.length * 0.7)) {
    throw new Error(`the English sentence only matched ${token}/${tokens.length}`);
  }
  return { first, last };
}

function segment(source, words, sentence, language, cursor, label) {
  const span = spanOfSentence(words, sentence, language, cursor);
  return {
    piece: {
      kind: "cut",
      source,
      start: words[span.first].start,
      end: words[span.last].end,
      label,
    },
    next: span.last + 1,
  };
}

function silence(label, seconds = GAP_SECONDS) {
  return { kind: "silence", seconds, label };
}

/** Cuts the pieces to 16 kHz mono WAV and joins them; returns the piece starts. */
function renderWav(workspace, pieces) {
  const parts = [];
  pieces.forEach((piece, index) => {
    const out = path.join(workspace, `part-${String(index).padStart(2, "0")}.wav`);
    if (piece.kind === "silence") {
      ffmpeg([
        "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono",
        "-t", piece.seconds.toFixed(3), "-c:a", "pcm_s16le", out,
      ]);
    } else {
      ffmpeg([
        "-ss", piece.start.toFixed(3), "-t", (piece.end - piece.start).toFixed(3),
        "-i", piece.source, "-vn", "-ac", "1", "-ar", "16000",
        ...(piece.gain === undefined ? [] : ["-af", `volume=${piece.gain}`]),
        "-c:a", "pcm_s16le", out,
      ]);
    }
    parts.push(out);
  });
  const audioPath = path.join(workspace, "fixture.wav");
  const args = [];
  for (const part of parts) args.push("-i", part);
  args.push("-filter_complex", `concat=n=${parts.length}:v=0:a=1`, "-c:a", "pcm_s16le", audioPath);
  ffmpeg(args);

  const starts = {};
  let cursor = 0;
  for (const piece of pieces) {
    if (piece.label !== undefined) starts[piece.label] = cursor;
    cursor += piece.kind === "silence" ? piece.seconds : piece.end - piece.start;
  }
  return { audioPath, durationSeconds: probeDuration(audioPath), starts };
}

function buildThaiFixture(workspace) {
  const aWords = readWords(path.join(THAI_DIR, "words-a.json"));
  const bWords = readWords(path.join(THAI_DIR, "words-b.json"));
  const script = readLines(path.join(THAI_DIR, "script.txt"));
  const aLines = readLines(path.join(THAI_DIR, "take-a.txt"));
  const bLines = readLines(path.join(THAI_DIR, "take-b.txt"));
  const takeA = path.join(THAI_DIR, "take-a.wav");
  const takeB = path.join(THAI_DIR, "take-b.wav");

  // Two cached lines transcribe with one token below the good threshold, so
  // the script keeps the clean lines: line 0, line 2 (read twice), line 4,
  // and line 5 (the wrong number).
  const scriptLines = [script[0], script[2], script[4], script[5]];
  const b0 = segment(takeB, bWords, bLines[0], "th", 0, "b0");
  const b2Span = spanOfSentence(aWords, aLines[2], "th", 0);
  const spoiledEnd = Math.min(b2Span.first + 4, b2Span.last);
  const spoiled = {
    kind: "cut",
    source: takeA,
    start: aWords[b2Span.first].start,
    end: aWords[spoiledEnd].end,
    label: "spoiled",
  };
  const good = segment(takeB, bWords, bLines[2], "th", b0.next, "good");
  const b3 = segment(takeA, aWords, aLines[4], "th", spoiledEnd + 1, "b3");
  const b5 = segment(takeA, aWords, aLines[5], "th", b3.next, "b5");

  const pieces = [
    silence("lead", LEAD_SECONDS),
    b0.piece, silence("gap-b0"),
    spoiled, silence("gap-spoiled"),
    good.piece, silence("gap-good"),
    b3.piece, silence("gap-b3"),
    b5.piece,
  ];
  const rendered = renderWav(workspace, pieces);
  return {
    language: "th",
    scriptText: scriptLines.join("\n"),
    beats: scriptLines.map((text, index) => ({ beatId: `b${index}`, text })),
    presses: [
      { key: "N", label: "spoiled" },
      { key: "R", label: "good" },
      { key: "N", label: "b3" },
      { key: "N", label: "b5" },
    ],
    firstBeat: { start: rendered.starts.b0 },
    retried: {
      beatId: "b1",
      spoiled: {
        start: rendered.starts.spoiled,
        end: rendered.starts.spoiled + (spoiled.end - spoiled.start),
      },
      good: {
        start: rendered.starts.good,
        end: rendered.starts.good + (good.piece.end - good.piece.start),
      },
    },
    alignRanges: [
      { start: rendered.starts.b0, end: rendered.starts.b0 + (b0.piece.end - b0.piece.start) },
      { start: rendered.starts.good, end: rendered.starts.good + (good.piece.end - good.piece.start) },
      { start: rendered.starts.b5, end: rendered.starts.b5 + (b5.piece.end - b5.piece.start) },
    ],
    starts: rendered.starts,
    durationSeconds: rendered.durationSeconds,
    audioPath: rendered.audioPath,
  };
}

function buildEnglishFixture(workspace) {
  const words = readWords(path.join(ENGLISH_DIR, "words-v3.json"));
  const source = path.join(ENGLISH_DIR, "narration-v2.wav");
  const spans = [];
  let cursor = 0;
  for (const sentence of ENGLISH_BEATS) {
    const span = spanOfSentence(words, sentence, "en", cursor);
    spans.push(span);
    cursor = span.last + 1;
  }
  // The security sentence carries the wrong number. The umbrella sentence is
  // read twice: the first attempt plays its stale leading word, and the retry
  // plays the whole sentence.
  const scriptLines = [ENGLISH_BEATS[1], ENGLISH_BEATS[3]];
  const b0 = spans[1];
  const b1 = spans[3];
  const spoiled = { first: b1.first, last: b1.first };
  const pad = 0.2;
  const goodPad = 0.05;
  const padded = (span, label, startPad = pad) => ({
    kind: "cut",
    source,
    start: Math.max(0, words[span.first].start - startPad),
    end: words[span.last].end + pad,
    label,
  });

  // The cached English word times run early for the umbrella sentence, so its
  // span also covers the tail of "A figure." The walkthrough plays exactly the
  // sentence, so cut the good attempt from the last speech region inside the
  // cached span instead of from the stale word bounds.
  const sourceSpeech = speechRegions(rmsEnvelope(pcmSamples(source), 160), 0.01, {
    thresholdRatio: 0.02,
  });
  const inside = sourceSpeech.filter(
    (region) => region.end > words[b1.first].start && region.start < words[b1.last].end,
  );
  assert(inside.length > 0, "no speech region inside the umbrella sentence");
  const spoken = inside[inside.length - 1];
  const good = {
    kind: "cut",
    source,
    start: Math.max(0, spoken.start - goodPad),
    end: spoken.end + pad,
    label: "good",
    gain: 8,
  };

  const pieces = [
    silence("lead", LEAD_SECONDS),
    padded(b0, "b0"), silence("gap-b0", 1.5),
    padded(spoiled, "spoiled"), silence("gap-spoiled", 2.0),
    good,
  ];
  const rendered = renderWav(workspace, pieces);
  const b0Seconds = words[b0.last].end - words[b0.first].start + 2 * pad;
  const b0Start = rendered.starts.b0 + pad;
  const b0End = rendered.starts.b0 + b0Seconds;
  const b0Mid = (b0Start + b0End) / 2;
  return {
    language: "en",
    scriptText: scriptLines.join("\n"),
    beats: scriptLines.map((text, index) => ({ beatId: `b${index}`, text })),
    presses: [
      { key: "N", label: "spoiled" },
      { key: "R", label: "good" },
    ],
    firstBeat: { start: rendered.starts.b0 + pad },
    // Two disjoint halves of the wrong-number sentence locate the recording.
    // The short umbrella sentence alone is too easy to match at a shifted
    // offset, so it is not used to find the alignment.
    alignRanges: [
      { start: b0Start, end: b0Mid - 0.1 },
      { start: b0Mid + 0.1, end: b0End },
    ],
    retried: {
      beatId: "b1",
      spoiled: {
        start: rendered.starts.spoiled + pad,
        end:
          rendered.starts.spoiled +
          pad +
          (words[spoiled.last].end - words[spoiled.first].start),
      },
      good: {
        start: rendered.starts.good + goodPad,
        end: rendered.starts.good + (good.end - good.start),
      },
    },
    starts: rendered.starts,
    durationSeconds: rendered.durationSeconds,
    audioPath: rendered.audioPath,
  };
}

async function api(base, method, urlPath, body) {
  const response = await fetch(base + urlPath, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`${method} ${urlPath} -> ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function waitForServer(base) {
  await until(
    async () => {
      try {
        return (await fetch(`${base}/api/system`)).ok;
      } catch {
        return false;
      }
    },
    "server did not become ready",
    60000,
    250,
  );
}

async function openProject(page, name) {
  await page.getByRole("button", { name: "Home" }).click();
  const row = page.locator(".entry--project", { hasText: name });
  await row.waitFor({ timeout: 20000 });
  await row.getByRole("button", { name: "Open", exact: true }).click();
  await page.getByText(`Opened ${name}`).waitFor({ timeout: 20000 });
}

async function guideDistance(page, beatId) {
  const beat = page.locator(`[data-testid="prompter-beats"] [data-beat-id="${beatId}"]`);
  const guide = page.locator(".teleprompter__guide");
  const guideHandle = await guide.elementHandle();
  let distance = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 40 && distance > 4; attempt += 1) {
    distance = await beat.evaluate(
      (element, guideElement) =>
        Math.abs(element.getBoundingClientRect().top - guideElement.getBoundingClientRect().top),
      guideHandle,
    );
    if (distance > 4) await sleep(50);
  }
  return distance;
}

function engineMissing() {
  const required = [
    path.join(ENGINE_ROOT, "bin", "whisper-cli"),
    path.join(ENGINE_ROOT, "models", "ggml-small.bin"),
    path.join(ENGINE_ROOT, "models", "typhoon-asr-realtime"),
  ];
  return required.filter((file) => !existsSync(file));
}

async function runLanguage(language, port) {
  const languageStarted = Date.now();
  const fixtureStarted = Date.now();
  const fixtureWorkspace = mkdtempSync(path.join(os.tmpdir(), `verbal-script-fixture-${language}-`));
  const fixture =
    language === "th"
      ? buildThaiFixture(fixtureWorkspace)
      : buildEnglishFixture(fixtureWorkspace);
  const fixtureSeconds = (Date.now() - fixtureStarted) / 1000;
  console.log(
    `[${language}] fixture: ${fixture.durationSeconds.toFixed(1)}s, ${fixture.beats.length} beats (built in ${fixtureSeconds.toFixed(1)}s)`,
  );

  const home = mkdtempSync(path.join(os.tmpdir(), `verbal-script-${language}-`));
  const dataHome = path.join(home, ".local", "share");
  const verbalData = path.join(dataHome, "verbal");
  mkdirSync(path.join(verbalData, "models"), { recursive: true });
  mkdirSync(path.join(home, ".config"), { recursive: true });
  symlinkSync(path.join(ENGINE_ROOT, "bin"), path.join(verbalData, "bin"));
  symlinkSync(
    path.join(ENGINE_ROOT, "models", "ggml-small.bin"),
    path.join(verbalData, "models", "ggml-small.bin"),
  );
  symlinkSync(
    path.join(ENGINE_ROOT, "models", "typhoon-asr-realtime"),
    path.join(verbalData, "models", "typhoon-asr-realtime"),
  );

  const name = language === "th" ? "Script First Thai" : "Script First English";
  const projectRoot = path.join(home, language === "th" ? "script-th" : "script-en");
  mkdirSync(projectRoot, { recursive: true });

  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    HOME: home,
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    VERBAL_ASR: "local",
  };
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;
  delete env.VERBAL_ASR_LANGUAGE;

  const serverLog = [];
  const server = spawn(process.execPath, ["dist/standalone/server.js"], {
    cwd: path.join(REPO, "apps/web"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => serverLog.push(String(chunk)));
  server.stderr.on("data", (chunk) => serverLog.push(String(chunk)));

  let browser = null;
  const actions = [];
  const act = async (label, run) => {
    actions.push(label);
    await run();
  };
  try {
    await waitForServer(base);
    await api(base, "POST", "/api/projects", { root: projectRoot, name });
    await api(base, "PATCH", "/api/projects", { root: projectRoot, language });
    const emptyStoryboard = await api(
      base,
      "GET",
      `/api/storyboard?root=${encodeURIComponent(projectRoot)}`,
    );
    await api(base, "PUT", "/api/storyboard", {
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
            props: { title: name },
          },
        ],
      },
    });

    browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: [
        "--no-sandbox",
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${fixture.audioPath}`,
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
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

    // The fake clock lets the beat-jump check freeze the prompter, as the old
    // Reread check did. It runs at the normal rate unless paused.
    await page.clock.install();
    await page.clock.resume();
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await openProject(page, name);

    await page.getByRole("button", { name: "Ingest", exact: true }).click();
    await page.getByRole("button", { name: "Record", exact: true }).click();
    const studio = page.getByRole("dialog", { name: "Studio" });
    await studio.waitFor({ timeout: 20000 });
    // The Studio auto-starts its preview, and Chrome's fake audio file starts
    // with that first stream. The file keeps running when the preview stops.
    const studioOpenWall = Date.now();
    await studio.getByRole("textbox", { name: "Script" }).fill(fixture.scriptText);

    // Stop the auto-started preview so the fake audio device opens at Record,
    // which makes the audio offset just the countdown. No control after Stop.
    await page.waitForFunction(
      () => {
        const video = document.querySelector('[data-testid="studio-video"]');
        return video !== null && video.srcObject !== null;
      },
      undefined,
      { timeout: 20000 },
    );
    const camera = studio.getByRole("combobox", { name: /Camera/ }).first();
    await until(
      async () => (await camera.locator("option").count()) > 1,
      "the fake camera did not enumerate",
      20000,
    );
    const cameraId = await camera.locator("option").nth(1).getAttribute("value");
    await camera.selectOption(cameraId);
    await studio.getByText("Camera preview is off").waitFor({ timeout: 15000 });

    const recordWall = Date.now();
    await studio.getByRole("button", { name: "Record", exact: true }).click();
    await page.locator('[data-recording-started="true"]').waitFor({ timeout: 30000 });
    const recordingWall = Date.now();
    // The fixture audio has been playing since the Studio's first preview.
    const offset = (recordingWall - studioOpenWall) / 1000;
    console.log(`[${language}] recording started, press offset ${offset.toFixed(2)}s`);

    let checkedJump = false;
    for (const press of fixture.presses) {
      const target = fixture.starts[press.label] - MARKER_CENTER - offset;
      assert(target > 0, `marker ${press.label} is before the recording start`);
      const at = recordingWall + target * 1000;
      if (!checkedJump && press.key === "N") {
        await sleepUntil(at);
        const clockNow = await page.evaluate(() => Date.now());
        await page.clock.pauseAt(clockNow + 25);
        await page.keyboard.press("KeyN");
        const distance = await guideDistance(page, "b1");
        assert(distance <= 4, `beat 2 is ${distance.toFixed(2)}px from the reading guide`);
        checkedJump = true;
        await page.clock.resume();
        console.log(`[${language}] beat 2 to guide ${distance.toFixed(2)}px after Next`);
      } else {
        await sleepUntil(at);
        await page.keyboard.press(press.key === "N" ? "KeyN" : "KeyR");
      }
    }
    assert(checkedJump, "no Next press was available for the guide check");

    await sleepUntil(recordingWall + (fixture.durationSeconds - offset + 1.0) * 1000);
    const stopWall = Date.now();
    await studio.getByRole("button", { name: "Stop", exact: true }).click();

    // The draft runs by itself and opens Edit. Nothing here is a user action.
    const outcome = await Promise.race([
      studio.waitFor({ state: "detached", timeout: 300000 }).then(() => "edit"),
      studio
        .getByText(/Draft failed/)
        .waitFor({ timeout: 300000 })
        .then(() => "failed"),
    ]);
    if (outcome === "failed") {
      const text = (await studio.textContent()) ?? "";
      throw new Error(`the draft failed: ${text.slice(0, 400)}`);
    }
    await page
      .getByRole("button", { name: "Edit", exact: true })
      .and(page.locator('[aria-current="page"]'))
      .waitFor({ timeout: 30000 });
    const cards = page.locator(".review-cards");
    await cards.waitFor({ timeout: 60000 });
    await cards.locator(".review-card").first().waitFor({ timeout: 60000 });
    const reasonText = (await cards.textContent()) ?? "";
    assert(
      !reasonText.includes("The draft needs no decisions"),
      "expected the wrong-number review card",
    );
    const cardsReadyWall = Date.now();
    console.log(`[${language}] cards: ${(await cards.locator(".review-card__reasons").allTextContents()).join(" | ")}`);

    // S6-A01: prove the recording outcomes from stored data. These reads are
    // not user actions, so none of them goes through act().
    const db = new DatabaseSync(path.join(projectRoot, "project.db"), { readOnly: true });
    let take;
    let sourceRow;
    let markers;
    try {
      take = db.prepare("SELECT id, recorded_seconds, source_id FROM takes LIMIT 1").get();
      sourceRow =
        take === undefined || take.source_id === null
          ? undefined
          : db.prepare("SELECT path FROM sources WHERE id = ?").get(take.source_id);
      markers = db
        .prepare("SELECT seq, kind, beat_id, attempt, recorded_seconds FROM take_markers ORDER BY seq")
        .all();
    } finally {
      db.close();
    }
    assert(take !== undefined, "the take was not stored");
    assert(sourceRow !== undefined, "the take's source was not stored");
    const expectedMarkers = fixture.presses.length + 1;
    assert(
      markers.length === expectedMarkers,
      `expected ${expectedMarkers} markers (start + ${fixture.presses.length} keys), got ${markers.length}: ${JSON.stringify(markers)}`,
    );
    const retryMarker = markers.find((marker) => marker.kind === "retry");
    assert(
      retryMarker !== undefined &&
        retryMarker.beat_id === fixture.retried.beatId &&
        retryMarker.attempt === 2,
      `expected a Retry marker for ${fixture.retried.beatId} attempt 2, got ${JSON.stringify(retryMarker)}`,
    );

    const sequence = await api(
      base,
      "GET",
      `/api/sequence?root=${encodeURIComponent(projectRoot)}`,
    );
    const items = sequence.items;

    // Align the rendered fixture WAV to the recorded source audio with an
    // amplitude-envelope correlation over independent speech windows. Nothing
    // from the sequence, the chosen attempt or the ASR word times is used.
    const frameSamples = 160;
    const frameSeconds = 0.01;
    const sourceFile = path.join(projectRoot, String(sourceRow.path));
    assert(existsSync(sourceFile), `the recorded source is missing: ${sourceFile}`);
    const fixtureEnvelope = rmsEnvelope(pcmSamples(fixture.audioPath), frameSamples);
    const sourceEnvelope = rmsEnvelope(pcmSamples(sourceFile), frameSamples);
    const fixtureSpeech = speechRegions(fixtureEnvelope, frameSeconds, {
      thresholdRatio: 0.02,
    });
    const regionsInside = (range) =>
      fixtureSpeech.filter((region) => region.end > range.start && region.start < range.end);
    // Each planned speech span is one independent, non-repeated window. The
    // whole span (words and their pauses) is a distinctive envelope pattern.
    const windows = fixture.alignRanges.map((range) => {
      const regions = regionsInside(range);
      assert(
        regions.length > 0,
        `no speech energy in the alignment range ${range.start}-${range.end}`,
      );
      return range;
    });
    const alignment = alignEnvelopes({
      source: sourceEnvelope,
      fixture: fixtureEnvelope,
      frameSeconds,
      windows,
      minScore: 0.6,
      minMargin: 0.05,
      separationSeconds: 1,
    });
    const alignmentOffset = alignment.offsetSeconds;
    const toSource = (region) => [region.start - alignmentOffset, region.end - alignmentOffset];
    const spoiledRegions = regionsInside(fixture.retried.spoiled).map(toSource);
    const goodRegions = regionsInside(fixture.retried.good).map(toSource);
    assert(spoiledRegions.length > 0, "no spoiled speech energy in its planned range");
    assert(goodRegions.length > 0, "no good speech energy in its planned range");
    const evidence = attemptEvidence({ spoiledRegions, goodRegions, items });
    console.log(
      `[${language}] independent alignment: offset ${alignmentOffset.toFixed(3)}s from ${alignment.windows
        .map(
          (window) =>
            `${window.startSeconds}-${window.endSeconds}s score ${window.score.toFixed(2)} (second ${window.secondScore.toFixed(2)})`,
        )
        .join("; ")}`,
    );
    console.log(
      `[${language}] speech evidence: spoiled ${evidence.spoiled.total.toFixed(3)}s, ${(evidence.spoiled.removedRatio * 100).toFixed(1)}% removed / ${(evidence.spoiled.keptRatio * 100).toFixed(1)}% kept; good ${evidence.good.total.toFixed(3)}s, ${(evidence.good.keptRatio * 100).toFixed(1)}% kept / ${(evidence.good.removedRatio * 100).toFixed(1)}% removed`,
    );
    assert(evidence.ok, `attempt evidence failed: ${evidence.failures.join("; ")}`);

    const cardsBody = await api(
      base,
      "GET",
      `/api/takes/cards?root=${encodeURIComponent(projectRoot)}&takeId=${encodeURIComponent(take.id)}`,
    );
    const numberCards = cardsBody.cards.filter(
      (card) =>
        card.open === true && Array.isArray(card.reasons) && card.reasons.includes("number"),
    );
    assert(
      numberCards.length === 1,
      `expected one open number card, got ${numberCards.length}: ${JSON.stringify(cardsBody.cards)}`,
    );
    const numberCard = numberCards[0];
    console.log(
      `[${language}] markers: ${markers.map((marker) => `${marker.kind}:${marker.beat_id}#${marker.attempt}@${Number(marker.recorded_seconds).toFixed(2)}s`).join(" | ")}`,
    );
    console.log(
      `[${language}] plan: firstBeat ${JSON.stringify(fixture.firstBeat)} retried ${JSON.stringify(fixture.retried)}`,
    );
    console.log(
      `[${language}] stored: ${markers.length} markers (Retry ${retryMarker.beat_id} attempt ${retryMarker.attempt} at ${Number(retryMarker.recorded_seconds).toFixed(2)}s); card Beat ${numberCard.beatIndex + 1} reasons ${numberCard.reasons.join(", ")}`,
    );
    console.log(
      `[${language}] draft items: ${items.map((item) => (item.kind === "gap" ? `gap:${Number(item.seconds).toFixed(2)}` : `${item.kind}:${item.inSeconds.toFixed(2)}-${item.outSeconds.toFixed(2)}`)).join(" | ")}`,
    );
    const numberCardDom = page.locator(".review-card").filter({ hasText: "Wrong number" });
    assert(
      (await numberCardDom.count()) === 1,
      "expected exactly one card showing the Wrong number reason",
    );

    // 360 px: the page stays one viewport tall, the card list is scrolled into
    // view, and every card action is visible and reachable at its centre.
    await page.setViewportSize({ width: 360, height: 800 });
    await sleep(400);
    const pageBox = await page.evaluate(() => ({
      scrollWidth: document.scrollingElement.scrollWidth,
      scrollHeight: document.scrollingElement.scrollHeight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }));
    assert(pageBox.scrollWidth <= 360, `horizontal overflow at 360 px: ${pageBox.scrollWidth}`);
    assert(
      pageBox.scrollHeight <= pageBox.innerHeight + 1,
      `the page grows to ${pageBox.scrollHeight}px below the ${pageBox.innerHeight}px shell`,
    );

    await cards.scrollIntoViewIfNeeded();
    await sleep(200);
    const buttons = cards.locator(".review-card__actions button");
    const buttonCount = await buttons.count();
    assert(buttonCount > 0, "the card list has no action buttons");
    for (let index = 0; index < buttonCount; index += 1) {
      const button = buttons.nth(index);
      await button.scrollIntoViewIfNeeded();
      const label = (await button.textContent())?.trim() ?? "";
      assert(await button.isVisible(), `card button "${label}" is not visible`);
      const box = await button.boundingBox();
      assert(box !== null, `card button "${label}" has no box`);
      const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      assert(
        centre.x >= 0 &&
          centre.x <= pageBox.innerWidth &&
          centre.y >= 0 &&
          centre.y <= pageBox.innerHeight,
        `card button "${label}" centre is outside the viewport: ${JSON.stringify(centre)}`,
      );
      const reachable = await button.evaluate((element, point) => {
        const hit = document.elementFromPoint(point.x, point.y);
        return hit !== null && (hit === element || element.contains(hit));
      }, centre);
      assert(reachable, `card button "${label}" is covered or clipped at its centre`);
    }
    const cardBox = await cards.boundingBox();
    assert(cardBox !== null, "the card list has no box");

    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const screenshot = path.join(SCREENSHOT_DIR, `script-first-360-${language}.png`);
    const cardsScreenshot = path.join(SCREENSHOT_DIR, `script-first-360-${language}-cards.png`);
    await page.screenshot({ path: screenshot, fullPage: false });
    await cards.screenshot({ path: cardsScreenshot });
    await page.setViewportSize({ width: 1280, height: 800 });
    await sleep(200);
    console.log(
      `[${language}] 360 px: scrollWidth ${pageBox.scrollWidth}, page height ${pageBox.scrollHeight}, ${buttonCount} action buttons visible and reachable; cards ${cardBox.width.toFixed(0)}x${cardBox.height.toFixed(0)} in view`,
    );

    // Resolve the required card with Cut: a wrong number should not be kept.
    const cutButton = numberCardDom.getByRole("button", { name: "Cut", exact: true });
    assert((await cutButton.count()) === 1, "the wrong-number card must offer Cut");
    await act("Cut (wrong-number card)", () => cutButton.click());
    const decided = cards.locator(".review-cards__decided");
    await decided.waitFor({ timeout: 20000 });
    assert(
      ((await decided.textContent()) ?? "").toLowerCase().includes("cut"),
      "the decided card should say it was cut",
    );
    const cutView = await until(
      async () => {
        const view = await api(base, "GET", `/api/sequence?root=${encodeURIComponent(projectRoot)}`);
        return typeof view.undo?.label === "string" && view.undo.label.startsWith("Cut beat")
          ? view
          : null;
      },
      "the card cut did not reach the sequence",
      30000,
    );
    console.log(
      `[${language}] final items: ${cutView.items.map((item) => (item.kind === "gap" ? `gap:${Number(item.seconds).toFixed(2)}` : `${item.kind}:${item.inSeconds.toFixed(2)}-${item.outSeconds.toFixed(2)}`)).join(" | ")}`,
    );

    await act("Export mode", () =>
      page
        .getByRole("navigation", { name: "Workspace mode" })
        .getByRole("button", { name: "Export", exact: true })
        .click(),
    );
    const exportButton = page.getByRole("button", { name: "Export Video" });
    await exportButton.waitFor({ timeout: 20000 });
    await until(
      async () => !(await exportButton.isDisabled()),
      "the export button stayed disabled",
      20000,
    );
    const exportWall = Date.now();
    await act("Export Video", () => exportButton.click());
    await page.locator(".export-done").waitFor({ timeout: 300000 });
    const exportDoneWall = Date.now();
    const outputPath = ((await page.locator(".export-done__path").textContent()) ?? "").trim();
    assert(outputPath !== "", "the export did not report an output path");
    assert(existsSync(outputPath), `the export file is missing: ${outputPath}`);

    const streams = JSON.parse(
      execFileSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", outputPath],
        { encoding: "utf8" },
      ),
    );
    const kinds = (streams.streams ?? []).map((stream) => stream.codec_type);
    assert(kinds.includes("video"), `the export has no video stream: ${outputPath}`);
    assert(kinds.includes("audio"), `the export has no audio stream: ${outputPath}`);
    const exportedDuration = probeDuration(outputPath);
    assert(exportedDuration > 0, `the export has no duration: ${outputPath}`);

    assert(errors.length === 0, `browser errors:\n${errors.join("\n")}`);
    assert(
      actions.length <= 5,
      `${actions.length} actions after Stop: ${actions.join(", ")}`,
    );
    console.log(`[${language}] export: ${outputPath} (${exportedDuration.toFixed(2)}s, ${kinds.join("+")})`);
    console.log(`[${language}] actions after Stop: ${actions.length} (${actions.join(", ")})`);
    console.log(
      `[${language}] timing: fixture ${fixtureSeconds.toFixed(1)}s, record ${((stopWall - recordWall) / 1000).toFixed(1)}s, draft ${((cardsReadyWall - stopWall) / 1000).toFixed(1)}s, export ${((exportDoneWall - exportWall) / 1000).toFixed(1)}s, total ${((Date.now() - languageStarted) / 1000).toFixed(1)}s`,
    );
    return { language, actions, screenshot, outputPath, duration: exportedDuration };
  } catch (error) {
    if (serverLog.length > 0) {
      console.error(`[${language}] server log (tail):`);
      console.error(serverLog.join("").slice(-4000));
    }
    throw error;
  } finally {
    if (browser !== null) await browser.close().catch(() => undefined);
    server.kill();
    await sleep(300);
    if (process.env.E2E_KEEP !== "1") {
      rmSync(home, { recursive: true, force: true });
      rmSync(fixtureWorkspace, { recursive: true, force: true });
    }
  }
}

const missing = engineMissing();
if (missing.length > 0) {
  console.log(`script-first: SKIPPED (no local engine: ${missing.join(", ")})`);
  if (process.env.E2E_REQUIRE_ENGINE === "1") {
    console.error("script-first: FAIL (E2E_REQUIRE_ENGINE=1 and no local engine)");
    process.exit(1);
  }
  process.exit(0);
}

if (BUILD) {
  execFileSync("npm", ["run", "build"], { stdio: "inherit" });
}

const requested = process.env.E2E_DRAFT_LANG;
const languages = requested === "th" || requested === "en" ? [requested] : ["th", "en"];
const results = [];
for (const [index, language] of languages.entries()) {
  results.push(await runLanguage(language, PORT_BASE + index));
}

const completed = results.map((result) => result.language).sort().join(",");
if (results.length !== 2 || completed !== "en,th") {
  console.error(`script-first: FAIL (partial run: ${completed || "none"}; both th and en are required)`);
  process.exit(1);
}
console.log("script-first: PASS (th, en)");
for (const result of results) {
  console.log(
    `${result.language}: ${result.actions.length} actions after Stop (${result.actions.join(", ")}), 360 px ${result.screenshot}`,
  );
}
