import type { IncomingMessage, ServerResponse } from "node:http";
import { methodNotAllowed, sendJson } from "../../server/http";
import { createResolveApi } from "../../server/resolve-api";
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
    await createResolveApi().get({
      root: param("root"),
      t: param("t"),
      scene: param("scene"),
      word: param("word"),
      xywh: param("xywh"),
      brand: param("brand"),
      includeBrand: param("includeBrand"),
      fps: param("fps"),
      context: param("context"),
    }),
  );
}

export default withLocalRequest(handler);
