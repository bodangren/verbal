import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createTyphoonProvider } from "./typhoon";

const run = promisify(execFile);

/**
 * Real-model check. Skipped unless the 461 MB Typhoon model is installed, so
 * `npm run check` stays fast and offline. Run it with:
 *
 *   VERBAL_TYPHOON_MODEL=/path/to/model npx vitest run packages/ai/src/typhoon.integration.test.ts
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODEL_DIR =
  process.env.VERBAL_TYPHOON_MODEL ??
  path.join(
    process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"),
    "verbal",
    "models",
    "typhoon-asr-realtime",
  );
const SAMPLE = path.join(HERE, "..", "testdata", "thai", "common-voice-th.wav");
const EXPECTED = "มันเป็นเรื่องที่ดีที่การเดินทางย้อนเวลาไม่ได้มีอยู่จริง";

const available = ["encoder.onnx", "decoder.onnx", "vocab.json"].every((name) =>
  existsSync(path.join(MODEL_DIR, name)),
);

describe.skipIf(!available)("Typhoon ASR with the real model", () => {
  it(
    "transcribes the Common Voice Thai sample with monotonic word spans",
    async () => {
      const provider = createTyphoonProvider({
        modelDir: MODEL_DIR,
        wavPathFor: () => path.join(os.tmpdir(), `verbal-typhoon-${process.pid}.wav`),
      });

      const result = await provider.transcribe({ filePath: SAMPLE });

      expect(result.language).toBe("th");
      expect(result.text.replace(/\s+/g, "")).toBe(EXPECTED);
      expect(result.words.length).toBeGreaterThan(0);

      let previousStart = -1;
      for (const word of result.words) {
        expect(word.text.trim()).not.toBe("");
        expect(word.start).toBeGreaterThanOrEqual(0);
        expect(word.end).toBeGreaterThan(word.start);
        expect(word.end).toBeLessThanOrEqual(5.2);
        expect(word.start).toBeGreaterThanOrEqual(previousStart);
        previousStart = word.start;
      }
    },
    120_000,
  );
});

const THAI_TAKES = process.env.VERBAL_THAI_TAKES ?? path.join(os.homedir(), ".cache", "verbal-s1", "thai");
const TAKE_A = path.join(THAI_TAKES, "take-a.wav");
const TAKE_B = path.join(THAI_TAKES, "take-b.wav");
const takesAvailable = existsSync(TAKE_A) && existsSync(TAKE_B);

type Cut = { source: string; start: number; end: number } | { silence: number };

/** The spliced draft recording, before its pause. Times are seconds in the cached takes. */
const BEFORE_PAUSE: Cut[] = [
  { source: TAKE_B, start: 0.16, end: 3.6 },
  { silence: 0.4 },
  { source: TAKE_B, start: 4.16, end: 7.44 },
  { silence: 0.4 },
  { source: TAKE_B, start: 8.24, end: 8.48 },
];
const AFTER_PAUSE: Cut[] = [
  { source: TAKE_B, start: 8.48, end: 12 },
  { silence: 0.4 },
  { source: TAKE_A, start: 13.2, end: 14.08 },
  { silence: 0.4 },
  { source: TAKE_B, start: 12.48, end: 16.8 },
  { silence: 0.4 },
  { source: TAKE_A, start: 14.72, end: 17.76 },
  { silence: 0.4 },
  { source: TAKE_A, start: 18.72, end: 21.6 },
];
const PAUSE_SECONDS = 1.5;
const PAUSE_START = BEFORE_PAUSE.reduce(
  (sum, cut) => sum + ("silence" in cut ? cut.silence : cut.end - cut.start),
  0,
);
const PAUSE_END = PAUSE_START + PAUSE_SECONDS;

async function spliceAudio(workspace: string, name: string, cuts: Cut[]): Promise<string> {
  const parts: string[] = [];
  for (const [index, cut] of cuts.entries()) {
    const out = path.join(workspace, `${name}-${String(index).padStart(2, "0")}.wav`);
    if ("silence" in cut) {
      await run("ffmpeg", [
        "-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono",
        "-t", cut.silence.toFixed(3), "-c:a", "pcm_s16le", out,
      ]);
    } else {
      await run("ffmpeg", [
        "-v", "error", "-y", "-ss", cut.start.toFixed(3), "-t", (cut.end - cut.start).toFixed(3),
        "-i", cut.source, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", out,
      ]);
    }
    parts.push(out);
  }
  const list = path.join(workspace, `${name}.txt`);
  await writeFile(list, parts.map((part) => `file '${part}'\n`).join(""));
  const joined = path.join(workspace, `${name}.wav`);
  await run("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c:a", "pcm_s16le", joined]);
  return joined;
}

describe.skipIf(!available || !takesAvailable)("Typhoon ASR across a long pause", () => {
  it(
    "keeps the words after a 1.5 s pause in a spliced Thai recording",
    async () => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "verbal-typhoon-pause-"));
      try {
        const plain = await spliceAudio(workspace, "plain", [...BEFORE_PAUSE, ...AFTER_PAUSE]);
        const paused = await spliceAudio(workspace, "paused", [
          ...BEFORE_PAUSE,
          { silence: PAUSE_SECONDS },
          ...AFTER_PAUSE,
        ]);
        const provider = createTyphoonProvider({ modelDir: MODEL_DIR });

        const baseline = await provider.transcribe({ filePath: plain });
        const result = await provider.transcribe({ filePath: paused });

        expect(result.words.length).toBeGreaterThanOrEqual(baseline.words.length - 2);
        let previousStart = -1;
        for (const word of result.words) {
          expect(word.end).toBeGreaterThan(word.start);
          expect(word.start).toBeGreaterThanOrEqual(previousStart);
          previousStart = word.start;
          const insidePause = word.start < PAUSE_END - 0.1 && word.end > PAUSE_START + 0.1;
          expect(insidePause).toBe(false);
        }
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
