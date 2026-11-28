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
import { registerProjectMedia, summariseMediaInfo } from "./project-sources";
import { asRecord, requireAbsolutePath } from "./validation";

/** Dependencies of the probing and import endpoints. */
export type MediaApiDeps = {
  fs: FileSystem;
  importFs: ImportFileSystem;
  probe: (path: string) => Promise<MediaInfo>;
  importMedia: (
    fs: ImportFileSystem,
    request: { mode: ImportMode; sourcePath: string; projectRoot: string },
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

        // Fail fast before the copy touches the disk of a folder with no project.
        await openProject(deps.fs, projectRoot);
        const result = await deps.importMedia(deps.importFs, { mode, sourcePath, projectRoot });

        const mediaPath = result.mode === "copy" ? result.absolutePath : result.externalPath;
        await registerProjectMedia(projectRoot, mediaPath, {
          mode: result.mode === "copy" ? "copy" : "external",
          probe: async (file) => summariseMediaInfo(await deps.probe(file)),
          // The import hashed the original; the store must not hash it again.
          contentHash: result.mode === "copy" ? result.hash : undefined,
        });

        const project = await openProject(deps.fs, projectRoot);
        return { status: 200, body: { project, import: result } };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
