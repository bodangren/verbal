/** Share of the frame width kept clear on each side of a slide. */
export const SAFE_AREA_RATIO: number;

/** Title size at the design width, in pixels. */
export const TITLE_BASE_SIZE: number;

/** Horizontal inset of the safe area, in pixels. */
export function safeInset(width: number): number;

/** Font size that keeps a title inside the safe area. */
export function titleFontSize(text: string, width: number, base?: number): number;
