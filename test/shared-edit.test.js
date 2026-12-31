// The window and agents edit the same sink. The window here is the real renderer store.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { newBand } from '../src/shared/eq.js';
import { offlineEngine } from './support/engine.js';
import { openWindow } from './support/window.js';

let app, win, queues, held, notices;
const AGENT = 'agent:test';
const id = 'aaaa1111';

/** Lets one message arrive. */
const step = (way) => queues[way].shift()?.();
const settle = async () => {
  held = false;
  for (let i = 0; i < 6; i++) {
    while (queues.main.length || queues.window.length) { step('main'); step('window'); }
    await sleep(1);
  }
};

beforeEach(async () => {
  notices = [];
  app = offlineEngine(undefined, (text) => notices.push(text));
  queues = { main: [], window: [] };
  held = false;
  win = await openWindow(app, (way, message) => { if (held || queues[way].length) queues[way].push(message); else message(); });
  win.store.selectSink(id);
});
afterEach(async () => {
  win.close();
  await app.remove();
});

const engineEq = () => app.engine.getState().sinks.find((s) => s.id === id);
const shown = () => win.store.ui.state.sinks.find((s) => s.id === id);
const agentEdit = (change, action = 'set_eq') => {
  const { eq, preset } = engineEq();
  change(eq);
  app.actions.setEq(AGENT, id, eq, preset, { action });
};
const assertSame = () => {
  const { eq, preset, canUndo, canRedo } = engineEq();
  const mine = shown();
  assert.deepEqual({ eq: mine.eq, preset: mine.preset, canUndo: mine.canUndo, canRedo: mine.canRedo }, { eq, preset, canUndo, canRedo });
};

test('an edit by an agent shows in the window, and each side undoes the other', async () => {
  const { store } = win;
  const band = store.addBand({ freq: 500, gain: 3 });
  await settle();
  assertSame();
  agentEdit((eq) => { eq.bands[0].gain = 6; });
  await settle();
  assert.equal(shown().eq.bands[0].gain, 6);
  await store.travel('undo');
  await settle();
  assert.equal(engineEq().eq.bands[0].gain, 3, 'the window undid the agent');
  app.actions.undo(AGENT, id);
  await settle();
  assert.deepEqual([shown().eq.bands, store.ui.bandId], [[], null], 'the agent undid the user, and the band is no longer selected');
  assert.deepEqual([shown().canUndo, shown().canRedo], [false, true]);
  app.actions.redo(AGENT, id);
  await settle();
  assert.equal(shown().eq.bands[0].id, band);
  assertSame();
  assert.throws(() => { for (;;) app.actions.redo(AGENT, id); }, /nothing to redo/);
});

test('an agent edit during a drag keeps both', async () => {
  const { store } = win;
  const band = store.addBand({ freq: 500, gain: 0 });
  await settle();
  const drag = (gain) => store.editBand(band, { gain }, 'drag-node-1');
  for (let i = 1; i <= 5; i++) drag(i);
  agentEdit((eq) => { eq.bands.push(newBand({ id: 'agent', freq: 4000, gain: -2 })); }, 'add_band');
  await settle();
  assert.equal(shown().eq.bands.length, 2, 'visible during the drag');
  for (let i = 6; i <= 9; i++) drag(i);
  await settle();
  assertSame();
  assert.deepEqual(engineEq().eq.bands.map((b) => [b.id, b.gain]), [[band, 9], ['agent', -2]]);

  const entries = app.log.read().actions.slice(-3);
  assert.deepEqual(entries.map((e) => [e.source, e.action]), [['window', 'update_band'], [AGENT, 'add_band'], ['window', 'update_band']]);
  assert.deepEqual([entries[0].details.updated[0].to, entries[2].details.updated[0]], [{ gain: 5 }, { id: band, from: { gain: 5 }, to: { gain: 9 } }]);
  const undo = async () => { await store.travel('undo'); await settle(); return engineEq().eq.bands.map((b) => b.gain); };
  assert.deepEqual([await undo(), await undo(), await undo()], [[5, -2], [5], [0]], 'three steps: the drag, the agent, the drag');
});

test('a state that is older than the last local edit does not undo it', async () => {
  const { store } = win;
  const band = store.addBand({ freq: 500, gain: 0 });
  await settle();
  held = true;
  agentEdit((eq) => { eq.preamp = -5; });
  await sleep(1); // the state is on its way to the window
  store.editBand(band, { gain: 7 }, 'drag-node-2'); // and this edit on its way to the engine
  step('window');
  assert.deepEqual([shown().eq.bands[0].gain, shown().eq.preamp], [7, 0]);
  await settle();
  assertSame();
  assert.deepEqual([engineEq().eq.bands[0].gain, engineEq().eq.preamp], [7, -5], 'the edit of the agent stays too');
  await store.travel('undo');
  await settle();
  assert.deepEqual([engineEq().eq.bands[0].gain, engineEq().eq.preamp], [0, -5], 'undo takes back only the edit of the user');
  assertSame();
});

test('edits that cross on the way are merged, however many there are', async () => {
  const { store } = win;
  const band = store.addBand({ freq: 500, gain: 0 });
  await settle();
  held = true;
  for (let i = 1; i <= 6; i++) {
    store.editBand(band, { gain: i }, 'drag-node-4');
    agentEdit((eq) => { eq.bands.push(newBand({ id: `agent${i}`, freq: 1000 * i })); }, 'add_band');
    await sleep(1); // the state leaves
    if (i % 2) step('window');
    if (i % 3) step('main');
  }
  await settle();
  assertSame();
  assert.deepEqual(engineEq().eq.bands.map((b) => b.id), [band, ...[1, 2, 3, 4, 5, 6].map((i) => `agent${i}`)]);
  assert.equal(engineEq().eq.bands[0].gain, 6);

  held = true;
  store.editBand(band, { gain: 9 }, 'drag-node-5');
  agentEdit((eq) => { eq.bands = eq.bands.filter((b) => b.id !== band); }, 'remove_band');
  await settle();
  assertSame();
  assert.ok(!engineEq().eq.bands.some((b) => b.id === band), 'a removed band stays removed');
});

