import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMatchedAsset } from "./matched-asset";

describe("resolveMatchedAsset", () => {
  let roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots = [];
  });

  async function fixture(bytes = Buffer.from("matched bytes")) {
    const root = await mkdtemp(path.join(os.tmpdir(), "verbal-matched-"));
    roots.push(root);
    const directory = path.join(root, "assets", "speech");
    await mkdir(directory, { recursive: true });
    const assetId = createHash("sha256").update(bytes).digest("hex");
    const file = path.join(directory, `${assetId}.wav`);
    await writeFile(file, bytes);
    return {
      root,
      directory,
      file,
      asset: { assetId, provider: "fake", kind: "matched", path: `assets/speech/${assetId}.wav` },
    };
  }

  it("accepts only the matched asset with exact provider, path, file type and bytes", async () => {
    const data = await fixture();
    await expect(resolveMatchedAsset(data.root, data.asset, "fake")).resolves.toBe(data.file);
    await expect(resolveMatchedAsset(data.root, { ...data.asset, provider: "minimax" }, "fake")).resolves.toBeNull();
    await expect(resolveMatchedAsset(data.root, { ...data.asset, kind: "provider" }, "fake")).resolves.toBeNull();
    await expect(resolveMatchedAsset(data.root, { ...data.asset, path: "assets/speech/other.wav" }, "fake")).resolves.toBeNull();
    await writeFile(data.file, "changed bytes");
    await expect(resolveMatchedAsset(data.root, data.asset, "fake")).resolves.toBeNull();
  });

  it("rejects a symlinked speech folder and a symlinked file", async () => {
    const folderData = await fixture();
    const elsewhere = path.join(folderData.root, "elsewhere");
    await mkdir(elsewhere);
    await rm(path.join(folderData.root, "assets", "speech"), { recursive: true });
    await symlink(elsewhere, path.join(folderData.root, "assets", "speech"));
    await expect(resolveMatchedAsset(folderData.root, folderData.asset, "fake")).resolves.toBeNull();

    const fileData = await fixture();
    const outside = path.join(fileData.root, "outside.wav");
    await writeFile(outside, "matched bytes");
    await rm(fileData.file);
    await symlink(outside, fileData.file);
    await expect(resolveMatchedAsset(fileData.root, fileData.asset, "fake")).resolves.toBeNull();
  });

  it("rejects a non-regular asset path", async () => {
    const data = await fixture();
    await rm(data.file);
    await mkdir(data.file);
    await expect(resolveMatchedAsset(data.root, data.asset, "fake")).resolves.toBeNull();
  });
});
