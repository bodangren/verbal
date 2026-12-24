import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SlideRenderRequest } from "./types";
import { createProcessRenderer, nodeProcessRunner } from "./worker";

const REQUEST: SlideRenderRequest = {
  sceneId: "s1",
  template: "title",
  props: { title: "Hello" },
  durationSeconds: 1,
  fps: 10,
  width: 320,
  height: 180,
};

/** A tiny Node program that answers like the Remotion renderer. */
const ECHO_SCRIPT = `
let body = "";
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  const request = JSON.parse(body);
  process.stdout.write(JSON.stringify({
    frames: Math.round(request.durationSeconds * request.fps),
    fps: request.fps,
    width: request.width,
    height: request.height,
    hasAlpha: true,
    pattern: "element-%01d.png"
  }));
});
`;

const PRINT_ENVIRONMENT = "process.stdout.write(JSON.stringify(process.env));";

async function childEnvironment(env?: Record<string, string>): Promise<Record<string, string>> {
  const { stdout } = await nodeProcessRunner(process.execPath, ["-e", PRINT_ENVIRONMENT], {
    input: "",
    ...(env === undefined ? {} : { env }),
  });
  return JSON.parse(stdout) as Record<string, string>;
}

describe("nodeProcessRunner environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives a real child only the environment that the caller names", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sentinel-openai");
    vi.stubEnv("MINIMAX_API_KEY", "sentinel-minimax");
    vi.stubEnv("VERBAL_TEST_SENTINEL", "sentinel-other");

    const environment = await childEnvironment({ VERBAL_CHROME: "/opt/chrome" });

    expect(environment.VERBAL_CHROME).toBe("/opt/chrome");
    expect(environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(environment).not.toHaveProperty("MINIMAX_API_KEY");
    expect(environment).not.toHaveProperty("VERBAL_TEST_SENTINEL");
  });

  it("does not let Node add its coverage folder to a named environment", async () => {
    vi.stubEnv("NODE_V8_COVERAGE", path.join(tmpdir(), "verbal-coverage"));

    expect(await childEnvironment({ VERBAL_CHROME: "/opt/chrome" })).not.toHaveProperty(
      "NODE_V8_COVERAGE",
    );
  });

  it("inherits the parent environment when the caller names none", async () => {
    vi.stubEnv("VERBAL_TEST_SENTINEL", "sentinel-other");

    expect((await childEnvironment()).VERBAL_TEST_SENTINEL).toBe("sentinel-other");
  });

  it("applies the configured environment to renders and stills", async () => {
    vi.stubEnv("VERBAL_TEST_SENTINEL", "sentinel-other");
    const script = `
      let body = "";
      process.stdin.on("data", (chunk) => { body += chunk; });
      process.stdin.on("end", () => {
        const request = JSON.parse(body);
        const clean = process.env.VERBAL_TEST_SENTINEL === undefined && process.env.VERBAL_CHROME === "/opt/chrome";
        if (!clean) process.exit(3);
        const shared = { fps: request.fps, width: request.width, height: request.height };
        process.stdout.write(JSON.stringify(request.mode === "still"
          ? { ...shared, frame: request.frame, file: "still.png" }
          : { ...shared, frames: 10, pattern: "element-%01d.png" }));
      });
    `;
    const renderer = createProcessRenderer({
      command: process.execPath,
      args: ["-e", script],
      run: nodeProcessRunner,
      env: { VERBAL_CHROME: "/opt/chrome" },
    });

    await expect(
      renderer.render(REQUEST, { outputDirectory: "/tmp/verbal-test" }),
    ).resolves.toMatchObject({ frames: 10 });
    await expect(
      renderer.renderStill!({ ...REQUEST, frame: 0 }, { outputDirectory: "/tmp/verbal-test" }),
    ).resolves.toMatchObject({ file: "still.png" });
  });
});

describe("nodeProcessRunner", () => {
  it("runs a real child process and returns its manifest", async () => {
    const renderer = createProcessRenderer({
      command: process.execPath,
      args: ["-e", ECHO_SCRIPT],
      run: nodeProcessRunner,
    });

    const manifest = await renderer.render(REQUEST, { outputDirectory: "/tmp/verbal-test" });

    expect(manifest).toEqual({
      frames: 10,
      fps: 10,
      width: 320,
      height: 180,
      hasAlpha: true,
      pattern: "element-%01d.png",
    });
  });

  it("surfaces a non-zero exit with its stderr", async () => {
    const renderer = createProcessRenderer({
      command: process.execPath,
      args: ["-e", 'process.stderr.write("boom"); process.exit(2);'],
      run: nodeProcessRunner,
    });

    await expect(
      renderer.render(REQUEST, { outputDirectory: "/tmp/verbal-test" }),
    ).rejects.toMatchObject({ code: "render-failed" });
  });
});
