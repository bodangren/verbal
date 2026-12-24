import { describe, expect, it } from "vitest";
import { findSoundGaps, type SoundFrame } from "./sound-gaps";

const RATE = 48_000;
const SIZE = 1024;

/** `count` frames; `late(index)` is how many samples late a frame says it is. */
function frames(count: number, late: (index: number) => number): SoundFrame[] {
  return Array.from({ length: count }, (_value, index) => ({
    time: (index * SIZE + late(index)) / RATE,
    samples: SIZE,
  }));
}

/** Up to 8 ms either way, from one frame to the next too; the same on every run. */
const jitter = (index: number): number => ((index * (index * 37 + 7919) + 384) % 769) - 384;
const gapAt = (at: number, size: number) => (index: number) => (index >= at ? size : 0);

/** Numbers from 0 to 1 that are the same on every run. */
function seeded(seed: number): () => number {
  let state = seed % 2147483647 || 1;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}

function gauss(random: () => number): number {
  const radius = Math.max(random(), 1e-12);
  return Math.sqrt(-2 * Math.log(radius)) * Math.cos(2 * Math.PI * random());
}

const SIZES = {
  flac1024: () => 1024,
  opus960: () => 960,
  opus120: () => 120,
  first448: (index: number) => (index === 0 ? 448 : 1024),
} as const;

/** The seconds that a clock adds to the true time of a frame. */
const NOISE: Record<string, (random: () => number, index: number, samples: number) => number> = {
  exact: () => 0,
  ms: () => 0,
  jitter: (_random, index, samples) => (jitter(index) + samples * 1e-4) / RATE,
  rjitter: (random, _index, samples) => ((random() * 2 - 1) * 384 + samples * 1e-4) / RATE,
  gauss1: (random) => gauss(random) * 0.001,
  gauss2: (random) => gauss(random) * 0.002,
  gauss4: (random) => gauss(random) * 0.004,
  gauss50: (random) => gauss(random) * 0.05,
  unif30: (random) => (random() * 2 - 1) * 0.03,
  unif100: (random) => (random() * 2 - 1) * 0.1,
};

/** Silence of `samples` belongs before frame `frame`. */
type Hole = { frame: number; samples: number };

type Source = {
  count: number;
  size?: keyof typeof SIZES;
  holes?: readonly Hole[];
  clock?: string;
  seed?: number;
  /** The clock is exact before this frame. */
  noiseFrom?: number;
};

/** The frames of a source, with their times as ffprobe prints them. */
function build({ count, size = "flac1024", holes = [], clock = "exact", seed = 1, noiseFrom = 0 }: Source): SoundFrame[] {
  const random = seeded(seed * 7919 + 17);
  const missing = new Map<number, number>();
  for (const hole of holes) missing.set(hole.frame, (missing.get(hole.frame) ?? 0) + hole.samples);
  let samples = 0;
  let extra = 0;
  let noiseStart: number | null = null;
  return Array.from({ length: count }, (_value, index) => {
    extra += missing.get(index) ?? 0;
    let time = (samples + extra) / RATE;
    if (clock === "ms") time = Math.round(time * 1000) / 1000;
    if (index >= noiseFrom) {
      noiseStart ??= samples;
      time += NOISE[clock]!(random, index, samples - noiseStart);
    }
    const frame = { time: Math.round(time * 1e6) / 1e6, samples: SIZES[size](index) };
    samples += frame.samples;
    return frame;
  });
}

/** What the search found, against the true holes. */
function judge(list: readonly SoundFrame[], holes: readonly Hole[]) {
  const frameAt = new Map<number, number>();
  let samples = 0;
  for (const [index, frame] of list.entries()) {
    frameAt.set(samples, index);
    samples += frame.samples;
  }
  const wanted = new Map<number, number>();
  for (const hole of holes) wanted.set(hole.frame, (wanted.get(hole.frame) ?? 0) + hole.samples);
  const found = findSoundGaps(list).map((gap) => ({ frame: frameAt.get(gap.at)!, samples: gap.samples }));
  const right = found.filter((gap) => wanted.has(gap.frame));
  return {
    places: found.map((gap) => gap.frame),
    wrong: found.length - right.length,
    missed: wanted.size - new Set(right.map((gap) => gap.frame)).size,
    holes: wanted.size,
    errorMs: Math.max(0, ...right.map((gap) => (Math.abs(gap.samples - wanted.get(gap.frame)!) / RATE) * 1000)),
  };
}

