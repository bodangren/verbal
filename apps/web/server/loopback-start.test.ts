// @vitest-environment node
// The loopback pin of the three supported start commands (spec FR6). The live
// check is `npm run e2e:boundary`; this test holds the option in the script so
// a command that moves the server off this machine fails before the build.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const webPackage = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8"),
) as { scripts?: Record<string, string> };

describe("loopback start commands (S5a)", () => {
  it.each(["dev", "start", "start:standalone"])("pins %s to 127.0.0.1", (name) => {
    const command = webPackage.scripts?.[name];
    expect(command, `${name} script exists`).toBeTypeOf("string");
    expect(command, `${name} names 127.0.0.1`).toContain("127.0.0.1");
    expect(command, `${name} does not bind all interfaces`).not.toContain("0.0.0.0");
    expect(command, `${name} does not name the IPv6 wildcard`).not.toMatch(/(^|\s)::(\s|$)/);
  });
});
