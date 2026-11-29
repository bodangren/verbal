// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

  it("reverts on failure and announces successful saves", async () => {
    const save = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Save failed"));
    render(<Shared save={save} views={1} />);
    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    expect((await screen.findByRole("status")).textContent).toBe("Spoken language: English");
    fireEvent.click(screen.getByRole("radio", { name: "Automatic" }));
    expect(await screen.findByText("Save failed")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "English" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps two views of the same project language in step", async () => {
    render(<Shared save={vi.fn().mockResolvedValue(undefined)} views={2} />);
    const [studioEnglish, ingestEnglish] = screen.getAllByRole("radio", { name: "English" });
    fireEvent.click(studioEnglish!);
    expect((await screen.findAllByText("Spoken language: English")).length).toBeGreaterThan(0);
    const [, ingestAutomatic] = screen.getAllByRole("radio", { name: "Automatic" });
    fireEvent.click(ingestAutomatic!);
    await screen.findAllByText("Spoken language: Automatic");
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
    const ids = screen.getAllByRole("radiogroup").map((group) => group.getAttribute("aria-describedby"));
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
