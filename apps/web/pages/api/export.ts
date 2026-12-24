import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { resolveInsideProject } from "@verbal/core";
import { ProjectDb, checkLinkedSource, type SourceRow } from "@verbal/core/project-db";
import {
  probeMedia,
  resolveExportDestination,
  runCommand,
  runExport,
} from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import { resolvePreset, withPresetExtension } from "@verbal/media/presets";
import { compileSequence, type CompiledItem, type SequenceState, type SourceWord } from "@verbal/sequence";
import { z } from "zod";
import { failure } from "../../server/api-errors";
import { chooseCover } from "../../server/cover";
import {
  publishCheck,
  refuseProjectDocument,
  refuseRecordingFile,
  refuseRecordingFolder,
} from "../../server/export-destination";
import { frameRoundItems, runExportJob } from "../../server/export-job";
import { methodNotAllowed, readJsonBody, sendJson } from "../../server/http";
import { requireReplaceConsent } from "../../server/replace-consent";
import { runPlainGeneratedExport } from "../../server/plain-generated-export";
import { getJobRegistry } from "../../server/registry";
import { parseRequest } from "../../server/request-schema";
import * as fields from "../../server/schemas";
import {
  RENDERER_MISSING_MESSAGE,
  rendererDependenciesInstalled,
  resolveRendererPath,
} from "../../server/remotion-renderer";
import { resolveMatchedAsset } from "../../server/matched-asset";
import { createSpeechRuntime } from "../../server/speech-provider";
import { resolveGeneratedCoverContext } from "../../server/generated-cover-context";
import { withLocalRequest } from "../../server/local-request";

/** The fields that this route refuses, in the order of their checks. Each export names a whole revision. */
const exportRequest = z.looseObject({
  projectRoot: fields.projectRoot("projectRoot"),
  outputPath: fields.absolutePath("outputPath"),
  sequenceId: fields.requiredText("sequenceId"),
  revision: fields.revision,
  replaceToken: fields.replaceToken,
});

function unknownRevision(message: string): { status: 422; body: { code: string; error: string } } {
  return { status: 422, body: { code: "unknown-revision", error: message } };
}

