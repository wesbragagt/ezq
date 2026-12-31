// An agent drives every tool over the socket, on a private PipeWire, beside the real store of the window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';
import { Actions } from '../src/main/actions.js';
import { Engine } from '../src/main/engine.js';
import { ActionLog } from '../src/main/log.js';
import { McpServer } from '../src/main/mcp.js';
import { createTools } from '../src/main/tools.js';
import { View } from '../src/main/view.js';
import { flatEq, newBand } from '../src/shared/eq.js';
import { Client } from './support/client.js';
import { end, PrivatePipewire, ProcessLauncher } from './support/pipewire.js';
import { build, stereo } from './support/plugin.js';
import { openWindow } from './support/window.js';

let host, pw, engine, log, actions, view, server, tools, agent, win = null;
const used = new Set();

before(async () => {
  host = build();
  pw = new PrivatePipewire();
  await pw.startServer();
  await pw.addOutput('hw.a', 'Speakers');
  await pw.addOutput('hw.b', 'Headphones');
  await pw.addOutput('hw.c', 'Twin');
  await pw.addOutput('hw.d', 'Twin');
  await pw.run('pw-metadata', '-n', 'default', '0', 'default.configured.audio.sink', '{"name":"hw.a"}', 'Spa:String:JSON');
  engine = new Engine({
    env: pw.env, configDir: path.join(pw.dir, 'config/ezq'), dataDir: path.join(pw.dir, 'data/ezq'),
    pluginSource: host.plugin, launcher: new ProcessLauncher(pw),
  });
  let started;
  const ready = () => (started ??= engine.start());
  log = new ActionLog(path.join(pw.dir, 'state/ezq/actions.json'));
  actions = new Actions({ engine, log, ready });
  let isOpen = false;
  view = new View({ engine, log, host: {
    isOpen: () => isOpen,
    show() {
      if (isOpen) return;
      isOpen = true;
      openWindow({ engine, actions, report: (...args) => view.report(...args) }).then((opened) => { win = opened; });
    },
    close() { setImmediate(() => { isOpen = false; win.close(); win = null; view.closed(); }); },
    send: (channel, ...data) => { if (channel === 'ezq:setView') win.setView(...data); },
  } });
  tools = createTools({ engine, actions, view, log, ready });
  const file = path.join(pw.dir, 'ezq/mcp.sock');
  server = new McpServer({ file, tools, version: '1' });
  await server.start();
  await ready();
  await pw.wait(() => engine.graph.defaultSink === 'hw.a' && engine.graph.outputs.length === 4, 'the outputs');
  actions.watch();
  agent = await Client.connect(file);
  await agent.initialize('robot');
});

after(async () => {
  server?.stop();
  await engine?.stop();
  log?.end();
  await pw?.stop();
  host?.remove();
});

const call = (name, args) => { used.add(name); return agent.tool(name, args); };
const newest = () => log.read({ limit: 1 }).actions[0];
/** Calls a tool that acts, and checks that exactly this is in the log. */
async function act(name, args, details) {
  const { last_action: since } = await call('get_state');
  const result = await call(name, args);
  const entries = log.read({ since }).actions;
  assert.deepEqual(entries.map((e) => [e.source, e.action, e.error]), [['agent:robot', name, undefined]]);
  if (details) assert.deepEqual(entries[0].details, details);
  return result;
}
const refused = async (name, args, message) => {
  await assert.rejects(call(name, args), message);
  const { source, action, error } = newest();
  assert.deepEqual([source, action], ['agent:robot', name]);
  assert.match(error, message);
};

