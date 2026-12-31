import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bandResponse, BAND_TYPES, eqResponse, flatEq, newBand, sanitizeEq } from '../src/shared/eq.js';
import { BUILTIN_PRESETS } from '../src/shared/presets.js';

const near = (actual, expected, tolerance = 0.01) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} is not ${expected}`);
const freqs = Array.from({ length: 1000 }, (_, i) => 20 * 1000 ** (i / 999));

test('known points of each band type', () => {
  const at = (type, f, extra = {}) => bandResponse(newBand({ type, freq: 1000, gain: 6, q: Math.SQRT1_2, ...extra }), [f])[0];
  near(at('peak', 1000), 6);
  near(at('peak', 20), 0);
  near(at('lowshelf', 20), 6);
  near(at('lowshelf', 1000), 3);
  near(at('lowshelf', 20000), 0);
  near(at('highshelf', 20), 0);
  near(at('highshelf', 1000), 3);
  near(at('highshelf', 20000), 6);
  near(at('lowpass', 1000), -3.01);
  near(at('highpass', 1000), -3.01);
  near(at('highpass', 100), -40, 0.1);
  assert.ok(at('notch', 1000) < -100);
});

test('responses are finite over the whole legal range', () => {
  for (const type of BAND_TYPES) for (const freq of [20, 20000]) for (const gain of [-24, 24]) for (const q of [0.1, 18]) {
    for (const rate of [44100, 192000]) {
      assert.ok(bandResponse(newBand({ type, freq, gain, q }), freqs, rate).every(Number.isFinite));
    }
  }
});

test('eqResponse follows channel, on, preamp and bypass', () => {
  const eq = sanitizeEq({ preamp: -2, bands: [{ freq: 1000, gain: 6, channel: 'left' }, { freq: 1000, gain: 9, on: false }] });
  near(eqResponse(eq, [1000], 'left')[0], 4);
  near(eqResponse(eq, [1000], 'right')[0], -2);
  assert.deepEqual(eqResponse({ ...eq, bypass: true }, [1000], 'left'), [0]);
});

test('sanitizeEq repairs anything', () => {
  assert.deepEqual(sanitizeEq(null), flatEq());
  assert.deepEqual(sanitizeEq({ preamp: 'x', bypass: 1, bands: {} }), flatEq());
  const { preamp, bands } = sanitizeEq({ preamp: 99, bands: Array(12).fill({ id: 7, type: '__proto__', freq: 1e9, gain: NaN, q: 0, channel: 'x', on: 0, extra: 1 }) });
  assert.equal(preamp, 12);
  assert.equal(bands.length, 10);
  const { id, ...rest } = bands[0];
  assert.equal(typeof id, 'string');
  assert.deepEqual(rest, { type: 'peak', freq: 20000, gain: 0, q: 0.1, channel: 'both', on: true });
});

test('built-in presets have unique names and never go above 0 dB', () => {
  assert.equal(new Set(BUILTIN_PRESETS.map((p) => p.name)).size, BUILTIN_PRESETS.length);
  for (const { name, eq } of BUILTIN_PRESETS) {
    for (const rate of [44100, 48000, 192000]) {
      const peak = Math.max(...eqResponse(eq, freqs, 'left', rate));
      assert.ok(peak <= 0, `${name} peaks at ${peak} dB`);
      assert.ok(peak > -3, `${name} is needlessly quiet: ${peak} dB`);
    }
  }
});
