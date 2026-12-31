import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { nodeName } from './conf.js';

export const POINTS = 192;
const RATE = 48000;
const SIZE = 4096;
const FLOOR = -120;
const FRAME_MS = 33;
const ATTACK = 0.6;
const RELEASE = 0.2;
const FIRST_FRAME_MS = 1500;
const SETTLE_MS = 300;

const HANN = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
const COS = Float64Array.from({ length: SIZE / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / SIZE));
const SIN = Float64Array.from({ length: SIZE / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / SIZE));

function fft(re, im) {
  for (let i = 1, j = 0; i < SIZE; i++) {
    let bit = SIZE >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let half = 1; half < SIZE; half *= 2) {
    const stride = SIZE / 2 / half;
    for (let start = 0; start < SIZE; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const a = start + k, b = a + half, c = COS[k * stride], s = SIN[k * stride];
        const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x; im[b] = im[a] - y;
        re[a] += x; im[a] += y;
      }
    }
  }
}

/** Turns stereo samples into 192 log-spaced dBFS levels. Each level is the louder of the two channels. */
export class Analyzer {
  #left = new Float32Array(SIZE);
  #right = new Float32Array(SIZE);
  #at = 0;
  levels = new Array(POINTS).fill(FLOOR);

  /** @param {Float32Array} samples interleaved stereo */
  push(samples) {
    for (let i = 0; i + 1 < samples.length; i += 2) {
      this.#left[this.#at] = samples[i];
      this.#right[this.#at] = samples[i + 1];
      this.#at = (this.#at + 1) % SIZE;
    }
  }

  frame() {
    // Two real signals fit in one complex FFT; the symmetry of the result separates them.
    const re = new Float64Array(SIZE), im = new Float64Array(SIZE);
    for (let i = 0; i < SIZE; i++) {
      const j = (this.#at + i) % SIZE;
      re[i] = this.#left[j] * HANN[i];
      im[i] = this.#right[j] * HANN[i];
    }
    fft(re, im);
    const level = new Float64Array(SIZE / 2 + 1);
    for (let k = 0; k <= SIZE / 2; k++) {
      const m = (SIZE - k) % SIZE;
      const left = Math.hypot(re[k] + re[m], im[k] - im[m]), right = Math.hypot(im[k] + im[m], re[m] - re[k]);
      level[k] = (Math.max(left, right) * 2) / SIZE; // a full-scale sine gives 1
    }
    for (let i = 0; i < POINTS; i++) {
      const at = (offset) => (20 * 1000 ** ((i + offset) / (POINTS - 1)) * SIZE) / RATE;
      const low = at(-0.5), high = at(0.5), bin = Math.floor(at(0));
      // Between two bins the curve is interpolated; over several bins the loudest one counts.
      let value = level[bin] + (level[bin + 1] - level[bin]) * (at(0) - bin);
      for (let k = Math.ceil(low); k <= high; k++) value = Math.max(value, level[k]);
      const db = Math.max(20 * Math.log10(value || 1e-9), FLOOR);
      this.levels[i] += (db - this.levels[i]) * (db > this.levels[i] ? ATTACK : RELEASE);
    }
    return this.levels;
  }
}

/** One pw-record on the monitor of a sink, before its EQ. */
class Capture {
  #analyzer = new Analyzer();
  #rest = Buffer.alloc(0);
  #lastData = 0;

