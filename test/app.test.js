// The real app and the real ezq-mcp, on a private PipeWire, session and X display.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from './support/client.js';
import { PrivatePipewire } from './support/pipewire.js';
import { build } from './support/plugin.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const BRIDGE = path.join(ROOT, 'src/main/bridge.js');
const has = (command) => { try { execFileSync('which', [command], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = ['electron', 'Xvfb'].every(has) ? false : 'needs electron and Xvfb from the dev shell';

let host, pw, display, env, pids;
const clients = new Set();

before(async () => {
  if (skip) return;
  host = build();
  pw = new PrivatePipewire();
  await pw.startServer();
  await pw.addOutput('hw.a', 'Speakers');
  const bin = path.join(pw.dir, 'bin');
  pids = path.join(pw.dir, 'pids');
  fs.mkdirSync(bin);
  const config = path.join(pw.env.XDG_CONFIG_HOME, 'ezq');
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, 'state.json'), JSON.stringify({ presets: [],
    sinks: [['aaaa1111', 'Kept'], ['bbbb2222', 'Gone']].map(([id, name]) => (
      { id, name, color: '#112233', target: 'hw.a', targetLabel: 'Speakers', enabled: false, preset: null, eq: {} })) }));
  // Never the systemctl of the live session. This one runs no sinks, which is enough here.
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\n[ -e ${pw.dir}/slow ] && sleep .4\necho inactive\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ezq'), `#!/bin/sh\necho $$ >> ${pids}\nexec electron ${ROOT} --ozone-platform=x11 --disable-gpu --no-sandbox "$@" 2>>${pw.dir}/log\n`, { mode: 0o755 });
  display = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1200x800x24', '-nolisten', 'tcp'], { env: pw.env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  const number = await new Promise((resolve) => display.stdio[3].once('data', (data) => resolve(String(data).trim())));
  env = { ...pw.env, PATH: `${bin}:${pw.env.PATH}`, DISPLAY: `:${number}`, EZQ_PLUGIN: host.plugin, EZQ_COMMAND: path.join(bin, 'ezq') };
}, { skip });

const running = () => (fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number) : [])
  .filter((pid) => { try { return !/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } });
const ended = () => pw.wait(() => !running().length, 'the app to end');
const bridge = (more) => { const client = Client.spawn(process.execPath, [BRIDGE], { ...env, ...more }); clients.add(client); return client; };
const user = () => spawn(env.EZQ_COMMAND, [], { env, stdio: 'ignore' });

afterEach(async () => {
  if (skip) return;
  for (const client of clients) client.child.kill();
  clients.clear();
  for (const pid of running()) process.kill(pid, 'SIGTERM');
  await ended();
});
after(async () => {
  if (skip) return;
  display?.kill();
  await pw?.stop();
  host?.remove();
});

test('ezq-mcp starts the app without a window, and the last agent ends it', { skip }, async () => {
  const [one, two] = [bridge(), bridge()];
  await Promise.all([one.initialize('one'), two.initialize('two')]);
  await pw.wait(() => running().length === 1, 'the second app to give way');
  assert.deepEqual(await one.tool('get_view'), { open: false });
  const { outputs, problem } = await two.tool('get_state');
  assert.deepEqual([outputs.map((o) => o.label), problem], [['Speakers'], null]);
  one.input.end();
  assert.equal(await one.exited, 0);
  await sleep(300);
  await two.tool('get_state');
  two.child.kill('SIGKILL');
  await ended();
  assert.deepEqual([one.stderr, two.stderr], ['', '']);
  assert.equal(fs.existsSync(path.join(pw.dir, 'ezq/mcp.sock')), false);
});

test('the window comes and goes while an agent works, and the user can open it', { skip }, async () => {
  const agent = bridge();
  await agent.initialize('robot');
  assert.equal((await agent.tool('show_window')).open, true);
  assert.deepEqual(await agent.tool('close_window'), { open: false });
  await sleep(300);
  await agent.tool('get_state');
  const { last_action: since } = await agent.tool('get_state');
  user();
  const { actions } = await agent.tool('get_actions', { since, wait_seconds: 10 });
  assert.deepEqual(actions.map((e) => [e.source, e.action]), [['window', 'show_window']]);
  await pw.wait(async () => (await agent.tool('get_view')).open, 'the window');
  agent.input.end();
  await agent.exited;
  await sleep(500);
  assert.equal(running().length, 1, 'the window keeps the app');
  const next = bridge();
  await next.initialize('next');
  await next.tool('close_window');
  next.input.end();
  await ended();
});

test('SIGTERM ends the app at once with everything saved, and the next agent reads it', { skip }, async () => {
  const agent = bridge();
  await agent.initialize('robot');
  await agent.tool('set_eq', { sink: 'Kept', preamp: -7 });
  const before = (await agent.tool('get_actions', { limit: 1 })).actions[0].n;
  const waiting = agent.send('tools/call', { name: 'get_actions', arguments: { wait_seconds: 50 } });
  await sleep(50);
  const start = Date.now();
  process.kill(running()[0], 'SIGTERM');
  await ended();
  assert.ok(Date.now() - start < 1500);
  assert.ok((await waiting).result);
  assert.equal(await agent.exited, 1);
  assert.match(agent.stderr, /EZQ closed the connection/);
  const next = bridge();
  await next.initialize('next');
  assert.equal((await next.tool('get_state')).sinks[0].eq.preamp, -7);
  const { actions, actions_lost } = await next.tool('get_actions', { since: before - 1, limit: 1 });
  assert.equal(actions_lost, false, 'a normal end loses nothing');
  assert.deepEqual(actions.map((e) => [e.source, e.action, e.details]), [['agent:robot', 'set_eq', { preamp: { from: 0, to: -7 } }]]);
});