test('an agent can delete the band that the user drags', async () => {
  const { store } = win;
  const band = store.addBand({ freq: 500 });
  await settle();
  agentEdit((eq) => { eq.bands = []; }, 'remove_band');
  await settle();
  assert.equal(store.ui.bandId, null);
  store.editBand(band, { gain: 4 }, 'drag-node-3');
  await settle();
  assertSame();
  assert.deepEqual(engineEq().eq.bands, []);
});

test('a band that finds no free slot is reported in the window and in the log', async () => {
  const { store } = win;
  agentEdit((eq) => { eq.bands = Array.from({ length: 9 }, (_, i) => newBand({ id: `b${i}`, freq: 100 * (i + 1) })); });
  await settle();
  held = true;
  const mine = store.addBand({ freq: 5000, gain: 3 });
  agentEdit((eq) => { eq.bands.push(newBand({ id: 'agent', freq: 4000 })); }, 'add_band');
  await settle();
  assertSame();
  assert.deepEqual([engineEq().eq.bands.length, engineEq().eq.bands.at(-1).id, store.ui.bandId], [10, 'agent', null]);
  const { source, action, details, error } = app.log.read().actions.at(-1);
  assert.deepEqual([source, action, details.dropped.map((b) => [b.id, b.gain])], ['window', 'add_band', [[mine, 3]]]);
  assert.match(error, /All 10 bands were in use/);
  assert.deepEqual(notices, [error]);
});

test('a menu or dialog acts on the sink and band that it was opened for', async () => {
  const { store } = win;
  const other = app.ids[1];
  const eqOf = (which) => app.engine.getState().sinks.find((s) => s.id === which);
  const band = store.addBand({ freq: 500 });
  await settle();
  const preset = app.engine.presets.find((p) => p.name === 'Bass boost');
  store.setView({ sinkId: other }, 1); // an agent, while the menu is open
  store.applyPreset(preset, id);
  await settle();
  assert.deepEqual([eqOf(id).preset, eqOf(other).preset, eqOf(other).eq.bands, store.ui.sinkId], ['Bass boost', null, [], other]);
  store.markPreset('Flat', id);
  await settle();
  assert.deepEqual([eqOf(id).preset, eqOf(other).preset, store.sinkOf(id).eq.bands.length], ['Flat', null, preset.eq.bands.length]);
  const first = eqOf(id).eq.bands[0].id;
  store.setBandType(id, first, 'notch');
  await settle();
  assert.equal(eqOf(id).eq.bands[0].type, 'notch');
  assert.throws(() => store.setBandType(id, band, 'notch'), /This band was removed meanwhile/);

  const { sinks, ...rest } = app.engine.getState();
  store.setState({ ...rest, sinks: sinks.filter((s) => s.id !== id) });
  for (const late of [() => store.applyPreset(preset, id), () => store.setBandType(id, first, 'peak'), () => store.sinkOf(id)]) {
    assert.throws(late, /This sink was deleted meanwhile/);
  }
  store.markPreset('Flat', id);
  await settle();
  assert.deepEqual([eqOf(other).preset, eqOf(other).eq.bands], [null, []]);
});

test('bypass and preset names are no undo steps, and undo leaves bypass alone', async () => {
  const { store } = win;
  store.toggleBypass();
  await settle();
  assert.equal(engineEq().canUndo, false);
  store.addBand({ freq: 500 });
  await settle();
  store.toggleBypass();
  store.markPreset('Flat', id);
  await settle();
  await store.travel('undo');
  await settle();
  assert.deepEqual([engineEq().eq.bypass, engineEq().eq.bands, engineEq().canUndo], [false, [], false]);
  agentEdit((eq) => { eq.bypass = true; });
  await settle();
  assert.deepEqual([shown().eq.bypass, shown().canUndo, shown().canRedo], [true, false, true]);
});

test('any interleaving ends with the window equal to the engine', async () => {
  const { store } = win;
  let seed = 7;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 60; round++) {
    held = true;
    for (let i = 0; i < 25; i++) {
      const bands = shown().eq.bands;
      const some = bands[random(bands.length || 1)]?.id;
      [
        () => store.addBand({ freq: 100 + random(5000) }),
        () => some && store.editBand(some, { gain: random(20) - 10 }, `drag-${round}`),
        () => some && store.removeBand(some),
        () => store.toggleBypass(),
        () => { store.travel('undo'); },
        () => { store.travel('redo'); },
        () => agentEdit((eq) => { eq.preamp = -random(12); }),
        () => agentEdit((eq) => { eq.bands = eq.bands.slice(1); }),
        () => agentEdit((eq) => { if (eq.bands.length < 10) eq.bands.push(newBand({ freq: 50 + random(900) })); }),
        () => { try { app.actions[random(2) ? 'undo' : 'redo'](AGENT, id); } catch { /* nothing to undo */ } },
        () => step('main'), () => step('main'), () => step('window'), () => step('window'),
      ][random(14)]();
      if (random(3) === 0) await sleep(0);
    }
    await settle();
    assertSame();
    if (store.ui.bandId) assert.ok(shown().eq.bands.some((b) => b.id === store.ui.bandId));
  }
});
