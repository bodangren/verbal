import { lstatSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as publishModule from "./publish";

const { partialPathFor, publishAtomically } = publishModule;

describe("partialPathFor", () => {
  it("keeps the extension at the end of the partial path", () => {
    expect(partialPathFor("/out/final.mp4", "job")).toBe("/out/final.job.partial.mp4");
    expect(partialPathFor("/out/final.webm", "job")).toBe("/out/final.job.partial.webm");
    expect(partialPathFor("/out/final.mkv", "job")).toBe("/out/final.job.partial.mkv");
    expect(partialPathFor("/out/final.wav", "job")).toBe("/out/final.job.partial.wav");
    expect(partialPathFor("/out/final", "job")).toBe("/out/final.job.partial");
  });
});

describe("publishAtomically", () => {
  it("writes the partial, renames it, then runs afterRename in order", async () => {
    const events: string[] = [];

    await publishAtomically({
      outputPath: "/out/final.mp4",
      jobId: "job",
      write: async (partialPath) => {
        events.push(`write:${partialPath}`);
      },
      rename: async (from, to) => {
        events.push(`rename:${from}->${to}`);
      },
      afterRename: async () => {
        events.push("afterRename");
      },
    });

    expect(events).toEqual([
      "write:/out/final.job.partial.mp4",
      "rename:/out/final.job.partial.mp4->/out/final.mp4",
      "afterRename",
    ]);
  });

  it("unlinks only the partial and skips rename and afterRename on failure", async () => {
    const events: string[] = [];

    await expect(
      publishAtomically({
        outputPath: "/out/final.mp4",
        jobId: "job",
        write: async () => {
          throw new Error("failed");
        },
        rename: async (from, to) => {
          events.push(`rename:${from}->${to}`);
        },
        unlink: async (path) => {
          events.push(`unlink:${path}`);
        },
        afterRename: async () => {
          events.push("afterRename");
        },
      }),
    ).rejects.toThrow("failed");

    expect(events).toEqual(["unlink:/out/final.job.partial.mp4"]);
  });

  it("leaves an existing destination byte-identical and removes only the partial on failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "publish-"));
    try {
      const destination = join(directory, "out.mp4");
      await writeFile(destination, "old");

      await expect(
        publishAtomically({
          outputPath: destination,
          jobId: "job",
          write: async (partialPath) => {
            await writeFile(partialPath, "new-bytes");
            throw new Error("failed after partial write");
          },
        }),
      ).rejects.toThrow("failed after partial write");

      expect(await readFile(destination, "utf8")).toBe("old");
      expect(await readdir(directory)).toEqual(["out.mp4"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("renames a real partial over the destination on success", async () => {
    const directory = await mkdtemp(join(tmpdir(), "publish-"));
    try {
      const destination = join(directory, "out.mp4");
      await writeFile(destination, "old");

      await publishAtomically({
        outputPath: destination,
        jobId: "job",
        write: async (partialPath) => {
          await writeFile(partialPath, "new-bytes");
        },
      });

      expect(await readFile(destination, "utf8")).toBe("new-bytes");
      expect(await readdir(directory)).toEqual(["out.mp4"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("skips the rename and unlinks the partial when beforeRename returns false", async () => {
    const events: string[] = [];

    await publishAtomically({
      outputPath: "/out/final.mp4",
      jobId: "job",
      write: async (partialPath) => {
        events.push(`write:${partialPath}`);
      },
      beforeRename: () => false,
      rename: async (from, to) => {
        events.push(`rename:${from}->${to}`);
      },
      unlink: async (path) => {
        events.push(`unlink:${path}`);
      },
      afterRename: async () => {
        events.push("afterRename");
      },
    });

    expect(events).toEqual([
      "write:/out/final.job.partial.mp4",
      "unlink:/out/final.job.partial.mp4",
    ]);
  });

  it("leaves the destination untouched when beforeRename returns false", async () => {
    const directory = await mkdtemp(join(tmpdir(), "publish-"));
    try {
      const destination = join(directory, "out.mp4");
      await writeFile(destination, "old");

      await publishAtomically({
        outputPath: destination,
        jobId: "job",
        write: async (partialPath) => {
          await writeFile(partialPath, "new-bytes");
        },
        beforeRename: () => false,
      });

      expect(await readFile(destination, "utf8")).toBe("old");
      expect(await readdir(directory)).toEqual(["out.mp4"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

type Lstat = (path: string) => Promise<{
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  isSymbolicLink: () => boolean;
}>;

type DestinationExports = {
  destinationSignature?: (path: string, lstat?: Lstat) => Promise<string | null>;
  assertDestinationUnchanged?: (path: string, observed: string | null, lstat?: Lstat) => Promise<void>;
};

/** The two publish helpers, or a failed assertion while they are missing. */
function destinationExports(): Required<DestinationExports> {
  const pub = publishModule as unknown as DestinationExports;
  expect(pub.destinationSignature, "destinationSignature export").toEqual(expect.any(Function));
  expect(pub.assertDestinationUnchanged, "assertDestinationUnchanged export").toEqual(
    expect.any(Function),
  );
  return pub as Required<DestinationExports>;
}

/** A real lstat in the shape the signature reads. */
const realLstat: Lstat = async (target) => {
  const info = lstatSync(target);
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeMs: info.mtimeMs,
    isSymbolicLink: () => info.isSymbolicLink(),
  };
};

describe("destinationSignature (S8a)", () => {
  it("returns the same token for the same file and null for an absent path", async () => {
    const { destinationSignature } = destinationExports();
    const directory = await mkdtemp(join(tmpdir(), "sig-"));
    try {
      const file = join(directory, "out.mp4");
      await writeFile(file, "same");
      const a = await destinationSignature(file);
      const b = await destinationSignature(file);
      expect(typeof a).toBe("string");
      expect(a).toBe(b);
      expect(await destinationSignature(join(directory, "missing.mp4"))).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("changes when size, mtime or inode changes and sees a symlink as itself", async () => {
    const { destinationSignature } = destinationExports();
    const directory = await mkdtemp(join(tmpdir(), "sig-"));
    try {
      const file = join(directory, "out.mp4");
      await writeFile(file, "one");
      const before = await destinationSignature(file);

      // size change
      await writeFile(file, "one-two-three");
      const afterSize = await destinationSignature(file);
      expect(afterSize).not.toBe(before);

      // inode change: a rename replaces the entry with another file's inode
      const inodeBefore = await destinationSignature(file);
      const replacement = join(directory, "replacement.mp4");
      await writeFile(replacement, "one-two-three");
      await rename(replacement, file);
      const afterInode = await destinationSignature(file);
      expect(afterInode).not.toBe(inodeBefore);

      // mtime change: an injected lstat controls it
      const fixed = { dev: 1, ino: 2, size: 3, mtimeMs: 100, isSymbolicLink: () => false };
      const changedMtime = { ...fixed, mtimeMs: 200 };
      const t1 = await destinationSignature("/fake", async () => fixed);
      const t2 = await destinationSignature("/fake", async () => changedMtime);
      expect(t2).not.toBe(t1);

      // symlink is seen as itself (lstat, not stat)
      const target = join(directory, "target.mp4");
      await writeFile(target, "target");
      const link = join(directory, "link.mp4");
      await symlink(target, link);
      const linkToken = await destinationSignature(link, realLstat);
      const targetToken = await destinationSignature(target, realLstat);
      expect(linkToken).not.toBeNull();
      expect(targetToken).not.toBeNull();
      // A symlink's lstat differs from the target's lstat (different inode and size).
      expect(linkToken).not.toBe(targetToken);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("throws on a stat error other than ENOENT (S8a)", async () => {
    const { destinationSignature } = destinationExports();
    await expect(
      destinationSignature("/nope", async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });
});

describe("assertDestinationUnchanged (S8a)", () => {
  it("throws when destination appears, disappears or changes; passes when unchanged", async () => {
    const { destinationSignature, assertDestinationUnchanged } = destinationExports();
    const directory = await mkdtemp(join(tmpdir(), "sig-"));
    try {
      const file = join(directory, "out.mp4");
      // absent at start, appears later -> change
      await writeFile(file, "new");
      await expect(assertDestinationUnchanged(file, null)).rejects.toThrow(/destination changed/i);

      // present at start, disappears -> change
      const token = await destinationSignature(file);
      await rm(file);
      await expect(assertDestinationUnchanged(file, token)).rejects.toThrow(/destination changed/i);

      // present at start, changes -> change
      await writeFile(file, "old");
      const token2 = await destinationSignature(file);
      await writeFile(file, "changed-content");
      await expect(assertDestinationUnchanged(file, token2)).rejects.toThrow(/destination changed/i);

      // unchanged -> passes
      const stable = join(directory, "stable.mp4");
      await writeFile(stable, "same");
      const stableToken = await destinationSignature(stable);
      await expect(assertDestinationUnchanged(stable, stableToken)).resolves.toBeUndefined();

      // absent stays absent -> passes
      await expect(
        assertDestinationUnchanged(join(directory, "never.mp4"), null),
      ).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed on a stat error other than ENOENT (S8a)", async () => {
    const { assertDestinationUnchanged } = destinationExports();
    await expect(
      assertDestinationUnchanged("/nope", "tok", async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).rejects.toThrow();
  });
});

describe("publishAtomically: one publisher at a time for a destination", () => {
  /** A publication that waits in `afterRename` until `release` is called. */
  function held(outputPath: string, jobId: string, events: string[]) {
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const done = publishAtomically({
      outputPath,
      jobId,
      write: async () => void events.push(`write ${jobId}`),
      beforeRename: async () => {
        events.push(`check ${jobId}`);
        return true;
      },
      rename: async () => void events.push(`rename ${jobId}`),
      afterRename: async () => {
        await gate;
        events.push(`after ${jobId}`);
      },
      unlink: async () => undefined,
    });
    return { release, done };
  }

  const settle = () => new Promise((done) => setTimeout(done, 50));

  it("holds the check and the renames of a second job, and not its write", async () => {
    const folder = await mkdtemp(join(tmpdir(), "verbal-publish-"));
    try {
      await symlink(folder, join(folder, "linked"));
      const events: string[] = [];
      const first = held(join(folder, "out.mp4"), "a", events);
      await settle();
      // The same destination, named through a link to its folder.
      const second = held(join(folder, "linked", "out.mp4"), "b", events);
      await settle();
      expect(events).toEqual(["write a", "check a", "rename a", "write b"]);
      second.release();
      first.release();
      await Promise.all([first.done, second.done]);
      expect(events.slice(4)).toEqual(["after a", "check b", "rename b", "after b"]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("does not hold a job with another destination", async () => {
    const events: string[] = [];
    const first = held("/out/one.mp4", "a", events);
    await settle();
    const second = held("/out/two.mp4", "b", events);
    second.release();
    await second.done;
    expect(events).not.toContain("after a");
    first.release();
    await first.done;
  });

  it("releases the destination when a publication throws", async () => {
    const failing = publishAtomically({
      outputPath: "/out/final.mp4",
      jobId: "a",
      write: async () => undefined,
      beforeRename: async () => {
        throw new Error("refused");
      },
      unlink: async () => undefined,
    });
    await expect(failing).rejects.toThrow("refused");
    const events: string[] = [];
    const next = held("/out/final.mp4", "b", events);
    next.release();
    await next.done;
    expect(events).toContain("rename b");
  });
});
