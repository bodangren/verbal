/**
 * The guards of the delay cache (spec D3b): a cache that cannot be written or
 * read never loses a good measure, only a small regular file counts, and only a
 * shipped chain is probed. `voice-delay.test.ts` holds the cache rules.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceProbeChain } from "@verbal/compose";
import { ExportError } from "@verbal/media";
import { createVoiceDelayCache, type VoiceDelayRunner } from "./voice-delay";

/**
 * What a test adds to the handle that the cache reads: a wait before the open,
 * a step after `stat`, or a `close` that rejects.
 */
const faults = vi.hoisted(() => ({
  beforeOpen: undefined as (() => Promise<void>) | undefined,
  afterStat: undefined as (() => Promise<void>) | undefined,
  closeRejects: false,
  closes: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      await faults.beforeOpen?.();
      const handle = await real.open(...args);
      const stat = handle.stat.bind(handle);
      const close = handle.close.bind(handle);
      return Object.assign(handle, {
        stat: async () => {
          const info = await stat();
          await faults.afterStat?.();
          return info;
        },
        close: async () => {
          await close();
          faults.closes += 1;
          if (faults.closeRejects) throw new Error("EIO: i/o error, close");
        },
      });
    },
  };
});

const CHAIN = voiceProbeChain("light");
const DELAY = 1_436;
const MIB = 1024 * 1024;

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "voice-delay-guards-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  Object.assign(faults, { beforeOpen: undefined, afterStat: undefined, closeRejects: false, closes: 0 });
  for (const dir of dirs.splice(0)) {
    await chmod(join(dir, "cache"), 0o700).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

const cachePath = (dir: string): string => join(dir, "cache", "voice-delay.json");

/** A runner whose probe hears its onset `DELAY` samples late. */
function makeRunner(onProbe: () => Promise<void> = async () => undefined) {
  let probes = 0;
  const run: VoiceDelayRunner = async (_file, args, options) => {
    if (args.includes("-version")) {
      options.onStdout?.("ffmpeg version 8.0.1\n");
      return;
    }
    probes += 1;
    await onProbe();
    const bytes = Buffer.alloc((24_000 + DELAY + 1) * 2);
    bytes.writeInt16LE(400, (24_000 + DELAY) * 2);
    options.onStdoutBytes?.(bytes);
  };
  return { run, probes: () => probes };
}

/** A data folder whose cache holds `DELAY` under the key of `CHAIN`, and that key. */
async function cached(): Promise<{ dir: string; key: string }> {
  const dir = await tempDir();
  await createVoiceDelayCache({ dataDir: dir, run: makeRunner().run }).delay({ chain: CHAIN });
  const [key] = Object.keys(JSON.parse(await readFile(cachePath(dir), "utf8")) as object);
  return { dir, key: key! };
}

/** One call of a new cache over `dir`. */
async function measure(dir: string): Promise<{ delay: number; probes: number }> {
  const runner = makeRunner();
  const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
  const delay = await cache.delay({ chain: CHAIN });
  return { delay, probes: runner.probes() };
}

describe("a cache that cannot be written", () => {
  it("gives the measured delay when `cache` is a file, and measures again the next time", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "cache"), "not a folder");
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);
    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(DELAY);

    expect(runner.probes()).toBe(2);
  });

  it.skipIf(process.getuid?.() === 0)("gives the measured delay with no permission", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "cache"));
    await chmod(join(dir, "cache"), 0o500);

    await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });
  });

  it("gives the measured delay when the rename fails, and leaves no part file", async () => {
    const dir = await tempDir();
    await mkdir(cachePath(dir), { recursive: true });

    await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });

    expect(await readdir(join(dir, "cache"))).toEqual(["voice-delay.json"]);
  });

  it("still rejects a caller that cancels as cancelled", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "cache"), "not a folder");
    const controller = new AbortController();
    const runner = makeRunner(async () => controller.abort());
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: CHAIN, signal: controller.signal })).rejects.toMatchObject({
      code: "cancelled",
    });
  });
});

describe("what counts as a cache file", () => {
  it("takes a regular file of at most 1 MiB", async () => {
    const { dir, key } = await cached();
    const small = JSON.stringify({ [key]: 240, pad: "" });
    await writeFile(cachePath(dir), JSON.stringify({ [key]: 240, pad: "x".repeat(MIB - small.length) }));
    expect((await lstat(cachePath(dir))).size).toBe(MIB);

    await expect(measure(dir)).resolves.toEqual({ delay: 240, probes: 0 });
  });

  it("measures again for a file above 1 MiB", async () => {
    const { dir, key } = await cached();
    await writeFile(cachePath(dir), JSON.stringify({ [key]: 240, pad: "x".repeat(MIB) }));

    await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });
  });

  it("does not follow a link, and replaces it", async () => {
    const { dir, key } = await cached();
    const other = join(dir, "other.json");
    const text = JSON.stringify({ [key]: 240 });
    await writeFile(other, text);
    await rm(cachePath(dir));
    await symlink(other, cachePath(dir));

    await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });

    expect((await lstat(cachePath(dir))).isFile()).toBe(true);
    expect(await readFile(other, "utf8")).toBe(text);
  });

  it("does not wait on a pipe", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "cache"));
    execFileSync("mkfifo", [cachePath(dir)]);
    let settled = false;
    const call = measure(dir).finally(() => {
      settled = true;
    });

    const first = await Promise.race([call, sleep(2_000, "waits on the pipe")]);
    // If a read still waits, give it an end of file so that the test can finish.
    while (!settled) {
      const writer = await open(cachePath(dir), constants.O_WRONLY | constants.O_NONBLOCK).catch(
        () => undefined,
      );
      await writer?.close();
      await sleep(20);
    }

    expect(first).toEqual({ delay: DELAY, probes: 1 });
  });

  it.each([["240"], [-1], [4801], [2.5], [null]])(
    "measures again and replaces the value %j",
    async (value) => {
      const { dir, key } = await cached();
      await writeFile(cachePath(dir), JSON.stringify({ [key]: value }));

      await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });

      expect(JSON.parse(await readFile(cachePath(dir), "utf8"))).toEqual({ [key]: DELAY });
    },
  );
});