test('every tool describes itself, and says whether it reads or destroys', async () => {
  const { tools: list } = (await agent.send('tools/list')).result;
  assert.equal(list.length, 20);
  for (const { name, description, inputSchema, annotations } of list) {
    assert.match(name, /^[a-z_]+$/);
    assert.ok(description.startsWith('Use ') && description.length < 260, `${name}: say in short when to use it`);
    assert.ok(inputSchema.type === 'object' && inputSchema.additionalProperties === false, name);
    assert.equal(annotations.readOnlyHint, name.startsWith('get_'), name);
  }
  assert.deepEqual(list.filter((t) => t.annotations.destructiveHint).map((t) => t.name), ['delete_sink', 'remove_band', 'save_preset', 'delete_preset']);
});

test('sinks: create, change, make default, delete', async () => {
  const { sink } = await act('create_sink', { name: 'Music', output: 'Speakers' }, { name: 'Music', output: 'Speakers', status: 'running' });
  assert.deepEqual([sink.status, sink.output, sink.is_system_output, sink.can_undo], ['running', { name: 'hw.a', label: 'Speakers' }, false, false]);
  await refused('create_sink', { name: 'music', output: 'hw.a' }, /A sink named "music" exists/);
  await refused('create_sink', { name: 'x', output: 'nope' }, /no output "nope"\. Outputs: .*hw\.a \(Speakers\)/);
  await refused('create_sink', { name: 'x', output: 'Twin' }, /Several outputs/);
  await refused('create_sink', { name: 'x' }, /output is required/);

  await act('set_system_output', { sink: 'music' }, { on: true, system_output: { from: 'Speakers', to: 'Music' } });
  assert.equal((await call('get_state')).sinks[0].is_system_output, true);
  await act('set_system_output', { sink: null }, { on: false, system_output: { from: 'Music', to: 'Speakers' } });
  assert.equal((await call('get_state')).system_output, 'hw.a');

  const changed = (await act('update_sink', { sink: sink.id, name: 'Tunes', output: 'Headphones', color: '#ABCDEF' }, { name: 'Tunes', output: 'Headphones', color: '#ABCDEF' })).sink;
  assert.deepEqual([changed.name, changed.output.name, changed.color, changed.status], ['Tunes', 'hw.b', '#abcdef', 'running']);
  assert.equal((await act('update_sink', { sink: 'tunes', on: false }, { on: false, status: { from: 'running', to: 'off' } })).sink.status, 'off');
  await refused('set_system_output', { sink: 'Tunes' }, /Turn the sink on/);
  await assert.rejects(call('get_spectrum', { sink: 'Tunes' }), /not running/);
  assert.equal((await act('update_sink', { sink: 'Tunes', on: true })).sink.status, 'running');
  await refused('update_sink', { sink: 'Tunes' }, /Nothing to change/);
  await refused('update_sink', { sink: 'Music', on: true }, /no sink "Music"\. Sinks: Tunes/);
  await refused('update_sink', { sink: 'Tunes', color: 'red', volume: 3 }, /color must match .* Unknown argument "volume"/);

  assert.deepEqual(await act('delete_sink', { sink: 'Tunes' }), { deleted: { id: sink.id, name: 'Tunes' } });
  assert.deepEqual((await call('get_state')).sinks, []);
});

