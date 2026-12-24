/**
 * Finds the holes in the sound of a step.
 *
 * Packet times are not a sample clock: they are rounded, they jitter, and they
 * drift. Following each of them adds or removes samples inside continuous
 * sound, and each such place is a click. A hole is different: the times jump
 * later and stay there. A jump counts only when it is large against the noise
 * of the clock around it.
 */

/** One decoded sound frame: when it says it starts, and how much it holds. */
export type SoundFrame = {
  /** Seconds. */
  time: number;
  samples: number;
};

/** A hole: `samples` of silence belong after the first `at` samples. */
export type SoundGap = { at: number; samples: number };

const RATE = 48_000;
/** A rise of 4 ms or less is not filled. */
const LIMIT = 0.004 * RATE;
/** The smallest step between two frames that can start a hole: 2 ms. */
const JUMP_MIN = 0.002 * RATE;
/** On a jittery clock, a jump is this many times the median step around it. */
const NOISE_K = 4;
/** The largest step of a good clock: 1.25 ms. Rounding to 1 ms gives 1 ms. */
const GOOD_STEP = 0.00125 * RATE;
/** The frames of one noise block. A block reads its two neighbours too. */
const BLOCK = 64;
/** The most frames that give the level on each side of a jump. */
const LEVEL_FRAMES = 50;
/** A plateau this short, outside both neighbours, is an odd time. */
const ODD_FRAMES = 3;
/** On a jittery clock, each side of a hole has this many frames or more. */
const MIN_PLATEAU_JITTERY = 10;

/** The frames from `from` to before `to`, with no break between them. */
type Plateau = { from: number; to: number };

/**
 * The holes of a sound, in order.
 *
 * The times are cut into plateaus at each large step. The level of a plateau is
 * the median lateness of its frames, against a clock that counts samples. A
 * rise from one plateau to the next is a hole, after it has paid back the falls
 * before it. A fall cuts nothing.
 *
 * `work` counts the values read for the medians, for the test of the cost.
 */
export function findSoundGaps(
  frames: readonly SoundFrame[],
  work: { values: number } = { values: 0 },
): SoundGap[] {
  const count = frames.length;
  if (count < 2) return [];

  const starts = new Float64Array(count);
  const late = new Float64Array(count);
  const steps = new Float64Array(count);
  let samples = 0;
  for (let index = 0; index < count; index += 1) {
    starts[index] = samples;
    late[index] = (frames[index]!.time - frames[0]!.time) * RATE - samples;
    if (index > 0) steps[index] = late[index]! - late[index - 1]!;
    samples += frames[index]!.samples;
  }

  const median = (values: ArrayLike<number>): number => {
    if (values.length === 0) return 0;
    work.values += values.length;
    const sorted = Float64Array.from(values).sort();
    const middle = sorted.length >> 1;
    return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  };

  // The noise of the clock, per block. A step between 1.25 and 2 ms, or few
  // small steps, shows that the clock of a block is not good.
  const blocks = Math.ceil(count / BLOCK);
  const own = new Float64Array(blocks);
  const unsure = new Uint8Array(blocks);
  for (let block = 0; block < blocks; block += 1) {
    const sizes: number[] = [];
    for (let index = Math.max(1, block * BLOCK); index < Math.min(count, (block + 1) * BLOCK); index += 1) {
      const size = Math.abs(steps[index]!);
      sizes.push(size);
      if (size > GOOD_STEP && size <= JUMP_MIN) unsure[block] = 1;
    }
    own[block] = median(sizes);
    const small = sizes.filter((size) => size <= GOOD_STEP).length;
    if (sizes.length > 0 && small * 4 < sizes.length) unsure[block] = 1;
  }
  // A block is as noisy as the noisiest of itself and its two neighbours.
  const noise = new Float64Array(blocks);
  const good = new Uint8Array(blocks);
  for (let block = 0; block < blocks; block += 1) {
    noise[block] = Math.max(own[block]!, own[block - 1] ?? 0, own[block + 1] ?? 0);
    good[block] = unsure[block] || unsure[block - 1] || unsure[block + 1] ? 0 : 1;
  }
  const isGood = (index: number): boolean => good[Math.floor(index / BLOCK)] === 1;
  const threshold = (index: number): number =>
    isGood(index) ? JUMP_MIN : Math.max(JUMP_MIN, NOISE_K * noise[Math.floor(index / BLOCK)]!);

  // A break is a step either way above the threshold.
  const all: Plateau[] = [];
  let from = 0;
  for (let index = 1; index <= count; index += 1) {
    if (index === count || Math.abs(steps[index]!) > threshold(index)) {
      all.push({ from, to: index });
      from = index;
    }
  }

  const levelAtStart = (plateau: Plateau): number =>
    median(late.subarray(plateau.from, Math.min(plateau.to, plateau.from + LEVEL_FRAMES)));
  const levelAtEnd = (plateau: Plateau): number =>
    median(late.subarray(Math.max(plateau.from, plateau.to - LEVEL_FRAMES), plateau.to));

  // An odd time: a short inner plateau above or below both of its neighbours.
  const plateaus: Plateau[] = [];
  for (const [at, plateau] of all.entries()) {
    const previous = plateaus.at(-1);
    const next = all[at + 1];
    if (previous !== undefined && next !== undefined && plateau.to - plateau.from <= ODD_FRAMES) {
      const before = levelAtEnd(previous);
      const after = levelAtStart(next);
      const level = levelAtStart(plateau);
      if (level > Math.max(before, after) + LIMIT || level < Math.min(before, after) - LIMIT) continue;
    }
    plateaus.push(plateau);
  }

  // Each rise above the limit is a hole at the first frame of the later plateau.
  // A fall cuts nothing, so the counted sound then lies `ahead` of its packet
  // times. A later rise pays that back first, and only the rest can be a hole.
  const gaps: SoundGap[] = [];
  let ahead = 0;
  for (let at = 1; at < plateaus.length; at += 1) {
    const before = plateaus[at - 1]!;
    const after = plateaus[at]!;
    // Below zero after a fall, or when the falls before take all of a rise.
    const rise = levelAtStart(after) - levelAtEnd(before) - ahead;
    ahead = Math.max(0, -rise);
    const jittery = !isGood(after.from);
    if (jittery && (before.to - before.from < MIN_PLATEAU_JITTERY || after.to - after.from < MIN_PLATEAU_JITTERY)) {
      continue;
    }
    // One frame at the very end cannot show that the move lasts.
    if (after.to === count && after.to - after.from === 1) continue;
    const least = jittery ? Math.max(LIMIT, threshold(after.from) / 2) : LIMIT;
    if (Math.round(rise) > least) gaps.push({ at: starts[after.from]!, samples: Math.round(rise) });
  }
  return gaps;
}