describe("a read that goes wrong late", () => {
  it("keeps the value that was read well when the close rejects", async () => {
    const { dir, key } = await cached();
    await writeFile(cachePath(dir), JSON.stringify({ [key]: 240 }));
    faults.closeRejects = true;

    await expect(measure(dir)).resolves.toEqual({ delay: 240, probes: 0 });
  });

  it("measures again when the file does not parse and the close rejects", async () => {
    const { dir } = await cached();
    await writeFile(cachePath(dir), "not json");
    faults.closeRejects = true;

    await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });
  });

  it("measures again for a file that grows above 1 MiB after its check", async () => {
    const { dir, key } = await cached();
    await writeFile(cachePath(dir), JSON.stringify({ [key]: 240 }));
    let grown = false;
    faults.afterStat = async () => {
      // Spaces keep the text valid JSON.
      if (!grown) await appendFile(cachePath(dir), " ".repeat(MIB));
      grown = true;
    };

    await expect(measure(dir)).resolves.toEqual({ delay: DELAY, probes: 1 });
  });
});

describe("the version call", () => {
  const failing = (before: () => void = () => undefined): VoiceDelayRunner => async () => {
    before();
    throw new Error("spawn ffmpeg ENOENT");
  };

  it("fails as a clean-up failure with the D3b text", async () => {
    const cache = createVoiceDelayCache({ dataDir: await tempDir(), run: failing() });

    await expect(cache.delay({ chain: CHAIN })).rejects.toMatchObject({
      code: "voice-cleanup-failed",
      message: "The voice clean-up delay could not be measured with this FFmpeg.",
    });
  });

  it("stays a cancel when the caller cancels during it", async () => {
    const controller = new AbortController();
    const run = failing(() => controller.abort());
    const cache = createVoiceDelayCache({ dataDir: await tempDir(), run });

    await expect(cache.delay({ chain: CHAIN, signal: controller.signal })).rejects.toMatchObject({
      code: "cancelled",
    });
  });
});

describe("a cancel that the runner reports", () => {
  it.each(["the version call", "the probe"])("stays a cancel from %s", async (stage) => {
    const ffmpeg = makeRunner().run;
    const run: VoiceDelayRunner = async (file, args, options) => {
      if (stage === "the probe" && args.includes("-version")) return ffmpeg(file, args, options);
      throw new ExportError("cancelled", "export cancelled");
    };
    const cache = createVoiceDelayCache({ dataDir: await tempDir(), run });

    await expect(cache.delay({ chain: CHAIN })).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("a caller that cancels during the cache read", () => {
  it("starts no probe", async () => {
    const { dir } = await cached();
    await writeFile(cachePath(dir), "not json");
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const atOpen = new Promise<void>((resolve) => {
      reached = resolve;
    });
    faults.beforeOpen = () => {
      reached();
      return held;
    };
    faults.closes = 0;
    const runner = makeRunner();
    const controller = new AbortController();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });
    const call = cache.delay({ chain: CHAIN, signal: controller.signal });
    const rejected = expect(call).rejects.toMatchObject({ code: "cancelled" });

    await atOpen;
    controller.abort();
    await rejected;
    release();
    await vi.waitFor(() => expect(faults.closes).toBe(1));
    await new Promise((resolve) => setImmediate(resolve));

    expect(runner.probes()).toBe(0);
  });
});

describe("the chain of a probe", () => {
  it("refuses a chain that does not ship even when the cache holds a value for it", async () => {
    const dir = await tempDir();
    const keyOf = (chain: string) =>
      createHash("sha256").update(JSON.stringify(["ffmpeg version 8.0.1", chain])).digest("hex");
    await mkdir(join(dir, "cache"));
    await writeFile(cachePath(dir), JSON.stringify({ [keyOf(CHAIN)]: 240, [keyOf("anull")]: 240 }));
    const cache = createVoiceDelayCache({ dataDir: dir, run: makeRunner().run });

    // The shipped chain reads its entry, so the keys of this test are the keys of the cache.
    await expect(cache.delay({ chain: CHAIN })).resolves.toBe(240);
    await expect(cache.delay({ chain: "anull" })).rejects.toMatchObject({ code: "invalid-chain" });
  });

  it("rejects a chain that does not ship, and runs no probe", async () => {
    const dir = await tempDir();
    const runner = makeRunner();
    const cache = createVoiceDelayCache({ dataDir: dir, run: runner.run });

    await expect(cache.delay({ chain: "anull" })).rejects.toMatchObject({ code: "invalid-chain" });

    expect(runner.probes()).toBe(0);
  });
});
