// @vitest-environment node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALLOWLIST, judge, mediaTestFiles } from "./media-tests.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

const report = (...assertionResults) => ({
  success: assertionResults.every((result) => result.status !== "failed"),
  testResults: [{ name: "a.integration.test.ts", status: "passed", message: "", assertionResults }],
});
const result = (fullName, status) => ({ fullName, status, failureMessages: [] });
const files = ["a.integration.test.ts"];

describe("media-tests", () => {
  it("passes a report without a skip and counts the tests", () => {
    const verdict = judge({ files, report: report(result("suite works", "passed")), allowlist: [] });
    expect(verdict.exitCode).toBe(0);
    expect(verdict.lines).toContain("media tests: 1 files, 1 tests, 1 passed, 0 failed, 0 skipped");
  });

  it.each(["skipped", "pending"])("fails on a %s test outside the allowlist and names it", (status) => {
    const verdict = judge({ files, report: report(result("suite needs a tool", status)), allowlist: [] });
    expect(verdict.exitCode).toBe(1);
    expect(verdict.lines).toContain("skipped, not allowed: suite needs a tool");
  });

  it("passes the same test when the allowlist names it, and prints the reason", () => {
    const verdict = judge({
      files,
      report: report(result("suite needs a tool", "skipped")),
      allowlist: [{ name: "suite needs a tool", reason: "no tool on the runner" }],
    });
    expect(verdict.exitCode).toBe(0);
    expect(verdict.lines).toContain("skipped, allowed: suite needs a tool (no tool on the runner)");
  });

  it("fails on a failed test", () => {
    const verdict = judge({ files, report: report(result("suite breaks", "failed")), allowlist: [] });
    expect(verdict.exitCode).toBe(1);
    expect(verdict.lines).toContain("failed: suite breaks");
  });

  it("fails on a file that fails outside its tests", () => {
    const broken = {
      success: false,
      testResults: [{ name: "b.integration.test.ts", status: "failed", message: "no module", assertionResults: [] }],
    };
    const verdict = judge({ files, report: broken, allowlist: [] });
    expect(verdict.exitCode).toBe(1);
    expect(verdict.lines).toContain("failed file: b.integration.test.ts: no module");
  });

  it("fails when Vitest exits with an error, with no report or a clean one", () => {
    expect(judge({ files, report: null, vitestExitCode: 1, allowlist: [] }).exitCode).toBe(1);
    expect(
      judge({ files, report: report(result("suite works", "passed")), vitestExitCode: 1, allowlist: [] }).exitCode,
    ).toBe(1);
  });

  it("fails on an empty file list", () => {
    const verdict = judge({ files: [], report: null, allowlist: [] });
    expect(verdict.exitCode).toBe(1);
    expect(verdict.lines).toContain("no media test files found");
  });

  it("lists the integration tests, the daily export test and the four named files", () => {
    const found = mediaTestFiles(root).map((file) => file.split(path.sep).join("/"));
    expect(found).toEqual(
      expect.arrayContaining([
        "apps/web/server/daily-export.integration.test.ts",
        "apps/web/server/e2e.test.ts",
        "apps/web/server/transcribe-api.test.ts",
        "packages/ai/src/speech.test.ts",
        "packages/compose/src/remotion.integration.test.ts",
        "tools/e2e/voice-clone.test.mjs",
      ]),
    );
    expect(found.some((file) => file.includes("node_modules"))).toBe(false);
  });

  it("gives each allowlist entry a reason", () => {
    for (const entry of ALLOWLIST) {
      expect(entry.name).not.toBe("");
      expect(entry.reason).not.toBe("");
    }
  });
});
