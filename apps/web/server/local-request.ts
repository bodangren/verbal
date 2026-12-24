// The local request boundary (spec FR6): the API answers requests from this
// machine only. One rule, applied by each route through `withLocalRequest`.
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./http";

/** The text of each refusal. It names no path and no setting. */
export const REFUSED_REQUEST =
  "Verbal answers requests from this computer only. " +
  "Open Verbal at http://localhost or http://127.0.0.1, with the port of the server or of your SSH tunnel.";

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `hostname` or `hostname:port`, and nothing else. Brackets hold an IPv6 address. */
const AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i;

/** A web origin: a scheme and an authority, with no path. */
const ORIGIN = /^(https?):\/\/(.*)$/i;

interface Authority {
  hostname: string;
  port: number | undefined;
}

/** The parts of a `host[:port]` text of this machine; null for each other text. */
function localAuthority(text: string): Authority | null {
  const match = AUTHORITY.exec(text);
  if (match === null) return null;
  const hostname = (match[1] ?? "").toLowerCase();
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (!LOCAL_HOSTNAMES.has(hostname) || (port !== undefined && port > 65535)) return null;
  return { hostname, port };
}

/**
 * The number of `Host` lines as they arrived. Node keeps only the first one in
 * `headers`. vinext does not give the raw lines to a route of the built server.
 */
function hostLines(request: IncomingMessage): number {
  const raw = request.rawHeaders ?? [];
  return raw.filter((text, index) => index % 2 === 0 && text.toLowerCase() === "host").length;
}

/** True when the Origin names the same host and port as the request. */
function sameOrigin(origin: string, host: Authority): boolean {
  const match = ORIGIN.exec(origin);
  if (match === null) return false;
  const from = localAuthority(match[2] ?? "");
  if (from === null) return false;
  const defaultPort = (match[1] ?? "").toLowerCase() === "https" ? 443 : 80;
  return from.hostname === host.hostname && (from.port ?? defaultPort) === (host.port ?? defaultPort);
}

/**
 * Why a request is refused, or null for a request from this machine.
 *
 * The Host must name this machine, on any port. A present Origin must name the
 * same host and port, so an SSH tunnel with another local port works. A browser
 * that says the request is cross-site is refused. An absent Origin is allowed.
 */
export function checkLocalRequest(request: IncomingMessage): string | null {
  const { host, origin } = request.headers;
  const authority = typeof host === "string" ? localAuthority(host) : null;
  if (authority === null || hostLines(request) > 1) return REFUSED_REQUEST;
  if (origin !== undefined && !sameOrigin(origin, authority)) return REFUSED_REQUEST;

  const site = String(request.headers["sec-fetch-site"] ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase());
  return site.includes("cross-site") ? REFUSED_REQUEST : null;
}

/**
 * Wraps an API route: a refused request gets 403 and the handler does not run.
 *
 * A route with a large body reads it itself, so a refusal comes before one byte
 * of the body is held. The connection then closes: reading the rest of the body
 * only to drop it would still grow the server. After an accepted request, what
 * the handler left unread is discarded, so that no client waits on it.
 */
export function withLocalRequest(
  handler: (request: IncomingMessage, response: ServerResponse) => unknown,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request, response) => {
    const refusal = checkLocalRequest(request);
    if (refusal !== null) {
      response.setHeader("Connection", "close");
      sendJson(response, { status: 403, body: { error: refusal } });
      return;
    }
    try {
      await handler(request, response);
    } finally {
      // A hand-made request of a test can lack this method.
      request.resume?.();
    }
  };
}
