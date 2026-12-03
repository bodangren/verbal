import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { SPEECH_ASSET_DIR } from "./speech-db";

export type MatchedSpeechAsset = {
  assetId: string;
  provider: string;
  kind: string;
  path: string;
};

export async function resolveMatchedAsset(
  root: string,
  asset: MatchedSpeechAsset | null,
  expectedProvider: string,
): Promise<string | null> {
  if (
    asset === null ||
    asset.kind !== "matched" ||
    asset.provider !== expectedProvider ||
    !/^[0-9a-f]{64}$/.test(asset.assetId)
  ) {
    return null;
  }
  const expectedRelative = path.posix.join(SPEECH_ASSET_DIR, `${asset.assetId}.wav`);
  if (asset.path !== expectedRelative) return null;
  try {
    const realRoot = await realpath(path.resolve(root));
    const directory = path.join(realRoot, SPEECH_ASSET_DIR);
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return null;
    if ((await realpath(directory)) !== directory) return null;
    const file = path.join(directory, `${asset.assetId}.wav`);
    const fileStat = await lstat(file);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return null;
    if ((await realpath(file)) !== file) return null;
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== asset.assetId) return null;
    return file;
  } catch {
    return null;
  }
}
