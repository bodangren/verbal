/**
 * The core meter of spec D4 rule 10: it compares each output of the clean-up
 * with a known clean original. No product code imports this file.
 *
 * How each number is taken (all fixed before the first number of form C):
 * - All levels are over the 50 ms windows of D3d, on one channel.
 * - The level of a band is the power of its bins (from the low edge, below the
 *   high edge) in the spectrum of the 2,400 samples with a Hann window, padded
 *   with zeros to 4,096. The level of the whole window is the power of all bins
 *   of the same spectrum. Both are scaled to the mean square of the window.
 * - A pause is a window of the clean original at -90 dBFS or less.
 * - The loss of a window in a band is the fall of the band level less the fall
 *   of the whole-window level, from the reference to the output. So a change of
 *   level is no loss. The reference is the original itself in the no-noise
 *   case, and `T` (the clean original through the same level) in a noise case.
 * - In the no-noise case each speech window counts. In a noise case a window
 *   counts when the band of the original is 6 dB or more above the band of the
 *   added noise.
 * - The limit reads the median loss of D4 rule 10 as a loss: less than 1 dB. A
 *   band that rises by 1 dB or more is printed with `RISE`.
 * - The 50 Hz hum of a fan case is `bandpass=f=50` (10 Hz wide) over the whole
 *   file, read in the pause windows only, in the output and in the noisy input.
 *   The speech level of the border is the median of the speech windows of the
 *   output.
 * - (c), the log-spectral distance: 13 bands of equal width in octaves from
 *   100 Hz to 8 kHz. The median over the speech windows of the output level
 *   less the level of `T` is taken from the output first. Then each band is
 *   floored at the speech level less 80 dB. The distance of a window is the RMS
 *   of the 13 differences; the result is the mean over the speech and the pause
 *   windows.
 */
import { rm } from "node:fs/promises";
import {
  cleanRecording,
  generatedNoise,
  LEVELS,
  NOISE_KINDS,
  NOISE_WINDOW,
  RATE,
  samplesOf,
  writeFloatWav,
  type Level,
} from "./voice-cleanup-fixture";

export const BANDS = [
  [100, 300],
  [300, 1000],
  [1000, 2000],
  [2000, 4000],
  [4000, 8000],
] as const;
export const BAND_NAMES = BANDS.map(([low, high]) => `${low}_${high}Hz`);
const HALF_OCTAVES = Array.from({ length: 13 }, (_value, index) => {
  const edge = (step: number): number => 100 * 80 ** (step / 13);
  return [edge(index), edge(index + 1)] as const;
});

export const SNRS = [20, 30, 40] as const;
const SPECTRUM = 4096;
const PAUSE_DBFS = -90;
const ABOVE_NOISE_DB = 6;
const LSD_FLOOR_DB = 80;
const FAR_DB = 10;
export const LIMIT_MEDIAN_DB = 1;
export const LIMIT_SHARE = 0.01;
export const LIMIT_HUM_DB = 15;
/** Hum this far below the speech cannot be heard (the border of rules 8 and 8b). */
const HUM_UNHEARD_DB = 45;
const HUM_LOUDER_DB = 1;
const HUM_BAND = "aformat=sample_fmts=dblp,bandpass=f=50:width_type=h:width=10";

