import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "..", "styles", "globals.css"), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`))?.[0] ?? "";
}

describe("review card CSS", () => {
  it("keeps the card list inside the inspector", () => {
    expect(rule(".review-cards")).toContain("min-width: 0");
    expect(rule(".review-cards")).toContain("overflow-wrap: anywhere");
  });

  it("isolates the stacked workspace so its scroll content cannot grow the document", () => {
    const narrow = css.slice(
      css.indexOf("@media (max-width: 900px)"),
      css.indexOf("@media (max-width: 600px)"),
    );
    const workspace = narrow.match(/\.workspace\s*\{[^}]*\}/)?.[0] ?? "";
    expect(workspace).toContain("contain: paint");
  });

  it("wraps card actions at narrow widths", () => {
    const narrow = css.slice(
      css.indexOf("@media (max-width: 900px)"),
      css.indexOf("@media (max-width: 600px)"),
    );
    const actions = narrow.match(/\.review-card__actions\s*\{[^}]*\}/)?.[0] ?? "";
    expect(actions).toContain("flex-wrap: wrap");
  });

  it("uses a left-border status badge", () => {
    const badge = rule(".review-card__badge");
    expect(badge).toContain("border-left: 3px");
    expect(badge).toContain("text-transform: uppercase");
    expect(badge).toContain("var(--font-mono)");
  });
});
