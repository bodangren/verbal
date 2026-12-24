/**
 * Rule 10 of spec D4 on private recordings, on this machine only (plan task
 * 1.1), with the core meter of `voice-cleanup-core-meter.ts`.
 *
 * It skips unless `VERBAL_VOICE_MEASURE` names a folder with `videos.txt`: the
 * absolute paths of private recordings, one on each line. It prints numbers and
 * recording indexes only: no word and no file name. It leaves no scratch file.
 *
 * - A recording is the 120 s from the middle of a file, as a FLAC (48 kHz,
 *   16 bit). A file shorter than 120 s is not used.
 * - Its speech windows are the windows of `S` (D3d).
 * - A recording whose 50 ms windows are -90 dBFS or less in 5 % of the cases or
 *   more also takes the noise cases. Each recording takes the no-noise limit.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bandLimitHolds,
  bandLine,
  controlLosses,
  judgeSource,
  pauseWindows,
  windowRms,
  type CleanSource,
} from "./voice-cleanup-core-meter";
import {
  buildVoiceScratchArgs,
  CALL_MS,
  ffmpeg,
  measureRecording,
  samplesOf,
} from "./voice-cleanup-fixture";

const folder = process.env.VERBAL_VOICE_MEASURE;
const execute = promisify(execFile);
const TEST_MS = 3_600_000;
const EXCERPT_SECONDS = 120;
const LEAST_RECORDINGS = 3;
const SILENT_PAUSE_SHARE = 0.05;

function print(name: string, value: number | string): void {
  const text = typeof value === "number" && !Number.isInteger(value) ? value.toFixed(2) : value;
  process.stdout.write(`[core] ${name}=${text}\n`);
}

describe.skipIf(folder === undefined)("the core meter on private recordings", () => {
  let directory = "";
  let files = 0;
  const temporary = (name: string): string => path.join(directory, `${(files += 1)}-${name}`);

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-voice-speech-"));
  });

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  }, TEST_MS);

  /** The middle 120 s of one file, or `null` for a shorter file. An error names no file. */
  async function excerpt(original: string, index: number): Promise<string | null> {
    try {
      const { stdout } = await execute(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", `file:${original}`],
        { timeout: CALL_MS, killSignal: "SIGKILL" },
      );
      const seconds = Number.parseFloat(stdout);
      print(`recording_${index}.seconds`, seconds);
      if (!(seconds >= EXCERPT_SECONDS)) return null;
      const file = temporary("excerpt.flac");
      const args = buildVoiceScratchArgs(original, file);
      const at = args.indexOf("-i");
      args.splice(at, 0, "-ss", ((seconds - EXCERPT_SECONDS) / 2).toFixed(3), "-t", `${EXCERPT_SECONDS}`);
      await ffmpeg(args);
      return file;
    } catch {
      throw new Error(`recording ${index} could not be read`);
    }
  }

  it(
    "keeps the bands of each recording",
    async () => {
      const paths = (await readFile(path.join(folder!, "videos.txt"), "utf8"))
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");

      const failed: string[] = [];
      let used = 0;
      for (const [at, original] of paths.entries()) {
        const index = at + 1;
        const name = `recording_${index}`;
        const file = await excerpt(original, index);
        if (file === null) {
          print(`${name}.used`, "no, shorter than 120 s");
          continue;
        }
        const measured = await measureRecording(file);
        // The meter reads one channel; the recordings of the list are mono.
        expect(measured.channels, `${name} channels`).toBe(1);
        const samples = await samplesOf(file);
        const levels = windowRms(samples);
        const share = pauseWindows(levels).length / levels.length;
        print(`${name}.digital_silence_share`, share);
        const source: CleanSource = {
          name,
          file,
          samples,
          speech: measured.speechWindows,
          noiseSeed: 1000 + 10 * index,
        };

        const dull = temporary("lowpass.wav");
        await ffmpeg(["-y", "-i", `file:${file}`, "-af", "lowpass=f=3000", "-c:a", "pcm_f32le", dull]);
        const { self, lowpass } = controlLosses(source, await samplesOf(dull));
        await rm(dull);
        expect.soft(self.flat().every((loss) => loss === 0), `${name}: itself`).toBe(true);
        print(`${name}.control.lowpass_3k`, bandLine(lowpass));
        expect.soft(bandLimitHolds(lowpass), `${name}: a lowpass at 3 kHz`).toBe(false);

        const result = await judgeSource(source, share >= SILENT_PAUSE_SHARE, temporary, print);
        failed.push(...result.failed);
        await rm(file);
        used += 1;
      }
      expect(used, "recordings of 120 s or more").toBeGreaterThanOrEqual(LEAST_RECORDINGS);
      expect(failed, "limits of form C that do not hold").toEqual([]);
    },
    TEST_MS,
  );
});
