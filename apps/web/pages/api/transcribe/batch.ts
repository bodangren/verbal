import type { IncomingMessage, ServerResponse } from "node:http";
import { planBatch, ProjectError, type BatchProject } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { failure } from "../../../server/api-errors";
import { createBatchProgressWriter } from "../../../server/batch-progress";
import { runBatch } from "../../../server/batch-runner";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { getJobRegistry } from "../../../server/registry";
import { createTranscribeService } from "../../../server/transcribe-service";
import { asRecord, requireAbsolutePath } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

function unreadableReason(error: unknown): "old-project" | "not-a-project" {
  return error instanceof ProjectError && error.code === "old-project"
    ? "old-project"
    : "not-a-project";
}

async function hasTranscript(root: string): Promise<boolean> {
  try {
    const db = ProjectDb.open(root);
    try {
      const source = db.activeSource();
      return source !== null && db.latestTranscript(source.id) !== null;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  try {
    const body = asRecord(await readJsonBody(request));
    const rawRoots = body.roots;

    if (!Array.isArray(rawRoots)) {
      sendJson(response, { status: 400, body: { error: "roots must be an array" } });
      return;
    }

    const service = createTranscribeService();
    const roots = rawRoots.map((entry, position) =>
      requireAbsolutePath(entry, `roots[${position}]`),
    );

    const projects: BatchProject[] = [];
    for (const root of roots) {
      try {
        projects.push({
          root,
          hasMedia: (await service.mediaPathFor(root)) !== null,
          hasTranscript: await hasTranscript(root),
        });
      } catch (error) {
        projects.push({
          root,
          hasMedia: false,
          hasTranscript: false,
          unreadable: unreadableReason(error),
        });
      }
    }

    const plan = planBatch({ projects, force: body.force === true });

    const registry = await getJobRegistry();
    const job = await registry.create("transcribe");
    const signal = registry.signalOf(job.id);

    // The caller gets the plan immediately; per-item outcomes arrive as the job's
    // result, so a long batch needs no open request.
    void (async () => {
      try {
        await registry.start(job.id);
        if (signal === undefined) throw new Error(`job ${job.id} has no abort signal`);
        const progress = createBatchProgressWriter(registry, job.id, signal);

        const { outcomes } = await runBatch({
          plan,
          transcribe: async (root) => {
            if (signal.aborted) throw new Error("transcription cancelled");
            await service.transcribeNow(root, signal, job.id);
            if (signal.aborted) throw new Error("transcription cancelled");
          },
          report: progress.report,
        });

        await progress.flush();
        if (signal.aborted) return;
        await registry.complete(job.id, { outcomes });
      } catch (error) {
        if (signal?.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        await registry.fail(job.id, message).catch(() => undefined);
      }
    })();

    sendJson(response, { status: 202, body: { plan, job } });
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
