/** Times are seconds rounded to microseconds (spec D10). */
const PRECISION = 1_000_000;

/** Tolerance for comparing two rounded times. */
export const EPSILON = 1e-6;

/** Rounds seconds to microseconds. */
export function roundSeconds(value: number): number {
  return Math.round(value * PRECISION) / PRECISION;
}
