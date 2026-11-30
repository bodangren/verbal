import { nodeFileSystem, projectPaths, type FileSystem } from "@verbal/core";
import {
  COMMENTS_SCHEMA_VERSION,
  formatLink,
  parseComments,
  type Comment,
  type CommentAnchor,
  type CommentsDocument,
  type LinkTarget,
} from "@verbal/storyboard";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { parseMediaContext } from "./storyboard-api";
import {
  createResolveApi,
  validateResolveOverrides,
  type ResolveBrandResponse,
  type ResolveQuery,
  type ResolveSceneResponse,
} from "./resolve-api";
import { requireAbsolutePath } from "./validation";

export type CommentResolution = Comment & {
  link: string;
  status: "resolved" | "unresolved";
  resolution: ResolveSceneResponse | ResolveBrandResponse | null;
  errorCode: string | null;
  error: string | null;
};

export type CommentsResponse = {
  schemaVersion: number;
  comments: CommentResolution[];
};

export type CommentsQuery = {
  root: unknown;
  brand?: unknown;
  fps?: unknown;
  includeBrand?: unknown;
  /** Optional JSON-encoded media context (spec D8). */
  context?: unknown;
};

export type CommentsApiDeps = {
  fs: FileSystem;
  resolve?: (query: ResolveQuery) => Promise<ApiResponse>;
};

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Reads `comments.json`, treating a missing file as an empty list. */
export async function readComments(fs: FileSystem, root: string): Promise<CommentsDocument> {
  try {
    return parseComments(await fs.readFile(projectPaths(root).comments));
  } catch (error) {
    if (isNotFound(error)) {
      return { schemaVersion: COMMENTS_SCHEMA_VERSION, comments: [] };
    }
    throw error;
  }
}

function anchorTarget(anchor: CommentAnchor): LinkTarget {
  switch (anchor.kind) {
    case "time":
      return { kind: "time", seconds: anchor.seconds };
    case "scene":
      return { kind: "scene", sceneId: anchor.sceneId };
    case "word":
      return { kind: "word", wordId: anchor.wordId };
  }
}

function timeValueFromLink(link: string): string {
  const fragment = link.slice(link.indexOf("#") + 1);
  const first = fragment.split("&")[0] ?? "";
  return decodeURIComponent(first.slice(first.indexOf("=") + 1));
}

function selectorQuery(target: LinkTarget, link: string): Partial<ResolveQuery> {
  switch (target.kind) {
    case "time":
      return { t: timeValueFromLink(link) };
    case "scene":
      return { scene: target.sceneId };
    case "word":
      return { word: target.wordId };
  }
}

function errorOf(body: unknown): { errorCode: string | null; error: string } {
  if (typeof body !== "object" || body === null) {
    return { errorCode: null, error: "anchor does not resolve" };
  }
  const record = body as { code?: unknown; error?: unknown };
  return {
    errorCode: typeof record.code === "string" ? record.code : null,
    error: typeof record.error === "string" ? record.error : "anchor does not resolve",
  };
}

/**
 * Read-only comments endpoint. Each comment keeps its stored anchor and gains
 * one canonical link plus one resolution result. A stale anchor becomes
 * `unresolved`; it never drops or changes the comment.
 */
export function createCommentsApi(overrides: Partial<CommentsApiDeps> = {}) {
  const fs = overrides.fs ?? nodeFileSystem;
  const resolve =
    overrides.resolve ?? ((query: ResolveQuery) => createResolveApi({ fs }).get(query));

  return {
    async get(query: CommentsQuery): Promise<ApiResponse> {
      try {
        const root = requireAbsolutePath(query.root, "root");
        const mediaContext = parseMediaContext(query.context);
        if (mediaContext?.kind === "preview") {
          return {
            status: 422,
            body: {
              code: "preview-read-only",
              error: "Comments are not available on a transient preview timeline.",
            },
          };
        }
        const resolveSettings = validateResolveOverrides(query);
        const document = await readComments(fs, root);

        const settings: Partial<ResolveQuery> = {
          fps: resolveSettings.fps,
          includeBrand: resolveSettings.includeBrand,
          ...(resolveSettings.brand === undefined ? {} : { brand: resolveSettings.brand }),
          ...(query.context === undefined ? {} : { context: query.context }),
        };

        const entries = document.comments.map((comment) => {
          const target = anchorTarget(comment.anchor);
          const link = formatLink({ root, target });
          return { comment, target, key: link, link };
        });

        const pending = new Map<string, Promise<ApiResponse>>();
        for (const entry of entries) {
          if (!pending.has(entry.key)) {
            pending.set(
              entry.key,
              resolve({ root, ...selectorQuery(entry.target, entry.link), ...settings }),
            );
          }
        }

        const resolved = new Map(
          await Promise.all(
            [...pending].map(async ([key, response]) => [key, await response] as const),
          ),
        );

        const comments: CommentResolution[] = [];
        for (const entry of entries) {
          const response = resolved.get(entry.key);
          if (response === undefined) {
            continue;
          }
          if (response.status === 200) {
            comments.push({
              ...entry.comment,
              link: entry.link,
              status: "resolved",
              resolution: response.body as ResolveSceneResponse | ResolveBrandResponse,
              errorCode: null,
              error: null,
            });
            continue;
          }
          if (response.status === 404 || response.status === 422) {
            const problem = errorOf(response.body);
            comments.push({
              ...entry.comment,
              link: entry.link,
              status: "unresolved",
              resolution: null,
              errorCode: problem.errorCode,
              error: problem.error,
            });
            continue;
          }
          return response;
        }

        return {
          status: 200,
          body: { schemaVersion: document.schemaVersion, comments } satisfies CommentsResponse,
        };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
