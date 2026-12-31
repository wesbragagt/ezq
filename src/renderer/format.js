import { LIMITS } from '../shared/eq.js';
import { clamp } from './axis.js';

export const RANGE = Object.fromEntries(
  ['freq', 'gain', 'q', 'preamp'].map((k) => [k, [LIMITS[k].min, LIMITS[k].max]]));
export const MAX_BANDS = LIMITS.bands;

export const TYPE_NAMES = {
  peak: 'Bell',
  lowshelf: 'Low shelf',
  highshelf: 'High shelf',
  lowpass: 'Low pass',
  highpass: 'High pass',
  notch: 'Notch',
};
export const hasGain = (type) => type === 'peak' || type === 'lowshelf' || type === 'highshelf';

/** Returns a clamped number, or null when the text is not a value. */
export function parseValue(kind, text) {
  const t = String(text).trim().toLowerCase().replace(/\u2212/g, '-').replace(',', '.').replace(/\s+/g, '');
  const unit = { freq: '(k)?(?:hz)?', gain: '(?:db)?', preamp: '(?:db)?', q: '' }[kind];
  const m = t.match(new RegExp(`^([+-]?(?:\\d+\\.?\\d*|\\.\\d+))${unit}$`));
  if (!m) return null;
  const value = Number(m[1]) * (m[2] === 'k' ? 1000 : 1);
  return clamp(value, ...RANGE[kind]);
}

export function formatFreq(f) {
  if (f < 100) return String(Math.round(f * 10) / 10);
  if (f < 999.5) return String(Math.round(f));
  return `${(f / 1000).toFixed(f < 9995 ? 2 : 1)}k`;
}

export function formatDb(db) {
  const r = Math.round(db * 10) / 10;
  if (r === 0) return '0.0';
  return `${r > 0 ? '+' : '\u2212'}${Math.abs(r).toFixed(1)}`;
}

export const formatQ = (q) => q.toFixed(q < 9.995 ? 2 : 1);

export function formatValue(kind, v) {
  if (kind === 'freq') return formatFreq(v);
  if (kind === 'q') return formatQ(v);
  return formatDb(v);
}

export const round = {
  freq: (f) => Math.round(clamp(f, ...RANGE.freq) * 10) / 10,
  gain: (g) => Math.round(clamp(g, ...RANGE.gain) * 10) / 10,
  q: (q) => Math.round(clamp(q, ...RANGE.q) * 100) / 100,
  preamp: (g) => Math.round(clamp(g, ...RANGE.preamp) * 10) / 10,
};
