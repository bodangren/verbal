import { expectArgs } from "../lib/args.mjs";

export const status = {
  name: "status",
  summary: "Show the Node version, the media tools and the speech engine of the server",
  usage: "status",
  async run({ args, client }) {
    expectArgs(args, [], this.usage);
    return client.request("GET", "/api/system");
  },
};
