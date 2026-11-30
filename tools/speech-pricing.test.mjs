import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectDb } from "@verbal/core/project-db";
import { writePricing } from "./speech-pricing.mjs";

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project() {
  const parent = mkdtempSync(path.join(tmpdir(), "verbal-pricing-tool-"));
  const root = path.join(parent, "project");
  ProjectDb.create(root, { name: "Pricing tool" }).close();
  roots.push(parent);
  return root;
}

describe("speech:pricing tool", () => {
  it("writes the owner-priced row and increments its revision", () => {
    const root = project();

    const first = writePricing(root, {
      model: "speech-2.8-hd",
      rate: 0.0001,
      fee: 0.01,
      approvedBy: "owner",
    });
    const second = writePricing(root, {
      model: "speech-2.8-hd",
      rate: 0.0002,
      fee: 0,
      approvedBy: "owner",
    });

    expect(first).toMatchObject({ revision: 1, usdPerCharacter: 0.0001 });
    expect(second).toMatchObject({ revision: 2, usdPerCharacter: 0.0002 });

    const db = new DatabaseSync(path.join(root, "project.db"));
    try {
      expect(db.prepare("SELECT revision, currency FROM speech_pricing").get()).toEqual({
        revision: 2,
        currency: "USD",
      });
    } finally {
      db.close();
    }
  });

  it("refuses a negative rate or fee", () => {
    const root = project();
    expect(() =>
      writePricing(root, {
        model: "speech-2.8-hd",
        rate: -1,
        fee: 0,
        approvedBy: "owner",
      }),
    ).toThrow(/rate/i);
    expect(() =>
      writePricing(root, {
        model: "speech-2.8-hd",
        rate: 1,
        fee: -1,
        approvedBy: "owner",
      }),
    ).toThrow(/fee/i);
  });
});
