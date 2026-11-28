import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProject, nodeFileSystem, openProject, saveProject } from "@verbal/core";
import { pendingProjectLocks, withProjectLock } from "./project-lock";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const roots: string[] = [];

function tempRoot(): string {
  const root = path.join(mkdtempSync(path.join(SCRATCH, "verbal-lock-")), "demo");
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One read-modify-write of the project name, as the callers do. */
function renameSection(root: string, n: number, delayMs: number): Promise<void> {
  return withProjectLock(root, async () => {
    const project = await openProject(nodeFileSystem, root);
    await sleep(delayMs);
    await saveProject(nodeFileSystem, root, { ...project, name: `Demo ${n}` });
  });
}

describe("withProjectLock", () => {
  it("serializes ten concurrent renames so the last write wins", async () => {
    const root = tempRoot();
    await createProject(nodeFileSystem, root, { name: "Demo", id: "p1" });
    // Without a lock these delays land reads and writes out of order, so a
    // stale snapshot would clobber a newer one and the final name would not
    // be the last queued write.
    const delays = [9, 1, 7, 2, 6, 3, 5, 4, 8, 1];

    await Promise.all(delays.map((delayMs, n) => renameSection(root, n, delayMs)));

    const project = await openProject(nodeFileSystem, root);
    expect(project.name).toBe("Demo 9");
  });

  it("a throwing section does not block the next", async () => {
    const root = tempRoot();
    await createProject(nodeFileSystem, root, { name: "Demo", id: "p1" });
    const order: number[] = [];

    const first = withProjectLock(root, async () => {
      order.push(1);
      throw new Error("boom");
    });
    const second = withProjectLock(root, async () => {
      order.push(2);
      const project = await openProject(nodeFileSystem, root);
      await saveProject(nodeFileSystem, root, project);
    });

    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBeUndefined();
    expect(order).toEqual([1, 2]);
  });

  it("removes the lock entry after the queue drains", async () => {
    const root = tempRoot();
    await createProject(nodeFileSystem, root, { name: "Demo", id: "p1" });

    expect(pendingProjectLocks()).toBe(0);
    await withProjectLock(root, async () => {
      await saveProject(nodeFileSystem, root, await openProject(nodeFileSystem, root));
    });
    await vi.waitFor(() => expect(pendingProjectLocks()).toBe(0));
  });

  it(
    "rejects a nested lock on the same root instead of deadlocking",
    { timeout: 2000 },
    async () => {
      const root = tempRoot();
      await expect(
        withProjectLock(root, () => withProjectLock(root, async () => undefined)),
      ).rejects.toThrow(`withProjectLock is not re-entrant: ${path.resolve(root)}`);
    },
  );

  it("allows nesting locks for different roots", async () => {
    const order: string[] = [];
    await withProjectLock("/a", async () => {
      order.push("a");
      await withProjectLock("/b", async () => {
        order.push("b");
      });
    });
    expect(order).toEqual(["a", "b"]);
  });
});
