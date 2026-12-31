export const F_MIN = 20;
export const F_MAX = 20000;
const SPAN = Math.log(F_MAX / F_MIN);

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const freqToX = (freq, width) => (Math.log(freq / F_MIN) / SPAN) * width;
export const xToFreq = (x, width) => F_MIN * Math.exp((x / width) * SPAN);

// +range maps to top, -range to bottom.
export const dbToY = (db, range, top, bottom) => top + ((range - db) / (2 * range)) * (bottom - top);
export const yToDb = (y, range, top, bottom) => range - ((y - top) / (bottom - top)) * 2 * range;

export const logFreqs = (n) => Array.from({ length: n }, (_, i) => F_MIN * Math.exp((i / (n - 1)) * SPAN));
