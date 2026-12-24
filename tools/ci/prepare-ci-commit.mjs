#!/usr/bin/env node
// Builds the one commit that goes to a `ci/**` branch. It never pushes and uses no network.
//
// Usage: node tools/ci/prepare-ci-commit.mjs [--branch ci/<name>] [commit]
// Defaults: the branch `ci/check` and the commit HEAD.
//
// The new commit has the parent `origin/master`. Its tree is the tree of <commit>, with the
// `measure/` folder of `origin/master`. The script sets the local branch only when each proof
// and the scan pass. On a failure, the branch keeps its old state. An invalid branch name
// gives exit 2.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const BASE_REF = "refs/remotes/origin/master";
const DEFAULT_BRANCH = "ci/check";
const BRANCH_NAME = /^ci\/[a-z0-9_-]{1,60}$/;
const USAGE = "usage: node tools/ci/prepare-ci-commit.mjs [--branch ci/<name>] [commit]";
const KEPT = "measure";

/** Patterns for the added lines and the added file names. */
const CONTENT_RULES = [
  { name: "private key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { name: "token (sk-)", pattern: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g },
  { name: "token (GitHub)", pattern: /\b(?:gh[oprsu]_[A-Za-z0-9]{16,}|github_pat_\w{20,})/g },
  { name: "token (AKIA)", pattern: /\bAKIA[0-9A-Z]{16}/g },
  { name: "token (AIza)", pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { name: "token (JWT)", pattern: /\beyJ[\w-]{8,}\.[\w-]{4,}\.[\w-]{8,}/g },
  {
    name: "token (Bearer)",
    pattern: /\bBearer\s+(?:(?=[A-Za-z._~+/=-]*\d)[\w.~+/=-]{8,}|[\w.~+/=-]{24,})/gi,
  },
  {
    name: "mail address",
    pattern: /[\w.%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g,
    ignore: /@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i,
  },
  { name: "home path", pattern: /(?<![\w.-])\/home\/\w[\w.-]*/g },
];

/** Patterns for the path of each added or changed file. */
const NAME_RULES = [
  { name: ".env file", pattern: /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.env)$/i },
  {
    name: "key file",
    pattern:
      /(?:\.(?:pem|key|p12|pfx|jks|keystore|ppk|gpg|asc)|(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|\.netrc))$/i,
  },
  { name: "database", pattern: /\.(?:db|sqlite3?)(?:-(?:wal|shm|journal))?$/i },
  {
    name: "media file",
    pattern:
      /\.(?:mp4|m4v|mov|mkv|webm|avi|mp3|wav|m4a|aac|flac|ogg|opus|png|jpe?g|gif|webp|bmp|tiff?|heic|pdf)$/i,
  },
];

/**
 * Justified fixtures. A content entry names the rule and the exact matched text. A file entry
 * names the rule and the exact path. Each entry has a reason.
 */
const ALLOWLIST = [];

function git(args, { env, encoding = "utf8" } = {}) {
  return execFileSync("git", args, {
    encoding,
    maxBuffer: 1024 * 1024 * 512,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const line = (args, options) => git(args, options).trim();
const names = (args) => git(args).split("\0").filter(Boolean);
const changedPaths = (from, to, extra = []) =>
  names(["diff-tree", "-r", "--no-renames", "--name-only", "-z", ...extra, from, to]);
const isKept = (file) => file === KEPT || file.startsWith(`${KEPT}/`);

function fail(message) {
  throw new Error(message);
}

/** Prints only "same" or "different": the address itself stays out of the output. */
function checkIdentity(base) {
  const published = line(["log", "-1", "--format=%ae", base]);
  const same = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].every((name) => {
    const address = /<([^>]*)>/.exec(line(["var", name]))?.[1];
    return address === published;
  });
  console.log(`identity: ${same ? "same" : "different"}`);
  if (!same) fail("the git identity differs from the author of origin/master");
}

function buildTree(source, base) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "ci-index-"));
  const env = { GIT_INDEX_FILE: path.join(folder, "index") };
  try {
    git(["read-tree", source], { env });
    git(["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", KEPT], { env });
    if (line(["ls-tree", "-d", base, "--", KEPT])) {
      git(["read-tree", `--prefix=${KEPT}/`, `${base}:${KEPT}`], { env });
    }
    return line(["write-tree"], { env });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function prove(source, base, commit) {
  const kept = changedPaths(base, commit).filter(isKept);
  if (kept.length) fail(`${kept.length} path(s) under ${KEPT}/ differ from origin/master`);
  const other = changedPaths(source, commit).filter((file) => !isKept(file));
  if (other.length) fail(`${other.length} path(s) outside ${KEPT}/ differ from the commit`);
  const parents = line(["rev-list", "--parents", "-n", "1", commit]).split(" ").slice(1);
  if (parents.length !== 1 || parents[0] !== base) fail("the parent is not origin/master");
  const count = line(["rev-list", "--count", `${base}..${commit}`]);
  if (count !== "1") fail(`expected 1 new commit, found ${count}`);
  console.log(`proof: no ${KEPT}/ change; code is equal; parent is origin/master; 1 new commit`);
}

/** The added lines of one file, with their line numbers in the new file. */
function addedLines(base, commit, file) {
  const patch = git([
    "--literal-pathspecs",
    "diff-tree",
    "-r",
    "-p",
    "--text",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--unified=0",
    base,
    commit,
    "--",
    file,
  ]);
  const added = [];
  let number = 0;
  let inHunk = false;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) {
      number = Number(hunk[1]);
      inHunk = true;
    } else if (text.startsWith("diff --git ")) {
      inHunk = false;
    } else if (inHunk && text.startsWith("+")) {
      added.push({ number, text: text.slice(1) });
      number += 1;
    }
  }
  return added;
}

function matches(rule, text) {
  return [...text.matchAll(rule.pattern)]
    .map((match) => match[0])
    .filter((value) => !rule.ignore?.test(value));
}

const allowed = (rule, key, value) =>
  ALLOWLIST.some((entry) => entry.rule === rule && entry[key] === value);

/** A file name can hold a value too, so each match in a printed name is masked. */
const printable = (file) =>
  CONTENT_RULES.reduce((name, rule) => name.replace(rule.pattern, "[hidden]"), file);

function scan(base, commit) {
  const hits = [];
  const files = changedPaths(base, commit, ["--diff-filter=d"]);
  let lines = 0;
  for (const file of files) {
    const hit = (number, rule) => hits.push(`${printable(file)}:${number}: ${rule}`);
    let named = false;
    for (const rule of NAME_RULES) {
      if (!rule.pattern.test(file)) continue;
      named = true;
      if (!allowed(rule.name, "path", file)) hit(0, rule.name);
    }
    for (const rule of CONTENT_RULES) {
      if (matches(rule, file).some((value) => !allowed(rule.name, "text", value))) {
        hit(0, `${rule.name} in the file name`);
      }
    }
    const type = line(["--literal-pathspecs", "ls-tree", commit, "--", file]).split(/\s+/)[1];
    if (type !== "blob") {
      hit(0, "submodule");
      continue;
    }
    const content = git(["cat-file", "blob", `${commit}:${file}`], { encoding: "buffer" });
    if (!named && content.includes(0) && !allowed("binary file", "path", file)) {
      hit(0, "binary file");
    }
    for (const added of addedLines(base, commit, file)) {
      lines += 1;
      for (const rule of CONTENT_RULES) {
        if (matches(rule, added.text).some((value) => !allowed(rule.name, "text", value))) {
          hit(added.number, rule.name);
        }
      }
    }
  }
  for (const hit of hits) console.log(`hit: ${hit}`);
  console.log(`scan: ${files.length} files, ${lines} added lines, ${hits.length} hits`);
  if (hits.length) fail("the scan found hits");
}

function readArgs(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { branch: { type: "string", default: DEFAULT_BRANCH } },
  });
  if (positionals.length > 1) fail(USAGE);
  return { branch: values.branch, commit: positionals[0] ?? "HEAD" };
}

function main({ branch, commit: wanted }) {
  const resolve = (ref) => line(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  process.chdir(line(["rev-parse", "--show-toplevel"]));
  const source = resolve(wanted);
  const base = resolve(BASE_REF);
  checkIdentity(base);
  const tree = buildTree(source, base);
  const short = line(["rev-parse", "--short", tree]);
  const commit = line(["commit-tree", tree, "-p", base, "-m", `ci: Check ${short}`]);
  console.log(`source: ${source}`);
  console.log(`origin/master: ${base}`);
  prove(source, base, commit);
  scan(base, commit);
  git(["branch", "--no-track", "-f", branch, commit]);
  console.log(`${branch}: ${commit}`);
}

function run(args) {
  let branch = "the branch";
  try {
    const options = readArgs(args);
    if (!BRANCH_NAME.test(options.branch)) {
      console.error(`invalid branch name: ${options.branch}`);
      process.exitCode = 2;
      return;
    }
    branch = options.branch;
    main(options);
  } catch (error) {
    // A git failure carries its own message on stderr.
    console.error(`stopped: ${String(error.stderr || error.message).trim()}`);
    console.error(`${branch} did not change`);
    process.exitCode = 1;
  }
}

run(process.argv.slice(2));
