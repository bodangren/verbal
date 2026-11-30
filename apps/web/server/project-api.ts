import {
  ProjectError,
  createProject,
  nodeFileSystem,
  openProject,
  type FileSystem,
  type ProjectDocument,
} from "@verbal/core";
import { ProjectDb, type ProjectLanguage } from "@verbal/core/project-db";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { getJobRegistry } from "./registry";
import { recoverSpeechClaimsOnce } from "./speech-db";
import { asRecord, requireAbsolutePath, requireString } from "./validation";

/** A project document with its stored spoken language. */
export type ProjectWithLanguage = ProjectDocument & {
  language: ProjectLanguage | null;
};

/** Reads the stored language of one project. */
function readLanguage(root: string): ProjectLanguage | null {
  const db = ProjectDb.open(root);
  try {
    return db.projectLanguage();
  } finally {
    db.close();
  }
}

/** Accepts only the three languages a project can store. */
function requireProjectLanguage(value: unknown): ProjectLanguage {
  if (value === "th" || value === "en" || value === "auto") {
    return value;
  }
  throw new ProjectError("invalid-document", "language must be th, en or auto");
}

export type ProjectApiDeps = {
  /** First-access recovery of interrupted speech claims. */
  recoverSpeech?: (root: string) => Promise<number>;
};

/** Recovers speech claims with the live in-process job ids. */
async function recoverSpeechOnOpen(root: string): Promise<number> {
  const registry = await getJobRegistry();
  const activeJobIds = registry
    .list()
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => job.id);
  return recoverSpeechClaimsOnce(root, activeJobIds);
}

/** Project lifecycle endpoints. */
export function createProjectApi(fs: FileSystem = nodeFileSystem, deps: ProjectApiDeps = {}) {
  const recoverSpeech = deps.recoverSpeech ?? recoverSpeechOnOpen;

  return {
    async create(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const name = requireString(body.name, "name");
        const document = await createProject(fs, root, { name });
        return { status: 201, body: { ...document, language: readLanguage(root) } };
      } catch (error) {
        return failure(error);
      }
    },

    async open(input: unknown): Promise<ApiResponse> {
      try {
        const root = requireAbsolutePath(asRecord(input).root, "root");
        const document = await openProject(fs, root);
        const language = readLanguage(root);
        // Recovery never blocks a project read. A failed recovery is retried on
        // the next access because the per-process mark is written only on success.
        await recoverSpeech(root).catch(() => undefined);
        return { status: 200, body: { ...document, language } };
      } catch (error) {
        return failure(error);
      }
    },

    async setLanguage(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const language = requireProjectLanguage(body.language);
        const db = ProjectDb.open(root);
        try {
          db.setProjectLanguage(language);
        } finally {
          db.close();
        }
        return { status: 200, body: { language } };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