test('EQ: bands, whole EQ, presets, undo and redo', async () => {
  const { sink: { id } } = await act('create_sink', { name: 'EQ', output: 'hw.a' });
  const { band, sink } = await act('add_band', { sink: 'EQ', freq: 100, gain: 6, type: 'lowshelf' });
  assert.deepEqual([sink.eq.bands[0], Math.round(sink.peak_gain_db), sink.can_undo], [newBand({ id: band, freq: 100, gain: 6, type: 'lowshelf' }), 6, true]);
  const updated = (await act('update_band', { sink: id, band, gain: 3, on: false }, { updated: [{ id: band, from: { gain: 6, on: true }, to: { gain: 3, on: false } }] })).sink;
  assert.deepEqual([updated.eq.bands[0].gain, updated.peak_gain_db], [3, 0]);
  await refused('update_band', { sink: id, band, gain: 25 }, /gain must be at most 24, not 25/);
  await refused('update_band', { sink: id, band: 'zz', gain: 2 }, new RegExp(`no band "zz"\\. Bands: ${band}`));
  await refused('add_band', { sink: id, freq: 5 }, /freq must be at least 20/);
  assert.equal((await act('undo', { sink: id })).sink.eq.bands[0].gain, 6);
  assert.equal((await act('redo', { sink: id })).sink.eq.bands[0].gain, 3);
  await refused('redo', { sink: id }, /nothing to redo/);
  await act('remove_band', { sink: id, band });

  const bands = Array.from({ length: 10 }, (_, i) => ({ freq: 100 * (i + 1) }));
  const whole = (await act('set_eq', { sink: id, preamp: -4, bypass: true, bands })).sink;
  assert.deepEqual([whole.eq.preamp, whole.eq.bypass, whole.eq.bands.length, whole.peak_gain_db], [-4, true, 10, 0]);
  await refused('add_band', { sink: id }, /All 10 bands/);
  await refused('set_eq', { sink: id, bands: [...bands, {}] }, /at most 10 items/);
  await refused('set_eq', { sink: id, bands: [{ id: 'a' }, { id: 'a' }] }, /own id/);
  await refused('set_eq', { sink: id, bands: [{ frequency: 100 }] }, /Unknown argument "bands\[0\]\.frequency"/);
  const partly = (await act('set_eq', { sink: id, bypass: false }, { bypass: false })).sink;
  assert.deepEqual([partly.eq.preamp, partly.eq.bands.length], [-4, 10]);

  const [kept] = partly.eq.bands;
  const replaced = (await act('set_eq', { sink: id, bands: [{ id: kept.id, gain: 2 }, {}] })).sink.eq.bands;
  assert.deepEqual([replaced.length, replaced[0]], [2, { ...kept, gain: 2 }]);
  await refused('set_eq', { sink: id, bands: [{ id: 'zz' }] }, /no band "zz"/);

  const applied = (await act('apply_preset', { sink: id, preset: 'bass boost' })).sink;
  assert.deepEqual([applied.preset, applied.preset_edited, applied.eq.preamp], ['Bass boost', false, -6.5]);
  assert.equal((await act('set_eq', { sink: id, preamp: -9 })).sink.preset_edited, true);
  assert.equal((await act('save_preset', { sink: id, name: 'Mine' }, { preset: 'Mine' })).preset.eq.preamp, -9);
  assert.equal((await call('get_state')).sinks[0].preset, 'Mine');
  await refused('save_preset', { sink: id, name: 'mine' }, /replace: true/);
  await refused('save_preset', { sink: id, name: 'Flat', replace: true }, /built-in/);
  await act('save_preset', { sink: id, name: 'mine', replace: true });
  await refused('apply_preset', { sink: id, preset: 'nope' }, /no preset "nope"\. Presets: Flat,/);
  await refused('delete_preset', { name: 'Flat' }, /cannot be deleted/);
  await act('delete_preset', { name: 'mine' });
  const state = await call('get_state');
  assert.deepEqual([state.sinks[0].preset, state.presets.some((p) => !p.builtin)], [null, false]);
  assert.equal((await act('undo', { sink: id })).sink.preset, 'Bass boost');
  const props = async () => JSON.stringify((await pw.dump()).find((o) => o.info?.props?.['node.name'] === `ezq.${id}`).info.params.Props);
  await pw.wait(async () => /"eq:preamp",\s*-6.5/.test(await props()), 'the EQ to reach the sink');
  await act('delete_sink', { sink: id });
});

