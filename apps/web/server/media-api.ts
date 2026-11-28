import path from "node:path";
import {
  nodeFileSystem,
  openProject,
  type FileSystem,
} from "@verbal/core";
import {
  importMedia as importMediaIntoProject,
  nodeImportFileSystem,
  probeMedia,
  runCommand,
  type ImportFileSystem,
  type ImportMode,
  type ImportResult,
  type MediaInfo,
} from "@verbal/media";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import {
  findSourceByHash,
  registerProjectMedia,
  summariseMediaInfo,
  type MediaProbeResult,
} from "./project-sources";
import { asRecord, requireAbsolutePath } from "./validation";

/** Dependencies of the probing and import endpoints. */
export type MediaApiDeps = {
  fs: FileSystem;
  importFs: ImportFileSystem;
  probe: (path: string) => Promise<MediaInfo>;
  importMedia: (
    fs: ImportFileSystem,
    request: { mode: ImportMode; sourcePath: string; projectRoot: string; contentHash?: string },
  ) => Promise<ImportResult>;
};

/** Probing and import endpoints. */
export function createMediaApi(overrides: Partial<MediaApiDeps> = {}) {
  const deps: MediaApiDeps = {
    fs: nodeFileSystem,
    importFs: nodeImportFileSystem,
    probe: (file) => probeMedia(runCommand, file),
    importMedia: (fs, request) => importMediaIntoProject(fs, request),
    ...overrides,
  };

  const probeSummary = async (file: string): Promise<MediaProbeResult> =>
    summariseMediaInfo(await deps.probe(file));

  return {
    async probe(input: unknown): Promise<ApiResponse> {
      try {
        const file = requireAbsolutePath(asRecord(input).path, "path");
        return { status: 200, body: await deps.probe(file) };
      } catch (error) {
        return failure(error);
      }
    },

    async import(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const projectRoot = requireAbsolutePath(body.projectRoot, "projectRoot");
        const sourcePath = requireAbsolutePath(body.sourcePath, "sourcePath");
        const mode: ImportMode = body.mode === "reference" ? "reference" : "copy";

        // Fail fast before any copy touches the disk of a folder with no project.
        await openProject(deps.fs, projectRoot);

        let result: ImportResult;
        if (mode === "copy") {
          // Hash the original first and ask the store (S3-18): bytes the
          // store already holds are never copied.
          const hash = await deps.importFs.sha256(sourcePath);
          const known = findSourceByHash(projectRoot, hash);
          if (known !== null) {
            await registerProjectMedia(projectRoot, sourcePath, {
              mode: "copy",
              probe: probeSummary,
              contentHash: hash,
            });
            result = {
              mode: "copy",
              assetPath: known.path,
              absolutePath: known.mode === "copy" ? path.join(projectRoot, known.path) : known.path,
              hash,
            };
          } else {
            result = await deps.importMedia(deps.importFs, {
              mode,
              sourcePath,
              projectRoot,
              contentHash: hash,
            });
            await registerProjectMedia(
              projectRoot,
              result.mode === "copy" ? result.absolutePath : result.externalPath,
              { mode: "copy", probe: probeSummary, contentHash: hash },
            );
          }
        } else {
          result = await deps.importMedia(deps.importFs, { mode, sourcePath, projectRoot });
          await registerProjectMedia(
            projectRoot,
            result.mode === "reference" ? result.externalPath : result.absolutePath,
            { mode: "external", probe: probeSummary },
          );
        }

        const project = await openProject(deps.fs, projectRoot);
        return { status: 200, body: { project, import: result } };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
