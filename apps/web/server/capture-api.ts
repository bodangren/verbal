import path from "node:path";
import { openProject, type FileSystem, type JobRegistry } from "@verbal/core";
import type { CaptureRequest } from "@verbal/media";
import { failure } from "./api-errors";
import type { CaptureJobInput } from "./capture-job";
import type { ApiResponse } from "./jobs-api";
import {
  registerProjectMedia,
  type MediaProbe,
  type RegisterProjectMediaOptions,
  type RegisterProjectMediaResult,
} from "./project-sources";
import { asRecord, requireAbsolutePath } from "./validation";

/** Dependencies of the capture endpoint. */
export type CaptureApiDeps = {
  fs: FileSystem;
  registry: JobRegistry;
  now: () => Date;
  runCapture: (jobId: string, input: CaptureJobInput) => Promise<void>;
  /** Overrides the source registration; tests inject a stub. */
  register?: (
    root: string,
    mediaPath: string,
    options: RegisterProjectMediaOptions,
  ) => Promise<RegisterProjectMediaResult>;
  /** Overrides ffprobe for the source summary; tests inject a stub. */
  probe?: MediaProbe;
};

/** Starts a capture and records the result as a new project source. */
export async function startCapture(
  deps: CaptureApiDeps,
  input: unknown,
): Promise<ApiResponse> {
  try {
    const body = asRecord(input);
    const root = requireAbsolutePath(body.projectRoot, "projectRoot");
    const duration = body.durationSeconds;

    if (
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      duration > 3600
    ) {
      return {
        status: 400,
        body: { error: "durationSeconds must be between 0 and 3600" },
      };
    }

    await openProject(deps.fs, root);
    const fileName = `capture-${deps.now().toISOString().replace(/[:.]/g, "-")}.mp4`;
    const register = deps.register ?? registerProjectMedia;

    await deps.fs.mkdir(path.join(root, "assets"));

    const outputPath = path.join(root, "assets", fileName);

    const request: CaptureRequest = {
      outputPath,
      durationSeconds: duration,
      ...(typeof body.videoDevice === "string" ? { videoDevice: body.videoDevice } : {}),
      ...(typeof body.audioDevice === "string" ? { audioDevice: body.audioDevice } : {}),
    };

    const job = await deps.registry.create("capture");

    const jobInput: CaptureJobInput = {
      jobId: job.id,
      request,
      onOutput: async () => {
        await register(root, outputPath, { mode: "copy", probe: deps.probe });
      },
    };

    void deps.runCapture(job.id, jobInput).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      void deps.registry.fail(job.id, message).catch(() => undefined);
    });

    return { status: 202, body: job };
  } catch (error) {
    return failure(error);
  }
}
