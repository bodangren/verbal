// The fake speech-to-text server of the browser walkthrough and the CLI journey:
// the one route of the cloud API that a transcription calls.
import { createServer } from "node:http";

/**
 * Starts the server on a free loopback port. `transcript()` gives the
 * `{words, language}` of the next answer, so a caller can change them.
 */
export async function startFakeAsr(transcript) {
  let calls = 0;
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/audio/transcriptions") {
      response.statusCode = 404;
      response.end("{}");
      return;
    }

    request.resume();
    request.on("end", () => {
      calls += 1;
      const { words, language } = transcript();
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({ text: words.map((word) => word.word).join(" "), language, words }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    calls: () => calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
