import type { IncomingMessage, ServerResponse } from "node:http";
import { nodeFileSystem } from "@verbal/core";
import { spawnProcess } from "@verbal/media";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { getJobRegistry } from "../../../server/registry";
import { createStoryboardRenderer } from "../../../server/remotion-renderer";
import { startStoryboardExport } from "../../../server/storyboard-api";
import { withLocalRequest } from "../../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  const result = await startStoryboardExport(
    {
      fs: nodeFileSystem,
      registry: await getJobRegistry(),
      renderer: createStoryboardRenderer(),
      run: spawnProcess,
      now: () => new Date(),
    },
    await readJsonBody(request),
  );

  sendJson(response, result);
}

export default withLocalRequest(handler);
