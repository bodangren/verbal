// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const text = readFileSync(new URL("../../.github/workflows/check.yml", import.meta.url), "utf8");
const lines = text.split("\n");

/** The lines of each job: a key at two spaces below `jobs:`, up to the next one. */
function jobs() {
  const found = new Map();
  let inJobs = false;
  let current;
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inJobs = line === "jobs:";
      current = undefined;
    } else if (inJobs) {
      const name = /^ {2}([\w-]+):$/.exec(line)?.[1];
      if (name !== undefined) {
        current = [];
        found.set(name, current);
      } else {
        current?.push(line.trim());
      }
    }
  }
  return found;
}

const actions = (body) =>
  body.flatMap((line) => /^(?:- )?uses: (\S+)/.exec(line)?.[1] ?? []).sort();

describe("the check workflow", () => {
  it("has the jobs check and media, and no other job", () => {
    expect([...jobs().keys()]).toEqual(["check", "media"]);
  });

  it("reads no secret and uploads no artifact", () => {
    expect(lines.filter((line) => line.includes("secrets."))).toEqual([]);
    expect(lines.filter((line) => line.includes("upload-artifact"))).toEqual([]);
  });

  it("gives the media job 45 minutes and read access only", () => {
    const media = jobs().get("media") ?? [];
    expect(media).toContain("timeout-minutes: 45");
    expect(media).toContain("contents: read");
    expect(media).toContain("persist-credentials: false");
  });

  it("pins the same two actions by commit in both jobs", () => {
    const check = actions(jobs().get("check") ?? []);
    expect(check).toHaveLength(2);
    for (const action of check) expect(action).toMatch(/@[0-9a-f]{40}$/);
    expect(actions(jobs().get("media") ?? [])).toEqual(check);
  });

  it("runs the media tests, the build and the walkthrough in the media job", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media).toContain("npm ci --prefix tools/remotion");
    expect(media).toContain("run: npm run test:media");
    expect(media).toContain("run: npm run build");
    expect(media).toContain("run: npm run e2e");
    expect(media).toContain("E2E_CHROME: /usr/bin/google-chrome");
    expect(media).toContain("VERBAL_VERIFY_SH: ${{ github.workspace }}/tools/ci/verify-export.mjs");
  });

  it("runs the CLI journey on the build, after the build", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media.indexOf("run: npm run e2e:cli")).toBeGreaterThan(media.indexOf("run: npm run build"));
    expect(media).toContain(
      'if: ${{ !cancelled() }}\nrun: npm run e2e:cli\nenv:\nE2E_SKIP_BUILD: "1"',
    );
  });

  it("runs the UX gate on the build of the media job", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media).toContain("run: node tools/e2e/ux-gates.mjs");
    expect(media).toContain("UX_CHROME: /usr/bin/google-chrome");
    expect(media).toContain('UX_SKIP_BUILD: "1"');
  });
});
