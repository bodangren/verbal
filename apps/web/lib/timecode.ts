/** One second holds this many integer microseconds. */
const MICROSECONDS = 1_000_000;

/** One centisecond holds this many integer microseconds. */
const CENTISECOND_MICROSECONDS = 10_000;

/** Pads a non-negative integer to at least `width` digits. */
function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/**
 * Formats seconds as `hh:mm:ss.cc`.
 *
 * Rounds once to the nearest centisecond, with ties up. The carry reaches
 * seconds, minutes and hours; hours may exceed 99.
 */
export function formatTimecode(seconds: number): string {
  const totalMicroseconds = Math.round(seconds * MICROSECONDS);
  const totalCentiseconds = Math.floor(
    (totalMicroseconds + CENTISECOND_MICROSECONDS / 2) / CENTISECOND_MICROSECONDS,
  );
  const centiseconds = totalCentiseconds % 100;
  const totalSeconds = Math.floor(totalCentiseconds / 100);
  const secondsPart = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secondsPart, 2)}.${pad(centiseconds, 2)}`;
}
