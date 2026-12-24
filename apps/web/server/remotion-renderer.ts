import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createProcessRenderer, nodeProcessRunner, type SlideRenderer } from "@verbal/compose";
import { rendererEnvironment } from "../../../tools/remotion/environment.mjs";

export { rendererEnvironment };

/** Locates the Remotion renderer relative to the server's working directory. */
export function resolveRendererPath(): string {
  const fromEnv = process.env.VERBAL_REMOTION_RENDERER;
  if (fromEnv !== undefined && fromEnv !== "") {
    return path.resolve(fromEnv);
  }

  const candidates = [
    path.resolve("tools/remotion/render.mjs"),
    path.resolve("../../tools/remotion/render.mjs"),
  ];

  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

function hashDirectory(hash: ReturnType<typeof createHash>, directory: string, root: string): void {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );

  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      hashDirectory(hash, full, root);
      continue;
    }
    hash.update(path.relative(root, full));
    hash.update("\0");
    hash.update(readFileSync(full));
    hash.update("\0");
  }
}

/**
 * Cache identity for the renderer. It hashes the current renderer script and
 * its source tree, so a stale bundle stamp cannot stand in for changed source.
 */
export function rendererIdentity(rendererPath: string): string {
  try {
    const hash = createHash("sha256");
    hash.update(path.basename(rendererPath));
    hash.update("\0");
    hash.update(readFileSync(rendererPath));
    hash.update("\0");
    const source = path.join(path.dirname(rendererPath), "src");
    hashDirectory(hash, source, source);
    return `${rendererPath}:${hash.digest("hex")}`;
  } catch {
    return rendererPath;
  }
}

/** Checks for the Remotion bundler installed beside the renderer file. */
export function rendererDependenciesInstalled(
  rendererPath: string,
  exists: (p: string) => boolean,
): boolean {
  return exists(path.join(path.dirname(rendererPath), "node_modules", "@remotion", "bundler"));
}

/** Answers a render that needs slides when Remotion is not installed. */
export const RENDERER_MISSING_MESSAGE =
  "Cannot find package '@remotion/bundler': the slide renderer is not installed in tools/remotion";

/** Production slide renderer: a Node child process running `render.mjs`. */
export function createStoryboardRenderer(): SlideRenderer {
  return createProcessRenderer({
    command: process.execPath,
    args: [resolveRendererPath()],
    run: nodeProcessRunner,
    env: rendererEnvironment(),
    timeoutMs: 300_000,
  });
}
