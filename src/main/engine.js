import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { flatEq, sanitizeEq } from '../shared/eq.js';
import { createHistory } from '../shared/history.js';
import { BUILTIN_PRESETS } from '../shared/presets.js';
import { controls, nodeName, playbackName, sinkVersion } from './conf.js';
import { writeIfChanged } from './files.js';
import { Graph } from './graph.js';
import { merge } from './merge.js';
import { run } from './run.js';
import { Spectrum } from './spectrum.js';
import { Store } from './store.js';
import { Updater } from './updater.js';
import { cleanColor, cleanName, cleanTarget, COLORS, isBuiltin } from './validate.js';

const SAVE_MS = 400;
const START_MS = 5000;
const RETRY_SAVE_MS = 5000;
const KEPT_BASES = 200;

const curve = ({ preamp, bands }) => JSON.stringify([preamp, bands]);
const isOurs = (name) => Boolean(name?.startsWith('ezq.'));

/**
 * Everything behind window.ezq. The store holds what the user wants, PipeWire holds what exists,
 * and the launcher moves the second towards the first.
 * Events: 'state' (full State), 'spectrum' ({ id, db }).
 */
export class Engine extends EventEmitter {
  #queue = Promise.resolve();
  #errors = new Map();
  #serials = new Map(); // id -> object.serial of the sink node that got all controls
  #overdue = new Map(); // id -> timer that asks why an enabled sink has no node
  #histories = new Map(); // id -> undo steps { eq, preset } of every editor together
  #seqs = new Map(); // id -> number of the last edit that came from the window
  #bases = new Map(); // id -> what the window has per `rev`, for edits that it makes before it gets the next one
  #saveTimer = null;
  #unsaved = new Set();
  #announced = false;
  #loaded = false;
  #dirty = false; // state.json is behind
  #startError = null;
  #saveError = null;

  constructor({ env = process.env, configDir, dataDir, pluginSource, launcher }) {
    super();
    this.env = env;
    this.launcher = launcher;
    this.pluginSource = pluginSource;
    this.plugin = path.join(dataDir, 'ezq_eq.so');
    this.store = new Store(configDir);
    this.graph = new Graph(env);
    this.updater = new Updater((id, changed) => this.#sendControls(id, changed));
    this.spectrum = new Spectrum({
      env,
      isPresent: (id) => Boolean(this.graph.node(nodeName(id))),
      onFrame: (frame) => this.emit('spectrum', frame),
    });
  }

  /** Makes getState useful before the sinks run. */
  load() {
    if (this.#loaded) return;
    this.store.load();
    this.#loaded = true;
  }

  /** Changes that are asked for meanwhile wait in the queue. */
  start() {
    return this.#exclusive(() => this.#start()).catch((error) => {
      this.#startError = `The audio engine did not start: ${error.message}`;
      throw error;
    });
  }

  async #start() {
    this.load();
    if (!this.graph.listenerCount('change')) {
      this.graph.on('change', () => this.#onGraph());
      this.graph.start();
    }
    // The sinks load this copy, because a garbage collection can delete the one in the Nix store.
    writeIfChanged(this.plugin, fs.readFileSync(this.pluginSource));
    fs.mkdirSync(this.store.confDir, { recursive: true });
    await this.graph.until(() => this.graph.connected, 3000);
    await this.launcher.prepare(this.store.confDir);
    const { sinks } = this.store;
    const orphans = [...this.graph.nodes.values()]
      .map((node) => /^ezq\.([a-z0-9]{8})$/.exec(node.props['node.name'])?.[1])
      .filter((id) => id && !sinks.some((s) => s.id === id));
    await Promise.all([
      ...orphans.map((id) => this.launcher.stop(id)),
      ...sinks.map(async (sink) => {
        let changed = false;
        try {
          changed = this.store.writeConf(sink, this.plugin);
        } catch {
          this.#unsaved.add(sink.id); // the save below reports it
        }
        const isUp = Boolean(this.graph.node(nodeName(sink.id)));
        // A kill between the write and the restart leaves a new conf with an old process.
        changed ||= this.graph.node(nodeName(sink.id))?.props['ezq.version'] !== sinkVersion(sink);
        if (sink.enabled) await this.#launch(sink, changed && isUp ? 'restart' : 'start');
        else if (isUp) await this.launcher.stop(sink.id);
      }),
    ]);
    this.#dirty = true;
    this.#startError = null;
    this.#trySave();
  }

