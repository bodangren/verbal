import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProject, nodeFileSystem, openProject, saveProject } from "@verbal/core";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const parents: string[] = [];

function tempRoot(): string {
  const parent = mkdtempSync(path.join(SCRATCH, "verbal-race-"));
  parents.push(parent);
  return path.join(parent, "demo");
}

afterEach(() => {
  for (const parent of parents.splice(0)) {
    rmSync(parent, { recursive: true, force: true });
  }
});

describe("project races on project.db", () => {
  it("concurrent creates leave one project and one already-exists refusal", async () => {
    const root = tempRoot();

    const [left, right] = await Promise.allSettled([
      createProject(nodeFileSystem, root, { name: "Left", id: "p1" }),
      createProject(nodeFileSystem, root, { name: "Right", id: "p2" }),
    ]);

    const fulfilled = [left, right].filter((outcome) => outcome.status === "fulfilled");
    const rejected = [left, right].filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const refusal = rejected[0];
    expect(refusal?.status).toBe("rejected");
    expect(
      refusal?.status === "rejected" &&
        typeof refusal.reason === "object" &&
        refusal.reason !== null &&
        "code" in refusal.reason,
    ).toBe(true);

    const project = await openProject(nodeFileSystem, root);
    expect(["Left", "Right"]).toContain(project.name);
  });

  it("an open racing renames always reads a complete document", async () => {
    const root = tempRoot();
    const created = await createProject(nodeFileSystem, root, { name: "Demo", id: "p1" });

    const renames = (async () => {
      for (let n = 0; n < 25; n += 1) {
        const project = await openProject(nodeFileSystem, root);
        await saveProject(nodeFileSystem, root, {
          ...project,
          name: n % 2 === 0 ? "Even" : "Odd",
        });
      }
    })();

    const opens = Array.from({ length: 25 }, () => openProject(nodeFileSystem, root));
    const [opened] = await Promise.all([Promise.all(opens), renames]).then(([docs]) => [docs]);
    expect(opened).toHaveLength(25);

    for (const document of opened ?? []) {
      expect(document).toMatchObject({ id: created.id, createdAt: created.createdAt });
      expect(["Demo", "Even", "Odd"]).toContain(document.name);
    }
  });
});
