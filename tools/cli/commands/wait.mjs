import { expectArgs } from "../lib/args.mjs";
import { waitForJob } from "../lib/client.mjs";

export const wait = {
  name: "wait",
  summary: "Wait until a job ends",
  usage: "wait <jobId> [--timeout <s>]",
  options: { timeout: { type: "string" } },
  async run({ args, values, client }) {
    const [jobId] = expectArgs(args, ["jobId"], this.usage);
    return waitForJob(client, jobId, values);
  },
};
