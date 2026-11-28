/** Times are seconds rounded to microseconds (spec D10). */
const PRECISION = 1_000_000;

/**
 * Tolerance for comparing two rounded times: half a microsecond, so two
 * distinct microsecond values never compare equal (spec D10).
 */
export const EPSILON = 5e-7;

/** Rounds seconds to microseconds. */
export function roundSeconds(value: number): number {
  return Math.round(value * PRECISION) / PRECISION;
}