/** An in-place radix-2 FFT; the length is a power of two. */
function fft(real: Float64Array, imaginary: Float64Array): void {
  const size = real.length;
  for (let index = 1, swapped = 0; index < size; index += 1) {
    let bit = size >> 1;
    for (; (swapped & bit) !== 0; bit >>= 1) swapped ^= bit;
    swapped ^= bit;
    if (index < swapped) {
      [real[index], real[swapped]] = [real[swapped]!, real[index]!];
      [imaginary[index], imaginary[swapped]] = [imaginary[swapped]!, imaginary[index]!];
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    for (let k = 0; k < length / 2; k += 1) {
      const cos = Math.cos((-2 * Math.PI * k) / length);
      const sin = Math.sin((-2 * Math.PI * k) / length);
      for (let start = k; start < size; start += length) {
        const other = start + length / 2;
        const re = real[other]! * cos - imaginary[other]! * sin;
        const im = real[other]! * sin + imaginary[other]! * cos;
        real[other] = real[start]! - re;
        imaginary[other] = imaginary[start]! - im;
        real[start] = real[start]! + re;
        imaginary[start] = imaginary[start]! + im;
      }
    }
  }
}

const decibels = (power: number): number => 10 * Math.log10(power + 1e-20);

/** For each 50 ms window: the level of the whole, of each band and of each half octave. */
export type Spectrum = { total: number[]; bands: number[][]; fine: number[][] };

export function spectrumOf(samples: Float32Array): Spectrum {
  const hann = Float64Array.from(
    { length: NOISE_WINDOW },
    (_value, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / NOISE_WINDOW),
  );
  const scale = SPECTRUM * hann.reduce((sum, value) => sum + value ** 2, 0);
  const bins = (edges: readonly (readonly [number, number])[]) =>
    Array.from({ length: SPECTRUM / 2 + 1 }, (_value, bin) => {
      const hertz = (bin * RATE) / SPECTRUM;
      return edges.findIndex(([low, high]) => hertz >= low && hertz < high);
    });
  const bandOfBin = bins(BANDS);
  const fineOfBin = bins(HALF_OCTAVES);
  const out: Spectrum = {
    total: [],
    bands: BANDS.map(() => []),
    fine: HALF_OCTAVES.map(() => []),
  };
  for (let start = 0; start + NOISE_WINDOW <= samples.length; start += NOISE_WINDOW) {
    const real = new Float64Array(SPECTRUM);
    const imaginary = new Float64Array(SPECTRUM);
    for (let index = 0; index < NOISE_WINDOW; index += 1) {
      real[index] = samples[start + index]! * hann[index]!;
    }
    fft(real, imaginary);
    let total = 0;
    const band = BANDS.map(() => 0);
    const fine = HALF_OCTAVES.map(() => 0);
    for (let bin = 0; bin <= SPECTRUM / 2; bin += 1) {
      const sides = bin === 0 || bin === SPECTRUM / 2 ? 1 : 2;
      const power = (sides * (real[bin]! ** 2 + imaginary[bin]! ** 2)) / scale;
      total += power;
      if (bandOfBin[bin]! >= 0) band[bandOfBin[bin]!]! += power;
      if (fineOfBin[bin]! >= 0) fine[fineOfBin[bin]!]! += power;
    }
    out.total.push(decibels(total));
    band.forEach((value, index) => out.bands[index]!.push(decibels(value)));
    fine.forEach((value, index) => out.fine[index]!.push(decibels(value)));
  }
  return out;
}

/** The RMS level of each whole 50 ms window, floored at -120 dBFS. */
export function windowRms(samples: Float32Array): number[] {
  const levels: number[] = [];
  for (let start = 0; start + NOISE_WINDOW <= samples.length; start += NOISE_WINDOW) {
    let sum = 0;
    for (let index = start; index < start + NOISE_WINDOW; index += 1) sum += samples[index]! ** 2;
    levels.push(Math.max(-120, 10 * Math.log10(sum / NOISE_WINDOW)));
  }
  return levels;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export const pauseWindows = (levels: readonly number[]): number[] =>
  levels.flatMap((value, index) => (value <= PAUSE_DBFS ? [index] : []));

/** The speech windows of the generated speech: 30 dB or less below the median window. */
export function generatedSpeechWindows(levels: readonly number[]): number[] {
  const middle = median(levels);
  return levels.flatMap((value, index) => (value >= middle - 30 ? [index] : []));
}

/** The loss of each counted window, for each band. */
export function bandLosses(
  reference: Spectrum,
  output: Spectrum,
  speech: readonly number[],
  counts: (band: number, window: number) => boolean = () => true,
): number[][] {
  return BANDS.map((_edges, band) =>
    speech
      .filter((window) => counts(band, window))
      .map(
        (window) =>
          reference.bands[band]![window]! -
          output.bands[band]![window]! -
          (reference.total[window]! - output.total[window]!),
      ),
  );
}

export type BandLoss = { count: number; median: number; share: number };

export const summarize = (losses: readonly (readonly number[])[]): BandLoss[] =>
  losses.map((values) => ({
    count: values.length,
    median: median(values),
    share: values.length === 0 ? Number.NaN : values.filter((v) => v > FAR_DB).length / values.length,
  }));

/** The band limit of rule 10. A band with no counted window proves nothing, so it fails. */
export const bandLimitHolds = (bands: readonly BandLoss[]): boolean =>
  bands.every(
    ({ count, median: middle, share }) =>
      count > 0 && middle < LIMIT_MEDIAN_DB && share <= LIMIT_SHARE,
  );

/** `count/median dB/share over 10 dB in %` for each band. */
export const bandLine = (bands: readonly BandLoss[]): string =>
  bands
    .map(
      ({ count, median: middle, share }, band) =>
        `${BAND_NAMES[band]}:${count}/${middle.toFixed(2)}/${(share * 100).toFixed(1)}` +
        `${middle <= -LIMIT_MEDIAN_DB ? "(RISE)" : ""}`,
    )
    .join(" ");

export function logSpectralDistance(
  truth: Spectrum,
  output: Spectrum,
  speech: readonly number[],
  pauses: readonly number[],
  speechLevel: number,
): number {
  const gain = median(speech.map((window) => output.total[window]! - truth.total[window]!));
  const floor = speechLevel - LSD_FLOOR_DB;
  const windows = [...speech, ...pauses];
  let sum = 0;
  for (const window of windows) {
    let squares = 0;
    for (let band = 0; band < HALF_OCTAVES.length; band += 1) {
      const difference =
        Math.max(floor, output.fine[band]![window]! - gain) -
        Math.max(floor, truth.fine[band]![window]!);
      squares += difference ** 2;
    }
    sum += Math.sqrt(squares / HALF_OCTAVES.length);
  }
  return sum / windows.length;
}

/**
 * The hum rule: the 50 Hz band falls by 15 dB or more, or what is left lies
 * 45 dB or more below the speech; and it is never more than 1 dB louder.
 */
export const humHolds = (change: number, leftBelowSpeech: number): boolean =>
  (change <= -LIMIT_HUM_DB || leftBelowSpeech >= HUM_UNHEARD_DB) && change <= HUM_LOUDER_DB;

/** The level of the 50 Hz band of one file in the given windows. */
async function humLevel(file: string, windows: readonly number[]): Promise<number> {
  const samples = await samplesOf(file, HUM_BAND);
  let sum = 0;
  for (const window of windows) {
    for (let index = window * NOISE_WINDOW; index < (window + 1) * NOISE_WINDOW; index += 1) {
      sum += samples[index]! ** 2;
    }
  }
  return 10 * Math.log10(sum / (windows.length * NOISE_WINDOW));
}

/** The hum rule of one output against its noisy input, over the pauses of the original. */
export async function humCheck(
  input: string,
  output: string,
  pauses: readonly number[],
  speech: readonly number[],
): Promise<{ change: number; below: number; holds: boolean }> {
  const levels = windowRms(await samplesOf(output));
  const left = await humLevel(output, pauses);
  const change = left - (await humLevel(input, pauses));
  const below = median(speech.map((window) => levels[window]!)) - left;
  return { change, below, holds: pauses.length > 0 && humHolds(change, below) };
}

/** A clean original: a mono file, its samples and the windows of its speech. */
export type CleanSource = {
  name: string;
  file: string;
  samples: Float32Array;
  speech: number[];
  noiseSeed: number;
};

export type CoreResult = {
  /** The names of the limits that do not hold. */
  failed: string[];
};

/**
 * Each level over one clean source, with no noise and, when `withNoise`, with
 * the four noises at 20, 30 and 40 dB below the speech level.
 */
export async function judgeSource(
  source: CleanSource,
  withNoise: boolean,
  temporary: (name: string) => string,
  print: (name: string, value: number | string) => void,
): Promise<CoreResult> {
  const failed: string[] = [];
  const original = spectrumOf(source.samples);
  const levels = windowRms(source.samples);
  const pauses = pauseWindows(levels);
  const speechLevel = median(source.speech.map((window) => levels[window]!));
  print(`${source.name}.windows`, levels.length);
  print(`${source.name}.speech_windows`, source.speech.length);
  print(`${source.name}.pause_windows`, pauses.length);
  print(`${source.name}.speech_level_dBFS`, speechLevel);

  /** One file through one level: its spectrum and its cleaned file. */
  async function clean(file: string, level: Level) {
    const output = temporary("clean.wav");
    const scratch = temporary("scratch.flac");
    const { gainDb } = await cleanRecording(file, level, scratch, output);
    await rm(scratch);
    return { output, gainDb, spectrum: spectrumOf(await samplesOf(output)) };
  }

  const truth = {} as Record<Level, Spectrum>;
  for (const level of LEVELS) {
    const cleaned = await clean(source.file, level);
    truth[level] = cleaned.spectrum;
    const bands = summarize(bandLosses(original, cleaned.spectrum, source.speech));
    const holds = bandLimitHolds(bands);
    const label = `${source.name}.no_noise.${level}`;
    print(`${label}.gain_G_dB`, cleaned.gainDb);
    print(label, `${bandLine(bands)} ${holds ? "pass" : "FAIL"}`);
    if (!holds) failed.push(label);
    await rm(cleaned.output);
  }
  if (!withNoise) return { failed };

  for (const [at, kind] of NOISE_KINDS.entries()) {
    const noise = generatedNoise(kind, source.noiseSeed + at, source.samples.length);
    for (const snr of SNRS) {
      const amplitude = 10 ** ((speechLevel - snr) / 20);
      const added = noise.map((value) => value * amplitude);
      const noisy = source.samples.map((value, index) => value + added[index]!);
      const noisyFile = temporary("noisy.wav");
      await writeFloatWav(noisyFile, noisy);
      const noisySpectrum = spectrumOf(noisy);
      const noiseSpectrum = spectrumOf(added);
      for (const level of LEVELS) {
        const cleaned = await clean(noisyFile, level);
        const label = `${source.name}.${kind}_${snr}dB.${level}`;
        const bands = summarize(
          bandLosses(
            truth[level],
            cleaned.spectrum,
            source.speech,
            (band, window) =>
              original.bands[band]![window]! >= noiseSpectrum.bands[band]![window]! + ABOVE_NOISE_DB,
          ),
        );
        const left =
          median(pauses.map((window) => cleaned.spectrum.total[window]!)) -
          median(source.speech.map((window) => cleaned.spectrum.total[window]!));
        const distance = (spectrum: Spectrum) =>
          logSpectralDistance(truth[level], spectrum, source.speech, pauses, speechLevel);
        print(`${label}.bands`, bandLine(bands));
        print(`${label}.noise_left_in_pauses_dB`, left);
        print(`${label}.lsd_output_to_T_dB`, distance(cleaned.spectrum));
        print(`${label}.lsd_input_to_T_dB`, distance(noisySpectrum));
        if (kind === "fan") {
          const hum = await humCheck(noisyFile, cleaned.output, pauses, source.speech);
          print(
            `${label}.hum50`,
            `change ${hum.change.toFixed(2)} dB, left ${hum.below.toFixed(2)} dB below the speech ` +
              `${hum.holds ? "pass" : "FAIL"}`,
          );
          if (!hum.holds) failed.push(`${label}.hum50`);
        }
        await rm(cleaned.output);
      }
      await rm(noisyFile);
    }
  }
  return { failed };
}

/** The limits of the controls: the original against itself, and a low pass at 3 kHz. */
export function controlLosses(
  source: CleanSource,
  dull: Float32Array,
): { self: number[][]; lowpass: BandLoss[] } {
  const original = spectrumOf(source.samples);
  return {
    self: bandLosses(original, original, source.speech),
    lowpass: summarize(bandLosses(original, spectrumOf(dull), source.speech)),
  };
}
