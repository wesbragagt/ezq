import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { sinkConf } from '../src/main/conf.js';
import { Engine } from '../src/main/engine.js';
import { Graph } from '../src/main/graph.js';
import { build, stereo } from './support/plugin.js';
import { end, PrivatePipewire, ProcessLauncher } from './support/pipewire.js';

const RATE = 48000;
let host, pw, engine, launcher, tone;

const makeEngine = () => new Engine({
  env: pw.env,
  configDir: path.join(pw.env.XDG_CONFIG_HOME, 'ezq'),
  dataDir: path.join(pw.env.XDG_DATA_HOME, 'ezq'),
  pluginSource: host.plugin,
  launcher,
});

before(async () => {
  host = build();
  pw = new PrivatePipewire();
  await pw.startServer();
  await pw.addOutput('hw.a', 'Speakers');
  await pw.addOutput('hw.b', 'Other speakers', { 'priority.session': 2000 }); // WirePlumber's favourite fallback
  await pw.addOutput('virtual', 'Not hardware', { 'device.api': 'none' });
  tone = path.join(pw.dir, 'tone.f32');
  fs.writeFileSync(tone, new Uint8Array(stereo(RATE * 60, (i) => 0.366 * Math.sin((2 * Math.PI * 100 * i) / RATE)).buffer));
  launcher = new ProcessLauncher(pw);
  engine = makeEngine();
  await engine.start();
});

after(async () => {
  await engine?.stop();
  await pw?.stop();
  host?.remove();
});

const find = (id) => engine.getState().sinks.find((s) => s.id === id);
const hasStatus = (id, status) => pw.wait(() => find(id).status === status, `status ${status}`);

/** Names of the nodes that a node plays to. */
async function targets(name) {
  const objects = await pw.dump();
  const names = new Map(objects.filter((o) => o.type.endsWith('Node')).map((o) => [o.id, o.info.props['node.name']]));
  const links = objects.filter((o) => o.type.endsWith('Link')).map((o) => o.info);
  return [...new Set(links.filter((l) => names.get(l['output-node-id']) === name).map((l) => names.get(l['input-node-id'])))];
}

const samples = (file) => new Float32Array(new Uint8Array(fs.readFileSync(file)).buffer);

/** Largest step that a clean 100 Hz sine cannot make, after the start of the tone. */
function analyse(x) {
  const c = 2 * Math.cos((2 * Math.PI * 100) / RATE);
  const n = x.length / 2;
  let from = 0;
  while (from < n && Math.abs(x[2 * from]) < 0.05) from++;
  from += RATE / 5;
  let residual = 0, clicks = 0;
  for (let i = from; i < n - 1; i++) {
    const r = Math.abs(x[2 * i + 2] + x[2 * i - 2] - c * x[2 * i]);
    residual = Math.max(residual, r);
    if (r > 1e-3) clicks++;
  }
  const peak = (a, b) => { let max = 0; for (let i = a; i < b; i++) max = Math.max(max, Math.abs(x[2 * i])); return max; };
  return { residual, clicks, start: peak(from, from + 4800), end: peak(n - 4800, n) };
}

test('a graph is complete once it has the core', () => {
  const graph = new Graph();
  graph.feed('[\n  { "id": 48, "info": null }\n]\n');
  assert.equal(graph.connected, false);
  graph.feed('[\n  { "id": 0, "type": "PipeWire:Interface:Core", "info": {} }\n]\n');
  assert.equal(graph.connected, true);
});

test('a new app leaves healthy sinks alone, whatever their names look like', async () => {
  const names = ['44.1', '0.0000001', '1e999', '2', '1.50', '007', '-5', '1e3', 'true', 'false', 'null', ' 0x10', 'a "b" \\ %n é'];
  const sinks = [];
  for (const name of names) sinks.push(await engine.createSink({ name, target: 'hw.a' }));
  await engine.stop();
  launcher.calls = [];
  engine = makeEngine();
  await engine.start();
  assert.deepEqual(launcher.calls.filter((call) => !call.startsWith('start ')), []);
  for (const { id } of sinks) await engine.deleteSink(id);
});

test('only hardware is an output', () => {
  assert.deepEqual(engine.getState().outputs, [
    { name: 'hw.b', label: 'Other speakers', kind: 'analog' }, { name: 'hw.a', label: 'Speakers', kind: 'analog' }]);
});

