import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVoiceDelayCache, type VoiceDelayRunner } from "./voice-delay";

// The plan gives no signature for the delay cache. Green must follow this
// smallest form:
//
// export type VoiceDelayRunner = (
//   file: string,
//   args: readonly string[],
//   options?: {
//     signal?: AbortSignal;
//     onStdout?: (chunk: string) => void;
//     onStdoutBytes?: (chunk: Buffer) => void;
//   },
// ) => Promise<void>;
//
// export type VoiceDelayCacheOptions = { dataDir: string; run: VoiceDelayRunner };
//
// export function createVoiceDelayCache(options: VoiceDelayCacheOptions): {
//   delay(input: { chain: string; signal?: AbortSignal }): Promise<number>;
// };
//
// The cache file is <dataDir>/cache/voice-delay.json: one JSON object that maps
// the SHA-256 key of the first line of `ffmpeg -version` and the chain text to
// the delay in samples. A caller that cancels rejects with an error whose code
// is "cancelled". A delay outside 0 to 4,800 rejects with an error whose code
// is "voice-cleanup-failed" and the D3b text.

const VERSION_LINE = "ffmpeg version 8.0.1 Copyright (c) 2000-2026 the FFmpeg developers";
const D3B_TEXT = "The voice clean-up delay could not be measured with this FFmpeg.";
// The probe forms of spec D3 (form C): T -24 and M 1 (makeup=1.0000), light ratio 2, strong ratio 4.
const PRE =
  "highpass=f=80,highpass=f=80," +
  "bandreject=f=50:width_type=h:width=4," +
  "bandreject=f=100:width_type=h:width=2," +
  "bandreject=f=150:width_type=h:width=2," +
  "bandreject=f=60:width_type=h:width=4," +
  "bandreject=f=120:width_type=h:width=2," +
  "bandreject=f=180:width_type=h:width=2";
const CHAIN =
  `${PRE},acompressor=threshold=-24.0dB:ratio=2:attack=10:release=2000:` +
  `knee=1:link=maximum:makeup=1.0000,alimiter=limit=0.891:level=0`;
const OTHER_CHAIN =
  `${PRE},acompressor=threshold=-24.0dB:ratio=4:attack=10:release=2000:` +
  `knee=1:link=maximum:makeup=1.0000,alimiter=limit=0.891:level=0`;
/** The first sample above 328 is at 25,436, so D is 25,436 - 24,000. */
const ONSET = 25_436;
const DELAY = 1_436;

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "voice-delay-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const cachePath = (dir: string): string => join(dir, "cache", "voice-delay.json");

async function cacheEntries(dir: string): Promise<Record<string, number>> {
  return JSON.parse(await readFile(cachePath(dir), "utf8")) as Record<string, number>;
}

/** Little-endian 16-bit samples. */
function s16(values: readonly number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => bytes.writeInt16LE(value, index * 2));
  return bytes;
}

/** s16le bytes whose first sample above 328 is at `onset`. */
function onsetBytes(onset: number): Buffer {
  const values = new Array<number>(onset + 1).fill(0);
  values[onset] = 400;
  return s16(values);
}

const SILENT = s16(new Array<number>(100).fill(0));

type RunnerCall = { file: string; args: readonly string[] };
type ProbeAnswer = Buffer | Promise<Buffer>;

