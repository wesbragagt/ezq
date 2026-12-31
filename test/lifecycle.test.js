import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Engine } from '../src/main/engine.js';
import { SystemdLauncher } from '../src/main/launcher.js';
import { flatEq } from '../src/shared/eq.js';
import { build } from './support/plugin.js';
import { PrivatePipewire, ProcessLauncher } from './support/pipewire.js';

let host, pw, engine, launcher;

before(async () => {
  host = build();
  pw = new PrivatePipewire();
  await pw.startServer();
  await pw.addOutput('hw.a', 'Speakers');
  launcher = new ProcessLauncher(pw);
  engine = new Engine({
    env: pw.env, configDir: path.join(pw.dir, 'config/ezq'), dataDir: path.join(pw.dir, 'data/ezq'),
    pluginSource: host.plugin, launcher,
  });
  await engine.start();
});

after(async () => {
  await engine?.stop();
  await pw?.stop();
  host?.remove();
});

const find = (id) => engine.getState().sinks.find((s) => s.id === id);

test('input from the window is checked', async () => {
  const bad = [undefined, {}, { name: '', target: 'hw.a' }, { name: 'x' }, { name: 'x', target: 'nowhere' }, { name: 5, target: 'hw.a' }];
  for (const input of bad) await assert.rejects(engine.createSink(input));
  await assert.rejects(engine.updateSink('../x', { name: 'x' }), /does not exist/);
  await assert.rejects(engine.setDefault('ffffffff'), /does not exist/);
  await assert.rejects(engine.setDefault(undefined), /does not exist/);
  assert.throws(() => engine.setEq('ffffffff', flatEq(), null), /does not exist/);
  engine.setAnalyzer('x');
  engine.setAnalyzer([null, '../x']);
  assert.deepEqual(engine.getState().sinks, []);
});

test('a failed start is an error state that a retry clears', async () => {
  launcher.failNext = 'No such unit';
  const { id, status, error } = await engine.createSink({ name: 'Broken', target: 'hw.a' });
  assert.deepEqual([status, error], ['error', 'No such unit']);
  await engine.updateSink(id, { enabled: false });
  assert.equal(find(id).status, 'off');
  launcher.failNext = 'Again';
  await assert.rejects(engine.updateSink(id, { enabled: true }), /Again/);
  assert.equal(find(id).status, 'error');
  await engine.updateSink(id, { enabled: false });
  await engine.updateSink(id, { enabled: true });
  assert.deepEqual([find(id).status, find(id).error], ['running', null]);
  await engine.deleteSink(id);
});

test('a sink that stays down becomes an error, and returns when its process does', async () => {
  const { id } = await engine.createSink({ name: 'Crash', target: 'hw.a' });
  await launcher.stop(id);
  await pw.wait(() => find(id).status === 'waiting', 'the first seconds');
  await pw.wait(() => find(id).status === 'error', 'the error');
  await launcher.start(id);
  await pw.wait(() => find(id).status === 'running', 'the return');
  await engine.deleteSink(id);
});