test('names of any kind reach PipeWire unchanged', async () => {
  const name = 'a "b" \\ } ] # ${HOME} $(id) %h Küche 🎧';
  const { id, status } = await engine.createSink({ name, target: 'hw.a' });
  assert.equal(status, 'running');
  assert.equal(engine.graph.node(`ezq.${id}`).props['node.description'], name);
  await engine.deleteSink(id);
  await pw.wait(() => !engine.graph.node(`ezq.${id}`), 'the node to go');
  assert.deepEqual(fs.readdirSync(engine.store.confDir), []);
});

test('live gain changes arrive without a click, and the last value is kept', async () => {
  const { id } = await engine.createSink({ name: 'Ramp', target: 'hw.a' });
  const eq = (gain) => ({ preamp: 0, bypass: false, bands: [{ id: 'x', type: 'lowshelf', freq: 2000, gain, q: 0.707, channel: 'both', on: true }] });
  engine.setEq(id, eq(0), null);
  const player = pw.play(tone, `ezq.${id}`);
  const file = path.join(pw.dir, 'ramp.f32');
  const recorder = pw.record('hw.a', file);
  await pw.wait(async () => (await targets(`ezq.${id}.playback`)).includes('hw.a'), 'the link');
  await sleep(1000);
  for (let i = 1; i <= 120; i++) {
    engine.setEq(id, eq(i / 20), null);
    await sleep(8);
  }
  await sleep(800);
  await end(recorder);
  await end(player);
  const result = analyse(samples(file));
  console.log('# live ramp:', result);
  assert.equal(result.clicks, 0);
  assert.ok(Math.abs(20 * Math.log10(result.end / result.start) - 6) < 0.05);

  engine.flush();
  assert.match(fs.readFileSync(engine.store.confFile(id), 'utf8'), /"gain1": 6,/);
  await engine.deleteSink(id);
});

test('a missing output means waiting, never another output, and it reconnects', async () => {
  const { id } = await engine.createSink({ name: 'Away', target: 'hw.a' });
  const player = pw.play(tone, `ezq.${id}`);
  await pw.removeOutput('hw.a');
  await hasStatus(id, 'waiting');
  for (let i = 0; i < 15; i++) {
    assert.deepEqual(await targets(`ezq.${id}.playback`), []);
    await sleep(100);
  }
  assert.equal(find(id).targetLabel, 'Speakers');
  await engine.updateSink(id, { enabled: false });
  await engine.updateSink(id, { enabled: true });
  await sleep(500);
  assert.equal(find(id).status, 'waiting');
  assert.deepEqual(await targets(`ezq.${id}.playback`), [], 'a sink that starts without its output stays unlinked');
  await pw.addOutput('hw.a', 'Speakers');
  await hasStatus(id, 'running');
  assert.deepEqual(await targets(`ezq.${id}.playback`), ['hw.a']);

  // EasyEffects moves streams with this metadata.
  const playback = engine.graph.node(`ezq.${id}.playback`);
  const other = engine.graph.node('hw.b');
  await pw.run('pw-metadata', '-n', 'default', String(playback.id), 'target.object', String(other.serial), 'Spa:Id');
  await sleep(500);
  assert.deepEqual(await targets(`ezq.${id}.playback`), ['hw.a']);
  await end(player);
  await engine.deleteSink(id);
});

test('a new target keeps the streams that the user moved to the sink', async () => {
  const { id } = await engine.createSink({ name: 'Move', target: 'hw.a' });
  const player = pw.play(tone, null, { 'node.name': 'app' });
  await pw.wait(() => engine.graph.node('app'), 'the player');
  const pin = () => pw.run('pw-metadata', '-n', 'default', String(engine.graph.node('app').id),
    'target.object', String(engine.graph.node(`ezq.${id}`).serial), 'Spa:Id');
  await pin();
  await pw.wait(async () => (await targets('app')).includes(`ezq.${id}`), 'the pin');
  await engine.updateSink(id, { target: 'hw.b' });
  assert.equal(find(id).status, 'running');
  assert.deepEqual(await targets(`ezq.${id}.playback`), ['hw.b']);
  await pw.wait(async () => (await targets('app')).join() === `ezq.${id}`, 'the stream to return');
  await end(player);
  await engine.deleteSink(id);
});

