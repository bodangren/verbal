import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTitleStill } from "../e2e/voice-clone.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const SENTINELS = {
  OPENAI_API_KEY: "sentinel-openai",
  MINIMAX_API_KEY: "sentinel-minimax",
  VERBAL_TEST_SENTINEL: "sentinel-other",
};

/** Stands in for `render.mjs`: it records its own environment. */
const RECORDING_RENDERER = `
import { mkdirSync, writeFileSync } from "node:fs";
let body = "";
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  const { outputDirectory } = JSON.parse(body);
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(outputDirectory + "/environment.json", JSON.stringify(process.env));
  process.stdout.write("{}");
});
`;

/** Replaces the Remotion packages: they record the environment at load and at render. */
const FAKE_REMOTION = `
import { registerHooks } from "node:module";
const source = \`
import { writeFileSync } from "node:fs";
const atLoad = { ...process.env };
export async function bundle() { return "bundle"; }
export async function selectComposition() { return { width: 1, height: 1, fps: 1, durationInFrames: 1 }; }
export async function renderMedia({ outputLocation }) {
  writeFileSync(outputLocation, JSON.stringify({ atLoad, atRender: { ...process.env } }));
}
\`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier.startsWith("@remotion/")
      ? { url: "fake:" + specifier, shortCircuit: true }
      : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    return url.startsWith("fake:")
      ? { format: "module", source, shortCircuit: true }
      : nextLoad(url, context);
  },
});
`;

function expectRestricted(environment) {
  for (const name of Object.keys(SENTINELS)) {
    expect(environment).not.toHaveProperty(name);
  }
  expect(environment.VERBAL_CHROME).toBe("/opt/chrome");
  expect(environment.PATH).toBe(process.env.PATH);
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

describe("the scripts that start the slide renderer", () => {
  let directory = "";

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "verbal-launcher-env-"));
    for (const [name, value] of Object.entries(SENTINELS)) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv("VERBAL_CHROME", "/opt/chrome");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it("smoke.mjs gives its child no key", () => {
    for (const name of ["smoke.mjs", "environment.mjs"]) {
      if (existsSync(path.join(here, name))) {
        copyFileSync(path.join(here, name), path.join(directory, name));
      }
    }
    writeFileSync(path.join(directory, "render.mjs"), RECORDING_RENDERER);

    execFileSync(process.execPath, [path.join(directory, "smoke.mjs")], { stdio: "pipe" });

    expectRestricted(readJson(path.join(directory, "out", "smoke", "environment.json")));
  });

  it("render-walkthrough.mjs removes each key before it loads Remotion", () => {
    const preload = path.join(directory, "fake-remotion.mjs");
    const record = path.join(directory, "walkthrough.json");
    writeFileSync(preload, FAKE_REMOTION);

    execFileSync(
      process.execPath,
      ["--import", preload, path.join(here, "render-walkthrough.mjs"), record],
      { stdio: "pipe" },
    );

    const { atLoad, atRender } = readJson(record);
    expectRestricted(atLoad);
    expectRestricted(atRender);
  });

  it("the reference still of voice-clone.mjs gives its child no key", () => {
    const script = path.join(directory, "render.mjs");
    writeFileSync(script, RECORDING_RENDERER);
    vi.stubEnv("VERBAL_REMOTION_RENDERER", script);

    expect(() => renderTitleStill({ title: "Still", outDir: directory })).toThrow(/wrote no still/);

    expectRestricted(readJson(path.join(directory, "environment.json")));
  });
});
