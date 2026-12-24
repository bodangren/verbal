import { configDefaults, defineConfig } from "vitest/config";
import { workspaceAliases } from "./aliases.ts";

/**
 * Its limits are times. It runs alone, after each other file, so that no other
 * test takes its processor or disk time.
 */
const TIME_TEST = "apps/web/server/sequence-api.perf.test.ts";

export default defineConfig({
  resolve: {
    alias: workspaceAliases,
  },
  test: {
    passWithNoTests: false,
    projects: [
      {
        extends: true,
        test: {
          name: "files",
          include: [
            "packages/**/*.test.ts",
            "packages/**/*.test.tsx",
            "apps/**/*.test.ts",
            "apps/**/*.test.tsx",
            "tools/e2e/**/*.test.ts",
            "tools/**/*.test.mjs",
          ],
          exclude: [...configDefaults.exclude, TIME_TEST],
          environment: "node",
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "time",
          include: [TIME_TEST],
          environment: "node",
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
