// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectVoiceControl } from "./ProjectVoiceControl";

const api = vi.hoisted(() => ({
  getProjectVoice: vi.fn(),
  saveProjectVoice: vi.fn(),
  clearProjectVoice: vi.fn(),
}));

vi.mock("../lib/api-client", () => api);

afterEach(cleanup);

const CONSENT = "Use only your own voice. This app does not clone voices.";

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.getProjectVoice.mockResolvedValue({ voiceId: null, consentAt: null });
});

describe("ProjectVoiceControl", () => {
  it("can defer announcements to the active workspace announcer", () => {
    const { container } = render(<ProjectVoiceControl root="/p" announce={false} />);
    expect(container.querySelector('[aria-live="polite"], [role="status"]')).toBeNull();
  });

  it("keeps Save disabled until the id is valid and the exact sentence is accepted", async () => {
    render(<ProjectVoiceControl root="/p" />);

    const id = await screen.findByLabelText("Voice ID");
    const consent = screen.getByRole("checkbox", { name: CONSENT });
    const save = screen.getByRole("button", { name: "Save voice" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(id, { target: { value: "walkthrough-voice" } });
    expect(save.disabled).toBe(true);

    fireEvent.click(consent);
    expect(save.disabled).toBe(false);
  });

  it("saves the voice and shows the saved state with the consent time", async () => {
    api.saveProjectVoice.mockResolvedValue({
      voiceId: "walkthrough-voice",
      consentAt: "2026-12-02T10:00:00.000Z",
    });
    render(<ProjectVoiceControl root="/p" />);

    fireEvent.change(await screen.findByLabelText("Voice ID"), {
      target: { value: "walkthrough-voice" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: CONSENT }));
    fireEvent.click(screen.getByRole("button", { name: "Save voice" }));

    await waitFor(() =>
      expect(api.saveProjectVoice).toHaveBeenCalledWith("/p", "walkthrough-voice", true),
    );
    expect(await screen.findByText(/Voice walkthrough-voice saved/)).toBeTruthy();
    expect(await screen.findByText(/2026-12-02/)).toBeTruthy();
    expect(await screen.findByRole("status")).toBeTruthy();
  });

  it("refuses an overlong id on the client", async () => {
    render(<ProjectVoiceControl root="/p" />);

    fireEvent.change(await screen.findByLabelText("Voice ID"), {
      target: { value: "a".repeat(201) },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: CONSENT }));

    expect(
      (screen.getByRole("button", { name: "Save voice" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.saveProjectVoice).not.toHaveBeenCalled();
  });

  it("shows a save error without server detail", async () => {
    api.saveProjectVoice.mockRejectedValue(new Error("accept the own-voice sentence"));
    render(<ProjectVoiceControl root="/p" />);

    fireEvent.change(await screen.findByLabelText("Voice ID"), {
      target: { value: "walkthrough-voice" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: CONSENT }));
    fireEvent.click(screen.getByRole("button", { name: "Save voice" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("accept the own-voice sentence")).toBeNull();
  });

  it("clears the saved voice without needing consent", async () => {
    api.getProjectVoice.mockResolvedValue({
      voiceId: "walkthrough-voice",
      consentAt: "2026-12-02T10:00:00.000Z",
    });
    api.clearProjectVoice.mockResolvedValue({ voiceId: null, consentAt: null });
    render(<ProjectVoiceControl root="/p" />);

    fireEvent.click(await screen.findByRole("button", { name: "Clear voice" }));

    await waitFor(() => expect(api.clearProjectVoice).toHaveBeenCalledWith("/p"));
    expect(await screen.findByLabelText("Voice ID")).toBeTruthy();
  });

  it("keeps every control reachable by keyboard with an accessible name", async () => {
    const { container } = render(<ProjectVoiceControl root="/p" />);
    await screen.findByLabelText("Voice ID");

    const controls = Array.from(container.querySelectorAll("button, input, select, textarea"));
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      const element = control as HTMLElement;
      expect(element.tabIndex).not.toBe(-1);
      const name =
        element.getAttribute("aria-label") ??
        container.querySelector(`label[for="${element.id}"]`)?.textContent ??
        element.textContent ??
        "";
      expect(name.trim().length).toBeGreaterThan(0);
    }
  });

  it("offers no cloning, upload, or library", async () => {
    const { container } = render(<ProjectVoiceControl root="/p" />);
    await screen.findByLabelText("Voice ID");

    const text = (container.textContent ?? "").toLowerCase();
    expect(text).not.toContain("clone a voice");
    expect(text).not.toContain("upload");
    expect(text).not.toContain("library");
  });
});