const row = (from: number, count: number, apart: number, samples = 480): Hole[] =>
  Array.from({ length: count }, (_value, index) => ({ frame: from + index * apart, samples }));

describe("findSoundGaps", () => {
  it("finds nothing in times that follow the samples", () => {
    expect(findSoundGaps(frames(500, () => 0))).toEqual([]);
    expect(findSoundGaps([])).toEqual([]);
  });

  it("finds nothing in times that jitter by 8 ms either way", () => {
    expect(findSoundGaps(frames(9375, jitter))).toEqual([]);
  });

  it("finds nothing in times that drift and jitter", () => {
    expect(findSoundGaps(frames(9375, (index) => jitter(index) + (index * SIZE) / 10_000))).toEqual([]);
  });

  it("finds nothing in times rounded to whole milliseconds", () => {
    const rounded = frames(500, () => 0).map((frame) => ({ ...frame, time: Math.round(frame.time * 1000) / 1000 }));

    expect(findSoundGaps(rounded)).toEqual([]);
  });

  it("finds each hole at its place, to the sample", () => {
    const late = (index: number) => gapAt(48, 456)(index) + gapAt(60, 4800)(index);

    expect(findSoundGaps(frames(300, late))).toEqual([
      { at: 48 * SIZE, samples: 456 },
      { at: 60 * SIZE, samples: 4800 },
    ]);
  });

  it("finds a hole next to either end", () => {
    expect(findSoundGaps(frames(100, gapAt(1, 2400)))).toEqual([{ at: SIZE, samples: 2400 }]);
    expect(findSoundGaps(frames(100, gapAt(98, 2400)))).toEqual([{ at: 98 * SIZE, samples: 2400 }]);
  });

  it("leaves a move of 4 ms or less, and a short late run that returns, alone", () => {
    expect(findSoundGaps(frames(300, gapAt(100, 192)))).toEqual([]);
    expect(findSoundGaps(frames(300, (index) => (index >= 100 && index < 103 ? 4800 : 0)))).toEqual([]);
  });

  it("does not cut where the times move earlier", () => {
    expect(findSoundGaps(frames(300, gapAt(100, -4800)))).toEqual([]);
  });
});

