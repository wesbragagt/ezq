import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { controls } from '../src/main/conf.js';
import { BAND_TYPES, eqResponse, sanitizeEq } from '../src/shared/eq.js';
import { build, stereo } from './support/plugin.js';

let host;
before(() => { host = build(); });
after(() => host.remove());

const at0 = (eq) => Object.entries(controls(sanitizeEq(eq))).map(([name, value]) => [0, name.slice(3), value]);

let seed = 1;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const pick = (list) => list[Math.floor(random() * list.length)];

/** Gain in dB at freq, from the discrete Fourier sum of an impulse response. */
function gainAt(impulse, channel, freq, rate) {
  let re = 0, im = 0;
  for (let i = 0; i < impulse.length / 2; i++) {
    const w = (2 * Math.PI * freq * i) / rate;
    re += impulse[2 * i + channel] * Math.cos(w);
    im -= impulse[2 * i + channel] * Math.sin(w);
  }
  return 20 * Math.log10(Math.hypot(re, im));
}

test('measured response matches eq.js for every type, rate and channel', () => {
  const freqs = [25, 60, 150, 400, 1000, 2500, 6000, 12000, 19000];
  let worst = 0;
  for (const rate of [44100, 48000, 96000, 192000]) {
    const impulse = stereo(rate, (i) => (i === 0 ? 1 : 0));
    const cases = BAND_TYPES.map((type) => ({ preamp: -3, bands: [{ type, freq: 900, gain: 9, q: 1.3 }] }));
    cases.push({ preamp: 2, bands: BAND_TYPES.map((type, i) => ({
      type, freq: [300, 80, 18000, 15000, 40, 5000][i], gain: [-12, 8, -7, 0, 0, 0][i], q: 0.7, channel: ['both', 'left', 'right'][i % 3],
    })) });
    for (const eq of cases.map(sanitizeEq)) {
      const out = host.run({ rate, input: impulse, events: at0(eq) });
      for (const [i, channel] of ['left', 'right'].entries()) {
        const expected = eqResponse(eq, freqs, channel, rate);
        freqs.forEach((f, n) => {
          if (expected[n] < -80) return;
          worst = Math.max(worst, Math.abs(gainAt(out, i, f, rate) - expected[n]));
        });
      }
    }
  }
  console.log('# worst difference between measured and calculated:', worst.toExponential(2), 'dB');
  assert.ok(worst < 0.02, `${worst} dB`);
});

test('block size and in-place buffers do not change the result', () => {
  const input = stereo(9600, () => random() - 0.5);
  const events = at0({ bands: [{ freq: 500, gain: 6 }] });
  const reference = host.run({ input, events });
  for (const options of [{ block: 1 }, { block: 37 }, { block: 8192 }, { inPlace: true }]) {
    assert.deepEqual(host.run({ input, events, ...options }), reference);
  }
});

test('bypass and an empty EQ pass the signal unchanged', () => {
  const input = stereo(4800, () => random() - 0.5);
  assert.deepEqual(host.run({ input, events: at0({}) }), input);
  assert.deepEqual(host.run({ input, events: at0({ bypass: true, preamp: 6, bands: [{ gain: 12 }] }) }), input);
});

/** A pure sine satisfies x[n+1] + x[n-1] = 2 cos(w) x[n]. A click breaks that by its own size. */
function clicks(out, freq, rate, from) {
  const c = 2 * Math.cos((2 * Math.PI * freq) / rate);
  let max = 0, count = 0;
  for (let i = from; i < out.length / 2 - 1; i++) {
    const r = Math.abs(out[2 * i + 2] + out[2 * i - 2] - c * out[2 * i]);
    max = Math.max(max, r);
    if (r > 1e-3) count++;
  }
  return { max, count };
}

const RATE = 48000;
const sine = (seconds) => stereo(RATE * seconds, (i) => 0.366 * Math.sin((2 * Math.PI * 100 * i) / RATE));

test('a gain ramp of 0 to 6 dB makes no click', () => {
  const events = at0({ bands: [{ freq: 200, gain: 0, q: 0.707 }] });
  for (let i = 1; i <= 60; i++) events.push([RATE + i * 960, 'gain1', (6 * i) / 60]);
  const result = clicks(host.run({ input: sine(4), events }), 100, RATE, RATE / 2);
  console.log('# gain ramp:', result);
  assert.equal(result.count, 0);
});

