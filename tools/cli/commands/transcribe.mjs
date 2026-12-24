import { expectArgs } from "../lib/args.mjs";
import { WAIT_OPTIONS, finishJob, readTimeout } from "../lib/client.mjs";

export const transcribe = {
  name: "transcribe",
  summary: "Transcribe the active media of a project",
  usage: "transcribe <root> [--no-wait] [--timeout <s>]",
  options: WAIT_OPTIONS,
  async run({ args, values, client }) {
    const [projectRoot] = expectArgs(args, ["root"], this.usage);
    // A wrong value must not start a job, also with --no-wait.
    readTimeout(values.timeout);
    const job = await client.request("POST", "/api/transcribe", { body: { projectRoot } });
    return finishJob(client, job, values);
  },
};
