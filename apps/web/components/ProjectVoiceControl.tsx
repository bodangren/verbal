import { useEffect, useId, useRef, useState } from "react";
import { VOICE_CONSENT_SENTENCE } from "@verbal/core/browser";
import {
  clearProjectVoice,
  getProjectVoice,
  saveProjectVoice,
} from "../lib/api-client";

/** The exact sentence the creator must accept; the server refuses any other. */
const CONSENT_SENTENCE = VOICE_CONSENT_SENTENCE;

/** The longest voice id the form sends; the server refuses more. */
const MAX_VOICE_ID_CHARACTERS = 200;

const CONTROL_CHARACTER_PATTERN = /[\0-\x1F\x7F\x9F]/;

/** True when the server would store the id. */
function validVoiceId(value: string): boolean {
  return (
    value.trim() !== "" &&
    value.length <= MAX_VOICE_ID_CHARACTERS &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

/**
 * The project voice setting: a voice id plus the one own-voice consent.
 *
 * The control loads and saves the voice itself, so project settings stay in
 * Ingest next to the spoken language. No button offers cloning, upload, or a
 * library; the only voice is the creator's own.
 */
export function ProjectVoiceControl({
  root,
  announce = true,
}: {
  root: string;
  announce?: boolean;
}) {
  const [voiceId, setVoiceId] = useState<string | null | undefined>(undefined);
  const [consentAt, setConsentAt] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const loadRef = useRef(0);
  const labelId = useId();
  const idId = useId();
  const consentId = useId();
  const idRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const request = ++loadRef.current;
    queueMicrotask(() => {
      if (loadRef.current !== request) {
        return;
      }
      setVoiceId(undefined);
      setConsentAt(null);
      setError(null);
      setAnnouncement("");
    });
    if (root === "") {
      return;
    }
    void (async () => {
      try {
        const saved = await getProjectVoice(root);
        if (loadRef.current !== request) {
          return;
        }
        setVoiceId(saved.voiceId);
        setConsentAt(saved.consentAt);
        setDraft(saved.voiceId ?? "");
        setAccepted(false);
      } catch {
        if (loadRef.current !== request) {
          return;
        }
        setError("Could not load the project voice. Try again.");
      }
    })();
  }, [root]);

  /** Saves the draft id. The consent box must be checked; the server refuses without it. */
  async function save(): Promise<void> {
    if (saving || !validVoiceId(draft) || !accepted) {
      return;
    }
    setSaving(true);
    setError(null);
    setAnnouncement("");
    try {
      const saved = await saveProjectVoice(root, draft, true);
      setVoiceId(saved.voiceId);
      setConsentAt(saved.consentAt);
      setAccepted(false);
      setAnnouncement(`Project voice set to ${saved.voiceId}.`);
    } catch {
      setError("Could not save the project voice. Try again.");
      idRef.current?.focus();
    } finally {
      setSaving(false);
    }
  }

  /** Clears the voice and its consent. Clearing needs no consent box. */
  async function clear(): Promise<void> {
    if (clearing) {
      return;
    }
    setClearing(true);
    setError(null);
    setAnnouncement("");
    try {
      await clearProjectVoice(root);
      setVoiceId(null);
      setConsentAt(null);
      setDraft("");
      setAccepted(false);
      setAnnouncement("Project voice cleared.");
    } catch {
      setError("Could not clear the project voice. Try again.");
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="field">
      <span id={labelId}>Project voice</span>
      {voiceId === undefined && error === null && (
        <p className="muted">Loading project voice…</p>
      )}
      {voiceId !== undefined && (
        <>
          <label className="field" htmlFor={idId}>
            Voice ID
            <input
              ref={idRef}
              id={idId}
              autoComplete="off"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              maxLength={MAX_VOICE_ID_CHARACTERS + 1}
              aria-describedby={labelId}
            />
          </label>
          <label className="field field--check" htmlFor={consentId}>
            <input
              id={consentId}
              type="checkbox"
              checked={accepted}
              onChange={(event) => setAccepted(event.target.checked)}
            />
            {CONSENT_SENTENCE}
          </label>
          {voiceId !== null && (
            <p className="muted">
              Voice {voiceId} saved{consentAt === null ? "." : ` · consent ${consentAt}.`}
            </p>
          )}
          <div className="toolbar">
            <button
              type="button"
              className="button button--primary"
              disabled={!validVoiceId(draft) || !accepted || saving}
              onClick={() => void save()}
            >
              {saving ? "Saving voice…" : "Save voice"}
            </button>
            {voiceId !== null && (
              <button
                type="button"
                className="button button--ghost"
                disabled={clearing}
                onClick={() => void clear()}
              >
                {clearing ? "Clearing voice…" : "Clear voice"}
              </button>
            )}
          </div>
        </>
      )}
      {error !== null && (
        <p className="pane-alert__message" role="alert">
          {error}
        </p>
      )}
      <span
        className="sr-only"
        role={announce ? "status" : undefined}
        aria-live={announce ? "polite" : undefined}
      >
        {announcement}
      </span>
    </div>
  );
}
