// Stands in for the Electron preload when the renderer runs in a plain browser.
// URL flags: ?empty, ?easyeffects, ?waiting, ?fail
import { newBand, flatEq } from '../shared/eq.js';
import { createHistory } from '../shared/history.js';
import { BUILTIN_PRESETS } from '../shared/presets.js';

const flags = new URLSearchParams(location.search);
const clone = (x) => structuredClone(x);
const eq = (preamp, bands) => ({ ...flatEq(), preamp, bands: bands.map((b) => newBand({ channel: 'both', on: true, ...b })) });
const preset = (name, preamp, bands) => ({ name, builtin: false, eq: eq(preamp, bands) });

const musicBands = [
  { type: 'highpass', freq: 28, gain: 0, q: 0.71 },
  { type: 'lowshelf', freq: 105, gain: 4.5, q: 0.7 },
  { type: 'peak', freq: 420, gain: -3, q: 1.1 },
  { type: 'peak', freq: 2600, gain: 2.4, q: 1.6 },
  { type: 'highshelf', freq: 9000, gain: 3, q: 0.7 },
];

const outputs = [
  { name: 'alsa_output.usb-Pebble_V3', label: 'Pebble V3', kind: 'usb' },
  { name: 'bluez_output.headset', label: 'WH-1000XM4', kind: 'bluetooth' },
  { name: 'alsa_output.pci-analog', label: 'Built-in audio', kind: 'analog' },
  { name: 'alsa_output.pci-hdmi', label: 'DELL U2720Q', kind: 'hdmi' },
];

const sink = (id, name, color, out, presetName, sinkEq) => ({
  id, name, color, target: outputs[out].name, targetLabel: outputs[out].label,
  enabled: true, preset: presetName, eq: sinkEq, status: 'running', error: null, seq: 0, rev: 0, canUndo: false, canRedo: false,
});

const state = {
  outputs,
  presets: [
    ...clone(BUILTIN_PRESETS),
    preset('Desk speakers', -5, musicBands),
    preset('Footsteps', -7, [
      { type: 'lowshelf', freq: 160, gain: -5, q: 0.7 },
      { type: 'peak', freq: 2400, gain: 6, q: 1.4 },
      { type: 'peak', freq: 6000, gain: 3.5, q: 2 },
    ]),
  ],
  sinks: [],
  defaultSinkId: 'music',
  easyEffects: flags.has('easyeffects'),
};

const presetEq = (name) => clone(state.presets.find((p) => p.name === name).eq);

if (!flags.has('empty')) {
  state.sinks = [
    sink('music', 'Music', '#4f8ef7', 0, 'Desk speakers', eq(-5, musicBands)),
    sink('calls', 'Calls', '#f2994a', 1, 'Vocal clarity', presetEq('Vocal clarity')),
    sink('games', 'Games', '#c678dd', 2, 'Footsteps', presetEq('Footsteps')),
  ];
  if (flags.has('waiting')) {
    Object.assign(state.sinks[2], { target: outputs[0].name, targetLabel: outputs[0].label, status: 'waiting' });
    state.outputs = outputs.slice(1);
    state.sinks[0].status = 'waiting';
  }
} else state.defaultSinkId = null;

const listeners = { state: new Set(), spectrum: new Set() };
const listen = (kind, cb) => { listeners[kind].add(cb); return () => listeners[kind].delete(cb); };
const changed = () => listeners.state.forEach((cb) => cb(clone(state)));
const find = (id) => state.sinks.find((x) => x.id === id);
const histories = new Map();
const historyOf = (id) => histories.get(id) ?? histories.set(id, createHistory()).get(id);
const curve = ({ preamp, bands }) => JSON.stringify([preamp, bands]);
function apply(x, next) {
  const { canUndo, canRedo } = historyOf(x.id);
  const flipped = canUndo !== x.canUndo || canRedo !== x.canRedo;
  Object.assign(x, next, { canUndo, canRedo });
  return flipped;
}
const travel = (direction) => async (id) => {
  const x = find(id);
  const step = historyOf(id)[direction]({ eq: x.eq, preset: x.preset });
  if (!step) throw new Error(`There is nothing to ${direction} on this sink.`);
  apply(x, { eq: { ...step.eq, bypass: x.eq.bypass }, preset: step.preset });
  changed();
};
const fail = () => { if (flags.has('fail')) throw new Error('PipeWire refused the request: connection lost.'); };
const colors = ['#4f8ef7', '#f2994a', '#4fc38a', '#c678dd', '#e06c75', '#e5c07b'];