test('the default moves to a sink and back to the hardware', async () => {
  await pw.run('pw-metadata', '-n', 'default', '0', 'default.configured.audio.sink', '{"name":"hw.a"}', 'Spa:String:JSON');
  await pw.wait(() => engine.graph.defaultSink === 'hw.a', 'the first default');
  const one = await engine.createSink({ name: 'One', target: 'hw.a' });
  const two = await engine.createSink({ name: 'Two', target: 'hw.b' });
  assert.equal(engine.getState().defaultSinkId, null, 'a new sink does not take the default');

  await engine.setDefault(one.id);
  await engine.setDefault(two.id);
  assert.equal(engine.getState().defaultSinkId, two.id);
  assert.equal(engine.getState().defaultOutput, 'hw.a', 'the dialog still suggests the hardware');
  await engine.setDefault(null);
  assert.equal(engine.graph.defaultSink, 'hw.a');

  await engine.setDefault(one.id);
  await engine.updateSink(one.id, { enabled: false });
  assert.equal(engine.graph.defaultSink, 'hw.a');
  assert.equal(find(one.id).status, 'off');
  await assert.rejects(engine.setDefault(one.id), /Turn the sink on/);

  await engine.setDefault(two.id);
  await engine.deleteSink(two.id);
  assert.equal(engine.graph.configuredSink, 'hw.a');
  await engine.deleteSink(one.id);
});

test('a default that the user cleared or that WirePlumber fell back from is respected', async () => {
  const configured = async () => /value:'(.*)' type/.exec(await pw.run('pw-metadata', '-n', 'default', '0', 'default.configured.audio.sink'))?.[1];
  const choose = (name) => pw.run('pw-metadata', '-n', 'default', '0', 'default.configured.audio.sink', JSON.stringify({ name }), 'Spa:String:JSON');
  const { id } = await engine.createSink({ name: 'Default', target: 'hw.a' });

  // hw.b has the higher priority, so it is the default when nothing is chosen.
  await choose('hw.a');
  await pw.wait(() => engine.graph.defaultSink === 'hw.a', 'hw.a');
  await pw.run('pw-metadata', '-n', 'default', '-d', '0', 'default.configured.audio.sink');
  await pw.wait(() => engine.graph.defaultSink === 'hw.b', 'the automatic default');
  await engine.setDefault(id);
  await engine.setDefault(null);
  assert.equal(engine.graph.defaultSink, 'hw.b');
  assert.equal(await configured(), undefined, 'nothing was chosen before, so nothing is chosen now');

  await choose('hw.a');
  await pw.wait(() => engine.graph.defaultSink === 'hw.a', 'hw.a again');
  for (const name of ['hw.a', 'hw.b', 'virtual']) await pw.removeOutput(name);
  await pw.wait(() => engine.getState().defaultSinkId === id, 'the fallback to the sink');
  await engine.updateSink(id, { enabled: false });
  assert.equal(await configured(), '{"name":"hw.a"}');
  await pw.addOutput('hw.a', 'Speakers');
  await pw.addOutput('hw.b', 'Other speakers', { 'priority.session': 2000 });
  await pw.wait(() => engine.graph.defaultSink === 'hw.a', 'the choice of the user');
  await engine.deleteSink(id);
});

