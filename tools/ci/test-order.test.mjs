// @vitest-environment node
import { describe, expect, it } from "vitest";
import config from "../../vitest.config.ts";

const TIME_TEST = "apps/web/server/sequence-api.perf.test.ts";

describe("the order of the test files", () => {
  // Its limits are times, so no other test file can run on the machine with it.
  it("runs the operation time test alone, after each other test file", () => {
    const projects = (config.test?.projects ?? []).map((project) => project.test);
    const [timed, ...second] = projects.filter((project) => project.include.includes(TIME_TEST));

    expect(second).toEqual([]);
    expect(timed?.include).toEqual([TIME_TEST]);
    const others = projects.filter((project) => project !== timed);
    expect(others.length).toBeGreaterThan(0);
    for (const other of others) {
      expect(other.exclude).toContain(TIME_TEST);
      expect(other.sequence.groupOrder).toBeLessThan(timed.sequence.groupOrder);
    }
  });
});
