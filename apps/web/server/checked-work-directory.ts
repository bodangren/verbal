import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { ExportError } from "@verbal/media";

export async function ensureCheckedDirectory(root: string, directory: string): Promise<void> {
  const rootPath = path.resolve(root);
  const rootStat = await lstat(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (await realpath(rootPath)) !== rootPath) {
    throw new ExportError("output-failed", "the project work directory is not a canonical directory");
  }
  const targetPath = path.resolve(directory);
  const relative = path.relative(rootPath, targetPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ExportError("output-failed", "the export work directory is outside the project");
  }
  let current = rootPath;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      await mkdir(current);
    } catch (error) {
      if (
        !(
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: unknown }).code === "EEXIST"
        )
      ) {
        throw error;
      }
    }
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(current)) !== current) {
      throw new ExportError("output-failed", "the export work directory is not a canonical directory");
    }
  }
}

export async function checkCheckedDirectory(root: string, directory: string): Promise<void> {
  const rootPath = path.resolve(root);
  const rootStat = await lstat(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (await realpath(rootPath)) !== rootPath) {
    throw new ExportError("output-failed", "the project work directory is not a canonical directory");
  }
  const targetPath = path.resolve(directory);
  const relative = path.relative(rootPath, targetPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ExportError("output-failed", "the export work directory is outside the project");
  }
  let current = rootPath;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(current)) !== current) {
      throw new ExportError("output-failed", "the export work directory is not a canonical directory");
    }
  }
}

export async function ensureCheckedFile(root: string, file: string): Promise<void> {
  const rootPath = path.resolve(root);
  const targetPath = path.resolve(file);
  const relative = path.relative(rootPath, targetPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ExportError("output-failed", "the export input is outside the project");
  }
  const stat = await lstat(targetPath);
  if (!stat.isFile() || stat.isSymbolicLink() || (await realpath(targetPath)) !== targetPath) {
    throw new ExportError("output-failed", "the export input is not a canonical file");
  }
}