test('the spectrum works without a window and does not disturb what a window captures', async () => {
  const rate = 48000;
  const tone = path.join(pw.dir, 'tone.f32');
  fs.writeFileSync(tone, new Uint8Array(stereo(rate * 20, (i) => 0.5 * Math.sin((2 * Math.PI * 1000 * i) / rate)).buffer));
  const { sink: { id } } = await act('create_sink', { name: 'Tone', output: 'hw.a' });
  const { sink: { id: other } } = await act('create_sink', { name: 'Other', output: 'hw.a' });
  const { silent, peak_db } = await call('get_spectrum', { sink: 'Tone', seconds: 0.2 });
  assert.deepEqual([silent, peak_db], [true, null]);
  await act('add_band', { sink: id, freq: 1000, gain: 6 });
  const player = pw.play(tone, `ezq.${id}`);
  await pw.wait(async () => !(await call('get_spectrum', { sink: id, seconds: 0.2 })).silent, 'a signal');
  const frames = [];
  engine.on('spectrum', (frame) => frames.push(frame.id));
  const captures = async () => (await pw.dump()).map((o) => o.info?.props?.['node.name']).filter((name) => name?.endsWith('.spectrum'));
  const loud = await call('get_spectrum', { sink: id, points: 48, seconds: 0.4 });
  const at = loud.peak_db.indexOf(Math.max(...loud.peak_db));
  assert.deepEqual([loud.freqs_hz.length, loud.average_db.length, loud.eq_db.length], [48, 48, 48]);
  assert.ok(Math.abs(loud.freqs_hz[at] - 1000) < 150 && Math.abs(loud.peak_db[at] + 6) < 1.5 && Math.abs(loud.eq_db[at] - 6) < 1, JSON.stringify([loud.freqs_hz[at], loud.peak_db[at], loud.eq_db[at]]));
  assert.ok(loud.average_db[at] < loud.peak_db[at] && loud.average_db[at] > loud.peak_db[at] - 8);
  assert.deepEqual(frames, [], 'no window asked');
  await pw.wait(async () => !(await captures()).length, 'the capture to end');

  engine.setAnalyzer([id]);
  await pw.wait(() => frames.length > 5, 'frames for the window');
  await Promise.all([call('get_spectrum', { sink: other, seconds: 0.2 }), call('get_spectrum', { sink: id, seconds: 0.2 })]);
  assert.ok(!frames.includes(other));
  assert.deepEqual(await captures(), [`ezq.${id}.spectrum`]);
  engine.setAnalyzer([]);
  await assert.rejects(call('get_spectrum', { sink: id, points: 500 }), /at most 192/);
  await end(player);
  await act('delete_sink', { sink: id });
  await act('delete_sink', { sink: other });
});

test('the window: open, show, close', async () => {
  const { sink: { id } } = await act('create_sink', { name: 'One', output: 'hw.a' });
  const { sink: { id: two } } = await act('create_sink', { name: 'Two', output: 'hw.a' });
  const { band } = await act('add_band', { sink: two });
  assert.deepEqual(await call('get_view'), { open: false });
  await refused('set_view', { sink: 'Two' }, /No window is open\. Call show_window/);
  await refused('close_window', {}, /No window is open/);
  const opened = await act('show_window');
  await pw.wait(() => win, 'the stand-in window');
  assert.deepEqual([opened.open, opened.sink.id, opened.band, opened.range_db, opened.analyzer_sinks.length], [true, id, null, 12, 2]);
  const set = await act('set_view', { sink: 'Two', band, range_db: 24, analyzer_sinks: ['One'] });
  const expected = { open: true, sink: { id: two, name: 'Two' }, band, range_db: 24, analyzer_sinks: [{ id, name: 'One' }] };
  assert.deepEqual([set, await call('get_view')], [expected, expected]);
  assert.deepEqual([win.store.ui.sinkId, win.store.ui.bandId, win.store.ui.range, [...win.store.ui.hidden]], [two, band, 24, [two]]);
  await refused('set_view', { sink: 'One', band }, /has no band/);
  await refused('set_view', { range_db: 10 }, /one of: 6, 12, 24/);

  // What the user does shows up in both places. What follows from something else is not the user's action.
  const { last_action: since } = await call('get_state');
  win.store.selectSink(id);
  await sleep(5);
  assert.deepEqual(log.read({ since }).actions.map((e) => [e.source, e.action, e.details]), [['window', 'set_view', { sink: { id, name: 'One' }, band: null }]]);
  await act('delete_sink', { sink: id });
  await sleep(5);
  const now = await call('get_view');
  assert.deepEqual([now.sink.name, newest().action], ['Two', 'delete_sink']);
  await act('set_view', { band });
  await act('remove_band', { sink: 'Two', band });
  await sleep(5);
  assert.deepEqual([(await call('get_view')).band, newest().action], [null, 'remove_band']);
  assert.deepEqual(await act('close_window'), { open: false });
  await act('delete_sink', { sink: 'Two' });
});

