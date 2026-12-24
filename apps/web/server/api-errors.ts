import { AiError } from "@verbal/ai";
import { BrandError } from "@verbal/compose";
import { JobError, ProjectError } from "@verbal/core";
import {
  CutListError,
  DestinationExistsError,
  ExportError,
  MediaError,
  ProbeError,
} from "@verbal/media";
import { StoryboardError } from "@verbal/storyboard";
import type { ApiResponse } from "./jobs-api";
import { PayloadTooLargeError } from "./http";
import { SpeechStoreError } from "./speech-store";

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function statusFor(error: unknown): number {
  if (error instanceof SpeechStoreError) {
    return error.status;
  }

  if (error instanceof ProjectError) {
    switch (error.code) {
      case "not-found":
        return 404;
      case "old-project":
        return 410;
      case "already-exists":
      case "unsupported-version":
      case "conflict":
        return 409;
      case "empty-script":
      case "preview-not-a-recording":
        return 422;
      default:
        return 400;
    }
  }

  if (error instanceof JobError) {
    return error.code === "not-found" ? 404 : 409;
  }

  if (error instanceof AiError) {
    return error.code === "not-configured" ? 503 : 502;
  }

  if (error instanceof StoryboardError) {
    return error.code === "unsupported-version" ? 409 : 400;
  }

  if (error instanceof MediaError || error instanceof ProbeError || error instanceof CutListError) {
    return 400;
  }

  if (error instanceof BrandError) {
    return 400;
  }

  if (error instanceof PayloadTooLargeError) {
    return 413;
  }

  if (error instanceof ExportError) {
    return error.code === "cancelled" || error.code === "destination-exists" ? 409 : 502;
  }

  return 500;
}

export function failure(error: unknown): ApiResponse {
  if (error instanceof SpeechStoreError) {
    return { status: error.status, body: { code: error.code, error: error.message } };
  }
  if (error instanceof ProjectError && error.code === "old-project") {
    return { status: 410, body: { code: error.code, error: error.message } };
  }
  if (error instanceof DestinationExistsError) {
    const { code, message, token, outputPath } = error;
    return { status: 409, body: { code, error: message, token, outputPath } };
  }
  return { status: statusFor(error), body: { error: messageOf(error) } };
}
