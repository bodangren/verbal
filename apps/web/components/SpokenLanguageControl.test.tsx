// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectLanguage } from "@verbal/core/project-db";
import { JobProvider } from "../hooks/use-job";
import { IngestWorkspace } from "./IngestWorkspace";
import { SpokenLanguageControl } from "./SpokenLanguageControl";

afterEach(cleanup);

describe("SpokenLanguageControl", () => {
  it("shows choices, supports arrow selection, and saves the new value", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<SpokenLanguageControl value="th" onSave={save} />);
    const thai = screen.getByRole("radio", { name: "Thai" });
    expect(screen.getByRole("radio", { name: "English" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Automatic" })).toBeTruthy();
    fireEvent.keyDown(thai, { key: "ArrowRight" });
    expect(save).toHaveBeenCalledWith("en");
  });

  it("shows the unset hint", () => {
    render(<SpokenLanguageControl value={null} onSave={vi.fn()} />);
    expect(screen.getByText("Not set. Transcription uses the system setting.")).toBeTruthy();
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
  });

  it("can defer announcements to the active workspace announcer", () => {
    const { container } = render(
      <SpokenLanguageControl value="en" onSave={vi.fn()} announce={false} />,
    );
    expect(container.querySelector('[aria-live="polite"], [role="status"]')).toBeNull();
  });

  it("shows a load error instead of the unset hint", () => {
    render(
      <SpokenLanguageControl
        value={undefined}
        loadError="Could not load the spoken language. Try again."
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Could not load the spoken language. Try again.");
    expect(screen.queryByText("Not set. Transcription uses the system setting.")).toBeNull();
  });

  it("uses the checked selector from the stylesheet", () => {
    render(<SpokenLanguageControl value="th" onSave={vi.fn()} />);
    const source = readFileSync(join(__dirname, "..", "styles", "globals.css"), "utf8");
    expect(source).toMatch(/\.segmented__option\[aria-checked="true"\]/);
    expect(screen.getByRole("radio", { name: "Thai" }).getAttribute("aria-checked")).toBe("true");
    expect(source).toMatch(/\.segmented__option:disabled,[\s\S]*?\.segmented__option\[aria-disabled="true"\]\s*\{\s*color:\s*var\(--text-tertiary\);\s*cursor:\s*not-allowed;/);
    expect(source).toMatch(/\.segmented__option:disabled:hover/);
  });

  it("reverts on failure, gives safe error copy, and announces success", async () => {
    const save = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Save failed"));
    render(<Shared save={save} views={1} />);
    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    expect((await screen.findByRole("status")).textContent).toBe("Spoken language set to English.");
    fireEvent.click(screen.getByRole("radio", { name: "Automatic" }));
    expect(await screen.findByText("Could not save the spoken language. Try again.")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true");
  });

  it("clears a save error when the parent value changes", async () => {
    const save = vi.fn().mockRejectedValue(new Error("Server detail"));
    const control = render(<SpokenLanguageControl value="th" onSave={save} />);
    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    await screen.findByText("Could not save the spoken language. Try again.");
    control.rerender(<SpokenLanguageControl value="en" onSave={save} />);
    expect(screen.queryByText("Could not save the spoken language. Try again.")).toBeNull();
    expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true");
  });

  it("moves focus without saving when no language is set and saves with Space", () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<SpokenLanguageControl value={null} onSave={save} />);
    const thai = screen.getByRole("radio", { name: "Thai" });
    fireEvent.keyDown(thai, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "English" }));
    expect(save).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: " " });
    expect(save).toHaveBeenCalledWith("en");
  });

  it("keeps the latest pending selection when saves resolve out of order", async () => {
    const saves: ((value?: void) => void)[] = [];
    const save = vi.fn(() => new Promise<void>((resolve) => saves.push(resolve)));
    render(<SpokenLanguageControl value="th" onSave={save} />);
    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    fireEvent.click(screen.getByRole("radio", { name: "Automatic" }));
    saves[0]!();
    expect(screen.getByRole("radio", { name: "Automatic" }).getAttribute("aria-checked")).toBe("true");
    saves[1]!();
    expect((await screen.findByRole("status")).textContent).toBe("Spoken language set to Automatic.");
  });

  it("uses the visible label, keeps disabled radios focusable, and describes the reason", () => {
    render(<SpokenLanguageControl value="th" onSave={vi.fn()} disabled description="Recording now." />);
    const group = screen.getByRole("radiogroup");
    expect(group.getAttribute("aria-labelledby")).toBeTruthy();
    expect(group.hasAttribute("aria-label")).toBe(false);
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.getAttribute("aria-disabled")).toBe("true");
      expect((radio as HTMLButtonElement).disabled).toBe(false);
      expect(radio.getAttribute("aria-describedby")).toBeTruthy();
    }
    expect(screen.getByRole("radio", { name: "Thai" }).getAttribute("tabindex")).toBe("0");
  });

  it("keeps two views of the same project language in step", async () => {
    render(<Shared save={vi.fn().mockResolvedValue(undefined)} views={2} />);
    const [studioEnglish, ingestEnglish] = screen.getAllByRole("radio", { name: "English" });
    fireEvent.click(studioEnglish!);
    expect((await screen.findAllByText("Spoken language set to English.")).length).toBeGreaterThan(0);
    const [, ingestAutomatic] = screen.getAllByRole("radio", { name: "Automatic" });
    fireEvent.click(ingestAutomatic!);
    await screen.findAllByText("Spoken language set to Automatic.");
    for (const radio of screen.getAllByRole("radio", { name: "Automatic" })) {
      expect(radio.getAttribute("aria-checked")).toBe("true");
    }
    expect(ingestEnglish!.getAttribute("aria-checked")).toBe("false");
  });

  it("gives each control its own description id", () => {
    render(
      <>
        <SpokenLanguageControl value="th" onSave={vi.fn()} disabled description="Recording now." />
        <SpokenLanguageControl value="th" onSave={vi.fn()} disabled description="Recording now." />
      </>,
    );
    const ids = screen.getAllByRole("radio", { name: "Thai" }).map((radio) => radio.getAttribute("aria-describedby"));
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("shows the shared project language in Ingest", () => {
    render(
      <JobProvider>
        <IngestWorkspace
          active
          project={{ id: "p1", name: "Alpha", createdAt: "2026-11-29T00:00:00.000Z", schemaVersion: 1 }}
          root="/p"
          language="en"
          onLanguageSave={vi.fn(async () => undefined)}
          transcript={null}
          transcribeFailure={null}
          hasEdits={false}
          script=""
          paneError={null}
          onDismissPaneError={vi.fn()}
          onOpenMediaPicker={vi.fn()}
          onOpenStudio={vi.fn()}
          onTranscribe={vi.fn()}
          onOpenBatch={vi.fn()}
          onScriptChange={vi.fn()}
          onUseTranscript={vi.fn()}
          onOpenInEdit={vi.fn()}
          onNewProject={vi.fn()}
        />
      </JobProvider>,
    );
    expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true");
  });
});

/** Parent state shared by one or two controls, as `pages/index.tsx` shares it. */
function Shared({ save, views }: { save: (language: ProjectLanguage) => Promise<void>; views: 1 | 2 }) {
  const [language, setLanguage] = useState<ProjectLanguage | null>("th");
  const onSave = async (next: ProjectLanguage) => {
    await save(next);
    setLanguage(next);
  };
  return (
    <>
      <SpokenLanguageControl value={language} onSave={onSave} />
      {views === 2 && <SpokenLanguageControl value={language} onSave={onSave} />}
    </>
  );
}