test('overlapping changes run in order, and a delete wins', async () => {
  const { id } = await engine.createSink({ name: 'Busy', target: 'hw.a' });
  launcher.calls = [];
  const results = await Promise.allSettled([
    engine.updateSink(id, { enabled: false }),
    engine.updateSink(id, { enabled: true, name: 'Busier' }),
    engine.updateSink(id, { color: '#ABCDEF' }),
    engine.deleteSink(id),
    engine.updateSink(id, { enabled: true }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
  assert.deepEqual(launcher.calls, [`stop ${id}`, `start ${id}`, `stop ${id}`]);
  assert.deepEqual([engine.getState().sinks, launcher.running.size], [[], 0]);
});

test('sink names are unique and colors differ', async () => {
  const one = await engine.createSink({ name: 'Music', target: 'hw.a' });
  const two = await engine.createSink({ name: 'Calls', target: 'hw.a' });
  assert.notEqual(one.color, two.color);
  await assert.rejects(engine.createSink({ name: 'music', target: 'hw.a' }), /exists/);
  await assert.rejects(engine.updateSink(two.id, { name: 'Music' }), /exists/);
  await engine.deleteSink(one.id);
  await engine.deleteSink(two.id);
});

test('user presets can be saved, replaced and deleted, built-in ones cannot', async () => {
  const mine = () => engine.getState().presets.filter((p) => !p.builtin);
  await engine.savePreset('Mine', { preamp: -1 });
  await engine.savePreset('mine', { preamp: -2, bypass: true });
  assert.deepEqual(mine(), [{ name: 'mine', builtin: false, eq: { preamp: -2, bypass: false, bands: [] } }]);
  await assert.rejects(engine.savePreset('flat', {}), /built-in/);
  await assert.rejects(engine.deletePreset('Flat'), /cannot be deleted/);
  await engine.deletePreset('mine');
  assert.deepEqual(mine(), []);
});

test('a write that fails changes nothing, is reported, and is repeated', async () => {
  const dir = path.join(pw.dir, 'config/ezq');
  const lock = (mode) => [dir, path.join(dir, 'sinks')].forEach((d) => fs.chmodSync(d, mode));
  const { id } = await engine.createSink({ name: 'Kept', target: 'hw.a' });
  lock(0o500);
  try {
    await assert.rejects(engine.createSink({ name: 'Ghost', target: 'hw.a' }), /EACCES/);
    await assert.rejects(engine.updateSink(id, { name: 'Other' }), /EACCES/);
    await assert.rejects(engine.savePreset('Lost', flatEq()), /EACCES/);
    await assert.rejects(engine.deleteSink(id), /EACCES/);
    assert.deepEqual(engine.getState().sinks.map((s) => [s.name, s.status]), [['Kept', 'running']]);
    assert.ok(!engine.getState().presets.some((p) => p.name === 'Lost'));
    engine.setEq(id, { preamp: -7 }, null);
    await pw.wait(() => /not saved.*EACCES/.test(engine.getState().problem), 'the message');
  } finally {
    lock(0o700);
  }
  const saved = (preamp) => fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(`"preamp": ${preamp}`);
  await pw.wait(() => engine.getState().problem === null, 'the repeated write');
  assert.ok(saved(-7));

  // The conf can be written while state.json cannot.
  fs.chmodSync(dir, 0o500);
  try {
    await assert.rejects(engine.createSink({ name: 'Ghost', target: 'hw.a' }), /EACCES/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'sinks')), [`${id}.conf`]);
    engine.setEq(id, { preamp: -8 }, null);
    await pw.wait(() => engine.getState().problem, 'the second message');
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  await pw.wait(() => engine.getState().problem === null, 'the second repeat');

  fs.chmodSync(path.join(dir, 'sinks'), 0o500);
  try {
    await assert.rejects(engine.updateSink(id, { name: 'Other' }), /EACCES/);
  } finally {
    fs.chmodSync(path.join(dir, 'sinks'), 0o700);
  }
  await pw.wait(() => engine.getState().problem === null, 'the third repeat');
  assert.match(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), /"name": "Kept"/);
  assert.ok(saved(-8));
  await engine.deleteSink(id);
});

test('the systemd launcher writes the unit once and passes plain arguments', async () => {
  const bin = path.join(pw.dir, 'bin');
  const log = path.join(pw.dir, 'systemctl.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('show')) console.log('failed');
if (process.argv.includes('reset-failed')) process.exit(1);
`, { mode: 0o755 });
  const configHome = path.join(pw.dir, 'units');
  const broken = new SystemdLauncher({ env: { ...pw.env, PATH: '/nowhere' }, configHome, pipewire: '/usr/bin/pipewire' });
  await assert.rejects(broken.prepare('/conf')); // must not leave a unit that systemd never loaded
  const systemd = new SystemdLauncher({ env: { ...pw.env, PATH: bin }, configHome, pipewire: '/usr/bin/pipewire' });
  await systemd.prepare('/conf');
  await systemd.prepare('/conf');
  assert.match(fs.readFileSync(path.join(configHome, 'systemd/user/ezq-sink@.service'), 'utf8'), /ExecStart="\/usr\/bin\/pipewire"/);
  await systemd.start('abcd1234');
  await systemd.stop('abcd1234');
  assert.match(await systemd.problem('abcd1234'), /failed to start.*journalctl/);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => line.replace('--user ', '')), [
    'daemon-reload',
    'reset-failed ezq-sink@abcd1234.service', 'enable --now ezq-sink@abcd1234.service',
    'disable --now ezq-sink@abcd1234.service', 'reset-failed ezq-sink@abcd1234.service',
    'show --property=ActiveState --value ezq-sink@abcd1234.service',
  ]);
});