let analyzed = [];
const SHAPES = {
  music: { base: -34, tilt: 3.1, humps: [[70, 17, 0.6], [240, 9, 0.8], [900, 8, 1], [3400, 6, 0.9]], speed: 1 },
  calls: { base: -52, tilt: 2.2, humps: [[160, 15, 0.45], [520, 23, 0.7], [1500, 16, 0.6], [2900, 11, 0.5]], speed: 2.3 },
  games: { base: -46, tilt: 2.0, humps: [[55, 18, 0.8], [1100, 6, 1.2], [4800, 14, 0.8], [11000, 8, 0.5]], speed: 1.6 },
};
setInterval(() => {
  const t = performance.now() / 1000;
  for (const id of analyzed) {
    const shape = SHAPES[id] ?? SHAPES.music;
    const db = Array.from({ length: 192 }, (_, i) => {
      const octave = (i / 191) * Math.log2(1000);
      const f = 20 * 2 ** octave;
      let v = shape.base - shape.tilt * Math.max(0, octave - 2.5);
      shape.humps.forEach(([center, level, w], k) => {
        const distance = Math.log2(f / center) / w;
        v += level * (0.65 + 0.35 * Math.sin(t * shape.speed * (1.3 + k) + k * 2)) * Math.exp(-distance * distance);
      });
      v += 4.5 * Math.sin(i * 0.53 + t * 5.1 * shape.speed) * Math.sin(i * 0.19 - t * 2.7) + 2.5 * Math.sin(i * 1.7 + t * 9);
      v -= 30 * Math.max(0, 1.2 - octave) + 14 * Math.max(0, octave - 9);
      return Math.max(-120, v);
    });
    listeners.spectrum.forEach((cb) => cb({ id, db }));
  }
}, 33);

window.ezq = {
  getState: async () => clone(state),
  onState: (cb) => listen('state', cb),
  onSpectrum: (cb) => listen('spectrum', cb),
  setAnalyzer: (ids) => { analyzed = [...ids]; },
  async createSink({ name, target }) {
    fail();
    if (state.sinks.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new Error(`A sink named \u201c${name}\u201d already exists.`);
    const out = outputs.findIndex((o) => o.name === target);
    const created = sink(`sink-${Date.now().toString(36)}`, name, colors[state.sinks.length % colors.length], out, null, flatEq());
    state.sinks.push(created);
    changed();
    return clone(created);
  },
  async updateSink(id, patch) {
    fail();
    const x = find(id);
    Object.assign(x, patch);
    if (patch.target) x.targetLabel = outputs.find((o) => o.name === patch.target).label;
    x.status = !x.enabled ? 'off' : state.outputs.some((o) => o.name === x.target) ? 'running' : 'waiting';
    changed();
  },
  async deleteSink(id) {
    fail();
    state.sinks = state.sinks.filter((x) => x.id !== id);
    if (state.defaultSinkId === id) state.defaultSinkId = null;
    changed();
  },
  setEq(id, value, name, { key, seq }) {
    const x = find(id);
    if (!x) return;
    if (curve(value) !== curve(x.eq)) historyOf(id).record({ eq: x.eq, preset: x.preset }, key);
    if (apply(x, { eq: clone(value), preset: name, seq })) changed();
  },
  undo: travel('undo'),
  redo: travel('redo'),
  viewChanged() {}, // no agents here
  onNotice: () => () => {},
  onSetView: () => () => {},
  async setDefault(id) {
    fail();
    state.defaultSinkId = id;
    changed();
  },
  async savePreset(name, value) {
    fail();
    if (state.presets.some((p) => p.builtin && p.name === name)) throw new Error('Built-in presets cannot be overwritten.');
    state.presets = [...state.presets.filter((p) => p.name !== name), { name, builtin: false, eq: clone(value) }];
    changed();
  },
  async deletePreset(name) {
    fail();
    state.presets = state.presets.filter((p) => p.builtin || p.name !== name);
    changed();
  },
};
