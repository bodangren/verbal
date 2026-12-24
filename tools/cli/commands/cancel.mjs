import { expectArgs } from "../lib/args.mjs";
import { jobPath } from "../lib/client.mjs";

export const cancel = {
  name: "cancel",
  summary: "Cancel a job",
  usage: "cancel <jobId>",
  async run({ args, client }) {
    const [jobId] = expectArgs(args, ["jobId"], this.usage);
    return client.request("DELETE", jobPath(jobId));
  },
};
