import { expectArgs } from "../lib/args.mjs";

export const find = {
  name: "find",
  summary: "Find a phrase in the kept words",
  usage: "find <root> <phrase>",
  async run({ args, client }) {
    const [root, q] = expectArgs(args, ["root", "phrase"], this.usage);
    return client.request("GET", `/api/search?${new URLSearchParams({ root, q })}`);
  },
};
