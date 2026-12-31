import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { run } from '../../src/main/run.js';

const NO_HARDWARE = ['hardware.audio', 'hardware.bluetooth', 'hardware.video-capture', 'monitor.alsa', 'monitor.bluez',
  'monitor.bluez-midi', 'monitor.alsa-midi', 'monitor.v4l2', 'monitor.libcamera'];

const exited = (child) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode) resolve();
  else child.on('exit', resolve);
});

export function end(child) {
  child.kill('SIGTERM');
  return exited(child);
}

/** PipeWire and WirePlumber in a private runtime directory, without hardware and without the user's session. */
export class PrivatePipewire {
  #children = new Set();

  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezq-pw-'));
    const dir = (name) => { fs.mkdirSync(path.join(this.dir, name), { recursive: true }); return path.join(this.dir, name); };
    const { PATH } = process.env;
    // Built from nothing, so no address of the live session can slip in.
    this.env = {
      PATH, HOME: this.dir, TMPDIR: dir('tmp'),
      XDG_RUNTIME_DIR: this.dir, PIPEWIRE_RUNTIME_DIR: this.dir,
      XDG_CONFIG_HOME: dir('config'), XDG_STATE_HOME: dir('state'), XDG_DATA_HOME: dir('data'), XDG_CACHE_HOME: dir('cache'),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${this.dir}/none`, DBUS_SYSTEM_BUS_ADDRESS: `unix:path=${this.dir}/none`,
    };
    fs.writeFileSync(path.join(dir('config/wireplumber/wireplumber.conf.d'), 'test.conf'),
      `wireplumber.profiles = { main = { ${NO_HARDWARE.map((name) => `${name} = disabled`).join(' ')} } }`);
  }

  spawn(command, args, { input, output } = {}) {
    const log = fs.openSync(path.join(this.dir, 'log'), 'a');
    const stdio = [input ? fs.openSync(input, 'r') : 'ignore', output ? fs.openSync(output, 'w') : log, log];
    const child = spawn(command, args, { env: this.env, stdio });
    for (const fd of new Set(stdio)) if (fd !== 'ignore') fs.closeSync(fd);
    this.#children.add(child);
    child.on('exit', () => this.#children.delete(child));
    return child;
  }

  run(command, ...args) { return run(command, args, this.env); }

  async startServer() {
    this.server = this.spawn('pipewire', []);
    await this.wait(() => fs.existsSync(path.join(this.dir, 'pipewire-0')), 'the PipeWire socket');
    const { DBUS_SESSION_BUS_ADDRESS, ...env } = this.env;
    const log = fs.openSync(path.join(this.dir, 'log'), 'a');
    // A process group of its own, because dbus-run-session does not pass signals on.
    this.session = spawn('dbus-run-session', ['--', 'wireplumber'], { env, stdio: ['ignore', log, log], detached: true });
    fs.closeSync(log);
    await this.wait(async () => (await this.run('wpctl', 'status')).includes('WirePlumber'), 'WirePlumber');
  }

  async stopServer() {
    const session = exited(this.session);
    process.kill(-this.session.pid, 'SIGTERM');
    await Promise.all([session, end(this.server)]);
  }

  /** A null sink that looks like hardware. */
  async addOutput(name, label, props = {}) {
    await this.run('pw-cli', 'create-node', 'adapter', JSON.stringify({
      'factory.name': 'support.null-audio-sink', 'node.name': name, 'node.description': label, 'media.class': 'Audio/Sink',
      'object.linger': true, 'device.api': 'alsa', 'audio.position': ['FL', 'FR'], 'audio.rate': 48000, ...props,
    }));
  }

  removeOutput(name) { return this.run('pw-cli', 'destroy', name); }

  /** Plays stereo f32 samples from a file. */
  play(file, target, props = {}) {
    return this.spawn('pw-cat', ['-p', '--raw', '--format', 'f32', '--rate', '48000', '--channels', '2', '--latency', '1024',
      ...(target ? ['--target', target] : []), '-P', JSON.stringify(props), '-'], { input: file });
  }

  record(target, file) {
    return this.spawn('pw-cat', ['-r', '--raw', '--format', 'f32', '--rate', '48000', '--channels', '2', '--target', target,
      '-P', JSON.stringify({ 'stream.capture.sink': true, 'node.dont-fallback': true, 'node.linger': true }), '-'], { output: file });
  }

  async dump() { return JSON.parse(await this.run('pw-dump')); }

  async wait(test, what, ms = 8000) {
    for (const end = Date.now() + ms; ;) {
      let error = null;
      try {
        if (await test()) return;
      } catch (e) {
        error = e;
      }
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}${error ? `: ${error.message}` : ''}`);
      await sleep(30);
    }
  }

  async stop() {
    if (this.server) await this.stopServer();
    await Promise.all([...this.#children].map(end));
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Stands in for systemd: one `pipewire -c` child per sink that follows the PipeWire server. */
export class ProcessLauncher {
  running = new Map();
  calls = [];

  constructor(pw) { this.pw = pw; }

  async prepare(confDir) { this.confDir = confDir; }

  async start(id) {
    this.calls.push(`start ${id}`);
    if (this.failNext) {
      const message = this.failNext;
      this.failNext = null;
      throw new Error(message);
    }
    if (!this.running.has(id)) this.running.set(id, this.pw.spawn('pipewire', ['-c', path.join(this.confDir, `${id}.conf`)]));
  }

  async stop(id) {
    this.calls.push(`stop ${id}`);
    const child = this.running.get(id);
    this.running.delete(id);
    if (child) await end(child);
  }

  async restart(id) {
    await this.stop(id);
    await this.start(id);
    this.calls.push(`restart ${id}`);
  }

  async problem() { return 'The sink is not running.'; }
}