test('switching type, on, channel, bypass and frequency makes no click', () => {
  const start = { bands: [{ type: 'lowshelf', freq: 200, gain: 6, q: 0.707 }] };
  const steps = {
    on: [['on1', 0], ['on1', 1]],
    channel: [['channel1', 2], ['channel1', 0]],
    bypass: [['bypass', 1], ['bypass', 0]],
    type: [['type1', 0], ['type1', 4], ['type1', 5], ['type1', 2], ['type1', 3], ['type1', 1]],
    freq: [['freq1', 8000], ['freq1', 60], ['freq1', 200]],
    preamp: [['preamp', -12], ['preamp', 0]],
  };
  for (const [name, list] of Object.entries(steps)) {
    const events = at0(start);
    list.forEach(([port, value], i) => events.push([RATE + i * 12000, port, value]));
    const result = clicks(host.run({ input: sine(4), events }), 100, RATE, RATE / 2);
    console.log(`# ${name}:`, result);
    assert.equal(result.count, 0, name);
  }
});

const legal = {
  type: () => Math.floor(random() * 6), freq: () => pick([20, 20000, 20 * 1000 ** random()]),
  gain: () => pick([-24, 24, random() * 48 - 24]), q: () => pick([0.1, 18, 0.1 * 180 ** random()]),
  channel: () => Math.floor(random() * 3), on: () => Math.round(random()),
};

test('random jumps between legal extremes stay finite and decay', () => {
  for (const rate of [44100, 96000, 192000]) {
    const frames = rate * 3;
    const events = [];
    for (let frame = 0; frame < rate * 2; frame += Math.ceil(random() * 400)) {
      if (random() < 0.1) events.push([frame, 'bypass', Math.round(random())]);
      const kind = pick(Object.keys(legal));
      events.push([frame, `${kind}${1 + Math.floor(random() * 10)}`, legal[kind]()]);
    }
    const out = host.run({ rate, block: 61, events, input: stereo(frames, (i) => (i < rate * 2 ? random() * 2 - 1 : 0)) });
    assert.ok(out.every(Number.isFinite));
    assert.ok(Math.max(...out.slice(-2000).map(Math.abs)) <= Math.max(...out.slice(rate * 4, rate * 4 + 2000).map(Math.abs)));
  }
});

test('every corner of the parameter range is stable', () => {
  const peak = (data) => data.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
  for (const rate of [44100, 192000]) {
    for (const type of BAND_TYPES) for (const freq of [20, 20000]) for (const gain of [-24, 24]) for (const q of [0.1, 18]) {
      const name = `${type} ${freq} Hz ${gain} dB q ${q} at ${rate}`;
      const respond = (count, seconds) => host.run({
        rate, input: stereo(rate * seconds, (i) => (i === 0 ? 1 : 0)),
        events: at0({ preamp: 12, bands: Array(count).fill({ type, freq, gain, q }) }),
      });
      assert.ok(respond(10, 1).every(Number.isFinite), name);
      // The slowest legal band is a 20 Hz peak that rings with a time constant of 1.2 s.
      const one = respond(1, 5);
      assert.ok(peak(one.subarray(-rate / 10)) < 0.02 * peak(one), name);
    }
  }
});

test('silence leaves no denormals, and NaN or infinity do not stay in the filters', () => {
  const eq = { bands: [{ type: 'lowshelf', freq: 20, gain: 12, q: 0.1 }, { freq: 12000, gain: -24, q: 0.1 }] };
  const bad = [NaN, Infinity, -Infinity, 1e-40];
  const out = host.run({ events: at0(eq), input: stereo(RATE * 20, (i) => (i < 4 ? bad[i] : i < 4800 ? random() - 0.5 : 0)) });
  assert.ok(out.every((x) => Number.isFinite(x) && (x === 0 || Math.abs(x) > 1.2e-38)));
  assert.equal(out.at(-1), 0);
});

test('run() can only reach pure math functions', () => {
  const symbols = execFileSync('nm', ['-Du', host.plugin], { encoding: 'utf8' }).match(/ U (\w+)/g).map((s) => s.slice(3));
  // The __ names are compiler checks, which a Nix shell turns on. They are not system calls.
  const compiler = ['__stack_chk_fail', '__memset_chk'];
  assert.deepEqual(symbols.filter((s) => ![...compiler, 'exp', 'fmin', 'log', 'tan', 'calloc', 'free', 'memset', 'sqrt'].includes(s)), []);
});