  constructor(id, env, onFrame, onExit) {
    const props = {
      'node.name': `${nodeName(id)}.spectrum`,
      'media.class': 'Stream/Input/Audio/Internal',
      'stream.capture.sink': true,
      // Passive: watching a sink must not start it, or the hardware behind it.
      'node.passive': true,
      'node.dont-fallback': true,
      'node.dont-move': true,
      'state.restore-props': false,
    };
    this.child = spawn('pw-record', [
      '--target', nodeName(id), '--rate', String(RATE), '--channels', '2', '--channel-map', 'stereo',
      '--format', 'f32', '--raw', '--latency', '1024', '-P', JSON.stringify(props), '-',
    ], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child.stdout.on('data', (data) => this.#read(data));
    this.child.on('error', () => {}); // 'close' follows
    this.child.on('close', () => { clearInterval(this.timer); onExit(); });
    this.timer = setInterval(() => {
      const idle = Date.now() - this.#lastData > 100;
      if (idle) {
        if (this.#analyzer.levels.every((db) => db < FLOOR + 1)) return;
        this.#analyzer.push(new Float32Array(SIZE * 2)); // PipeWire sends nothing while the sink is idle
      }
      onFrame(this.#analyzer.frame().map((db) => Math.round(db * 10) / 10));
    }, FRAME_MS);
  }

  #read(data) {
    const all = this.#rest.length ? Buffer.concat([this.#rest, data]) : data;
    const whole = all.length - (all.length % 8);
    this.#rest = Buffer.from(all.subarray(whole));
    this.#analyzer.push(new Float32Array(new Uint8Array(all.subarray(0, whole)).buffer));
    this.#lastData = Date.now();
  }

  stop() {
    clearInterval(this.timer);
    this.child.kill();
  }
}

/** Captures exactly the sinks that are wanted, present, and visible. */
export class Spectrum {
  #captures = new Map();
  #wanted = [];
  #samples = new Set(); // { id, onFrame } of sample() calls, which run beside the window's captures
  #visible = true;

  constructor({ env, isPresent, onFrame }) {
    Object.assign(this, { env, isPresent, onFrame });
  }

  setWanted(ids) { this.#wanted = ids; this.sync(); }

  setVisible(visible) { this.#visible = visible; this.sync(); }

  /** Peak and average levels of one sink over a time, also when no window asks for it. Null when it is silent. */
  async sample(id, ms, signal) {
    let peak, sum, frames;
    const reset = () => { peak = sum = null; frames = 0; };
    reset();
    const isNew = !this.#captures.has(id);
    let begin;
    const begun = new Promise((resolve) => { begin = resolve; });
    const sample = {
      id,
      onFrame: (db) => {
        begin();
        peak = peak ? peak.map((level, i) => Math.max(level, db[i])) : db;
        sum = sum ? sum.map((level, i) => level + 10 ** (db[i] / 10)) : db.map((level) => 10 ** (level / 10));
        frames++;
      },
    };
    this.#samples.add(sample);
    this.sync();
    try {
      // An idle sink sends nothing, and a new capture needs a moment before its first frame.
      await Promise.race([begun, sleep(FIRST_FRAME_MS, null, { signal })]);
      if (!frames) return null;
      if (isNew) { // its levels still rise from the floor
        await sleep(SETTLE_MS, null, { signal });
        reset();
      }
      await sleep(ms, null, { signal });
    } finally {
      this.#samples.delete(sample);
      this.sync();
    }
    return frames ? { peak, average: sum.map((power) => 10 * Math.log10(power / frames)) } : null;
  }

  stop() {
    this.#samples.clear();
    this.setWanted([]);
  }

  #frame(id, db) {
    if (this.#visible && this.#wanted.includes(id)) this.onFrame({ id, db });
    for (const sample of this.#samples) if (sample.id === id) sample.onFrame(db);
  }

  sync() {
    const asked = new Set([...(this.#visible ? this.#wanted : []), ...[...this.#samples].map((s) => s.id)]);
    const ids = [...asked].filter((id) => this.isPresent(id));
    for (const [id, capture] of this.#captures) {
      if (ids.includes(id)) continue;
      this.#captures.delete(id);
      capture.stop();
    }
    for (const id of ids) {
      if (this.#captures.has(id)) continue;
      const capture = new Capture(id, this.env, (db) => this.#frame(id, db), () => {
        if (this.#captures.get(id) !== capture) return;
        // The sink restarted or PipeWire went away. The pause keeps a broken capture from spinning.
        setTimeout(() => {
          if (this.#captures.get(id) !== capture) return;
          this.#captures.delete(id);
          this.sync();
        }, 1000).unref();
      });
      this.#captures.set(id, capture);
    }
  }
}
