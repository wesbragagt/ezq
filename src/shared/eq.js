// The filter math here must match native/ezq_eq.c. test/plugin.test.js compares the two.

export const BAND_TYPES = ['peak', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch'];
export const CHANNELS = ['both', 'left', 'right'];
export const LIMITS = {
  bands: 10,
  freq: { min: 20, max: 20000 },
  gain: { min: -24, max: 24 },
  q: { min: 0.1, max: 18 },
  preamp: { min: -24, max: 12 },
};

const clamp = (value, { min, max }, fallback) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function newBand(partial) {
  const b = partial && typeof partial === 'object' ? partial : {};
  return {
    id: typeof b.id === 'string' && b.id ? b.id.slice(0, 64) : Math.random().toString(36).slice(2, 12),
    type: BAND_TYPES.includes(b.type) ? b.type : 'peak',
    freq: clamp(b.freq, LIMITS.freq, 1000),
    gain: clamp(b.gain, LIMITS.gain, 0),
    q: clamp(b.q, LIMITS.q, 1),
    channel: CHANNELS.includes(b.channel) ? b.channel : 'both',
    on: b.on !== false,
  };
}

export const flatEq = () => ({ preamp: 0, bypass: false, bands: [] });

export function sanitizeEq(eq) {
  const e = eq && typeof eq === 'object' ? eq : {};
  return {
    preamp: clamp(e.preamp, LIMITS.preamp, 0),
    bypass: e.bypass === true,
    bands: Array.isArray(e.bands) ? e.bands.slice(0, LIMITS.bands).map(newBand) : [],
  };
}

// State variable filter: H(s) = m0 + (m1 s + m2) / (s^2 + k s + 1), with s = j tan(pi f / rate) / g.
function coefficients({ type, freq, gain, q }, rate) {
  const g = Math.tan(Math.PI * Math.min(freq / rate, 0.49));
  const A = 10 ** (gain / 40);
  switch (type) {
    case 'lowshelf': return { g: g / Math.sqrt(A), k: 1 / q, m0: 1, m1: (A - 1) / q, m2: A * A - 1 };
    case 'highshelf': return { g: g * Math.sqrt(A), k: 1 / q, m0: A * A, m1: (1 - A) * A / q, m2: 1 - A * A };
    case 'lowpass': return { g, k: 1 / q, m0: 0, m1: 0, m2: 1 };
    case 'highpass': return { g, k: 1 / q, m0: 1, m1: -1 / q, m2: -1 };
    case 'notch': return { g, k: 1 / q, m0: 1, m1: -1 / q, m2: 0 };
    default: return { g, k: 1 / (q * A), m0: 1, m1: (A * A - 1) / (q * A), m2: 0 };
  }
}

/** Response of one band in dB. Ignores `on` and `channel`, so a UI can draw a band that is off. */
export function bandResponse(band, freqs, rate = 48000) {
  const { g, k, m0, m1, m2 } = coefficients(band, rate);
  return Array.from(freqs, (f) => {
    const w = Math.tan(Math.PI * Math.min(f / rate, 0.4999)) / g;
    const dr = 1 - w * w, di = k * w; // denominator
    const nr = m0 * dr + m2, ni = m0 * di + m1 * w; // numerator
    return 20 * Math.log10(Math.max(Math.hypot(nr, ni) / Math.hypot(dr, di), 1e-10));
  });
}

/** Response of the whole EQ in dB for 'left' or 'right'. */
export function eqResponse(eq, freqs, channel, rate = 48000) {
  const sum = Array.from(freqs, () => (eq.bypass ? 0 : eq.preamp));
  if (eq.bypass) return sum;
  for (const band of eq.bands) {
    if (!band.on || (band.channel !== 'both' && band.channel !== channel)) continue;
    bandResponse(band, freqs, rate).forEach((db, i) => { sum[i] += db; });
  }
  return sum;
}

const DENSE = Array.from({ length: 600 }, (_, i) => LIMITS.freq.min * (LIMITS.freq.max / LIMITS.freq.min) ** (i / 599));

/** Highest gain in dB the EQ applies on either channel, preamp included. */
export function peakGain(eq) {
  if (eq.bypass) return 0;
  // Narrow, high-Q bands can peak between grid points, so sample their centers too.
  const freqs = [...DENSE, ...eq.bands.filter((b) => b.on).map((b) => b.freq)];
  return Math.max(...eqResponse(eq, freqs, 'left'), ...eqResponse(eq, freqs, 'right'));
}

const near = (a, b) => Math.abs(a - b) < 0.005;

/** True when the audible settings of two EQs match. Ids, order and bypass are ignored. */
export function sameEq(a, b) {
  if (!near(a.preamp, b.preamp) || a.bands.length !== b.bands.length) return false;
  const key = (x) => [x.type, x.channel, x.on, x.freq.toFixed(1), x.gain.toFixed(2), x.q.toFixed(2)].join('|');
  const left = a.bands.map(key).sort();
  const right = b.bands.map(key).sort();
  return left.every((k, i) => k === right[i]);
}
