import { constants } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiResponse } from "./jobs-api";

/** Writes an API result as JSON. */
export function sendJson(response: ServerResponse, result: ApiResponse): void {
  response.statusCode = result.status;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(result.body));
}

/**
 * Default byte limit for a JSON body: 1 MiB, the limit of the server. A route
 * that reads more either exports the same number as
 * `config.api.bodyParser.sizeLimit`, or switches the parser off and reads the
 * body itself with its limit.
 */
export const MAX_JSON_BYTES = 1024 * 1024;

/** The limit of the storyboard save, which sends a whole document. */
export const STORYBOARD_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

/** A request body exceeds its byte limit. Maps to HTTP 413. */
export class PayloadTooLargeError extends Error {
  readonly status = 413;

  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

/** The refusal of a route that reads its own body, for another content type. */
export const JSON_BODY_REQUIRED = "Send a JSON body with Content-Type: application/json.";

/**
 * True when the request declares a JSON body. A route that reads its own body
 * asks this, because the server parser does not run for it.
 */
export function hasJsonContentType(request: IncomingMessage): boolean {
  const type = String(request.headers["content-type"] ?? "").split(";")[0] ?? "";
  return ["application/json", "application/ld+json"].includes(type.trim().toLowerCase());
}

/** The bytes a pre-parsed body occupied, measured as raw bytes or as JSON. */
function parsedBodyBytes(body: unknown): number {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof Uint8Array) return body.byteLength;
  return Buffer.byteLength(JSON.stringify(body) ?? "", "utf8");
}

/**
 * Reads a JSON body; malformed or empty bodies become undefined.
 *
 * A declared length above `limit` is refused before any byte is read. A
 * streamed body is cut off as soon as it passes `limit`. A body that vinext
 * already parsed is measured against `limit` too. A streamed body is also cut
 * off at the longest text that Node can hold, because a longer one cannot be
 * read as JSON.
 */
export async function readJsonBody(
  request: IncomingMessage,
  limit: number = MAX_JSON_BYTES,
): Promise<unknown> {
  // vinext parses JSON bodies before invoking the handler. Reading the stream
  // in that case yields nothing, so prefer an already-parsed body.
  const parsedBody = (request as { body?: unknown }).body;
  if (parsedBody !== undefined) {
    if (parsedBodyBytes(parsedBody) > limit) {
      throw new PayloadTooLargeError(limit);
    }
    return parsedBody;
  }

  const cap = Math.min(limit, constants.MAX_STRING_LENGTH);
  const declaredLength = Number(request.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > cap) {
    throw new PayloadTooLargeError(cap);
  }

  const chunks: Buffer[] = [];
  let received = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    received += buffer.length;
    if (received > cap) {
      throw new PayloadTooLargeError(cap);
    }
    chunks.push(buffer);
  }

  if (chunks.length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

export function methodNotAllowed(response: ServerResponse, allowed: string): void {
  response.statusCode = 405;
  response.setHeader("Allow", allowed);
  response.end();
}
