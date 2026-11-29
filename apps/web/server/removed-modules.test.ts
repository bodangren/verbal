// @vitest-environment node
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const thisFile = fileURLToPath(import.meta.url);

/** Modules the S6 retirement removed (spec Story S6). */
const removedFiles = [
  "apps/web/components/TakeReview.tsx",
  "apps/web/components/take-review.test.tsx",
  "apps/web/server/take-review-api.ts",
  "apps/web/server/take-review-api.test.ts",
  "apps/web/pages/api/take-review.ts",
  "apps/web/server/assembly.ts",
  "apps/web/server/assembly.test.ts",
  "apps/web/server/assembly-job.ts",
  "apps/web/server/assembly-job.test.ts",
  "apps/web/server/assembly-route.test.ts",
  "apps/web/pages/api/assembly.ts",
  "apps/web/server/take-transcript.ts",
  "apps/web/server/take-transcript.test.ts",
  "apps/web/server/take-transcript-route.test.ts",
  "apps/web/pages/api/take-transcript.ts",
  "packages/takes/src/edl.ts",
  "packages/takes/src/edl.test.ts",
  "packages/takes/src/review.ts",
  "packages/takes/src/review.test.ts",
];

/** Import paths and identifiers that only the removed modules used. */
const forbidden = [
  /take-review/,
  /\bTakeReview(?:Llm|Props)?\b/,
  /\b(?:previewTakeReview|runTakeReview)\b/,
  /\/api\/assembly/,
  /server\/assembly/,
  /assembly-job/,
  /\b(?:buildCut|renderCut)\b/,
  /take-transcript/,
  /\b(?:startTakeTranscript|getTakeTranscript)\b/,
  /from "\.\/edl"/,
  /from "\.\/review"/,
];

const scanRoots = ["apps", "packages", "tools"].map((dir) => path.join(repoRoot, dir));
const skippedDirectories = new Set(["node_modules", "dist", ".next", "coverage", ".git"]);
const scannedExtensions = /\.(?:ts|tsx|mjs|css)$/;

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const relative of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
    const file = path.join(directory, relative);
    const parts = relative.split(path.sep);
    if (parts.some((part) => skippedDirectories.has(part))) continue;
    if (statSync(file).isDirectory()) continue;
    if (!scannedExtensions.test(relative)) continue;
    if (file === thisFile) continue;
    files.push(file);
  }
  return files;
}

describe("removed manual take path", () => {
  it("deletes every removed module", () => {
    const remaining = removedFiles.filter((file) => existsSync(path.join(repoRoot, file)));
    expect(remaining, `still on disk: ${remaining.join(", ")}`).toEqual([]);
  });

  it("has no source that imports or names a removed module", () => {
    const offenders: string[] = [];
    for (const root of scanRoots) {
      for (const file of sourceFiles(root)) {
        const text = readFileSync(file, "utf8");
        for (const pattern of forbidden) {
          if (pattern.test(text)) {
            offenders.push(`${path.relative(repoRoot, file)} matches ${pattern}`);
          }
        }
      }
    }
    expect(offenders, `removed modules still referenced:\n${offenders.join("\n")}`).toEqual([]);
  });
});
