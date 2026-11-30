import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

function requireText(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function openProject(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new Error("root must be an absolute project path");
  }
  const file = path.join(root, "project.db");
  if (!existsSync(file)) {
    throw new Error(`no project database at ${root}`);
  }
  const db = new DatabaseSync(file);
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (version !== 5) {
    db.close();
    throw new Error(`project.db must be version 5, not ${version}`);
  }
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** Writes one owner pricing row and increments its revision. */
export function writePricing(root, input, now = () => new Date()) {
  const model = requireText(input.model, "model");
  const approvedBy = requireText(input.approvedBy, "approver");
  if (!Number.isFinite(input.rate) || input.rate <= 0) {
    throw new Error("rate must be greater than zero");
  }
  if (!Number.isFinite(input.fee) || input.fee < 0) {
    throw new Error("fee must not be negative");
  }

  const db = openProject(root);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db.prepare("SELECT revision FROM speech_pricing WHERE model = ?").get(model);
      const revision = existing === undefined ? 1 : Number(existing.revision) + 1;
      const approvedAt = now().toISOString();
      db.prepare(
        `INSERT INTO speech_pricing
           (model, revision, currency, usd_per_character, first_use_fee_usd, approved_by, approved_at)
         VALUES (?, ?, 'USD', ?, ?, ?, ?)
         ON CONFLICT (model) DO UPDATE SET
           revision = excluded.revision,
           currency = excluded.currency,
           usd_per_character = excluded.usd_per_character,
           first_use_fee_usd = excluded.first_use_fee_usd,
           approved_by = excluded.approved_by,
           approved_at = excluded.approved_at`,
      ).run(model, revision, input.rate, input.fee, approvedBy, approvedAt);
      db.exec("COMMIT");
      return {
        model,
        revision,
        currency: "USD",
        usdPerCharacter: input.rate,
        firstUseFeeUsd: input.fee,
        approvedBy,
        approvedAt,
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    const take = () => {
      index += 1;
      return argv[index];
    };
    if (value === "--root") options.root = take();
    else if (value === "--model") options.model = take();
    else if (value === "--rate") options.rate = Number(take());
    else if (value === "--fee") options.fee = Number(take());
    else if (value === "--approved-by") options.approvedBy = take();
    else if (value === "--help" || value === "-h") options.help = true;
    else throw new Error(`unknown argument: ${value}`);
  }
  return options;
}

function usage() {
  return "usage: npm run speech:pricing -- --root <project> --model <model> --rate <usd-per-character> --fee <first-use-usd> --approved-by <name>";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
    } else {
      const row = writePricing(options.root, {
        model: options.model,
        rate: options.rate,
        fee: options.fee,
        approvedBy: options.approvedBy,
      });
      console.log(JSON.stringify(row, null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exitCode = 1;
  }
}
