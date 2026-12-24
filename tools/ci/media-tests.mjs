#!/usr/bin/env node
// Runs the media tests, the ones that need FFmpeg or Remotion, and fails on a skip.
//
// Usage: npm run test:media
import { spawn } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PATTERNS = [
  "apps/**/*.integration.test.ts",
  "packages/**/*.integration.test.ts",
  "apps/web/server/e2e.test.ts",
  "apps/web/server/replace-consent.test.ts",
  "tools/e2e/voice-clone.test.mjs",
  "apps/web/server/transcribe-api.test.ts",
  "packages/ai/src/speech.test.ts",
];

const NO_ENGINE = "needs a real speech engine; the runner has none";
const NO_MODEL = "needs the Typhoon model; the runner has none";

/** Tests that may skip. An entry names the full test name and the reason. */
export const ALLOWLIST = [
  { name: "real local ASR transcribes a clip with the installed whisper binary and model", reason: NO_ENGINE },
  {
    name: "real draft job drafts a Thai recording with a retried beat, a pause and a wrong number",
    reason: NO_ENGINE,
  },
  {
    name: "real draft job drafts an English recording with a retried sentence, a pause and a wrong number",
    reason: NO_ENGINE,
  },
  { name: "NFR1 draft time drafts six 120 s takes, each within 30 s, and records the step times", reason: NO_ENGINE },
  {
    name: "Typhoon ASR with the real model transcribes the Common Voice Thai sample with monotonic word spans",
    reason: NO_MODEL,
  },
  {
    name: "Typhoon ASR across a long pause keeps the words after a 1.5 s pause in a spliced Thai recording",
    reason: NO_MODEL,
  },
];

export function mediaTestFiles(root) {
  return [...new Set(globSync(PATTERNS, { cwd: root, exclude: ["**/node_modules/**"] }))].sort();
}

/** Turns one Vitest JSON report into the printed lines and the exit code. */
export function judge({ files, report, vitestExitCode = 0, allowlist = ALLOWLIST }) {
  if (files.length === 0) return { exitCode: 1, lines: ["no media test files found"] };
  if (report === null) {
    return { exitCode: 1, lines: [`Vitest wrote no report; it exited with ${vitestExitCode}`] };
  }
  const lines = [];
  const counts = { tests: 0, passed: 0, failed: 0, skipped: 0 };
  let bad = vitestExitCode !== 0 || report.success === false;
  for (const file of report.testResults) {
    const results = file.assertionResults;
    if (file.status === "failed" && !results.some((result) => result.status === "failed")) {
      lines.push(`failed file: ${file.name}: ${file.message}`);
      bad = true;
    }
    for (const result of results) {
      counts.tests += 1;
      if (result.status === "passed") {
        counts.passed += 1;
      } else if (result.status === "failed") {
        counts.failed += 1;
        lines.push(`failed: ${result.fullName}`);
        bad = true;
      } else if (result.status === "skipped" || result.status === "pending") {
        counts.skipped += 1;
        const entry = allowlist.find((candidate) => candidate.name === result.fullName);
        if (entry === undefined) {
          lines.push(`skipped, not allowed: ${result.fullName}`);
          bad = true;
        } else {
          lines.push(`skipped, allowed: ${result.fullName} (${entry.reason})`);
        }
      }
    }
  }
  lines.push(
    `media tests: ${files.length} files, ${counts.tests} tests, ${counts.passed} passed, ` +
      `${counts.failed} failed, ${counts.skipped} skipped`,
  );
  return { exitCode: bad ? 1 : 0, lines };
}

async function main() {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const files = mediaTestFiles(root);
  if (files.length === 0) return judge({ files, report: null });
  const folder = mkdtempSync(path.join(os.tmpdir(), "media-tests-"));
  const output = path.join(folder, "media.json");
  try {
    const vitestExitCode = await new Promise((resolve, reject) => {
      // The default reporter keeps each failure message in the log.
      const child = spawn(
        "npx",
        ["vitest", "run", "--reporter=default", "--reporter=json", `--outputFile.json=${output}`, ...files],
        { cwd: root, env: { ...process.env, VERBAL_REMOTION_TEST: "1" }, stdio: "inherit" },
      );
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    let report = null;
    try {
      report = JSON.parse(readFileSync(output, "utf8"));
    } catch {
      // No report: `judge` fails the run.
    }
    return judge({ files, report, vitestExitCode });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { exitCode, lines } = await main();
  for (const line of lines) console.log(line);
  process.exitCode = exitCode;
}
