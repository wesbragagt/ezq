import { newBand } from '../shared/eq.js';
import { MAX_BANDS } from './format.js';
import { announce } from './dom.js';

export const ui = {
  state: null,
  sinkId: null,
  bandId: null,
  preview: null, // preset EQ shown on the graph without being applied
  range: 12,
  hidden: new Set(), // sink ids switched off in the analyzer legend
};

const listeners = new Set();
let queued = false;
let reported = null;

export const subscribe = (fn) => listeners.add(fn);

export function emit() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    reportView();
    for (const fn of listeners) fn();
  });
}

export const sink = () => ui.state?.sinks.find((x) => x.id === ui.sinkId) ?? null;
/** The sink that a menu or dialog was opened for. An agent can select another one, or delete it, meanwhile. */
export function sinkOf(id) {
  const x = ui.state.sinks.find((y) => y.id === id);
  if (!x) throw new Error('This sink was deleted meanwhile.');
  return x;
}
export const band = () => sink()?.eq.bands.find((b) => b.id === ui.bandId) ?? null;

/**
 * Tells the main process what the window shows, for agents. `call` is the number of an agent's request that this
 * answers, or null when the change followed from something else than the user's hand.
 */
function reportView(call) {
  if (!ui.state) return;
  const view = { sinkId: ui.sinkId, bandId: ui.bandId, range: ui.range, hidden: [...ui.hidden] };
  const text = JSON.stringify(view);
  if (text === reported && !call) return;
  reported = text;
  window.ezq.viewChanged(view, call);
}

export function setView({ sinkId, bandId, range, hidden }, call) {
  reportView();
  if (sinkId !== undefined) selectSink(sinkId);
  if (bandId !== undefined) selectBand(sink()?.eq.bands.some((b) => b.id === bandId) ? bandId : null);
  if (range) ui.range = range;
  if (hidden) ui.hidden = new Set(hidden);
  reportView(call);
  emit();
}

export function setState(state) {
  reportView();
  const previous = ui.state?.sinks.findIndex((x) => x.id === ui.sinkId) ?? 0;
  // Agents edit the EQ too, so the state wins. Only one that was sent before this window's last edit must not
  // undo that edit: the main process merges the edit, by its `rev`, and sends the result.
  for (const x of state.sinks) {
    const mine = ui.state?.sinks.find((y) => y.id === x.id);
    if (!mine || mine.seq <= x.seq) continue;
    const { eq, seq, rev, canUndo, canRedo } = mine;
    Object.assign(x, { eq, seq, rev, canUndo, canRedo });
    x.preset = state.presets.find((p) => p.name.toLowerCase() === mine.preset?.toLowerCase())?.name ?? null;
  }
  ui.state = state;
  if (!state.sinks.some((x) => x.id === ui.sinkId)) {
    ui.sinkId = state.sinks[Math.min(Math.max(previous, 0), state.sinks.length - 1)]?.id ?? null;
    ui.bandId = null;
    ui.preview = null;
  }
  if (!band()) ui.bandId = null;
  reportView(null);
  emit();
}

export function selectSink(id) {
  if (ui.sinkId === id) return;
  ui.sinkId = id;
  ui.bandId = null;
  ui.preview = null;
  emit();
}

export function selectBand(id) {
  if (ui.bandId === id) return;
  ui.bandId = id;
  emit();
}

function push(x, key = null) {
  x.seq++;
  window.ezq.setEq(x.id, structuredClone(x.eq), x.preset, { key, seq: x.seq, rev: x.rev });
  emit();
}

/** Apply a change to a sink's EQ, by default the active one. `key` groups a gesture into one undo step. */
export function edit(change, key = null, preset, x = sink()) {
  if (!x) return;
  const eq = structuredClone(x.eq);
  change(eq);
  const nextPreset = preset === undefined ? x.preset : preset;
  if (JSON.stringify(eq) === JSON.stringify(x.eq) && nextPreset === x.preset) return;
  if (JSON.stringify(eq) !== JSON.stringify(x.eq)) Object.assign(x, { canUndo: true, canRedo: false }); // the state confirms it
  x.eq = eq;
  x.preset = nextPreset;
  push(x, key);
}

export const editBand = (id, patch, key) =>
  edit((eq) => Object.assign(eq.bands.find((b) => b.id === id) ?? {}, patch), key);

/** For a menu that was opened on a band. */
export function setBandType(sinkId, id, type) {
  const x = sinkOf(sinkId);
  if (!x.eq.bands.some((b) => b.id === id)) throw new Error('This band was removed meanwhile.');
  edit((eq) => { eq.bands.find((b) => b.id === id).type = type; }, null, undefined, x);
}

export function toggleBypass() {
  const x = sink();
  if (!x) return;
  x.eq = { ...x.eq, bypass: !x.eq.bypass };
  push(x);
  announce(x.eq.bypass ? 'EQ bypassed' : 'EQ active');
}

/** The history is in the main process, because agents share it. The new EQ comes back as state. */
export async function travel(direction) {
  const x = sink();
  if (!x || !(direction === 'undo' ? x.canUndo : x.canRedo)) return;
  try {
    await window.ezq[direction](x.id);
    announce(direction === 'undo' ? 'Undone' : 'Redone');
  } catch { /* an agent was faster, and the state says so */ }
}

export function addBand(partial) {
  const x = sink();
  if (!x) return false;
  if (x.eq.bands.length >= MAX_BANDS) {
    announce(`All ${MAX_BANDS} bands are in use`);
    return false;
  }
  const b = newBand(partial);
  edit((eq) => eq.bands.push(b));
  ui.bandId = b.id;
  return b.id;
}

export function removeBand(id) {
  if (!sink()?.eq.bands.some((b) => b.id === id)) return;
  edit((eq) => { eq.bands = eq.bands.filter((b) => b.id !== id); });
  if (ui.bandId === id) ui.bandId = null;
  announce('Band deleted');
}

export function applyPreset(preset, sinkId) {
  const x = sinkOf(sinkId);
  const bands = preset.eq.bands.map(({ id, ...rest }) => newBand(rest));
  if (sinkId === ui.sinkId) ui.bandId = null;
  ui.preview = null;
  edit((eq) => Object.assign(eq, { preamp: preset.eq.preamp, bands }), null, preset.name, x);
  emit();
}

export function markPreset(name, sinkId) {
  const x = ui.state.sinks.find((y) => y.id === sinkId);
  if (!x) return; // the preset is saved all the same
  x.preset = name;
  push(x);
}
