import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStoryboardRenderer,
  rendererDependenciesInstalled,
  rendererEnvironment,
  rendererIdentity,
} from "./remotion-renderer";

const rendererPath = "/work/tools/remotion/render.mjs";
const bundlerPath = path.join(path.dirname(rendererPath), "node_modules", "@remotion", "bundler");

describe("rendererIdentity", () => {
  it("hashes current renderer and source contents, not a stale bundle stamp", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "verbal-renderer-id-"));
    try {
      const rendererPath = path.join(directory, "render.mjs");
      const source = path.join(directory, "src", "Root.tsx");
      writeFileSync(rendererPath, "renderer-v1");
      mkdirSync(path.dirname(source), { recursive: true });
      writeFileSync(source, "template-v1");
      mkdirSync(path.join(directory, ".bundle"), { recursive: true });
      writeFileSync(path.join(directory, ".bundle", "source-hash.txt"), "stale-stamp");

      const first = rendererIdentity(rendererPath);
      writeFileSync(source, "template-v2");
      const second = rendererIdentity(rendererPath);

      expect(second).not.toBe(first);
      expect(first).not.toContain("stale-stamp");
      expect(second).not.toContain("stale-stamp");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("is stable while the renderer and source are unchanged", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "verbal-renderer-id-"));
    try {
      const rendererPath = path.join(directory, "render.mjs");
      writeFileSync(rendererPath, "renderer-v1");
      mkdirSync(path.join(directory, "src"), { recursive: true });
      writeFileSync(path.join(directory, "src", "Root.tsx"), "template-v1");

      expect(rendererIdentity(rendererPath)).toBe(rendererIdentity(rendererPath));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("rendererDependenciesInstalled", () => {
  it("is true when the bundler folder exists beside the renderer", () => {
    const exists = vi.fn((candidate: string) => candidate === bundlerPath);

    expect(rendererDependenciesInstalled(rendererPath, exists)).toBe(true);
    expect(exists).toHaveBeenCalledWith(bundlerPath);
  });

  it("is false when the bundler folder is missing", () => {
    const exists = vi.fn(() => false);

    expect(rendererDependenciesInstalled(rendererPath, exists)).toBe(false);
  });
});

const ALLOWED = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "VERBAL_CHROME",
];

/** Stands in for `render.mjs`: it records its own environment. */
const RECORDING_RENDERER = `
import { writeFileSync } from "node:fs";
let body = "";
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  const request = JSON.parse(body);
  writeFileSync(request.outputDirectory + "/environment.json", JSON.stringify(process.env));
  const shared = { fps: request.fps, width: request.width, height: request.height };
  process.stdout.write(JSON.stringify(request.mode === "still"
    ? { ...shared, frame: request.frame, file: "still.png" }
    : { ...shared, frames: 1, pattern: "element-%01d.png" }));
});
`;

describe("rendererEnvironment", () => {
  it("keeps each allowed variable and nothing else", () => {
    const source = Object.fromEntries(ALLOWED.map((name) => [name, `value of ${name}`]));

    expect(
      rendererEnvironment({
        ...source,
        OPENAI_API_KEY: "sentinel-openai",
        MINIMAX_API_KEY: "sentinel-minimax",
        NODE_OPTIONS: "--no-warnings",
      }),
    ).toEqual(source);
  });

  it("leaves an absent variable absent", () => {
    const environment = rendererEnvironment({ PATH: "/usr/bin", HOME: undefined });

    expect(Object.keys(environment)).toEqual(["PATH"]);
  });
});

describe("createStoryboardRenderer", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["render", "renderStill"] as const)(
    "starts the %s child without the keys of the server",
    async (method) => {
      const directory = mkdtempSync(path.join(tmpdir(), "verbal-renderer-env-"));
      try {
        const script = path.join(directory, "render.mjs");
        writeFileSync(script, RECORDING_RENDERER);
        vi.stubEnv("VERBAL_REMOTION_RENDERER", script);
        vi.stubEnv("VERBAL_CHROME", "/opt/chrome");
        vi.stubEnv("OPENAI_API_KEY", "sentinel-openai");
        vi.stubEnv("MINIMAX_API_KEY", "sentinel-minimax");
        vi.stubEnv("VERBAL_TEST_SENTINEL", "sentinel-other");

        await createStoryboardRenderer()[method]!(
          {
            sceneId: "s1",
            template: "title",
            props: {},
            durationSeconds: 1,
            fps: 10,
            width: 320,
            height: 180,
            frame: 0,
          },
          { outputDirectory: directory },
        );

        const child = JSON.parse(
          readFileSync(path.join(directory, "environment.json"), "utf8"),
        ) as Record<string, string>;
        expect(child.VERBAL_CHROME).toBe("/opt/chrome");
        expect(child.PATH).toBe(process.env.PATH);
        expect(child.HOME).toBe(process.env.HOME);
        expect(Object.keys(child).filter((name) => !ALLOWED.includes(name))).toEqual([]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
