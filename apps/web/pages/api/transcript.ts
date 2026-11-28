import type { IncomingMessage, ServerResponse } from "node:http";
import { ProjectDb } from "@verbal/core/project-db";
import { failure } from "../../server/api-errors";
import { methodNotAllowed, sendJson } from "../../server/http";
import { requireAbsolutePath } from "../../server/validation";

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";

  try {
    if (method === "GET") {
      const url = new URL(request.url ?? "/", "http://localhost");
      const root = requireAbsolutePath(url.searchParams.get("root"), "root");
      const db = ProjectDb.open(root);
      try {
        const document = db.readTranscriptView();
        if (document === null) {
          sendJson(response, { status: 404, body: { error: "no transcript" } });
          return;
        }
        sendJson(response, { status: 200, body: document });
        return;
      } finally {
        db.close();
      }
    }

    if (method === "PUT") {
      sendJson(response, {
        status: 410,
        body: {
          code: "edits-are-operations",
          error: "Edits are saved as operations. Reload the page.",
        },
      });
      return;
    }

    methodNotAllowed(response, "GET, PUT");
  } catch (error) {
    sendJson(response, failure(error));
  }
}
