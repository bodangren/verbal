import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const names = (source) =>
  [...source.matchAll(/^export (?:function|const|type) ([A-Za-z0-9_]+)/gm)].map((match) => match[1]).sort();

describe("declaration files cover every export (V2-C01)", () => {
  for (const template of ["a", "b"]) {
    it(`declares every runtime export of crime-${template}-logic.mjs`, () => {
      const implementation = readFileSync(new URL(`./crime-${template}-logic.mjs`, import.meta.url), "utf8");
      const declaration = readFileSync(new URL(`./crime-${template}-logic.d.mts`, import.meta.url), "utf8");
      const runtime = names(implementation).filter((name) => name !== "safeInset");
      const declared = names(declaration);
      expect(runtime.filter((name) => !declared.includes(name))).toEqual([]);
    });
  }

  it("declares the suppression props and helpers", () => {
    const a = readFileSync(new URL("./crime-a-logic.d.mts", import.meta.url), "utf8");
    const b = readFileSync(new URL("./crime-b-logic.d.mts", import.meta.url), "utf8");
    for (const token of [
      "cueRevealFrame",
      "CUE_END_SHARE",
      "stampCueSuppressed",
      "countCueSuppressed",
    ]) {
      expect(a).toContain(token);
    }
    for (const token of ["pinDropFrame", "pinCueSuppressed"]) {
      expect(b).toContain(token);
    }
  });
});