describe("findSoundGaps on a clock that is exact or rounded to 1 ms", () => {
  const count = 3000;
  const HOLES: Record<string, Hole[]> = {
    "one hole": row(700, 1, 0),
    "3 holes on frames next to each other": row(700, 3, 1),
    "5 holes 5 frames apart": row(700, 5, 5),
    "2 holes 30 frames apart": row(700, 2, 30),
    "5 holes 60 frames apart": row(700, 5, 60),
    "holes at frames 1 and 2": row(1, 2, 1),
    "holes at frames n-3 and n-2": row(count - 3, 2, 1),
    "a 5 ms hole": row(900, 1, 0, 240),
    "a 3 s hole with 10 ms at the next frame": [
      { frame: 900, samples: 144_000 },
      { frame: 901, samples: 480 },
    ],
  };
  const late = (from: number, to: number, seconds: number) => (list: SoundFrame[]) =>
    list.map((frame, index) => (index >= from && index < to ? { ...frame, time: frame.time + seconds } : frame));
  const NO_HOLE: Record<string, { holes: Hole[]; change?: (list: SoundFrame[]) => SoundFrame[] }> = {
    "a move of exactly 192 samples": { holes: row(900, 1, 0, 192) },
    "one frame 20 ms late": { holes: [], change: late(900, 901, 0.02) },
    "one frame 20 ms early": { holes: [], change: late(900, 901, -0.02) },
    "3 frames 50 ms late": { holes: [], change: late(900, 903, 0.05) },
    "each 7th frame 10 ms late": {
      holes: [],
      change: (list) => list.map((frame, index) => (index % 7 === 3 ? { ...frame, time: frame.time + 0.01 } : frame)),
    },
    "a hole before the last frame": { holes: row(count - 1, 1, 0) },
  };

  for (const size of Object.keys(SIZES) as (keyof typeof SIZES)[]) {
    for (const clock of ["exact", "ms"]) {
      it(`places each hole, ${size} frames, ${clock} clock`, () => {
        for (const [name, holes] of Object.entries(HOLES)) {
          const found = judge(build({ count, size, clock, holes }), holes);

          expect([found.wrong, found.missed], `${name}: wrong and missed`).toEqual([0, 0]);
          expect(found.errorMs, `${name}: size error in ms`).toBeLessThanOrEqual(0.7);
        }
      });

      it(`finds no hole where there is none, ${size} frames, ${clock} clock`, () => {
        for (const [name, { holes, change }] of Object.entries(NO_HOLE)) {
          const list = build({ count, size, clock, holes });

          expect(judge(change === undefined ? list : change(list), []).places, name).toEqual([]);
        }
      });

      it(`fills only the hole after an odd late time, ${size} frames, ${clock} clock`, () => {
        const list = late(900, 901, 0.03)(build({ count, size, clock, holes: row(901, 1, 0) }));

        expect(judge(list, row(901, 1, 0))).toMatchObject({ places: [901], wrong: 0 });
      });
    }
  }

  it("finds a row of 30 or 40 holes, and reads a row of 60 as jitter", () => {
    for (const length of [30, 40]) {
      const holes = row(900, length, 1);

      expect(judge(build({ count, clock: "ms", holes }), holes), `${length} holes`).toMatchObject({ wrong: 0, missed: 0 });
    }
    expect(judge(build({ count, clock: "ms", holes: row(900, 60, 1) }), []).places, "60 holes").toEqual([]);
  });
});

describe("findSoundGaps on a clock that jitters", () => {
  const count = 9375;
  const on = (holes: Hole[]) => judge(build({ count, clock: "jitter", holes }), holes);

  it("leaves a 10 ms hole closed", () => {
    expect(on(row(3000, 1, 0)).places).toEqual([]);
  });

  it("fills a hole of 40 ms, 100 ms or 3 s at its place", () => {
    for (const samples of [1920, 4800, 144_000]) {
      const found = on(row(3000, 1, 0, samples));

      expect(found.places, `${samples} samples`).toEqual([3000]);
      expect(found.errorMs, `${samples} samples: size error in ms`).toBeLessThanOrEqual(3);
    }
  });

  it("leaves 100 ms holes closed when they are 5 frames apart, and fills them 30 apart", () => {
    expect(on(row(3000, 5, 5, 4800)).places).toEqual([]);
    expect(on(row(3000, 5, 30, 4800)).places).toEqual([3000, 3030, 3060, 3090, 3120]);
  });

  it("fills nothing outside the true places when only the second half jitters", () => {
    const cases: Hole[][] = [
      [1000, 1001, 1030, 6000, 6030].map((frame) => ({ frame, samples: 480 })),
      [1000, 1005, 6000, 6060].map((frame) => ({ frame, samples: 4800 })),
      row(4700, 1, 0, 4800),
    ];
    for (const holes of cases) {
      const found = judge(build({ count, clock: "jitter", noiseFrom: 4700, holes }), holes);

      expect(found.wrong, JSON.stringify(holes)).toBe(0);
    }
  });

  it("finds no hole in one hour of noisy times with no missing sample", () => {
    for (const clock of ["gauss1", "gauss2", "gauss4", "gauss50", "unif30", "unif100"]) {
      expect(findSoundGaps(build({ count: 168_750, clock, seed: 5 })), clock).toEqual([]);
    }
  });
});

