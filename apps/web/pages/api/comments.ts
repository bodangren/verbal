import type { IncomingMessage, ServerResponse } from "node:http";
import { createCommentsApi } from "../../server/comments-api";
import { methodNotAllowed, sendJson } from "../../server/http";
import { withLocalRequest } from "../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if ((request.method ?? "GET") !== "GET") {
    methodNotAllowed(response, "GET");
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  const params = url.searchParams;

  function param(name: string): string | string[] | undefined {
    const values = params.getAll(name);
    if (values.length === 0) return undefined;
    return values.length === 1 ? values[0] : values;
  }

  sendJson(
    response,
    await createCommentsApi().get({
      root: param("root"),
      brand: param("brand"),
      fps: param("fps"),
      includeBrand: param("includeBrand"),
      context: param("context"),
    }),
  );
}

export default withLocalRequest(handler);