  /** The sinks keep running. Only the app's own work ends. */
  async stop() {
    this.#trySave();
    clearTimeout(this.#saveTimer);
    await this.#queue;
    let timer;
    await Promise.race([this.updater.idle(), new Promise((resolve) => { timer = setTimeout(resolve, 2000); })]);
    clearTimeout(timer);
    this.spectrum.stop();
    this.graph.removeAllListeners('change'); // or the end of pw-dump looks like lost outputs
    this.graph.stop();
    for (const timer of this.#overdue.values()) clearTimeout(timer);
  }

  getState() {
    const { sinks } = this.store;
    const { outputs, easyEffects, defaultSink } = this.graph;
    const defaultOne = sinks.find((s) => nodeName(s.id) === defaultSink);
    return structuredClone({
      sinks: sinks.map((sink) => this.#view(sink)),
      presets: this.presets,
      outputs,
      defaultSinkId: defaultOne?.id ?? null,
      defaultOutput: [defaultSink, this.store.previousDefault, defaultOne?.target].find((name) => outputs.some((o) => o.name === name)) ?? null,
      easyEffects,
      problem: this.#startError ?? this.#saveError,
    });
  }

  get presets() { return [...BUILTIN_PRESETS, ...this.store.presets]; }

  createSink({ name, target } = {}) {
    return this.#exclusive(async () => {
      const { sinks } = this.store;
      const output = this.#output(target);
      const sink = {
        id: randomBytes(4).toString('hex'),
        name: this.#freeName(name),
        color: COLORS.find((c) => !sinks.some((s) => s.color === c)) ?? COLORS[sinks.length % COLORS.length],
        target: output.name,
        targetLabel: output.label,
        enabled: true,
        preset: 'Flat',
        eq: flatEq(),
      };
      try {
        this.store.writeConf(sink, this.plugin);
        this.store.commit({ sinks: [...sinks, sink] });
      } catch (error) {
        this.store.removeConf(sink.id);
        throw error;
      }
      await this.#launch(sink, 'start');
      return structuredClone(this.#view(sink));
    });
  }

  updateSink(id, changes) {
    return this.#exclusive(async () => {
      const sink = this.#sink(id);
      if (!changes || typeof changes !== 'object') throw new Error('Nothing to change.');
      const { name, target, enabled, color } = changes;
      const next = { ...sink };
      if (name !== undefined) next.name = this.#freeName(name, id);
      if (color !== undefined) next.color = cleanColor(color);
      if (target !== undefined && target !== sink.target) {
        const output = this.#output(target);
        next.target = output.name;
        next.targetLabel = output.label;
      }
      if (enabled !== undefined) next.enabled = enabled === true;

      const wasEnabled = sink.enabled;
      const replaced = next.name !== sink.name || next.target !== sink.target;
      if (wasEnabled && !next.enabled) await this.#releaseDefault(sink);
      // setEq can run during the await above, so its fields are not taken from the copy.
      const { eq, preset, ...rest } = next;
      const old = { ...sink };
      Object.assign(sink, rest);
      try {
        this.store.save();
        this.store.writeConf(sink, this.plugin);
      } catch (error) {
        for (const key of Object.keys(rest)) sink[key] = old[key];
        // One of the two files can hold the new values already.
        this.#unsaved.add(id);
        this.#trySave();
        throw error;
      }
      this.#changed();

      if (!sink.enabled) {
        if (wasEnabled) await this.launcher.stop(id);
        this.#errors.delete(id);
      } else if (!wasEnabled) await this.#launch(sink, 'start', true);
      else if (replaced) await this.#launch(sink, 'restart', true);
    });
  }

