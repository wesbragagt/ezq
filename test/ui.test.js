import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freqToX, xToFreq, dbToY, yToDb, logFreqs } from '../src/renderer/axis.js';
import { parseValue, formatFreq, formatDb } from '../src/renderer/format.js';
import { createHistory } from '../src/shared/history.js';
import { statusText, differs } from '../src/renderer/model.js';
import { newBand, flatEq, peakGain, sameEq } from '../src/shared/eq.js';

const close = (a, b, tolerance = 1e-9) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);

test('frequency axis is logarithmic and reversible', () => {
  assert.equal(freqToX(20, 900), 0);
  close(freqToX(20000, 900), 900);
  close(freqToX(200, 900), 300);
  close(xToFreq(freqToX(3150, 900), 900), 3150, 1e-6);
  const freqs = logFreqs(192);
  close(freqs[0], 20);
  close(freqs.at(-1), 20000, 1e-6);
});

test('dB axis puts 0 dB in the middle and is reversible', () => {
  assert.equal(dbToY(0, 12, 40, 440), 240);
  assert.equal(dbToY(12, 12, 40, 440), 40);
  close(yToDb(dbToY(-4.5, 12, 40, 440), 12, 40, 440), -4.5);
});

test('typed values', () => {
  assert.equal(parseValue('freq', '2.1k'), 2100);
  assert.equal(parseValue('freq', ' 2.1 kHz '), 2100);
  assert.equal(parseValue('freq', '80hz'), 80);
  assert.equal(parseValue('freq', '999999'), 20000);
  assert.equal(parseValue('gain', '+3 dB'), 3);
  assert.equal(parseValue('gain', '\u22124,5'), -4.5);
  assert.equal(parseValue('q', '.7'), 0.7);
  assert.equal(parseValue('preamp', '40'), 12);
  for (const bad of ['', 'abc', '2k3', '-', '1.2.3']) assert.equal(parseValue('freq', bad), null);
  assert.equal(parseValue('q', '2k'), null);
});

test('displayed values parse back', () => {
  assert.equal(formatFreq(2100), '2.10k');
  assert.equal(formatFreq(105), '105');
  assert.equal(formatFreq(12500), '12.5k');
  assert.equal(formatDb(-0.01), '0.0');
  assert.equal(parseValue('gain', formatDb(-3)), -3);
});

test('history undoes, redoes and drops redo after a new edit', () => {
  const h = createHistory();
  assert.equal(h.undo('a'), null);
  h.record('a');
  h.record('b');
  assert.equal(h.undo('c'), 'b');
  assert.equal(h.redo('b'), 'c');
  assert.equal(h.undo('c'), 'b');
  h.record('b');
  assert.equal(h.canRedo, false);
});

test('history merges one gesture into one step', () => {
  const h = createHistory();
  assert.equal(h.record('start', 'drag', 0), false);
  assert.equal(h.record('mid', 'drag', 500), true);
  h.record('late', 'drag', 1100);
  assert.equal(h.undo('end'), 'start');
  assert.equal(h.canUndo, false);
  h.record('one', 'wheel', 5000);
  h.record('two', 'wheel', 6000);
  assert.equal(h.undo('three'), 'two');
});

test('history is bounded', () => {
  const h = createHistory(2);
  ['a', 'b', 'c'].forEach((x) => h.record(x));
  assert.equal(h.undo('d'), 'c');
  assert.equal(h.undo('c'), 'b');
  assert.equal(h.undo('b'), null);
});

test('headroom peak includes preamp, both channels and bypass', () => {
  const eq = { preamp: -2, bypass: false, bands: [newBand({ freq: 1234.5, gain: 6, q: 18, channel: 'right' })] };
  close(peakGain(eq), 4, 0.01);
  assert.equal(peakGain({ ...eq, bypass: true }), 0);
  assert.equal(peakGain(flatEq()), 0);
});

test('edited marker ignores ids, order and bypass', () => {
  const band = (p) => newBand({ freq: 100, gain: 2, ...p });
  const a = { preamp: -3, bypass: false, bands: [band(), band({ freq: 900 })] };
  const b = { preamp: -3, bypass: true, bands: [band({ freq: 900 }), band()] };
  assert.ok(sameEq(a, b));
  assert.ok(!sameEq(a, { ...b, preamp: -2 }));
  assert.ok(!sameEq(a, { ...b, bands: [band()] }));
});

test('left and right curves split only when they differ', () => {
  assert.equal(differs([0, 1], [0, 1.01]), false);
  assert.equal(differs([0, 1], [0, 2]), true);
});

test('status text names the output', () => {
  assert.equal(statusText({ status: 'waiting', targetLabel: 'Pebble V3' }), 'Waiting for Pebble V3');
  assert.equal(statusText({ status: 'error', error: 'Failed to start' }), 'Failed to start');
});
