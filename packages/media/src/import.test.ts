import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { importMedia, MediaError, type ImportFileSystem } from "./import";

function hashOf(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/** A 57-byte original; its truncated copy has only the first 8 bytes. */
const ORIGINAL = "The quick brown fox jumps over the lazy dog 0123456789abc";
const TRUNCATED = ORIGINAL.slice(0, 8);

class FakeFileSystem implements ImportFileSystem {
  readonly directories: string[] = [];
  readonly copies: { from: string; to: string; exclusive: boolean }[] = [];
  readonly removals: string[] = [];
  readonly renames: { from: string; to: string }[] = [];
  readonly syncs: string[] = [];
  readonly contents = new Map<string, Uint8Array>();

  async mkdir(path: string): Promise<void> {
    this.directories.push(path);
  }

  async copyFile(from: string, to: string, exclusive = false): Promise<void> {
    const data = this.contents.get(from);
    if (data === undefined) throw errno("ENOENT", `no such file: ${from}`);
    if (exclusive && this.contents.has(to)) {
      throw errno("EEXIST", `file already exists: ${to}`);
    }
    this.copies.push({ from, to, exclusive });
    this.contents.set(to, data);
  }

  async sha256(path: string): Promise<string> {
    const data = this.contents.get(path);
    if (data === undefined) throw errno("ENOENT", `no such file: ${path}`);
    return createHash("sha256").update(data).digest("hex");
  }

  async size(path: string): Promise<number | null> {
    const data = this.contents.get(path);
    return data === undefined ? null : data.byteLength;
  }

  async remove(path: string): Promise<void> {
    this.contents.delete(path);
    this.removals.push(path);
  }

  async rename(from: string, to: string): Promise<void> {
    const data = this.contents.get(from);
    if (data === undefined) throw errno("ENOENT", `no such file: ${from}`);
    this.contents.set(to, data);
    this.contents.delete(from);
    this.renames.push({ from, to });
  }

  async sync(path: string): Promise<void> {
    this.syncs.push(path);
  }
}

function destination(root: string, bytes: string, extension = ".mp4"): string {
  return `${root}/assets/sources/${hashOf(bytes)}${extension}`;
}

describe("importMedia (copy mode)", () => {
  it("hashes the original and stores it once at its content-addressed path", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/media/take.mp4", Buffer.from(ORIGINAL));

    const result = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
    });

    const final = destination("/projects/demo", ORIGINAL);
    expect(result).toEqual({
      mode: "copy",
      assetPath: `assets/sources/${hashOf(ORIGINAL)}.mp4`,
      absolutePath: final,
      hash: hashOf(ORIGINAL),
    });
    expect(fs.directories).toContain("/projects/demo/assets/sources");
    // The copy lands on the .part name and is renamed into place.
    expect(fs.copies).toEqual([
      { from: "/media/take.mp4", to: `${final}.part`, exclusive: true },
    ]);
    expect(fs.renames).toEqual([{ from: `${final}.part`, to: final }]);
    expect(fs.syncs).toEqual([`${final}.part`]);
    expect(fs.contents.get(final)).toEqual(Buffer.from(ORIGINAL));
  });

  it("stores two different files with the same name at two paths", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/a/clip.mp4", Buffer.from("first recording"));
    fs.contents.set("/b/clip.mp4", Buffer.from("second recording"));

    const first = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/a/clip.mp4",
      projectRoot: "/projects/demo",
    });
    const second = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/b/clip.mp4",
      projectRoot: "/projects/demo",
    });

    if (first.mode !== "copy" || second.mode !== "copy") {
      throw new Error("both imports must be copies");
    }
    expect(first.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mp4$/);
    expect(second.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mp4$/);
    expect(first.assetPath).not.toBe(second.assetPath);
    expect(fs.copies).toHaveLength(2);
  });

  it("stores the same bytes once: a second import writes nothing", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/media/take.mp4", Buffer.from("same bytes"));

    const first = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
    });
    const second = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
    });

    expect(second).toEqual(first);
    expect(fs.copies).toHaveLength(1);
    expect(fs.renames).toHaveLength(1);
  });

  it("replaces a truncated file at the hash name with the full original", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/media/take.mp4", Buffer.from(ORIGINAL));
    const final = destination("/projects/demo", ORIGINAL);
    fs.contents.set(final, Buffer.from(TRUNCATED));

    await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
    });

    expect(fs.contents.get(final)).toEqual(Buffer.from(ORIGINAL));
    expect(fs.renames).toEqual([{ from: `${final}.part`, to: final }]);
  });

  it("removes a leftover .part and does not let it block the import", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/media/take.mp4", Buffer.from(ORIGINAL));
    const final = destination("/projects/demo", ORIGINAL);
    fs.contents.set(`${final}.part`, Buffer.from("stale partial"));

    const result = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
    });

    expect(result.mode).toBe("copy");
    expect(fs.removals).toContain(`${final}.part`);
    expect(fs.contents.has(`${final}.part`)).toBe(false);
    expect(fs.contents.get(final)).toEqual(Buffer.from(ORIGINAL));
  });

  it("honours an explicit file name for the extension", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/media/take.mp4", Buffer.from("named bytes"));

    const result = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
      fileName: "intro.mov",
    });

    if (result.mode !== "copy") throw new Error("expected a copy");
    expect(result.assetPath).toMatch(/^assets\/sources\/[0-9a-f]{64}\.mov$/);
  });

  it("rejects a file name containing a path separator", async () => {
    const fs = new FakeFileSystem();

    await expect(
      importMedia(fs, {
        mode: "copy",
        sourcePath: "/media/take.mp4",
        projectRoot: "/projects/demo",
        fileName: "../escape.mp4",
      }),
    ).rejects.toBeInstanceOf(MediaError);
  });

  it("uses a hash the caller already computed and does not read the file twice", async () => {
    const fs = new FakeFileSystem();
    fs.contents.set("/media/take.mp4", Buffer.from(ORIGINAL));
    const hash = hashOf(ORIGINAL);

    const result = await importMedia(fs, {
      mode: "copy",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
      contentHash: hash,
    });

    if (result.mode !== "copy") throw new Error("expected a copy");
    expect(result.hash).toBe(hash);
    expect(result.absolutePath).toBe(destination("/projects/demo", ORIGINAL));
    expect(fs.copies).toHaveLength(1);
  });
});

describe("importMedia (reference mode)", () => {
  it("references the source in place without copying", async () => {
    const fs = new FakeFileSystem();

    const result = await importMedia(fs, {
      mode: "reference",
      sourcePath: "/media/take.mp4",
      projectRoot: "/projects/demo",
    });

    expect(result).toEqual({ mode: "reference", externalPath: "/media/take.mp4" });
    expect(fs.copies).toEqual([]);
  });

  it("requires an absolute source path", async () => {
    const fs = new FakeFileSystem();

    await expect(
      importMedia(fs, {
        mode: "reference",
        sourcePath: "media/take.mp4",
        projectRoot: "/projects/demo",
      }),
    ).rejects.toMatchObject({ code: "invalid-source" });
  });
});
