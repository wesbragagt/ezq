import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { flatEq, newBand } from '../src/shared/eq.js';
import { ActionLog } from '../src/main/log.js';
import { offlineEngine } from './support/engine.js';

let dir, file, logs;
const open = () => { const log = new ActionLog(file); logs.push(log); return log; };
beforeEach(() => { logs = []; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezq-log-')); file = path.join(dir, 'ezq/actions.json'); });
afterEach(() => {
  for (const log of logs) log.end(); // or a save that waits makes the folder again
  fs.rmSync(dir, { recursive: true, force: true });
});
const entry = (action, more) => ({ source: 'window', action, ...more });
const names = ({ actions }) => actions.map((e) => e.action);

test('the last 1000 entries come back after a restart, and numbers go on', () => {
  const log = open();
  for (let i = 1; i <= 1005; i++) log.add(entry(`a${i}`));
  log.end();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = open();
  const { actions } = again.read();
  assert.deepEqual([actions.length, actions[0].action, actions[0].n], [1000, 'a6', 6]);
  again.add(entry('next'));
  assert.deepEqual(again.read({ since: 1005 }).actions.map((e) => [e.n, e.action]), [[1006, 'next']]);
  assert.deepEqual(Object.keys(actions[0]), ['n', 'time', 'source', 'action', 'details']);
});

test('since, limit and next_since page through the log', () => {
  const log = open();
  assert.deepEqual(log.read({ limit: 5 }), { actions: [], next_since: 0, more: false, actions_lost: false, truncated: false });
  for (const name of 'abcde') log.add(entry(name));
  assert.deepEqual(names(log.read({ limit: 2 })), ['d', 'e']);
  const page = log.read({ since: 1, limit: 2 });
  assert.deepEqual([names(page), page.next_since, page.more], [['b', 'c'], 3, true]);
  assert.deepEqual(log.read({ since: 5 }), { actions: [], next_since: 5, more: false, actions_lost: false, truncated: false });
  const unknown = log.read({ since: 900 });
  assert.deepEqual([unknown.actions.length, unknown.actions_lost], [5, true], 'a number from before the file was lost');
});

test('a crash cannot make a number come twice', () => {
  const log = open();
  for (const name of 'abc') log.add(entry(name));
  log.save();
  log.add(entry('unsaved'));
  const since = log.mark(); // a reader has seen it, and then the process dies
  const again = open();
  assert.equal(again.read({ since }).actions_lost, true, 'nobody knows what was lost');
  again.add(entry('next'));
  const { actions, next_since } = again.read({ since });
  assert.deepEqual([actions.map((e) => e.action), actions[0].n > since], [['next'], true]);
  const third = open(); // it dies again before its first save
  third.add(entry('third'));
  assert.deepEqual(names(third.read({ since: next_since })), ['third']);
  third.end();
  assert.equal(open().read({ since: third.mark() }).actions_lost, false, 'a clean end loses nothing');
  open().begin(); // and dies before its first action is logged
  assert.equal(open().read({ since: third.mark() }).actions_lost, true);
});

test('a reader hears that entries fell off the log', () => {
  const log = open();
  for (let i = 1; i <= 1005; i++) log.add(entry(`a${i}`));
  const missed = (since) => { const page = log.read({ since, limit: 1 }); return [page.actions_lost, page.actions[0].n]; };
  assert.deepEqual([missed(0), missed(4), missed(5), missed(6)], [[true, 6], [true, 6], [false, 6], [false, 7]]);
  log.end();
  assert.equal(open().read({ since: 4 }).actions_lost, true);
});

test('an answer that is too large is cut, and can be continued', () => {
  const log = open();
  for (let i = 1; i <= 30; i++) log.add(entry(`a${i}`, { details: { text: 'x'.repeat(100000) } }));
  const newest = log.read();
  assert.deepEqual([newest.truncated, newest.more, newest.actions.length, newest.actions.at(-1).n], [true, false, 9, 30]);
  const seen = [];
  for (let since = 0, more = true; more;) {
    const page = log.read({ since });
    assert.ok(JSON.stringify(page).length < 1.1e6);
    seen.push(...page.actions.map((e) => e.n));
    ({ next_since: since, more } = page);
  }
  assert.deepEqual(seen, Array.from({ length: 30 }, (_, i) => i + 1));
  log.add(entry('huge', { details: { text: 'x'.repeat(2e6) } }));
  assert.equal(log.read({ since: 30 }).actions.length, 1, 'one entry always fits, or a follower would hang');
  log.end();
});

test('a save that failed is tried again at the end', () => {
  fs.mkdirSync(path.dirname(file));
  const { error } = console;
  console.error = () => {};
  try {
    const log = open();
    fs.chmodSync(path.dirname(file), 0o500);
    log.add(entry('one'));
    log.save();
    fs.chmodSync(path.dirname(file), 0o700);
    log.end();
  } finally {
    console.error = error;
    fs.chmodSync(path.dirname(file), 0o700);
  }
  assert.deepEqual(names(open().read()), ['one']);
});

test('a damaged or unwritable file does not stop anything', () => {
  fs.mkdirSync(path.dirname(file));
  for (const text of ['', '{', 'null', '[]', '{"entries":5}', '{"last":"x","entries":[null,5,{"n":"1"},{"n":3,"action":"kept"}]}']) {
    fs.writeFileSync(file, text);
    const log = open();
    log.add(entry('new'));
    log.save();
    assert.equal(open().read().actions.at(-1).action, 'new');
  }
  fs.chmodSync(path.dirname(file), 0o500);
  const { error } = console;
  const messages = [];
  console.error = (...args) => messages.push(args);
  try {
    const log = open();
    for (const name of ['one', 'two']) { log.add(entry(name)); log.save(); }
    assert.equal(messages.length, 1);
    fs.chmodSync(path.dirname(file), 0o700);
    log.add(entry('three'));
    log.save();
  } finally {
    console.error = error;
    fs.chmodSync(path.dirname(file), 0o700);
  }
  assert.deepEqual(names(open().read()).slice(-3), ['one', 'two', 'three']);
});

test('a follower waits, gets a drag once with its final value, and can stop', async () => {
  const log = open();
  const quick = log.follow({ since: 0, ms: 5000 });
  log.add(entry('first'));
  assert.deepEqual(names(await quick), ['first']);

  const following = log.follow({ since: 1, ms: 5000 });
  let last;
  for (let i = 1; i <= 20; i++) { last = log.add(entry('drag', { details: { i } }), { replaces: last, moving: true }); await sleep(5); }
  const { actions, next_since } = await following;
  assert.deepEqual(actions.map((e) => [e.n, e.details.i]), [[2, 20]]);
  assert.equal(log.read().actions.length, 2);

  // The user holds still and goes on: a reader who saw the entry gets it again.
  log.add(entry('drag', { details: { i: 21 } }), { replaces: last, moving: true });
  assert.deepEqual(log.read({ since: next_since }).actions.map((e) => [e.n, e.details.i]), [[3, 21]]);
  assert.equal(log.read().actions.length, 2);

  const start = Date.now();
  assert.deepEqual((await log.follow({ since: 3, ms: 60 })).actions, []);
  assert.ok(Date.now() - start >= 55);
  const stop = new AbortController();
  const waiting = log.follow({ ms: 60000, signal: stop.signal });
  stop.abort();
  assert.deepEqual((await waiting).actions, []);
  assert.equal(log.listenerCount('settled'), 0);
  log.save();
});

test('a drag that something else interrupts is not lost for a follower', async () => {
  const log = open();
  const last = log.add(entry('drag', { details: { i: 1 } }), { moving: true });
  const following = log.follow({ since: 0, ms: 5000 });
  log.add({ source: 'system', action: 'other' });
  const { actions, next_since } = await following;
  assert.deepEqual(actions.map((e) => e.action), ['drag', 'other']);
  log.add(entry('drag', { details: { i: 2 } }), { replaces: last, moving: true });
  assert.deepEqual((await log.follow({ since: next_since, ms: 5000 })).actions.map((e) => e.details.i), [2]);
  assert.deepEqual(names(log.read()), ['other', 'drag']);
  log.save();
});

test('entries name what changed, and wheel steps with a pause are separate', async () => {
  const app = offlineEngine();
  const [id] = app.ids;
  try {
    const band = newBand({ id: 'one', freq: 100, gain: 2 });
    const eq = (more) => ({ ...flatEq(), bands: [band], ...more });
    const edit = (value, preset = null, options) => app.actions.setEq('window', id, value, preset, { seq: 1, ...options });
    const last = () => { const { action, details, sink } = app.log.read().actions.at(-1); assert.deepEqual(sink, { id, name: 'Sink 1' }); return [action, details]; };
    edit(eq());
    assert.deepEqual(last(), ['add_band', { added: [band] }]);
    edit(eq({ preamp: -3 }));
    assert.deepEqual(last(), ['set_eq', { preamp: { from: 0, to: -3 } }]);
    edit(eq({ preamp: -3, bypass: true }));
    assert.deepEqual(last(), ['set_eq', { bypass: true }]);
    const count = app.log.read().actions.length;
    edit(eq({ preamp: -3, bypass: true }));
    assert.equal(app.log.read().actions.length, count, 'nothing changed');
    const flat = { preamp: 0, bypass: true, bands: [] };
    edit(flat, 'Flat');
    assert.deepEqual([last()[0], last()[1].preset], ['apply_preset', 'Flat']);
    app.actions.undo('agent:x', id);
    assert.deepEqual([last()[0], last()[1].added], ['undo', [band]]);
    const wheel = (q) => edit(eq({ preamp: -3, bypass: true, bands: [{ ...band, q }] }), null, { key: 'wheel-one' });
    const before = app.log.read().actions.length;
    wheel(2);
    wheel(3);
    assert.deepEqual([last(), app.log.read().actions.length], [['update_band', { updated: [{ id: 'one', from: { q: 1 }, to: { q: 3 } }] }], before + 1]);
    await sleep(750);
    wheel(4);
    assert.deepEqual([last()[1].updated[0].from, app.log.read().actions.length], [{ q: 3 }, before + 2]);
  } finally {
    await app.remove();
  }
});

test('changes that nobody asked for are news from the system', async () => {
  const app = offlineEngine();
  const [id] = app.ids;
  try {
    const { engine, actions, log } = app;
    const state = (status, error = null) => ({ sinks: engine.getState().sinks.map((s) => (s.id === id ? { ...s, status, error } : s)) });
    actions.watch();
    engine.emit('state', state('running'));
    engine.emit('state', state('running'));
    engine.graph.defaultSink = 'hw';
    engine.emit('state', state('error', 'It broke.'));
    assert.deepEqual(log.read().actions.map(({ source, action, details }) => [source, action, details]), [
      ['system', 'sink_status_changed', { from: 'waiting', to: 'running' }],
      ['system', 'sink_status_changed', { from: 'running', to: 'error', reason: 'It broke.' }],
      ['system', 'system_output_changed', { from: null, to: 'hw' }]]);

    // What an action causes is in its entry.
    let since = 3;
    const news = () => {
      const page = log.read({ since });
      since = page.next_since;
      return page.actions.map((e) => [e.source, e.action, e.details]);
    };
    const move = (node) => { engine.graph.defaultSink = node; engine.emit('state', engine.getState()); };
    move('hw');
    news();
    engine.setDefault = async () => move(`ezq.${id}`);
    await actions.setDefault('agent:x', id);
    assert.deepEqual(news(), [['agent:x', 'set_system_output', { on: true, system_output: { from: 'hw', to: 'Sink 1' } }]]);
    engine.updateSink = async () => { engine.store.sinks[0].enabled = false; move('hw'); };
    await actions.updateSink('agent:x', id, { enabled: false });
    assert.deepEqual(news(), [
      ['agent:x', 'update_sink', { on: false, status: { from: 'waiting', to: 'off' }, system_output: { from: 'Sink 1', to: 'hw' } }]]);

    // Anything else that happens meanwhile stays news: on another output, on another sink, or right after the action's own change.
    engine.updateSink = async () => { move('other'); };
    await actions.updateSink('window', id, { name: 'x' });
    assert.deepEqual(news(), [['system', 'system_output_changed', { from: 'hw', to: 'other' }], ['window', 'update_sink', { name: 'x' }]]);
    engine.updateSink = async () => { engine.store.sinks[1].enabled = false; engine.emit('state', engine.getState()); };
    await actions.updateSink('window', id, { name: 'y' });
    assert.deepEqual(news().map(([source, action]) => [source, action]), [['system', 'sink_status_changed'], ['window', 'update_sink']]);
    engine.setDefault = async () => { move(`ezq.${id}`); move('hw'); };
    await actions.setDefault('window', id);
    assert.deepEqual(news(), [
      ['window', 'set_system_output', { on: true, system_output: { from: 'other', to: 'Sink 1' } }],
      ['system', 'system_output_changed', { from: 'Sink 1', to: 'hw' }]]);
    move(`ezq.${id}`);
    news();
    engine.updateSink = async () => { move('hw'); move(`ezq.${id}`); }; // a restart
    await actions.updateSink('window', id, { name: 'z' });
    assert.deepEqual(news(), [['window', 'update_sink', { name: 'z' }]]);
    engine.updateSink = async () => { move('hw'); move('other'); };
    await actions.updateSink('window', id, { name: 'z' });
    assert.deepEqual(news(), [['window', 'update_sink', { name: 'z' }], ['system', 'system_output_changed', { from: 'Sink 1', to: 'other' }]]);
    engine.setDefault = async () => { move('hw'); };
    move(`ezq.${id}`);
    news();
    await actions.setDefault('window', null);
    assert.deepEqual(news(), [['window', 'set_system_output', { on: false, system_output: { from: 'Sink 1', to: 'hw' } }]]);
    engine.updateSink = async () => { throw new Error('No.'); };
    await assert.rejects(actions.updateSink('window', id, { name: 'x' }), /No\./);
    assert.equal(log.read().actions.at(-1).error, 'No.');
  } finally {
    await app.remove();
  }
});