test('a change under way is finished and logged when the app ends with an agent connected', { skip }, async () => {
  const slow = path.join(pw.dir, 'slow');
  const agent = bridge();
  await agent.initialize('robot');
  const since = (await agent.tool('get_actions', { limit: 1 })).next_since;
  fs.writeFileSync(slow, '');
  agent.send('tools/call', { name: 'delete_sink', arguments: { sink: 'Gone' } }).catch(() => {});
  await sleep(200);
  const [pid] = running();
  for (const signal of ['SIGTERM', 'SIGTERM', 'SIGINT', 'SIGHUP', 'SIGTERM']) { // impatient, but not SIGKILL
    process.kill(pid, signal);
    await sleep(40);
  }
  await ended();
  fs.rmSync(slow);
  const next = bridge();
  await next.initialize('next');
  assert.deepEqual((await next.tool('get_state')).sinks.map((s) => s.name), ['Kept']);
  const { actions, actions_lost } = await next.tool('get_actions', { since });
  assert.deepEqual([actions.filter((e) => e.source === 'agent:robot').map((e) => [e.action, e.sink.name]), actions_lost], [[['delete_sink', 'Gone']], false]);
});

test('a change that waits for the start is finished and logged when the app ends', { skip }, async () => {
  const slow = path.join(pw.dir, 'slow');
  fs.writeFileSync(slow, '');
  fs.rmSync(path.join(pw.env.XDG_CONFIG_HOME, 'systemd/user/ezq-sink@.service')); // so the start calls systemctl
  const agent = bridge();
  await agent.initialize('early');
  agent.send('tools/call', { name: 'update_sink', arguments: { sink: 'Kept', color: '#abcdef' } }).catch(() => {});
  await sleep(50);
  process.kill(running()[0], 'SIGTERM');
  await ended();
  fs.rmSync(slow);
  const next = bridge();
  await next.initialize('next');
  assert.equal((await next.tool('get_state')).sinks[0].color, '#abcdef');
  assert.ok((await next.tool('get_actions')).actions.some((e) => e.source === 'agent:early' && e.details.color === '#abcdef'));
});

test('an agent that leaves early does not take the app from one that is still connecting', { skip }, async () => {
  for (const pause of [0, 20, 60]) {
    const first = bridge();
    await sleep(pause);
    const second = bridge();
    second.initialize('second').catch(() => {});
    second.input.end();
    await first.initialize('first');
    first.input.end();
    assert.equal(await first.exited, 0, first.stderr);
    await second.exited;
    await ended();
  }
});

test('an agent that comes while the app ends gets a new one', { skip }, async () => {
  for (const pause of [0, 5, 20, 60, 150]) {
    const first = bridge();
    await first.initialize('first');
    first.input.end();
    await sleep(pause);
    const second = bridge();
    assert.equal((await second.initialize('second')).serverInfo.name, 'ezq');
    second.input.end();
    assert.equal(await second.exited, 0, second.stderr);
  }
});

test('a socket that nobody serves is replaced', { skip }, async () => {
  const agent = bridge();
  await agent.initialize('x');
  await agent.tool('set_eq', { sink: 'Kept', preamp: -3 });
  const { last_action: since } = await agent.tool('get_state');
  process.kill(running()[0], 'SIGKILL');
  await agent.exited;
  assert.ok(fs.existsSync(path.join(pw.dir, 'ezq/mcp.sock')));
  const next = bridge();
  assert.ok(await next.initialize('y'));
  await next.tool('set_eq', { sink: 'Kept', preamp: -4 });
  const { actions, actions_lost } = await next.tool('get_actions', { since });
  assert.deepEqual([actions.filter((e) => e.source !== 'system').map((e) => [e.source, e.action, e.details.preamp?.to]), actions_lost], [[['agent:y', 'set_eq', -4]], true], 'numbers go on after a crash');
});

test('ezq-mcp says why it cannot work', { skip }, async () => {
  const why = async (more, message) => {
    const client = bridge(more);
    assert.equal(await client.exited, 1);
    assert.match(client.stderr, message);
    assert.deepEqual(client.messages, []);
  };
  await why({ DISPLAY: '' }, /neither DISPLAY nor WAYLAND_DISPLAY/);
  await why({ EZQ_COMMAND: '/nowhere/ezq' }, /could not start: .*ENOENT/);
  const failing = path.join(pw.dir, 'failing');
  fs.writeFileSync(failing, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  await why({ EZQ_COMMAND: failing }, /could not start \(exit code 3\)/);

  // A checkout has no EZQ_COMMAND and uses the electron of its dev shell.
  fs.mkdirSync(path.join(pw.dir, 'fake'));
  fs.writeFileSync(path.join(pw.dir, 'fake/electron'), `#!/bin/sh\necho "$@" > ${pw.dir}/fake/args\nexit 4\n`, { mode: 0o755 });
  await why({ EZQ_COMMAND: '', PATH: `${pw.dir}/fake:${env.PATH}` }, /exit code 4/);
  assert.equal(fs.readFileSync(path.join(pw.dir, 'fake/args'), 'utf8'), `${ROOT}/ --background\n`);
});
