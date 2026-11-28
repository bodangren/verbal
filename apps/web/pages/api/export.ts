import type { IncomingMessage, ServerResponse } from "node:http";
import { realpath } from "node:fs/promises";
import { ProjectError, resolveInsideProject } from "@verbal/core";
import { ProjectDb, checkLinkedSource, type SourceRow } from "@verbal/core/project-db";
import { probeMedia, resolveExportDestination, runCommand, runExport } from "@verbal/media";
import { resolvePreset, withPresetExtension } from "@verbal/media/presets";
import { compileSequence, type SequenceState } from "@verbal/sequence";
import { failure } from "../../server/api-errors";
import { frameRoundItems, runExportJob } from "../../server/export-job";
import { methodNotAllowed, readJsonBody, sendJson } from "../../server/http";
import { getJobRegistry } from "../../server/registry";
import { asRecord, requireAbsolutePath, requireString } from "../../server/validation";

/** Reads the revision of one request; every export names a whole revision at or above zero. */
function requireRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectError("invalid-document", "revision must be a non-negative integer");
  }
  return value;
}

function unknownRevision(message: string): { status: 422; body: { code: string; error: string } } {
  return { status: 422, body: { code: "unknown-revision", error: message } };
}

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  try {
    const body = asRecord(await readJsonBody(request));
    const projectRoot = requireAbsolutePath(body.projectRoot, "projectRoot");
    // An unknown preset is not an error: a stale choice still exports.
    const preset = resolvePreset(typeof body.preset === "string" ? body.preset : undefined);
    const outputPath = withPresetExtension(
      requireAbsolutePath(body.outputPath, "outputPath"),
      preset,
    );
    const sequenceId = requireString(body.sequenceId, "sequenceId");
    const revision = requireRevision(body.revision);

    const db = ProjectDb.open(projectRoot);
    let source: SourceRow | null;
    let state: SequenceState | null;
    try {
      source = db.activeSource();
      state = db.stateAt(sequenceId, revision);
    } finally {
      db.close();
    }
    if (source === null) {
      sendJson(response, { status: 400, body: { error: "project has no media" } });
      return;
    }

    // The linked-source check runs before the revision check (spec D3, D9a).
    const linked = await checkLinkedSource(projectRoot, source);
    if (!linked.ok) {
      sendJson(response, { status: 409, body: { code: "source-changed", error: linked.message } });
      return;
    }
    if (state === null) {
      sendJson(response, unknownRevision(`revision ${revision} does not exist`));
      return;
    }
    if (state.sourceId !== source.id) {
      sendJson(response, unknownRevision(`sequence ${sequenceId} is not the active sequence`));
      return;
    }

    const mediaPath =
      source.mode === "copy" ? resolveInsideProject(projectRoot, source.path) : source.path;
    try {
      await resolveExportDestination(mediaPath, outputPath, realpath);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "outputPath must not be the source video" ||
          error.message.startsWith("cannot check the export destination"))
      ) {
        sendJson(response, { status: 400, body: { error: error.message } });
        return;
      }
      throw error;
    }

    // The state of the requested revision is immutable, so this read pins the
    // export even when an edit lands while the job runs (spec D9a).
    const compiled = compileSequence(state);

    const info = await probeMedia(runCommand, mediaPath);
    const hasAudio = info.streams.some((stream) => stream.kind === "audio");
    const videoStream = info.streams.find((stream) => stream.kind === "video");
    const videoWidth = videoStream?.displayWidth ?? videoStream?.width;
    const videoHeight = videoStream?.displayHeight ?? videoStream?.height;
    const video =
      videoWidth !== undefined &&
      videoHeight !== undefined &&
      videoStream?.frameRate !== undefined
        ? {
            width: videoWidth,
            height: videoHeight,
            fps: videoStream.frameRate,
          }
        : undefined;
    const items =
      videoStream?.frameRate === undefined
        ? compiled
        : frameRoundItems(compiled, videoStream.frameRate, {
            durationSeconds: videoStream.durationSeconds ?? state.sourceDurationSeconds,
            fps: videoStream.frameRate,
          });
    // Rounding can drop every item, so the check runs on the final timeline.
    if (items.length === 0) {
      sendJson(response, {
        status: 400,
        body: { error: "the sequence has no playable items" },
      });
      return;
    }

    const registry = await getJobRegistry();
    const job = await registry.create("export");

    void runExportJob(registry, job.id, async (report, signal) => {
      await runExport({
        inputPath: mediaPath,
        outputPath,
        jobId: job.id,
        items,
        hasAudio,
        codecs: preset.codecs,
        video,
        signal,
        beforeRename: () => registry.beginPublish(job.id),
        onProgress: (event) => {
          report(event.percent);
        },
      });

      return { outputPath, preset: preset.id, sequenceId, revision };
    });

    sendJson(response, { status: 202, body: job });
  } catch (error) {
    sendJson(response, failure(error));
  }
}