test('get_actions follows the user, and the system', async () => {
  const { sink: { id } } = await act('create_sink', { name: 'Live', output: 'hw.b' });
  const { last_action: since } = await call('get_state');
  const following = call('get_actions', { since, wait_seconds: 20 });
  const eq = (preamp) => ({ ...flatEq(), preamp });
  for (let i = 1; i <= 10; i++) { actions.setEq('window', id, eq(-i), 'Flat', { key: 'drag-preamp', seq: i }); await sleep(5); }
  const { actions: seen, next_since } = await following;
  assert.deepEqual(seen.map((e) => [e.source, e.action, e.sink.name, e.details]), [['window', 'set_eq', 'Live', { preamp: { from: 0, to: -10 } }]]);

  const system = call('get_actions', { since: next_since, wait_seconds: 20 });
  await pw.removeOutput('hw.b');
  assert.deepEqual((await system).actions.map((e) => [e.source, e.action, e.details]), [['system', 'sink_status_changed', { from: 'running', to: 'waiting' }]]);
  await pw.addOutput('hw.b', 'Headphones');
  await pw.wait(() => engine.getState().sinks[0].status === 'running', 'the output');
  await pw.run('pw-metadata', '-n', 'default', '0', 'default.configured.audio.sink', '{"name":"hw.b"}', 'Spa:String:JSON');
  await pw.wait(() => newest().action === 'system_output_changed', 'the news');
  assert.deepEqual([newest().source, newest().details], ['system', { from: 'Speakers', to: 'Headphones' }]);
  await assert.rejects(call('get_actions', { wait_seconds: 51 }), /at most 50/);
  await act('delete_sink', { sink: id });
});

test('the log says when an action moves the system output, and keeps what others do meanwhile', async () => {
  const setOutput = (node) => pw.run('pw-metadata', '-n', 'default', '0', 'default.configured.audio.sink', JSON.stringify({ name: node }), 'Spa:String:JSON');
  await setOutput('hw.a');
  await pw.wait(() => engine.graph.defaultSink === 'hw.a', 'the default');
  // On a busy machine a sink can lose its link for a moment after a restart. That is news, but not of this test.
  const news = (since) => log.read({ since }).actions.filter((e) => e.action !== 'sink_status_changed').map((e) => [e.source, e.action, e.details]);
  const { sink: { id } } = await act('create_sink', { name: 'Main', output: 'hw.a' });
  await act('set_system_output', { sink: id });

  // A restart takes the default away for a moment. That is no news.
  let since = log.mark();
  await call('update_sink', { sink: id, name: 'Renamed' });
  await sleep(300);
  assert.deepEqual(news(since), [['agent:robot', 'update_sink', { name: 'Renamed' }]]);
  await act('update_sink', { sink: id, on: false }, { on: false, status: { from: 'running', to: 'off' }, system_output: { from: 'Renamed', to: 'Speakers' } });
  await act('update_sink', { sink: id, on: true }, { on: true, status: { from: 'off', to: 'running' } });

  since = log.mark();
  const renamed = call('update_sink', { sink: id, name: 'Again' });
  await sleep(30);
  await setOutput('hw.b');
  await renamed;
  await pw.wait(() => news(since).length === 2, 'both entries');
  assert.deepEqual(news(since).sort(), [
    ['agent:robot', 'update_sink', { name: 'Again' }], ['system', 'system_output_changed', { from: 'Speakers', to: 'Headphones' }]]);

  await act('set_system_output', { sink: id });
  await act('delete_sink', { sink: id }, { system_output: { from: 'Again', to: 'Headphones' } });
});

