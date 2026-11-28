import { nodeFileSystem, openProject, ProjectError } from "@verbal/core";
import { OLD_PROJECT_MESSAGE } from "@verbal/core/project-db";
import { failure, messageOf } from "./api-errors";
import type { ApiResponse } from "./jobs-api";

/**
 * Checks that a folder is a current project before a write route touches it.
 *
 * A folder with `project.json` only is an old project: it gets 410 and the
 * old-version message. A folder with no project gets 404. Any other open
 * failure (a damaged database, a newer schema) also refuses the write. The
 * check runs before the route reads or writes anything, so a direct call on
 * an old folder changes no file.
 */
export async function requireCurrentProject(root: string): Promise<ApiResponse | null> {
  try {
    await assertCurrentProject(root);
    return null;
  } catch (error) {
    if (error instanceof ProjectError && error.code === "old-project") {
      return { status: 410, body: { code: error.code, error: OLD_PROJECT_MESSAGE } };
    }
    if (error instanceof ProjectError && error.code === "not-found") {
      return { status: 404, body: { error: messageOf(error) } };
    }
    return failure(error);
  }
}

/**
 * The throwing form of the guard, for routes whose caller maps errors with
 * `failure`. Throws the same `ProjectError` that `openProject` raises.
 */
export async function assertCurrentProject(root: string): Promise<void> {
  await openProject(nodeFileSystem, root);
}
