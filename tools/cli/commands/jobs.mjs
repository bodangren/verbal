import { expectArgs } from "../lib/args.mjs";

export const jobs = {
  name: "jobs",
  summary: "List the jobs of the server",
  usage: "jobs",
  async run({ args, client }) {
    expectArgs(args, [], this.usage);
    return client.request("GET", "/api/jobs");
  },
};