test('the spectrum reads 0 dBFS for a full-scale sine and does not wake the hardware', async () => {
  const { id } = await engine.createSink({ name: 'Meter', target: 'hw.a' });
  const file = path.join(pw.dir, 'full.f32');
  fs.writeFileSync(file, new Uint8Array(stereo(RATE * 20, (i) => Math.sin((2 * Math.PI * 1000 * i) / RATE)).buffer));
  let frames = [];
  engine.on('spectrum', (frame) => frames.push(frame));
  const state = async (name) => (await pw.dump()).find((o) => o.info?.props?.['node.name'] === name)?.info.state;

  engine.setAnalyzer([id]);
  await pw.wait(async () => (await state(`ezq.${id}.spectrum`)) !== undefined, 'the capture');
  await pw.wait(async () => (await state('hw.a')) === 'suspended', 'the hardware to suspend', 10000);
  assert.notEqual(await state(`ezq.${id}.spectrum`), undefined);

  const player = pw.play(file, `ezq.${id}`);
  await pw.wait(() => frames.at(-1)?.db.some((db) => db > -6), 'a signal');
  frames = [];
  await sleep(1000);
  const { db } = frames.at(-1);
  const peak = Math.max(...db);
  const at = 20 * 1000 ** (db.indexOf(peak) / 191);
  console.log(`# ${frames.length} frames in 1 s, peak ${peak} dBFS at ${at.toFixed(0)} Hz`);
  assert.equal(db.length, 192);
  assert.ok(Math.abs(peak) < 1.5 && Math.abs(at - 1000) < 40);
  assert.ok(frames.length >= 22 && frames.length <= 35);

  await end(player);
  await pw.wait(() => frames.at(-1).db.every((x) => x < -100), 'the curve to fall');
  engine.spectrum.setVisible(false);
  await pw.wait(async () => (await state(`ezq.${id}.spectrum`)) === undefined, 'the capture to end');
  engine.spectrum.setVisible(true);
  await pw.wait(async () => (await state(`ezq.${id}.spectrum`)) !== undefined, 'the capture to return');
  engine.setAnalyzer([]);
  await pw.wait(async () => (await state(`ezq.${id}.spectrum`)) === undefined, 'the capture to end');
  await engine.deleteSink(id);
});

test('everything returns after PipeWire restarts, and a new app takes over running sinks', async () => {
  const { id } = await engine.createSink({ name: 'Survivor', target: 'hw.a' });
  engine.setEq(id, { preamp: -4, bypass: false, bands: [] }, null);
  engine.flush();
  await pw.stopServer();
  await hasStatus(id, 'waiting');
  assert.deepEqual(engine.getState().outputs, []);
  await launcher.stop(id); // BindsTo=pipewire.service in the real unit
  await pw.startServer();
  await pw.addOutput('hw.a', 'Speakers');
  await pw.addOutput('hw.b', 'Other speakers');
  await launcher.start(id); // WantedBy=pipewire.service in the real unit
  await hasStatus(id, 'running');

  await engine.stop();
  assert.equal(launcher.running.get(id).exitCode, null, 'the sink outlives the app');
  const { pid } = launcher.running.get(id);
  engine = makeEngine();
  await engine.start();
  assert.equal(find(id).status, 'running');
  assert.equal(launcher.running.get(id).pid, pid);
  assert.equal(find(id).eq.preamp, -4);

  // A crash can leave a sink that runs with old settings, and one that the state file no longer has.
  const orphan = await engine.createSink({ name: 'Orphan', target: 'hw.a' });
  engine.setEq(id, { preamp: -9 }, null);
  await engine.stop();
  const live = async () => JSON.stringify((await pw.dump()).find((o) => o.info?.props?.['node.name'] === `ezq.${id}`).info.params.Props);
  assert.match(await live(), /"eq:preamp",\s*-9/, 'the last value reaches the sink before the app ends');
  const file = path.join(pw.env.XDG_CONFIG_HOME, 'ezq/state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.sinks = state.sinks.filter((s) => s.id === id);
  state.sinks[0].target = 'hw.b';
  fs.writeFileSync(file, JSON.stringify(state));
  // The conf was written before the crash too, so only the process itself is old.
  const crash = (changes) => {
    Object.assign(state.sinks[0], changes);
    fs.writeFileSync(file, JSON.stringify(state));
    fs.writeFileSync(path.join(pw.env.XDG_CONFIG_HOME, `ezq/sinks/${id}.conf`), sinkConf(state.sinks[0], engine.plugin));
  };
  crash({});
  engine = makeEngine();
  await engine.start();
  await hasStatus(id, 'running');
  assert.deepEqual(await targets(`ezq.${id}.playback`), ['hw.b']);
  assert.equal(launcher.running.has(orphan.id), false);

  await engine.stop();
  for (const name of ['1.5', '1.50', '44.1', 'Renamed']) {
    crash({ name });
    launcher.calls = [];
    engine = makeEngine();
    await engine.start();
    assert.ok(launcher.calls.includes(`restart ${id}`), name);
    await engine.stop();
  }
  engine = makeEngine();
  await engine.start();
  await engine.deleteSink(id);
});
