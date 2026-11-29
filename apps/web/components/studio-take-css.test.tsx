import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "..", "styles", "globals.css"), "utf8");

function rule(selector: string): string {
  return css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{[^}]*\\}`))?.[0] ?? "";
}

describe("studio take row CSS", () => {
  it("wraps the take row and aligns its items", () => {
    const row = rule(".studio-overlay__take");
    expect(row).toContain("flex-wrap: wrap");
    expect(row).toContain("align-items: center");
  });

  it("keeps long file names inside the row", () => {
    expect(rule(".studio-overlay__take-name")).toContain("min-width: 0");
    expect(rule(".studio-overlay__take-name")).toContain("overflow-wrap: anywhere");
  });

  it("puts status and actions on their own line", () => {
    expect(rule(".studio-overlay__take-details")).toContain("flex-basis: 100%");
    expect(rule(".studio-overlay__take-details")).toContain("flex-wrap: wrap");
  });

  it("uses a left-border status badge", () => {
    const badge = rule(".studio-overlay__badge");
    expect(badge).toContain("border-left: 3px");
    expect(badge).toContain("text-transform: uppercase");
    expect(badge).toContain("var(--font-mono)");
    expect(badge).toContain("var(--text-secondary)");
    expect(badge).not.toContain("var(--muted-foreground)");
  });
});
