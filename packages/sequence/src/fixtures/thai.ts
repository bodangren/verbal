import type { SourceWord } from "../types";

/**
 * The first thirty words of a real Thai take (Typhoon, take a), copied from
 * `/home/daniebo/.cache/verbal-s1/thai/words-a.json` with ids w0 to w29.
 * The gaps cover the boundary handle rule (w18 to w19) and words that touch
 * (w2 ends where w3 starts).
 */
export const THAI_WORDS: readonly SourceWord[] = [
  { id: "w0", text: "สวัสดี", start: 0.16, end: 0.4 },
  { id: "w1", text: "ครับ", start: 0.64, end: 0.72 },
  { id: "w2", text: "วัน", start: 0.96, end: 1.04 },
  { id: "w3", text: "นี้", start: 1.04, end: 1.12 },
  { id: "w4", text: "ผม", start: 1.36, end: 1.44 },
  { id: "w5", text: "จะ", start: 1.52, end: 1.6 },
  { id: "w6", text: "เล่า", start: 1.68, end: 1.76 },
  { id: "w7", text: "เรื่อง", start: 1.84, end: 1.92 },
  { id: "w8", text: "การ", start: 2.08, end: 2.16 },
  { id: "w9", text: "เดิน", start: 2.24, end: 2.32 },
  { id: "w10", text: "ทาง", start: 2.32, end: 2.4 },
  { id: "w11", text: "ไป", start: 2.72, end: 2.8 },
  { id: "w12", text: "เชียงใหม่", start: 2.88, end: 3.28 },
  { id: "w13", text: "เรา", start: 3.84, end: 3.92 },
  { id: "w14", text: "ออก", start: 4.24, end: 4.32 },
  { id: "w15", text: "จาก", start: 4.32, end: 4.4 },
  { id: "w16", text: "กรุงเทพ", start: 4.72, end: 4.8 },
  { id: "w17", text: "ตอน", start: 5.44, end: 5.52 },
  { id: "w18", text: "หก", start: 5.76, end: 5.84 },
  { id: "w19", text: "โมง", start: 6.08, end: 6.16 },
  { id: "w20", text: "เช้า", start: 6.4, end: 6.48 },
  { id: "w21", text: "ด้วย", start: 6.96, end: 7.04 },
  { id: "w22", text: "รถไฟ", start: 7.28, end: 7.68 },
  { id: "w23", text: "สาย", start: 7.84, end: 7.92 },
  { id: "w24", text: "เหนือ", start: 8.08, end: 8.16 },
  { id: "w25", text: "ระหว่าง", start: 9.12, end: 9.2 },
  { id: "w26", text: "ทาง", start: 9.52, end: 9.6 },
  { id: "w27", text: "เรา", start: 9.84, end: 9.92 },
  { id: "w28", text: "เห็น", start: 10, end: 10.08 },
  { id: "w29", text: "ทุ่ง", start: 10.16, end: 10.32 },
];

/** Source length of the Thai fixture. */
export const THAI_DURATION_SECONDS = 12;

/**
 * Overlapping Thai word times, as an aligner can give them: the second word
 * starts before the first ends, and ends before the first does. The midpoint
 * of `o0` lies after the midpoint of `o1`, which the boundary rule must
 * handle (spec "Word boundaries for overlapping words").
 */
export const THAI_OVERLAP_WORDS: readonly SourceWord[] = [
  { id: "o0", text: "สวัสดี", start: 1, end: 2 },
  { id: "o1", text: "ครับ", start: 1.2, end: 2.3 },
  { id: "o2", text: "วัน", start: 2.4, end: 3 },
];
