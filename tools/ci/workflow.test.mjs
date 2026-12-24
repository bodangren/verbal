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

  it("pins the same two actions by commit in both jobs, and the cache action in the media job", () => {
    const check = actions(jobs().get("check") ?? []);
    const media = actions(jobs().get("media") ?? []);
    expect(check).toHaveLength(2);
    for (const action of media) expect(action).toMatch(/@[0-9a-f]{40}$/);
    expect(media.filter((action) => !action.startsWith("actions/cache@"))).toEqual(check);
    expect(media).toHaveLength(3);
  });

  it("keeps the FFmpeg packages of the media job in a cache, one for each runner image", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media).toContain('echo "name=$ImageOS-$ImageVersion" >> "$GITHUB_OUTPUT"');
    expect(media).toMatch(
      /uses: actions\/cache@[0-9a-f]{40} # v\d+\.\d+\.\d+\nwith:\npath: ~\/ffmpeg-debs\n/,
    );
    expect(media).toContain(
      "key: ffmpeg-debs-${{ runner.os }}-${{ steps.image.outputs.name }}-v1",
    );
  });

  it("installs FFmpeg from the cached packages, or from apt, and prints the version", () => {
    const media = jobs().get("media") ?? [];
    const step = media.slice(
      media.indexOf("- name: Install FFmpeg"),
      media.indexOf("- name: Install dependencies"),
    );
    const install = "sudo apt-get install -y --no-install-recommends";
    // `bash` fails the step when any command of a pipe fails.
    expect(step).toContain("shell: bash");
    const hit = step.findIndex((line) => line.includes(`${install} --no-download ~/ffmpeg-debs/*.deb`));
    const otherwise = step.indexOf("else");
    expect(hit).toBeGreaterThanOrEqual(0);
    expect(otherwise).toBeGreaterThan(hit);
    // The hit path reads no package list.
    expect(step.slice(0, otherwise).join("\n")).not.toContain("apt-get update");
    const fallback = step.slice(otherwise);
    const order = [
      "sudo apt-get update",
      `${install} --download-only ffmpeg`,
      "cp /var/cache/apt/archives/*.deb ~/ffmpeg-debs/",
      `${install} ~/ffmpeg-debs/*.deb`,
      "fi",
      "ffmpeg -version | sed -n 1p",
    ].map((line) => fallback.indexOf(line));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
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

  // Without the lists of `apt-get update`, apt can name a cached version as a download. It then
  // finds the file only in its own cache folder, so `--no-download` needs the files there.
  it("copies the cached FFmpeg packages to the apt cache before the install from them", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    const copy = media.indexOf("sudo cp ~/ffmpeg-debs/*.deb /var/cache/apt/archives/");
    expect(copy).toBeGreaterThanOrEqual(0);
    expect(media.indexOf("--no-download ~/ffmpeg-debs/*.deb")).toBeGreaterThan(copy);
  });

  it("runs the CLI journey on the build, after the build", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media.indexOf("run: npm run e2e:cli")).toBeGreaterThan(media.indexOf("run: npm run build"));
    expect(media).toContain(
      'if: ${{ !cancelled() }}\nrun: npm run e2e:cli\nenv:\nE2E_SKIP_BUILD: "1"',
    );
  });

  it("checks the local boundary on the build, after the build", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media.indexOf("run: npm run e2e:boundary")).toBeGreaterThan(media.indexOf("run: npm run build"));
    expect(media).toContain(
      'if: ${{ !cancelled() }}\nrun: npm run e2e:boundary\nenv:\nE2E_SKIP_BUILD: "1"',
    );
  });

  it("runs the UX gate on the build of the media job", () => {
    const media = (jobs().get("media") ?? []).join("\n");
    expect(media).toContain("run: node tools/e2e/ux-gates.mjs");
    expect(media).toContain("UX_CHROME: /usr/bin/google-chrome");
    expect(media).toContain('UX_SKIP_BUILD: "1"');
  });
});
