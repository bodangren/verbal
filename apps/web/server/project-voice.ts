import { ProjectDb, VOICE_CONSENT_SENTENCE } from "@verbal/core/project-db";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { asRecord, requireAbsolutePath } from "./validation";

/** The longest voice id the settings form stores. */
const MAX_VOICE_ID_CHARACTERS = 200;

const CONTROL_CHARACTER_PATTERN = /[\0-\x1F\x7F\x9F]/;

/** A 422 that names the refused voice id. */
function invalidVoiceId(message: string): ApiResponse {
  return { status: 422, body: { code: "invalid-voice-id", error: message } };
}

export type ProjectVoiceApiDeps = {
  now?: () => Date;
};

/** The creator's own voice: read it, save it with consent, or clear it. */
export function createProjectVoiceApi(deps: ProjectVoiceApiDeps = {}) {
  const now = deps.now ?? (() => new Date());

  return {
    read(input: unknown): ApiResponse {
      try {
        const root = requireAbsolutePath(asRecord(input).root, "root");
        const db = ProjectDb.open(root);
        try {
          const voice = db.voice();
          return { status: 200, body: { voiceId: voice.voiceId, consentAt: voice.voiceConsentAt } };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },

    save(input: unknown): ApiResponse {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        // Only an explicit null clears; a body that omits voiceId is refused below.
        if (body.voiceId === null) {
          const db = ProjectDb.open(root);
          try {
            db.setVoiceId(null);
          } finally {
            db.close();
          }
          return { status: 200, body: { voiceId: null, consentAt: null } };
        }
        if (typeof body.voiceId !== "string" || body.voiceId.trim() === "") {
          return invalidVoiceId("voiceId must not be empty.");
        }
        if (body.voiceId.length > MAX_VOICE_ID_CHARACTERS) {
          return invalidVoiceId(
            `voiceId must be at most ${MAX_VOICE_ID_CHARACTERS} characters.`,
          );
        }
        if (CONTROL_CHARACTER_PATTERN.test(body.voiceId)) {
          return invalidVoiceId("voiceId must not contain control characters.");
        }
        if (body.consent !== true) {
          return {
            status: 422,
            body: {
              code: "voice-consent-required",
              error: "Accept the own-voice sentence before saving the voice.",
            },
          };
        }
        const db = ProjectDb.open(root);
        try {
          db.setVoiceId(body.voiceId);
          const saved = db.recordVoiceConsent(VOICE_CONSENT_SENTENCE, now);
          return {
            status: 200,
            body: { voiceId: saved.voiceId, consentAt: saved.voiceConsentAt },
          };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },
  };
}
