import { spawn } from "node:child_process";
import {
  SlideError,
  type SlideManifest,
  type SlideRenderOptions,
  type SlideRenderRequest,
  type SlideRenderer,
  type SlideStillManifest,
  type SlideStillRequest,
} from "./types";

/** Runs a process with JSON on stdin and captures stdout/stderr. */
export type ProcessRunner = (
  file: string,
  args: readonly string[],
  options: { input: string; signal?: AbortSignal; env?: Readonly<Record<string, string>> },
) => Promise<{ stdout: string; stderr: string }>;

/** Production runner: no shell, stdin written once, SIGKILL on abort. */
export const nodeProcessRunner: ProcessRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    // Without `env` the child inherits the whole environment of this process. With it,
    // Node still adds its own NODE_V8_COVERAGE unless the name is present here.
    const env = options.env && { NODE_V8_COVERAGE: undefined, ...options.env };
    const child = spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"], env });

    let stdout = "";
    let stderr = "";

    const onAbort = () => {
      child.kill("SIGKILL");
    };

    if (options.signal?.aborted === true) {
      onAbort();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      cleanup();
      reject(error);
    });

    child.on("close", (code) => {
      cleanup();

      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(new Error(`renderer exited with code ${String(code)}: ${stderr.trim()}`));
    });

    child.stdin.end(options.input);

    function cleanup(): void {
      options.signal?.removeEventListener("abort", onAbort);
    }
  });

export type ProcessRendererConfig = {
  command: string;
  args?: string[];
  run: ProcessRunner;
  /** The whole environment of the child; omitted means it inherits this one. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
};

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseManifest(raw: string): SlideManifest {
  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    throw new SlideError("invalid-manifest", "renderer returned invalid JSON");
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SlideError("invalid-manifest", "renderer returned a non-object manifest");
  }

  const record = value as Record<string, unknown>;
  const frames = numberField(record.frames);
  const fps = numberField(record.fps);
  const width = numberField(record.width);
  const height = numberField(record.height);
  const pattern = record.pattern;

  if (frames === null || frames < 1) {
    throw new SlideError("invalid-manifest", "manifest has no frames");
  }
  if (fps === null || fps <= 0) {
    throw new SlideError("invalid-manifest", "manifest has an invalid frame rate");
  }
  if (width === null || width < 1 || height === null || height < 1) {
    throw new SlideError("invalid-manifest", "manifest has invalid dimensions");
  }
  if (typeof pattern !== "string" || pattern === "") {
    throw new SlideError("invalid-manifest", "manifest has no frame pattern");
  }

  return { frames, fps, width, height, hasAlpha: record.hasAlpha === true, pattern };
}

function parseStillManifest(raw: string, request: SlideStillRequest): SlideStillManifest {
  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    throw new SlideError("invalid-manifest", "renderer returned invalid JSON");
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SlideError("invalid-manifest", "renderer returned a non-object manifest");
  }

  const record = value as Record<string, unknown>;
  const frame = numberField(record.frame);
  const fps = numberField(record.fps);
  const width = numberField(record.width);
  const height = numberField(record.height);
  const file = record.file;

  if (frame === null || !Number.isInteger(frame) || frame !== request.frame) {
    throw new SlideError("invalid-manifest", "still manifest has an invalid frame");
  }
  if (fps === null || fps !== request.fps) {
    throw new SlideError("invalid-manifest", "still manifest has an invalid frame rate");
  }
  if (width === null || height === null || width !== request.width || height !== request.height) {
    throw new SlideError("invalid-manifest", "still manifest has invalid dimensions");
  }
  if (
    typeof file !== "string" ||
    file === "" ||
    file === "." ||
    file === ".." ||
    file.includes("/") ||
    file.includes("\\")
  ) {
    throw new SlideError("invalid-manifest", "still manifest has an invalid file name");
  }

  return { frame, fps, width, height, hasAlpha: record.hasAlpha === true, file };
}

async function runProcess(
  config: ProcessRendererConfig,
  payload: unknown,
  options: SlideRenderOptions,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onAbort = () => {
    controller.abort();
  };

  if (options.signal?.aborted === true) {
    controller.abort();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const { stdout } = await config.run(config.command, config.args ?? [], {
      input: JSON.stringify(payload),
      signal: controller.signal,
      ...(config.env === undefined ? {} : { env: config.env }),
    });
    return stdout;
  } catch (error) {
    if (timedOut) {
      throw new SlideError("timeout", `slide render timed out after ${timeoutMs}ms`);
    }
    if (options.signal?.aborted === true) {
      throw new SlideError("cancelled", "slide render cancelled");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Renderer backed by a child process.
 *
 * The process receives the request as JSON and must print the manifest as
 * JSON. Timeouts and the caller's abort signal both cancel it.
 */
export function createProcessRenderer(config: ProcessRendererConfig): SlideRenderer {
  const timeoutMs = config.timeoutMs ?? 120_000;

  return {
    async render(request: SlideRenderRequest, options: SlideRenderOptions): Promise<SlideManifest> {
      try {
        const stdout = await runProcess(
          config,
          { ...request, outputDirectory: options.outputDirectory },
          options,
          timeoutMs,
        );
        return parseManifest(stdout);
      } catch (error) {
        if (error instanceof SlideError) {
          throw error;
        }
        throw new SlideError(
          "render-failed",
          error instanceof Error ? error.message : String(error),
        );
      }
    },

    async renderStill(
      request: SlideStillRequest,
      options: SlideRenderOptions,
    ): Promise<SlideStillManifest> {
      try {
        const stdout = await runProcess(
          config,
          { ...request, outputDirectory: options.outputDirectory, mode: "still" },
          options,
          timeoutMs,
        );
        return parseStillManifest(stdout, request);
      } catch (error) {
        if (error instanceof SlideError) {
          throw error;
        }
        throw new SlideError(
          "render-failed",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