/** 300 sources with bursts of holes, the same on every run. */
function bursts(seedBase: number, clocks: readonly string[]) {
  const total = { holes: 0, wrong: 0, missed: 0 };
  for (let seed = 1; seed <= 300; seed += 1) {
    const random = seeded(seed * 104729 + seedBase);
    const sizes = ["flac1024", "flac1024", "opus960", "opus120", "first448"] as const;
    const size = sizes[Math.floor(random() * sizes.length)]!;
    const count = 500 + Math.floor(random() * 5000);
    const holes: Hole[] = [];
    const groups = 1 + Math.floor(random() * 4);
    for (let group = 0; group < groups; group += 1) {
      let frame = 1 + Math.floor(random() * (count - 1));
      const length = 2 + Math.floor(random() * 9);
      const apart = [1, 2, 5, 30, 60][Math.floor(random() * 5)]!;
      for (let index = 0; index < length && frame < count; index += 1) {
        holes.push({ frame, samples: random() < 0.05 ? 144_000 : Math.round(240 + random() * 9360) });
        frame += Math.max(1, Math.round(apart * (0.5 + random())));
      }
    }
    if (seed % 7 === 0) holes.push({ frame: 1, samples: 960 });
    if (seed % 11 === 0) holes.push({ frame: count - 1, samples: 960 });
    const found = judge(build({ count, size, clock: clocks[seed % clocks.length]!, holes, seed }), holes);
    total.holes += found.holes;
    total.wrong += found.wrong;
    total.missed += found.missed;
  }
  return total;
}

describe("findSoundGaps on bursts of holes", () => {
  it("puts no silence at a wrong place and misses at most 1 % on a good clock", () => {
    expect(bursts(1, ["exact", "ms"])).toEqual({ holes: 4356, wrong: 0, missed: 29 });
  });

  it("puts no silence at a wrong place on a clock that jitters", () => {
    const total = bursts(2, ["jitter", "rjitter"]);

    expect(total.wrong, "holes at a wrong place").toBe(0);
    // Small and close holes stay closed there; the others are filled.
    expect(total.holes - total.missed).toBeGreaterThan(1000);
  });

  it("reads each frame a fixed number of times, whatever the number of holes", () => {
    const count = 168_750;
    const holes = Array.from({ length: 5000 }, (_value, index) => ({
      frame: Math.floor(((index + 1) * count) / 5001),
      samples: 480,
    }));
    const work = { values: 0 };

    const found = findSoundGaps(build({ count, clock: "ms", holes }), work);

    expect(found).toHaveLength(5000);
    expect(work.values).toBeGreaterThanOrEqual(count - 1);
    expect(work.values).toBeLessThanOrEqual(3 * count);
  });
});

/** `count` frames of `size` samples whose times are `off(index)` samples from the sample count. */
function shifted(count: number, size: number, clock: "exact" | "ms", off: (index: number) => number): SoundFrame[] {
  return Array.from({ length: count }, (_value, index) => {
    const time = (index * size + off(index)) / RATE;
    const printed = clock === "ms" ? Math.round(time * 1000) / 1000 : time;
    return { time: Math.round(printed * 1e6) / 1e6, samples: size };
  });
}

/** `samples` added to the times of frames `from` to before `to`. */
const during = (from: number, to: number, samples: number) => (index: number) =>
  index >= from && index < to ? samples : 0;
const sum =
  (...moves: ((index: number) => number)[]) =>
  (index: number): number =>
    moves.reduce((total, move) => total + move(index), 0);

