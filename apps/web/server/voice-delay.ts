/**
 * The delay of a clean-up chain with the FFmpeg on this machine (spec D3b),
 * measured once for each FFmpeg version and chain, and cached in
 * `<data dir>/cache/voice-delay.json`. The cache only saves a probe: when it
 * cannot be read or written, the measured delay still counts.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  buildDelayProbeArgs,
  ComposeError,
  DELAY_PROBE_ONSET_SAMPLE,
  MAX_VOICE_DELAY_SAMPLES,
  parseOnsetSample,
} from "@verbal/compose";
import { ExportError } from "@verbal/media";

/** The runner of the job that asks; `spawnProcess` fits. */
export type VoiceDelayRunner = (
  file: string,
  args: readonly string[],
  options: {
    signal?: AbortSignal;
    onStdout?: (chunk: string) => void;
    onStdoutBytes?: (chunk: Buffer) => void;
  },
) => Promise<void>;

export type VoiceDelayCacheOptions = { dataDir: string; run: VoiceDelayRunner };

const FAILED = "The voice clean-up delay could not be measured with this FFmpeg.";
/** A cache file holds a few short entries; a larger one is not ours. */
const MAX_CACHE_BYTES = 1024 * 1024;

const cancelled = (): ExportError => new ExportError("cancelled", "export cancelled");

/** A cancel stays a cancel; each other fault of an FFmpeg call is a clean-up failure. */
function failure(error: unknown, signal: AbortSignal | undefined): Error {
  if (signal?.aborted === true) return cancelled();
  if (error instanceof ExportError && error.code === "cancelled") return error;
  return new ComposeError("voice-cleanup-failed", FAILED, { cause: error });
}

const isDelay = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_VOICE_DELAY_SAMPLES;

/** One measure that several callers can wait for. It stops when the last one cancels. */
type Job = { result: Promise<number>; stop: AbortController; waiting: number };

export function createVoiceDelayCache({ dataDir, run }: VoiceDelayCacheOptions) {
  const file = path.join(dataDir, "cache", "voice-delay.json");
  const jobs = new Map<string, Job>();
  let writes: Promise<void> = Promise.resolve();

  async function read(): Promise<Record<string, unknown>> {
    let handle: FileHandle | undefined;
    try {
      // The check and the read use one open file. It follows no link, and it
      // does not wait on a pipe.
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!(await handle.stat()).isFile()) return {};
      // One byte above the limit shows a file that is too large, also one that grew.
      const bytes = Buffer.alloc(MAX_CACHE_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MAX_CACHE_BYTES) return {};
      const parsed: unknown = JSON.parse(bytes.toString("utf8", 0, length));
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      // No file, a link, or one that does not parse: measure again.
      return {};
    } finally {
      // A close that fails takes back neither the value nor the miss.
      await handle?.close().catch(() => undefined);
    }
  }

  /** Adds one entry through a temporary file and a rename, one write at a time. */
  function write(key: string, delay: number): Promise<void> {
    const next = writes.then(async () => {
      const entries = { ...(await read()), [key]: delay };
      const part = `${file}.${randomUUID()}.part`;
      await mkdir(path.dirname(file), { recursive: true });
      try {
        await writeFile(part, JSON.stringify(entries));
        await rename(part, file);
      } finally {
        await rm(part, { force: true });
      }
    });
    writes = next.catch(() => undefined);
    return next;
  }

  async function probe(args: string[], signal: AbortSignal): Promise<number> {
    const chunks: Buffer[] = [];
    let onset: number | null = null;
    try {
      await run("ffmpeg", args, {
        signal,
        onStdoutBytes: (chunk) => chunks.push(chunk),
      });
      onset = parseOnsetSample(Buffer.concat(chunks));
    } catch (error) {
      throw failure(error, signal);
    }
    if (signal.aborted) throw cancelled();
    const delay = onset === null ? null : onset - DELAY_PROBE_ONSET_SAMPLE;
    if (!isDelay(delay)) throw new ComposeError("voice-cleanup-failed", FAILED);
    return delay;
  }

  async function measure(key: string, args: string[], signal: AbortSignal): Promise<number> {
    const cached = (await read())[key];
    if (isDelay(cached)) return cached;
    // The last caller can cancel during the read; then no probe starts.
    if (signal.aborted) throw cancelled();
    const delay = await probe(args, signal);
    // A full disk or no permission costs one more probe later, and no more.
    await write(key, delay).catch(() => undefined);
    return delay;
  }

  function start(key: string, args: string[]): Job {
    const stop = new AbortController();
    const job: Job = { stop, waiting: 0, result: measure(key, args, stop.signal) };
    const forget = () => {
      if (jobs.get(key) === job) jobs.delete(key);
    };
    job.result.then(forget, forget);
    jobs.set(key, job);
    return job;
  }

  /** Waits for a job; a caller that cancels leaves it at once. */
  function wait(key: string, job: Job, signal: AbortSignal | undefined): Promise<number> {
    job.waiting += 1;
    return new Promise<number>((resolve, reject) => {
      const leave = () => {
        job.waiting -= 1;
        if (job.waiting === 0) {
          job.stop.abort();
          if (jobs.get(key) === job) jobs.delete(key);
        }
        reject(cancelled());
      };
      signal?.addEventListener("abort", leave, { once: true });
      job.result.then(
        (delay) => {
          signal?.removeEventListener("abort", leave);
          resolve(delay);
        },
        (error: unknown) => {
          signal?.removeEventListener("abort", leave);
          reject(error);
        },
      );
    });
  }

  async function versionLine(signal: AbortSignal | undefined): Promise<string> {
    let text = "";
    try {
      await run("ffmpeg", ["-version"], {
        signal,
        onStdout: (chunk) => {
          text += chunk;
        },
      });
    } catch (error) {
      throw failure(error, signal);
    }
    return text.split("\n")[0]!.trim();
  }

  return {
    /** The delay of `chain` in samples, from 0 to 4,800. */
    async delay({ chain, signal }: { chain: string; signal?: AbortSignal }): Promise<number> {
      const assertLive = () => {
        if (signal?.aborted === true) throw cancelled();
      };
      assertLive();
      // A chain that does not ship is refused before any call and before the cache.
      const args = buildDelayProbeArgs(chain);
      const line = await versionLine(signal);
      // A cancel during the version call reaches no listener of `wait`.
      assertLive();
      const key = createHash("sha256").update(JSON.stringify([line, chain])).digest("hex");
      return wait(key, jobs.get(key) ?? start(key, args), signal);
    },
  };
}
