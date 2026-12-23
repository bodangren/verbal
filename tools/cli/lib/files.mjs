// Writes one new file. It never replaces a path (spec FR2).
import { randomBytes } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { CliError } from "./output.mjs";

function writeError(file, error) {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") {
    return new CliError("invalid-arguments", `the folder of ${file} does not exist`);
  }
  return new CliError("internal-error", `${file} was not written: ${error.message}`);
}

/**
 * Writes `text` to a temporary file beside `file` and publishes it with `link`,
 * which fails when the path exists. It removes only its own temporary file.
 */
export async function writeNewFile(file, text) {
  const temporary = `${file}.${randomBytes(3).toString("hex")}.tmp`;
  let handle;
  try {
    handle = await open(temporary, "wx");
  } catch (error) {
    throw writeError(file, error);
  }
  try {
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    await link(temporary, file);
  } catch (error) {
    if (error.code === "EEXIST") throw new CliError("output-exists", `${file} exists already`);
    throw writeError(file, error);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
