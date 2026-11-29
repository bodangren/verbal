import type { IncomingMessage, ServerResponse } from "node:http";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { createReviewCardsApi } from "../../../server/review-cards";

const api = createReviewCardsApi();

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://localhost");

  if (method === "GET") {
    sendJson(response, await api.list({
      root: url.searchParams.get("root"),
      takeId: url.searchParams.get("takeId"),
    }));
    return;
  }

  if (method === "POST") {
    sendJson(response, await api.keep(await readJsonBody(request)));
    return;
  }

  methodNotAllowed(response, "GET, POST");
}