  deleteSink(id) {
    return this.#exclusive(async () => {
      const sink = this.#sink(id);
      // The default moves first, so no stream follows the sink into nowhere.
      await this.#releaseDefault(sink);
      await this.launcher.stop(id);
      try {
        this.store.commit({ sinks: this.store.sinks.filter((s) => s !== sink) });
      } catch (error) {
        if (sink.enabled) await this.#launch(sink, 'start');
        throw error;
      }
      this.updater.forget(id);
      this.#unsaved.delete(id);
      this.#errors.delete(id);
      this.#serials.delete(id);
      this.#histories.delete(id);
      this.#seqs.delete(id);
      this.#bases.delete(id);
      this.store.removeConf(id);
    });
  }

  /**
   * Runs outside the queue: a drag must not wait for a service to start.
   * `key` groups a gesture into one undo step. Only the window sends `seq` and `rev`. It has its edit already,
   * and compares `seq` with the one in State to see whether that state is older than its own edits.
   * `rev` is the last change by someone else that it had seen. When there is a newer one, the two are merged.
   */
  setEq(id, eq, preset, { key = null, seq, rev } = {}) {
    const sink = this.#sink(id);
    const before = { eq: sink.eq, preset: sink.preset };
    let next = { eq: sanitizeEq(eq), preset: this.#presetName(preset) };
    const bases = this.#basesOf(id);
    const isOld = seq !== undefined && rev !== bases.rev;
    let dropped = [];
    const base = isOld && bases.kept.get(rev);
    if (base) {
      bases.kept.set(rev, next);
      const { eq, preset, dropped: rest } = merge(base, next, before);
      next = { eq, preset };
      dropped = rest;
    }
    if (seq === undefined) this.#leaveRev(id, before);
    const history = this.#history(id);
    const { canUndo, canRedo } = history;
    // Bypass is a listening control and a preset name is a label, so neither is a step.
    const isStep = curve(next.eq) !== curve(before.eq);
    const merged = isStep && history.record(before, typeof key === 'string' ? key : null);
    this.#apply(sink, next);
    if (seq !== undefined) this.#seqs.set(id, seq);
    if (seq === undefined || isOld || history.canUndo !== canUndo || history.canRedo !== canRedo) this.#changed();
    return { before, after: next, isStep, merged, dropped };
  }

  undo(id) { return this.#travel(id, 'undo'); }

  redo(id) { return this.#travel(id, 'redo'); }

  /** Returns null when there is no step. */
  #travel(id, direction) {
    const sink = this.#sink(id);
    const before = { eq: sink.eq, preset: sink.preset };
    const step = this.#history(id)[direction](before);
    if (!step) return null;
    const after = { eq: { ...step.eq, bypass: sink.eq.bypass }, preset: this.#presetName(step.preset) };
    this.#leaveRev(id, before);
    this.#apply(sink, after);
    this.#changed();
    return { before, after };
  }

  #basesOf(id) {
    if (!this.#bases.has(id)) this.#bases.set(id, { rev: 0, kept: new Map() });
    return this.#bases.get(id);
  }

  /** Someone else than the window changes the EQ. Until the window hears of it, its edits build on `before`. */
  #leaveRev(id, before) {
    const bases = this.#basesOf(id);
    bases.kept.set(bases.rev++, before);
    bases.kept.delete(bases.rev - KEPT_BASES);
  }

  #history(id) {
    if (!this.#histories.has(id)) this.#histories.set(id, createHistory());
    return this.#histories.get(id);
  }

  /** The preset can be renamed or deleted after an edit or an undo step took its name. */
  #presetName(name) {
    if (typeof name !== 'string') return null;
    return this.presets.find((p) => p.name.toLowerCase() === name.toLowerCase())?.name ?? null;
  }

  #apply(sink, { eq, preset }) {
    const { id } = sink;
    Object.assign(sink, { eq, preset });
    this.updater.push(id, controls(sink.eq));
    this.#unsaved.add(id);
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.#trySave(), SAVE_MS);
  }

  /** Writes EQ changes that are waiting for the end of a drag. */
  flush() {
    clearTimeout(this.#saveTimer);
    if (!this.#unsaved.size && !this.#dirty) return;
    for (const sink of this.store.sinks) {
      if (this.#unsaved.has(sink.id)) this.store.writeConf(sink, this.plugin);
    }
    this.store.save();
    this.#unsaved.clear();
    this.#dirty = false;
  }

  #trySave() {
    const old = this.#saveError;
    clearTimeout(this.#saveTimer);
    try {
      this.flush();
      this.#saveError = null;
    } catch (error) {
      this.#saveError = `Your changes are not saved: ${error.message}`;
      this.#saveTimer = setTimeout(() => this.#trySave(), RETRY_SAVE_MS);
    }
    if (this.#saveError !== old) this.#changed();
  }

  setDefault(id) {
    return this.#exclusive(async () => {
      if (id === null) {
        for (const sink of this.store.sinks) await this.#releaseDefault(sink);
        if (isOurs(this.graph.defaultSink)) throw new Error('No other output is connected, so the system plays here until one returns.');
        return;
      }
      const sink = this.#sink(id);
      if (!sink.enabled || !this.graph.node(nodeName(id))) throw new Error('Turn the sink on before you make it the default.');
      const configured = await this.#configuredDefault();
      if (!isOurs(configured)) this.store.commit({ previousDefault: configured }); // null: WirePlumber chose
      await this.#setDefaultNode(nodeName(id));
    });
  }

  savePreset(name, eq) {
    return this.#exclusive(async () => {
      const clean = cleanName(name, 'preset name');
      if (isBuiltin(clean)) throw new Error(`"${clean}" is a built-in preset. Choose another name.`);
      const preset = { name: clean, builtin: false, eq: { ...sanitizeEq(eq), bypass: false } };
      const others = this.store.presets.filter((p) => p.name.toLowerCase() !== clean.toLowerCase());
      this.store.commit({ presets: [...others, preset] });
      for (const sink of this.store.sinks) if (sink.preset?.toLowerCase() === clean.toLowerCase()) sink.preset = clean;
    });
  }

  deletePreset(name) {
    return this.#exclusive(async () => {
      if (typeof name === 'string' && isBuiltin(name)) throw new Error('Built-in presets cannot be deleted.');
      if (!this.store.presets.some((p) => p.name === name)) throw new Error('This preset does not exist.');
      this.store.commit({ presets: this.store.presets.filter((p) => p.name !== name) });
      for (const sink of this.store.sinks) if (sink.preset === name) sink.preset = null;
    });
  }

  setAnalyzer(ids) {
    this.spectrum.setWanted(Array.isArray(ids) ? this.store.sinks.map((s) => s.id).filter((id) => ids.includes(id)) : []);
  }

  /** One change at a time, so a delete cannot overlap a start of the same sink. */
  #exclusive(change) {
    const result = this.#queue.then(change).finally(() => this.#changed());
    this.#queue = result.catch(() => {});
    return result;
  }

  #sink(id) {
    const sink = this.store.sinks.find((s) => s.id === id);
    if (!sink) throw new Error('This sink does not exist.');
    return sink;
  }

  #output(target) {
    const output = this.graph.outputs.find((o) => o.name === cleanTarget(target));
    if (!output) throw new Error('This output is not available.');
    return output;
  }

  #freeName(name, id) {
    const clean = cleanName(name);
    const taken = this.store.sinks.some((s) => s.id !== id && s.name.toLowerCase() === clean.toLowerCase());
    if (taken) throw new Error(`A sink named "${clean}" exists.`);
    return clean;
  }

  #view(sink) {
    const targetLabel = this.graph.outputs.find((o) => o.name === sink.target)?.label ?? sink.targetLabel;
    const { canUndo, canRedo } = this.#history(sink.id);
    return { ...sink, targetLabel, ...this.#status(sink), seq: this.#seqs.get(sink.id) ?? 0, rev: this.#basesOf(sink.id).rev, canUndo, canRedo };
  }

  #status(sink) {
    if (!sink.enabled) return { status: 'off', error: null };
    const error = this.#errors.get(sink.id);
    if (error) return { status: 'error', error };
    const [node, playback, target] = [nodeName(sink.id), playbackName(sink.id), sink.target].map((n) => this.graph.node(n));
    const running = node && playback && target && this.graph.linked(playback, target);
    return { status: running ? 'running' : 'waiting', error: null };
  }

  #changed() {
    if (this.#announced) return;
    this.#announced = true;
    setImmediate(() => {
      this.#announced = false;
      this.emit('state', this.getState());
    });
  }

  #onGraph() {
    for (const sink of this.store.sinks) {
      const { id } = sink;
      const node = this.graph.node(nodeName(id));
      if (node) {
        clearTimeout(this.#overdue.get(id));
        this.#overdue.delete(id);
        this.#errors.delete(id);
        if (this.#serials.get(id) !== node.serial) {
          this.#serials.set(id, node.serial);
          this.updater.reset(id, controls(sink.eq));
        }
      } else {
        this.#serials.delete(id); // serials start again when PipeWire restarts
        this.#expect(sink);
      }
    }
    this.spectrum.sync();
    this.#changed();
  }

  /** An enabled sink without a node is normal during a start. After START_MS it is an error. */
  #expect(sink) {
    const { id } = sink;
    if (!sink.enabled || this.#overdue.has(id)) return;
    this.#overdue.set(id, setTimeout(async () => {
      this.#overdue.delete(id);
      if (!this.graph.connected) return; // the reconnect calls #onGraph again
      const problem = await this.launcher.problem(id).catch((error) => error.message);
      if (!sink.enabled || !this.store.sinks.includes(sink) || this.graph.node(nodeName(id))) return;
      this.#errors.set(id, problem);
      this.#changed();
    }, START_MS));
  }

  /** Starts or restarts a sink and waits for its node. A failure becomes the sink's status. */
  async #launch(sink, action, report = false) {
    const { id } = sink;
    const name = nodeName(id);
    const old = this.graph.node(name);
    const pinned = old && action === 'restart' ? this.graph.pinnedTo(old) : [];
    this.#errors.delete(id);
    try {
      await this.launcher[action](id);
    } catch (error) {
      this.#errors.set(id, error.message);
      if (report) throw error;
      return;
    }
    const isNew = () => {
      const node = this.graph.node(name);
      return node && (action === 'start' || node.serial !== old?.serial);
    };
    if (!this.graph.connected) return;
    if (!await this.graph.until(isNew, START_MS)) {
      this.#expect(sink);
      return;
    }
    const { serial } = this.graph.node(name);
    for (const stream of pinned.filter((s) => this.graph.nodes.has(s))) {
      await this.#metadata(stream, 'target.object', String(serial), 'Spa:Id').catch(() => {});
    }
    await this.graph.until(() => this.#status(sink).status === 'running' || !this.graph.node(sink.target), 2000);
  }

  async #sendControls(id, changed) {
    const name = nodeName(id);
    if (!this.graph.node(name)) return false;
    // By name: an id could belong to another node by the time pw-cli runs.
    await run('pw-cli', ['set-param', name, 'Props', JSON.stringify({ params: Object.entries(changed).flat() })], this.env);
    return true;
  }

  #metadata(subject, key, value, type) {
    return run('pw-metadata', ['-n', 'default', String(subject), key, value, type], this.env);
  }

  /** The user's choice. Read from PipeWire each time, because pw-dump does not report that it was cleared. */
  async #configuredDefault() {
    const key = 'default.configured.audio.sink';
    const text = await run('pw-metadata', ['-n', 'default', '0', key], this.env);
    const value = new RegExp(`key:'${key}' value:'(.*)' type:`).exec(text)?.[1];
    return value ? JSON.parse(value).name ?? null : null;
  }

  /** Only for a sink that was chosen. When WirePlumber merely fell back to it, the user's choice must stay. */
  async #releaseDefault(sink) {
    if (await this.#configuredDefault() !== nodeName(sink.id)) return;
    if (this.store.previousDefault) {
      await this.#setDefaultNode(this.store.previousDefault);
      return;
    }
    await run('pw-metadata', ['-n', 'default', '-d', '0', 'default.configured.audio.sink'], this.env);
    await this.graph.until(() => !isOurs(this.graph.defaultSink) || !this.graph.outputs.length, 2000);
  }

  async #setDefaultNode(name) {
    // The metadata takes a name, so it also works for an output that is not connected right now.
    await this.#metadata(0, 'default.configured.audio.sink', JSON.stringify({ name }), 'Spa:String:JSON');
    if (!await this.graph.until(() => this.graph.configuredSink === name, 2000)) {
      throw new Error('PipeWire did not accept the new default output.');
    }
    const present = Boolean(this.graph.node(name));
    await this.graph.until(() => this.graph.defaultSink === name || !present, 2000);
  }
}
