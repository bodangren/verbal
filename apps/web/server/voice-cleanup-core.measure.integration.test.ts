/**
 * Rule 10 of spec D4 on the generated speech (plan task 1.1): the core meter of
 * `voice-cleanup-core-meter.ts` on two voices with a moving pitch and a known
 * clean original. A voice held at 120 Hz only records its numbers: the ringing
 * of the 120 Hz notch. The
 * recipe of the sounds and the noises is in the plan and in
 * `voice-cleanup-fixture.ts`. It skips only when `ffmpeg` is absent.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bandLimitHolds,
  bandLine,
  bandLosses,
  controlLosses,
  generatedSpeechWindows,
  humCheck,
  humHolds,
  judgeSource,
  median,
  pauseWindows,
  spectrumOf,
  summarize,
  windowRms,
  type CleanSource,
} from "./voice-cleanup-core-meter";
import {
  ffmpeg,
  generatedNoise,
  generatedSpeech,
  samplesOf,
  writeFloatWav,
} from "./voice-cleanup-fixture";

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const TEST_MS = 900_000;
const SOURCES = [
  { name: "speech_1_moving_120Hz", seed: 1, f0: 120 },
  { name: "speech_2_moving_200Hz", seed: 2, f0: 200 },
] as const;

function print(name: string, value: number | string): void {
  const text = typeof value === "number" && !Number.isInteger(value) ? value.toFixed(2) : value;
  process.stdout.write(`[core] ${name}=${text}\n`);
}

describe.skipIf(!hasBinary("ffmpeg"))("the core meter of the voice clean-up", () => {
  let directory = "";
  let files = 0;
  const temporary = (name: string): string => path.join(directory, `${(files += 1)}-${name}`);
  const sources: CleanSource[] = [];
  let held: CleanSource;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "verbal-voice-core-"));
    const made = async (name: string, seed: number, samples: Float32Array): Promise<CleanSource> => {
      const file = temporary("speech.wav");
      await writeFloatWav(file, samples);
      const speech = generatedSpeechWindows(windowRms(samples));
      return { name, file, samples, speech, noiseSeed: 100 * seed + 1 };
    };
    for (const { name, seed, f0 } of SOURCES) {
      sources.push(await made(name, seed, generatedSpeech(seed, f0)));
    }
    held = await made("speech_1_held_120Hz", 1, generatedSpeech(1, 120, { held: true }));
  }, TEST_MS);

  afterAll(async () => {
    if (directory !== "") await rm(directory, { recursive: true, force: true });
  }, TEST_MS);

  it("makes speech at -20 dBFS with pauses of digital silence", () => {
    for (const source of [...sources, held]) {
      const levels = windowRms(source.samples);
      const speechLevel = median(source.speech.map((window) => levels[window]!));
      const share = pauseWindows(levels).length / levels.length;
      const peak = source.samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
      print(`${source.name}.pause_share`, share);
      print(`${source.name}.peak_dBFS`, 20 * Math.log10(peak));
      expect(speechLevel).toBeCloseTo(-20, 1);
      expect(share).toBeGreaterThan(0.05);
      // The FLAC of the clean holds 16 bits, so a higher peak would clip.
      expect(peak).toBeLessThan(1);
    }
  });

  it(
    "hears a cut of the high bands, and no loss in a change of level",
    async () => {
      for (const source of sources) {
        const dull = temporary("lowpass.wav");
        await ffmpeg(["-y", "-i", source.file, "-af", "lowpass=f=3000", "-c:a", "pcm_f32le", dull]);
        const { self, lowpass } = controlLosses(source, await samplesOf(dull));
        expect(self.flat().every((loss) => loss === 0), `${source.name}: itself`).toBe(true);
        print(`${source.name}.control.lowpass_3k`, bandLine(lowpass));
        expect(bandLimitHolds(lowpass), `${source.name}: lowpass`).toBe(false);

        const quiet = temporary("quiet.wav");
        await ffmpeg(["-y", "-i", source.file, "-af", "volume=-9dB", "-c:a", "pcm_f32le", quiet]);
        const lower = summarize(
          bandLosses(spectrumOf(source.samples), spectrumOf(await samplesOf(quiet)), source.speech),
        );
        print(`${source.name}.control.all_9dB_quieter`, bandLine(lower));
        expect(bandLimitHolds(lower), `${source.name}: a change of level`).toBe(true);
      }
    },
    TEST_MS,
  );

  it(
    "judges the hum by its fall, by what is left, and never louder",
    async () => {
      // A fall of 15 dB; a small fall that nobody hears; a small fall that is heard; louder.
      expect(humHolds(-15, 20)).toBe(true);
      expect(humHolds(-5, 45)).toBe(true);
      expect(humHolds(-5, 44.9)).toBe(false);
      expect(humHolds(1.1, 60)).toBe(false);
      // The noisy input against itself: hum at 20 dB below the speech is heard.
      const source = sources[0]!;
      const noise = generatedNoise("fan", source.noiseSeed + 2, source.samples.length);
      const noisy = temporary("noisy.wav");
      await writeFloatWav(noisy, source.samples.map((value, index) => value + noise[index]! * 0.01));
      const same = await humCheck(noisy, noisy, pauseWindows(windowRms(source.samples)), source.speech);
      print(`${source.name}.control.hum_of_the_input`, `change ${same.change.toFixed(2)} dB, left ${same.below.toFixed(2)} dB below`);
      expect(same.change).toBe(0);
      expect(same.holds).toBe(false);
    },
    TEST_MS,
  );

  it(
    "records the ringing of the notches with a voice held at 120 Hz",
    async () => {
      // No limit: the numbers are on the lines of the meter.
      await judgeSource(held, false, temporary, print);
    },
    TEST_MS,
  );

  it.each(SOURCES.map(({ name }, at) => [name, at] as const))(
    "keeps the bands of clean %s, and takes out the hum of the fan",
    async (_name, at) => {
      const { failed } = await judgeSource(sources[at]!, true, temporary, print);
      expect(failed, "limits of form C that do not hold").toEqual([]);
    },
    TEST_MS,
  );
});
