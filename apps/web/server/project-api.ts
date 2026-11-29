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

/** Project lifecycle endpoints. */
export function createProjectApi(fs: FileSystem = nodeFileSystem) {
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
        return { status: 200, body: { ...document, language: readLanguage(root) } };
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
