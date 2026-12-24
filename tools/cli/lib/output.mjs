// One JSON line on stdout for each run, and the exit code (spec C1).

/** The exit code of each failure that has no HTTP status. */
const LOCAL_EXIT_CODES = {
  "invalid-arguments": 1,
  "non-local-url": 1,
  "redirect-refused": 1,
  "unsupported-option": 1,
  "output-exists": 1,
  "review-needed": 1,
  "job-failed": 2,
  "job-cancelled": 2,
  timeout: 2,
  "verify-failed": 2,
  "response-too-large": 2,
  "internal-error": 2,
  unreachable: 3,
};

/** A failure that ends the run with one error line. */
export class CliError extends Error {
  constructor(code, message, { status = null, details = {}, exitCode } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
    this.exitCode = exitCode ?? (status === null ? (LOCAL_EXIT_CODES[code] ?? 2) : status >= 500 ? 2 : 1);
  }
}

/**
 * A reader can close stdout before the line is written. The run then ends with
 * exit 141 and no stack, because no line can reach that reader. A closed stderr
 * only loses progress lines.
 */
export function guardStreams() {
  process.stdout.on("error", (error) => {
    process.exitCode = error.code === "EPIPE" || error.code === "ECONNRESET" ? 141 : 2;
  });
  process.stderr.on("error", () => {});
}

export function writeSuccess(data) {
  process.stdout.write(`${JSON.stringify({ ok: true, data })}\n`);
}

/** Writes the error line and sets the exit code. An unforeseen error gives `internal-error`. */
export function writeFailure(error) {
  const known =
    error instanceof CliError ? error : new CliError("internal-error", String(error?.message ?? error));
  const { code, message, status, details } = known;
  process.stdout.write(`${JSON.stringify({ ok: false, error: { code, message, status, details } })}\n`);
  process.exitCode = known.exitCode;
}