test('agents and the window at once: queued changes, and a client that leaves in the middle', async () => {
  const file = path.join(pw.dir, 'ezq/mcp.sock');
  const other = await Client.connect(file);
  await other.initialize('other');
  other.send('tools/call', { name: 'create_sink', arguments: { name: 'Left', output: 'hw.a' } });
  await other.send('ping');
  other.socket.destroy();
  const [a, b, c] = await Promise.allSettled([
    call('create_sink', { name: 'Same', output: 'hw.a' }), call('create_sink', { name: 'same', output: 'hw.a' }), actions.createSink('window', { name: 'Mine', target: 'hw.a' })]);
  assert.deepEqual([a.status, b.status, c.status], ['fulfilled', 'rejected', 'fulfilled']);
  const { sinks } = await call('get_state');
  assert.deepEqual(sinks.map((s) => [s.name, s.status]).sort(), [['Left', 'running'], ['Mine', 'running'], ['Same', 'running']]);
  assert.ok(log.read().actions.some((e) => e.source === 'agent:other' && e.details.name === 'Left' && !e.error));
  await Promise.all(sinks.map(({ id }) => call('delete_sink', { sink: id })));
});

/** The names in window.ezq, from the real preload script. */
function preload() {
  let api;
  const electron = { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../src/main/preload.cjs', import.meta.url), 'utf8'), { require: () => electron });
  return Object.keys(api);
}

test('everything that the window can do has a tool and a log entry', async () => {
  const reads = {
    getState: 'get_state', onState: 'get_state', setAnalyzer: 'get_spectrum', onSpectrum: 'get_spectrum', viewChanged: 'get_view', onSetView: 'set_view',
    onNotice: 'get_actions', // a notice is about an action that the log has
  };
  const { id } = await actions.createSink('window', { name: 'All', target: 'hw.a' });
  const temporary = await actions.createSink('window', { name: 'Temporary', target: 'hw.a' });
  const by = (method, ...args) => () => actions[method]('window', ...args);
  const changes = { // in this order, so that each finds something to do
    createSink: ['create_sink', by('createSink', { name: 'New', target: 'hw.a' })],
    updateSink: ['update_sink', by('updateSink', id, { color: '#000000' })],
    deleteSink: ['delete_sink', by('deleteSink', temporary.id)],
    setDefault: ['set_system_output', by('setDefault', id)],
    setEq: ['set_eq', by('setEq', id, { ...flatEq(), preamp: -1 }, null, { seq: 1 })],
    undo: ['undo', by('undo', id)],
    redo: ['redo', by('redo', id)],
    savePreset: ['save_preset', by('savePreset', 'P', flatEq())],
    deletePreset: ['delete_preset', by('deletePreset', 'P')],
  };
  for (const method of preload()) assert.ok(changes[method] || reads[method], `window.ezq.${method} has no tool`);
  const inside = ['constructor', 'load', 'start', 'stop', 'flush', 'presets'];
  for (const method of Object.getOwnPropertyNames(Engine.prototype)) {
    assert.ok(inside.includes(method) || changes[method] || reads[method], `the engine's ${method} has no tool`);
  }
  for (const [method, [tool, run]] of Object.entries(changes)) {
    assert.ok(preload().includes(method) && tools.has(tool), method);
    const since = log.mark();
    await run();
    assert.deepEqual(log.read({ since }).actions.map((e) => [e.source, e.action]), [['window', tool]], method);
  }
  for (const tool of Object.values(reads)) assert.ok(tools.has(tool), tool);
  assert.deepEqual(tools.list.map((t) => t.name).filter((name) => !used.has(name)), [], 'every tool was driven above');
});