describe("findSoundGaps when times go back", () => {
  const each = (check: (size: number, clock: "exact" | "ms", name: string) => void): void => {
    for (const size of [1024, 960, 120]) {
      for (const clock of ["exact", "ms"] as const) check(size, clock, `${size} samples, ${clock}`);
    }
  };

  it("fills nothing when times go back 100 ms and return", () => {
    each((size, clock, name) => {
      for (const length of [4, 5, 10, 50]) {
        const list = shifted(200, size, clock, during(100, 100 + length, -4800));

        expect(findSoundGaps(list), `${name}, ${length} frames`).toEqual([]);
      }
    });
  });

  it("fills nothing when times go back or return in two parts", () => {
    each((size, clock, name) => {
      const twoBack = sum(during(100, 120, -2880), during(120, 150, -4800));
      const twoReturns = sum(during(100, 150, -4800), during(150, 170, -1920));

      expect(findSoundGaps(shifted(200, size, clock, twoBack)), `${name}, two parts back`).toEqual([]);
      expect(findSoundGaps(shifted(200, size, clock, twoReturns)), `${name}, two returns`).toEqual([]);
    });
  });

  it("fills only what a later rise adds to a lasting fall", () => {
    const list = shifted(400, SIZE, "exact", sum(during(100, 400, -2400), during(300, 400, 4800)));

    expect(findSoundGaps(list)).toEqual([{ at: 300 * SIZE, samples: 2400 }]);
  });

  it("lets a hole after a late run that returned take the place of that run", () => {
    const run = during(100, 150, 4800);
    const hole = during(300, 500, 4800);

    expect(findSoundGaps(shifted(500, SIZE, "exact", sum(run, hole)))).toEqual([{ at: 100 * SIZE, samples: 4800 }]);
    expect(findSoundGaps(shifted(500, SIZE, "exact", sum(run, hole, during(350, 500, 4800))))).toEqual([
      { at: 100 * SIZE, samples: 4800 },
      { at: 350 * SIZE, samples: 4800 },
    ]);
  });

  it("fills nothing when times go back and return on a clock that jitters", () => {
    expect(findSoundGaps(frames(2000, sum(jitter, during(500, 600, -4800))))).toEqual([]);
  });

  it("never puts the sound later than the latest time so far asks for, on 300 random sequences", () => {
    let filled = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed * 15485863 + 3);
      const clock = ["exact", "ms", "jitter", "rjitter"][seed % 4]!;
      const size = (["flac1024", "opus960", "opus120"] as const)[Math.floor(random() * 3)]!;
      const count = 500 + Math.floor(random() * 4000);
      const holes: Hole[] = [];
      const moves: ((index: number) => number)[] = [];
      for (let event = 2 + Math.floor(random() * 8); event > 0; event -= 1) {
        const from = 1 + Math.floor(random() * (count - 1));
        const to = from + 1 + Math.floor(random() * 120);
        const samples = 240 + Math.floor(random() * 9360);
        const kind = Math.floor(random() * 4);
        if (kind === 0) holes.push({ frame: from, samples });
        else if (kind === 1) moves.push(during(from, to, -samples));
        else if (kind === 2) moves.push(during(from, to, samples));
        else moves.push(during(from, count, -samples));
      }
      const move = sum(...moves);
      const list = build({ count, size, clock, holes, seed }).map((frame, index) => ({
        ...frame,
        time: frame.time + move(index) / RATE,
      }));
      // 4 ms on a good clock. On a jittery clock, a move under 4 times the
      // median step is no break, so it is not seen: 4 times the 8 ms jitter.
      const bound = (clock === "exact" || clock === "ms" ? 0.004 : 0.032) * RATE;
      const gaps = findSoundGaps(list);
      let samples = 0;
      let silence = 0;
      let latest = 0;
      let next = 0;
      let over = 0;
      for (const frame of list) {
        latest = Math.max(latest, frame.time * RATE - samples);
        while (next < gaps.length && gaps[next]!.at <= samples) silence += gaps[next++]!.samples;
        over = Math.max(over, silence - latest - bound);
        samples += frame.samples;
      }

      filled += gaps.length;
      expect(over, `seed ${seed}, ${clock}: samples later than the bound allows`).toBe(0);
    }
    expect(filled, "the sequences hold holes to fill").toBeGreaterThan(200);
  });
});

