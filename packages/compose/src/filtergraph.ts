/**
 * Escapes one value placed in an FFmpeg filtergraph (AGENTS.md).
 *
 * The filtergraph parser gives a meaning to `\`, `'`, `[`, `]`, `,`, `;`
 * and `:` outside quotes, so a value with one of those characters must be
 * single-quoted, with `\` and `'` escaped inside the quotes. Plain numbers
 * and safe tokens pass through unchanged.
 */
export function escapeFiltergraphValue(value: string): string {
  if (/^[A-Za-z0-9_.\-+]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
