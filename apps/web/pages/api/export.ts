import type { IncomingMessage, ServerResponse } from "node:http";
import { realpath } from "node:fs/promises";
import { ProjectError, resolveInsideProject } from "@verbal/core";
import { ProjectDb, checkLinkedSource, type SourceRow } from "@verbal/core/project-db";
import { readProjectTranscriptView } from "../../server/cleanup-api";
import { buildTimeline, probeMedia, resolveExportDestination, runCommand, runExport } from "@verbal/media";
import { resolvePreset, withPresetExtension } from "@verbal/media/presets";
import { failure } from "../../server/api-errors";
import { runExportJob } from "../../server/export-job";
import { methodNotAllowed, readJsonBody, sendJson } from "../../server/http";
import { getJobRegistry } from "../../server/registry";
import { asRecord, requireAbsolutePath } from "../../server/validation";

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

    const db = ProjectDb.open(projectRoot);
    let source: SourceRow | null;
    try {
      source = db.activeSource();
    } finally {
      db.close();
    }
    if (source === null) {
      sendJson(response, { status: 400, body: { error: "project has no media" } });
      return;
    }
    const linked = await checkLinkedSource(projectRoot, source);
    if (!linked.ok) {
      sendJson(response, { status: 409, body: { code: "source-changed", error: linked.message } });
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

    const transcript = readProjectTranscriptView(projectRoot);
    if (transcript === null) {
      throw new ProjectError("not-found", `no transcript at ${projectRoot}`);
    }
    const info = await probeMedia(runCommand, mediaPath);
    const items = buildTimeline({ transcript, durationSeconds: info.durationSeconds ?? 0 });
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

      return { outputPath, preset: preset.id };
    });

    sendJson(response, { status: 202, body: job });
  } catch (error) {
    sendJson(response, failure(error));
  }
}
