import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { nodeFileSystem } from "@verbal/core";
import { methodNotAllowed, readJsonBody, sendJson } from "../../server/http";
import { startLook } from "../../server/look-api";
import {
  createStoryboardRenderer,
  rendererDependenciesInstalled,
  rendererIdentity,
  resolveRendererPath,
} from "../../server/remotion-renderer";
import { getJobRegistry } from "../../server/registry";
import { withLocalRequest } from "../../server/local-request";

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  const rendererPath = resolveRendererPath();
  sendJson(
    response,
    await startLook(
      {
        fs: nodeFileSystem,
        registry: await getJobRegistry(),
        renderer: createStoryboardRenderer(),
        rendererIdentity: rendererIdentity(rendererPath),
        rendererReady: () => rendererDependenciesInstalled(rendererPath, existsSync),
      },
      await readJsonBody(request),
    ),
  );
}

export default withLocalRequest(handler);
