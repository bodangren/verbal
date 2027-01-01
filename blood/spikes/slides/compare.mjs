import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Compare two same-size PNG frames with ffmpeg's psnr filter.
 * Ported from tools/e2e/voice-clone.mjs (compareFramesPsnr).
 *
 * Usage:
 *   node compare.mjs <first.png> <second.png> [--threshold <dB>]
 * Prints: "psnr=<value>dB" (or "psnr=inf").
 * Exits 1 when --threshold is given and the measured PSNR is below it.
 * Exits 2 on usage/measurement error.
 *
 * Threshold (S1, 2027-01-01): 30 dB.
 * Justification: the same Remotion frame compared to itself is inf dB (lossless
 * PNG, deterministic). Different-content reference frames at t=0/0.5/1.0 s
 * measure 18.6-20.2 dB apart (real animation differences). A Blood re-render
 * uses a different rasterizer (pkg/ui canvas) so pixel identity is unlikely;
 * 30 dB sits well above the different-content band (~19 dB) while allowing
 * anti-aliasing/font-hinting differences. This is stricter than the H.264
 * export MATCH_PSNR_DB=22 used by tools/e2e/voice-clone.mjs for lossy frames.
 */
export const DEFAULT_THRESHOLD_DB = 30;

export function compareFramesPsnr(first, second) {
  const done = spawnSync(
    "ffmpeg",
    ["-v", "info", "-i", first, "-i", second, "-lavfi", "psnr", "-f", "null", "-"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (done.error) {
    throw new Error(`psnr failed to start ffmpeg: ${done.error.message}`);
  }
  if (done.status !== 0) {
    const out = `${done.stdout ?? ""}\n${done.stderr ?? ""}`.trim();
    throw new Error(`psnr ffmpeg failed (exit ${done.status}): ${out.slice(0, 400)}`);
  }
  const out = `${done.stdout ?? ""}\n${done.stderr ?? ""}`;
  const match = /average:\s*(-?inf(?:inity)?|[0-9.]+)/i.exec(out);
  if (match === null) {
    throw new Error(`could not read a psnr value from: ${out.slice(0, 200)}`);
  }
  if (/^inf/i.test(match[1])) return Infinity;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    throw new Error(`could not read a psnr value from: ${out.slice(0, 200)}`);
  }
  return value;
}

function parseArgs(argv) {
  const positional = [];
  let threshold = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--threshold") {
      const raw = argv[++i];
      threshold = Number(raw);
      if (!Number.isFinite(threshold)) throw new Error(`invalid threshold: ${raw}`);
    } else {
      positional.push(argv[i]);
    }
  }
  return { positional, threshold };
}

function main() {
  const { positional, threshold } = parseArgs(process.argv.slice(2));
  const [first, second] = positional;
  if (!first || !second) {
    console.error("usage: node compare.mjs <first.png> <second.png> [--threshold <dB>]");
    process.exit(2);
  }
  const value = compareFramesPsnr(path.resolve(first), path.resolve(second));
  const text = value === Infinity ? "inf" : value.toFixed(4);
  console.log(`psnr=${text}dB`);
  if (threshold !== null && !(value >= threshold)) {
    console.error(`FAIL: psnr ${text} dB < threshold ${threshold} dB`);
    process.exit(1);
  }
  if (threshold !== null) {
    console.log(`PASS: psnr ${text} dB >= threshold ${threshold} dB`);
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