/** Resolves every matched asset of the compiled timeline to its file. */
async function resolveGeneratedInputs(
  projectRoot: string,
  db: ProjectDb,
  compiled: readonly CompiledItem[],
): Promise<{ missing: string | null; paths: Record<string, string> }> {
  const paths: Record<string, string> = {};
  for (const item of compiled) {
    if (item.kind !== "generated" || paths[item.assetId] !== undefined) continue;
    const row = db.speechAsset(item.assetId);
    const expectedProvider = createSpeechRuntime(projectRoot).provider.id;
    const resolved = await resolveMatchedAsset(projectRoot, row, expectedProvider);
    if (resolved === null) {
      return { missing: item.itemId, paths };
    }
    paths[item.assetId] = resolved;
  }
  return { missing: null, paths };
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
    const body = parseRequest(exportRequest, await readJsonBody(request), "export request");
    const { projectRoot, sequenceId, revision } = body;
    // An unknown preset is not an error: a stale choice still exports.
    const preset = resolvePreset(typeof body.preset === "string" ? body.preset : undefined);
    const outputPath = withPresetExtension(body.outputPath, preset);

    const db = ProjectDb.open(projectRoot);
    let source: SourceRow | null;
    let state: SequenceState | null;
    let transcriptVersion: number;
    let transcriptWords: SourceWord[];
    let generated: { missing: string | null; paths: Record<string, string> };
    try {
      source = db.activeSource();
      state = db.stateAt(sequenceId, revision);
      const transcript = source === null ? null : db.latestTranscript(source.id);
      transcriptVersion = transcript?.version ?? 0;
      transcriptWords = transcript?.words ?? [];
      generated =
        source === null || state === null || state.sourceId !== source.id
          ? { missing: null, paths: {} }
          : await resolveGeneratedInputs(projectRoot, db, compileSequence(state));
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

    // The state of the requested revision is immutable, so this read pins the
    // export even when an edit lands while the job runs (spec D9a).
    // Plain export has no storyboard, so the scene is absent: keep-picture
    // plays the muted source video and anything else is a text card (spec D12).
    // The cover clamps to the probed video length first, as the storyboard
    // export does: there is no second cover policy.
    const coverDurationSeconds = videoStream?.durationSeconds ?? state.sourceDurationSeconds;
    const coverContext = await resolveGeneratedCoverContext({
      root: projectRoot,
      state,
      sourceId: source.id,
      transcriptVersion,
      words: transcriptWords,
      sequenceId,
      revision,
      fps: video?.fps ?? 30,
      sourceDurationSeconds: coverDurationSeconds,
      realpath,
    });
    try {
      await resolveExportDestination(mediaPath, outputPath, realpath);
      for (const audioPath of Object.values(generated.paths)) {
        await resolveExportDestination(audioPath, outputPath, realpath, {
          aliasMessage: "outputPath must not be a generated clip",
        });
      }
      for (const cover of coverContext.values()) {
        if (cover.assetPath !== undefined) {
          await resolveExportDestination(cover.assetPath, outputPath, realpath, {
            aliasMessage: "outputPath must not be a scene picture",
          });
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "outputPath must not be the source video" ||
          error.message === "outputPath must not be a generated clip" ||
          error.message === "outputPath must not be a scene picture" ||
          error.message.startsWith("cannot check the export destination"))
      ) {
        sendJson(response, { status: 400, body: { error: error.message } });
        return;
      }
      throw error;
    }
    const document = await refuseProjectDocument(projectRoot, [body.outputPath, outputPath]);
    if (document !== undefined) {
      sendJson(response, document);
      return;
    }
    const compiled = compileSequence(state, {
      coverFor: (item) => {
        const resolved = coverContext.get(item.id);
        return resolved?.cover ?? chooseCover({
          cover: item.cover,
          coverSourceSeconds: item.coverSourceSeconds,
          visualOffsetSeconds: item.inSeconds,
          sourceDurationSeconds: coverDurationSeconds,
          scene: null,
          hasSceneAsset: false,
          punchedText: item.text,
        }).cover;
      },
    });

    // A generated piece plays its matched asset. A missing asset refuses
    // before the job with one sentence (spec D10).
    if (generated.missing !== null) {
      sendJson(response, {
        status: 409,
        body: {
          code: "asset-missing",
          error: `The generated clip in ${generated.missing} is missing. Undo the punch-in.`,
        },
      });
      return;
    }
    const generatedCoverDurations = new Map(
      state.items
        .filter((entry) => entry.kind === "generated")
        .map((entry) => [entry.id, entry.assetDurationSeconds]),
    );
    const timeline: TimelineItem[] = compiled.map((item) =>
      item.kind === "generated"
        ? {
            kind: "generated" as const,
            itemId: item.itemId,
            assetId: item.assetId,
            inSeconds: item.inSeconds,
            durationSeconds: item.durationSeconds,
            cover: item.cover,
            visualOffsetSeconds: item.visualOffsetSeconds,
            coverDurationSeconds: generatedCoverDurations.get(item.itemId) ?? item.durationSeconds,
          }
        : item,
    );

    const items =
      videoStream?.frameRate === undefined
        ? timeline
        : frameRoundItems(timeline, videoStream.frameRate, {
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

    const destinations = [body.outputPath, outputPath];
    const recordings =
      (await refuseRecordingFolder(projectRoot, destinations)) ??
      (await refuseRecordingFile(projectRoot, destinations));
    if (recordings !== undefined) {
      sendJson(response, recordings);
      return;
    }

    const registry = await getJobRegistry();

    // A generated run becomes its own step with the matched audio and the
    // same D12 cover as the storyboard export (spec D10). Without generated
    // items, without a video preset, or without probed geometry, the export
    // keeps the legacy single pass.
    const hasGenerated = compiled.some((item) => item.kind === "generated");
    if (hasGenerated && preset.codecs?.videoCodec !== undefined && video !== undefined) {
      const needsRenderer = compiled.some(
        (item) =>
          item.kind === "generated" &&
          (item.cover.kind === "text-card" || item.cover.kind === "slide"),
      );
      if (needsRenderer && !rendererDependenciesInstalled(resolveRendererPath(), existsSync)) {
        sendJson(response, {
          status: 503,
          body: {
            error: RENDERER_MISSING_MESSAGE,
          },
        });
        return;
      }
      // The consent check is the last check before the job.
      const consent = await requireReplaceConsent(outputPath, body.replaceToken);
      if (!consent.ok) {
        sendJson(response, consent.response);
        return;
      }
      const job = await registry.create("export");
      void runPlainGeneratedExport({
        projectRoot,
        mediaPath,
        outputPath,
        presetId: preset.id,
        sequenceId,
        revision,
        items,
        generated: generated.paths,
        warnings: [...new Set(
          [...coverContext.values()]
            .map((cover) => cover.warning)
            .filter((warning): warning is string => warning !== undefined),
        )],
        coverAssets: Object.fromEntries(
          [...coverContext.entries()]
            .filter(([, cover]) => cover.assetPath !== undefined)
            .map(([itemId, cover]) => [itemId, cover.assetPath!]),
        ),
        hasAudio,
        geometry: video,
        codecs: preset.codecs,
        sourceDurationSeconds: coverDurationSeconds,
        registry,
        jobId: job.id,
        checkDestination: publishCheck(projectRoot, destinations, consent.check),
      });
      sendJson(response, { status: 202, body: job });
      return;
    }

    // The consent check is the last check before the job.
    const consent = await requireReplaceConsent(outputPath, body.replaceToken);
    if (!consent.ok) {
      sendJson(response, consent.response);
      return;
    }
    const job = await registry.create("export");
    const checkPublish = publishCheck(projectRoot, destinations, consent.check);
    void runExportJob(registry, job.id, async (report, signal) => {
      await runExport({
        inputPath: mediaPath,
        outputPath,
        jobId: job.id,
        items,
        generatedInputs: generated.paths,
        hasAudio,
        codecs: preset.codecs,
        video,
        signal,
        beforeRename: async () => {
          await checkPublish();
          return registry.beginPublish(job.id);
        },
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

export default withLocalRequest(handler);