function makeRunner(answer: (probe: number) => ProbeAnswer = () => onsetBytes(ONSET)) {
  const calls: RunnerCall[] = [];
  const probeStarted = deferred<void>();
  let versionLine = VERSION_LINE;
  let probes = 0;

  const run: VoiceDelayRunner = async (
    file: string,
    args: readonly string[],
    options?: {
      signal?: AbortSignal;
      onStdout?: (chunk: string) => void;
      onStdoutBytes?: (chunk: Buffer) => void;
    },
  ) => {
    calls.push({ file, args: [...args] });
    if (args.includes("-version")) {
      options?.onStdout?.(`${versionLine}\nconfiguration: --enable-gpl\n`);
      return;
    }
    probes += 1;
    probeStarted.resolve();
    options?.onStdoutBytes?.(await answer(probes));
  };

  return {
    run,
    calls,
    probes: () => probes,
    started: probeStarted.promise,
    setVersionLine: (line: string) => {
      versionLine = line;
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createVoiceDelayCache", () => {
  it("runs the version command and the probe once and writes the cache", async () => {
    const dir = await tempDir();
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]).toEqual({ file: "ffmpeg", args: ["-version"] });
    const probe = runner.calls[1];
    expect(probe?.file).toBe("ffmpeg");
    expect(probe?.args.join(" ")).toContain(CHAIN);
    expect(Object.values(await cacheEntries(dir))).toContain(DELAY);
    expect(await readdir(join(dir, "cache"))).toEqual(["voice-delay.json"]);
  });

  it("runs only the version command on a second call with the same version and chain", async () => {
    const dir = await tempDir();
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
    await cache.delay({ chain: CHAIN });
    runner.calls.length = 0;

    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);

    expect(runner.calls).toEqual([{ file: "ffmpeg", args: ["-version"] }]);
  });

  it("measures again when the FFmpeg version line changes", async () => {
    const dir = await tempDir();
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
    await cache.delay({ chain: CHAIN });
    runner.setVersionLine("ffmpeg version 7.1");

    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);

    expect(runner.probes()).toBe(2);
  });

  it("measures again when the chain changes, and keeps one entry for each chain", async () => {
    const dir = await tempDir();
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
    await cache.delay({ chain: CHAIN });

    await expect(cache.delay({ chain: OTHER_CHAIN })).resolves.toBe(DELAY);

    expect(runner.probes()).toBe(2);
    expect(runner.calls.at(-1)?.args.join(" ")).toContain(OTHER_CHAIN);
    expect(Object.keys(await cacheEntries(dir))).toHaveLength(2);
  });

  it.each([
    ["the onset is null", SILENT],
    ["D is -1", onsetBytes(23_999)],
    ["D is 4801", onsetBytes(28_801)],
  ])("rejects with the D3b text and writes nothing when %s", async (_name, bytes) => {
    const dir = await tempDir();
    const runner = makeRunner(() => bytes);
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: CHAIN })).rejects.toMatchObject({
      code: "voice-cleanup-failed",
      message: D3B_TEXT,
    });

    expect(existsSync(cachePath(dir))).toBe(false);
  });

  it("measures again and replaces a cache file that does not parse", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "cache"), { recursive: true });
    await writeFile(cachePath(dir), "not json");
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);

    expect(runner.probes()).toBe(1);
    expect(Object.values(await cacheEntries(dir))).toContain(DELAY);
  });

  it("runs one probe for two calls at the same time", async () => {
    const dir = await tempDir();
    const answer = deferred<Buffer>();
    const runner = makeRunner(() => answer.promise);
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    const first = cache.delay({ chain: CHAIN });
    const second = cache.delay({ chain: CHAIN });
    await runner.started;
    expect(runner.probes()).toBe(1);
    answer.resolve(onsetBytes(ONSET));

    await expect(first).resolves.toBe(DELAY);
    await expect(second).resolves.toBe(DELAY);
  });

  it("probes again after a rejected probe", async () => {
    const dir = await tempDir();
    let bytes: ProbeAnswer = SILENT;
    const runner = makeRunner(() => bytes);
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: CHAIN })).rejects.toMatchObject({
      code: "voice-cleanup-failed",
    });
    expect(existsSync(cachePath(dir))).toBe(false);
    bytes = onsetBytes(ONSET);

    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);

    expect(runner.probes()).toBe(2);
  });

  it("cancels one caller without failing the other caller of the same probe", async () => {
    const dir = await tempDir();
    const answer = deferred<Buffer>();
    const runner = makeRunner(() => answer.promise);
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
    const controller = new AbortController();

    const first = cache.delay({ chain: CHAIN, signal: controller.signal });
    const firstCheck = expect(first).rejects.toMatchObject({ code: "cancelled" });
    const second = cache.delay({ chain: CHAIN });
    await runner.started;
    controller.abort();
    await firstCheck;
    answer.resolve(onsetBytes(ONSET));

    await expect(second).resolves.toBe(DELAY);
    expect(runner.probes()).toBe(1);
  });

  it("stops the wait of a caller that cancels while the probe runs", async () => {
    const dir = await tempDir();
    const answer = deferred<Buffer>();
    const runner = makeRunner(() => answer.promise);
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
    const controller = new AbortController();

    const call = cache.delay({ chain: CHAIN, signal: controller.signal });
    const check = expect(call).rejects.toMatchObject({ code: "cancelled" });
    await runner.started;
    controller.abort();
    // This resolves before the probe does: the caller did not wait for it.
    await check;
    answer.resolve(onsetBytes(ONSET));
  });

  it("creates the cache folder when the data folder has none", async () => {
    const dir = await tempDir();
    expect(existsSync(join(dir, "cache"))).toBe(false);
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await cache.delay({ chain: CHAIN });

    expect(existsSync(cachePath(dir))).toBe(true);
  });
});
