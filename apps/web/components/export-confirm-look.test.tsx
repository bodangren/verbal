// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import type { JobRecord } from "@verbal/core/browser";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportControls } from "./ExportControls";
import { ReplaceConfirm } from "./ReplaceConfirm";
import { StatusBar } from "./StatusBar";

afterEach(cleanup);

const css = readFileSync(join(__dirname, "..", "styles", "globals.css"), "utf8");

/** The declarations of the rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.]/g, "\\.");
  return new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
}

describe("the Replace confirm look", () => {
  it("is a compact dialog whose message wraps a long name", () => {
    render(<ReplaceConfirm outputPath="/p/exports/talk.mp4" onReplace={vi.fn()} onKeep={vi.fn()} />);

    expect(screen.getByRole("dialog").classList.contains("dialog--compact")).toBe(true);
    expect(screen.getByText(/already exists/).classList.contains("dialog__message")).toBe(true);
    expect(rule(".dialog__message")).toContain("overflow-wrap: anywhere");
    expect(rule("dialog.dialog--compact")).toContain("min-height: 0");
  });

  it("leaves the height of the other dialogs", () => {
    expect(rule("dialog.dialog")).toContain("min-height: 360px");
  });
});

const WARNING = "The provenance file Demo.mp4.provenance.json was not written.";

const DONE: JobRecord = {
  id: "j1",
  kind: "export",
  status: "done",
  createdAt: "2026-12-24T00:00:00.000Z",
  updatedAt: "2026-12-24T00:00:00.000Z",
  progress: 1,
  message: null,
  result: { outputPath: "/p/exports/Demo.mp4", warnings: [WARNING] },
  error: null,
};

/** The panel and the status line, wired as the page wires them. */
function PanelAndStatus() {
  const [message, setMessage] = useState<string | null>(null);
  return (
    <>
      <ExportControls disabled={false} job={DONE} onExport={vi.fn()} onAnnounce={setMessage} />
      <StatusBar jobText="Job done" mediaLabel="Media loaded" message={message} error={null} />
    </>
  );
}

/** The text a person sees: all of it but the parts for a screen reader only. */
function visibleText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".sr-only").forEach((node) => node.remove());
  return copy.textContent ?? "";
}

describe("a finished export with a warning", () => {
  it("shows the warning once and announces it once", () => {
    const { container } = render(<PanelAndStatus />);

    expect(visibleText(container).split(WARNING)).toHaveLength(2);
    const live = screen.getByRole("status").textContent ?? "";
    expect(live.split(WARNING)).toHaveLength(2);
    expect(live).toContain("Export finished: /p/exports/Demo.mp4");
  });
});
