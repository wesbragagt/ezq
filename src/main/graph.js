import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const RESTART_MS = 1000;

function outputKind(props) {
  if (props['device.api'] === 'bluez5') return 'bluetooth';
  if (/hdmi|displayport/i.test(`${props['device.profile.name']} ${props['device.profile.description']} ${props['api.alsa.path']}`)) return 'hdmi';
  return props['device.bus'] === 'usb' ? 'usb' : 'analog';
}

function output(props) {
  const kind = outputKind(props);
  const name = props['node.name'];
  const nick = props['node.nick'];
  // Every HDMI port of a card has the same description. The nick is the monitor name when one is connected.
  const label = kind === 'hdmi' && nick && !/^HDMI/.test(nick) ? nick : props['node.description'] || nick || name;
  return { name, label: String(label), kind };
}

/** The live PipeWire graph, read from one `pw-dump --monitor`. Empty while PipeWire is away. */
export class Graph extends EventEmitter {
  #objects = new Map();
  #metadata = new Map(); // of the "default" metadata object: `subject key` -> entry
  #buffer = '';
  #child = null;
  #timer = null;
  #stopped = false;
  #last = '';

  constructor(env = process.env) {
    super();
    this.setMaxListeners(0);
    this.env = env;
    this.#summarize();
  }

  start() {
    this.#child = spawn('pw-dump', ['--monitor', '--no-colors'], { env: this.env, stdio: ['ignore', 'pipe', 'ignore'] });
    this.#child.stdout.setEncoding('utf8').on('data', (text) => this.feed(text));
    this.#child.on('error', () => {}); // 'close' follows
    this.#child.on('close', () => {
      this.#objects.clear();
      this.#metadata.clear();
      this.#buffer = '';
      this.connected = false;
      this.#update();
      if (!this.#stopped) this.#timer = setTimeout(() => this.start(), RESTART_MS);
    });
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#child?.kill();
  }

  /** Takes a piece of the output: a series of indented JSON arrays that hold the changed objects. */
  feed(text) {
    this.#buffer += text;
    let end;
    let changed = false;
    while ((end = this.#buffer.indexOf('\n]')) >= 0) {
      for (const object of JSON.parse(this.#buffer.slice(0, end + 2))) this.#apply(object);
      this.#buffer = this.#buffer.slice(end + 2);
      changed = true;
    }
    if (!changed) return;
    this.#update();
  }

  #apply(object) {
    const props = object.info?.props ?? {};
    const type = object.type?.split(':').at(-1);
    // The first array can hold only a removal. The one with the core has everything that exists.
    if (type === 'Core') this.connected = true;
    if (type === 'Node') {
      this.#objects.set(object.id, { type, id: object.id, serial: props['object.serial'], props });
    } else if (type === 'Link') {
      this.#objects.set(object.id, { type, from: object.info?.['output-node-id'], to: object.info?.['input-node-id'] });
    } else if (type === 'Metadata' && object.props?.['metadata.name'] === 'default') {
      // pw-dump repeats only entries that changed, and does not report removed ones.
      for (const entry of object.metadata ?? []) this.#metadata.set(`${entry.subject} ${entry.key}`, entry);
    } else {
      this.#objects.delete(object.id);
      // PipeWire drops the entries of a removed node and can give its id to the next one.
      for (const [key, { subject }] of this.#metadata) if (subject !== 0 && subject === object.id) this.#metadata.delete(key);
    }
  }

  #update() {
    this.#summarize();
    const { outputs, easyEffects, defaultSink, configuredSink, connected } = this;
    const nodes = [...this.nodes.values()].map((n) => [n.serial, n.props['node.name']]);
    const links = [...this.#links];
    const now = JSON.stringify([outputs, easyEffects, defaultSink, configuredSink, connected, nodes, links]);
    if (now === this.#last) return;
    this.#last = now;
    this.emit('change');
  }

  #links = new Set();

  #summarize() {
    const all = [...this.#objects.values()];
    const nodes = all.filter((o) => o.type === 'Node');
    this.connected ??= false;
    this.nodes = new Map(nodes.map((n) => [n.id, n]));
    this.#links = new Set(all.filter((o) => o.type === 'Link').map((l) => `${l.from}>${l.to}`));
    this.outputs = nodes
      .map((n) => n.props)
      .filter((p) => p['media.class'] === 'Audio/Sink' && ['alsa', 'bluez5'].includes(p['device.api']))
      .map(output)
      .sort((a, b) => a.label.localeCompare(b.label));
    this.easyEffects = nodes.some((n) => n.props['node.name'] === 'easyeffects_sink');
    this.defaultSink = this.#setting('default.audio.sink');
    this.configuredSink = this.#setting('default.configured.audio.sink');
  }

  #setting(key) {
    return this.#metadata.get(`0 ${key}`)?.value?.name ?? null;
  }

  node(name) {
    return [...this.nodes.values()].find((n) => n.props['node.name'] === name) ?? null;
  }

  linked(from, to) { return this.#links.has(`${from.id}>${to.id}`); }

  /** Ids of streams that the user moved to this node by hand. The pin holds a serial, which a restart changes. */
  pinnedTo(node) {
    return [...this.#metadata.values()]
      .filter((m) => m.key === 'target.object' && String(m.value) === String(node.serial))
      .map((m) => m.subject);
  }

  /** Resolves to true once test() holds, or to false after the time limit. */
  until(test, ms) {
    if (test()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (result) => {
        clearTimeout(timer);
        this.off('change', check);
        resolve(result);
      };
      const check = () => { if (test()) done(true); };
      const timer = setTimeout(done, ms, false);
      this.on('change', check);
    });
  }
}
