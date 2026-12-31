import { LIMITS, sameEq } from '../shared/eq.js';

const FULL = `All ${LIMITS.bands} bands were in use when this edit arrived, because an agent added one at the same time. Your band was not added.`;

/** What an edit did, in terms that a reader can act on. */
function eqChange(before, after) {
  const [old, now] = [before.eq, after.eq];
  const details = {};
  if (after.preset !== before.preset) details.preset = after.preset;
  if (now.preamp !== old.preamp) details.preamp = { from: old.preamp, to: now.preamp };
  if (now.bypass !== old.bypass) details.bypass = now.bypass;
  const added = now.bands.filter((b) => !old.bands.some((o) => o.id === b.id));
  const removed = old.bands.filter((b) => !now.bands.some((n) => n.id === b.id));
  const updated = now.bands.flatMap((band) => {
    const was = old.bands.find((o) => o.id === band.id);
    const keys = was ? Object.keys(band).filter((key) => band[key] !== was[key]) : [];
    const pick = (from) => Object.fromEntries(keys.map((key) => [key, from[key]]));
    return keys.length ? [{ id: band.id, from: pick(was), to: pick(band) }] : [];
  });
  for (const [key, bands] of Object.entries({ added, removed, updated })) if (bands.length) details[key] = bands;
  return details;
}

/** The window sends whole EQs, so the name of the action comes from what changed. */
function actionName(details, after, presets) {
  const keys = Object.keys(details);
  const only = (key) => keys.length === 1 && details[key]?.length === 1;
  if (only('added')) return 'add_band';
  if (only('removed')) return 'remove_band';
  if (only('updated')) return 'update_band';
  const preset = presets.find((p) => p.name === after.preset);
  const replaced = details.added || details.removed || details.preamp;
  return replaced && preset && sameEq(preset.eq, after.eq) ? 'apply_preset' : 'set_eq';
}

/** `id` null stands for any sink of EZQ. */
const isNodeOf = (id, node) => (id === null ? Boolean(node?.startsWith('ezq.')) : node === `ezq.${id}`);

/**
 * Every change goes through here, whoever asks for it, so that the log has all of them.
 * `by` is 'window' or 'agent:<name>'. Changes that nobody asked for are logged as 'system'.
 */
export class Actions {
  #gestures = new Map(); // sink id -> { entry, before } of the edit that a drag can continue
  #held = new Set(); // what the actions under way can change: see #run
  #statuses = new Map();
  #output = null;
  #labels = new Map(); // node -> label, also of what is gone by the time the log names it
  #watching = false;
  #pending = new Set();

  /** `ready` resolves when the engine runs, and tries again after a failure. `notify` shows a text in the window. */
  constructor({ engine, log, ready, notify = () => {} }) {
    Object.assign(this, { engine, log, ready, notify });
    engine.on('state', (state) => this.#observe(state));
  }

  /** From now on a change without an action is news. */
  watch() {
    this.#learnLabels();
    for (const { id, status } of this.engine.getState().sinks) this.#statuses.set(id, status);
    this.#output = this.engine.graph.defaultSink;
    this.#watching = true;
  }

  async createSink(by, { name, target } = {}) {
    const details = { name, output: this.#label(target) };
    return this.#run(by, 'create_sink', { details }, { creates: true }, async () => {
      const sink = await this.engine.createSink({ name, target });
      Object.assign(details, { name: sink.name, status: sink.status, ...(sink.error && { reason: sink.error }) });
      this.#statuses.set(sink.id, sink.status);
      return sink;
    });
  }

  updateSink(by, id, changes) {
    const { target, enabled, ...rest } = changes ?? {};
    const details = { ...rest, ...(target !== undefined && { output: this.#label(target) }), ...(enabled !== undefined && { on: enabled }) };
    const effect = {
      id, restarts: [rest.name, target, enabled].some((value) => value !== undefined),
      status: target !== undefined || enabled !== undefined, output: enabled === false,
    };
    return this.#run(by, 'update_sink', { sink: this.ref(id), details }, effect, () => this.engine.updateSink(id, changes));
  }

  async deleteSink(by, id) {
    await this.#run(by, 'delete_sink', { sink: this.ref(id), details: {} }, { id, restarts: true, output: true }, () => this.engine.deleteSink(id));
    this.#gestures.delete(id);
  }

  /** `id` is null to give the system output back to the hardware. */
  setDefault(by, id) {
    const effect = { id, output: true, ...(id !== null && { becomes: `ezq.${id}` }) };
    return this.#run(by, 'set_system_output', { sink: this.ref(id), details: { on: id !== null } }, effect, () => this.engine.setDefault(id));
  }

  savePreset(by, name, eq, id) {
    return this.#run(by, 'save_preset', { sink: this.ref(id), details: { preset: name } }, {}, () => this.engine.savePreset(name, eq));
  }

  deletePreset(by, name) {
    return this.#run(by, 'delete_preset', { details: { preset: name } }, {}, () => this.engine.deletePreset(name));
  }

  setEq(by, id, eq, preset, { key = null, seq, rev, action } = {}) {
    const change = this.engine.setEq(id, eq, preset, { key, seq, rev });
    const gesture = change.merged ? this.#gestures.get(id) : null;
    const before = gesture?.before ?? change.before;
    const details = eqChange(before, change.after);
    const { dropped } = change;
    if (dropped.length) this.notify(FULL);
    if (!action && !gesture && !dropped.length && !Object.keys(details).length) return;
    const entry = this.log.add({
      source: by, action: action ?? (dropped.length && !change.isStep ? 'add_band' : actionName(details, change.after, this.engine.presets)), sink: this.ref(id),
      details: { ...details, ...(dropped.length && { dropped }) }, ...(dropped.length && { error: FULL }),
    }, { replaces: gesture?.entry, moving: key !== null });
    if (change.isStep) this.#gestures.set(id, { entry, before });
    else this.#gestures.delete(id); // or the drag that goes on would claim this change
  }

  undo(by, id) { this.#travel(by, id, 'undo'); }

  redo(by, id) { this.#travel(by, id, 'redo'); }

  #travel(by, id, direction) {
    const change = this.engine[direction](id);
    if (!change) throw new Error(`There is nothing to ${direction} on this sink.`);
    this.log.add({ source: by, action: direction, sink: this.ref(id), details: eqChange(change.before, change.after) });
  }

  /** Returns an error to throw on, marked so that the next layer does not log it again. */
  failed(source, action, { sink, details }, error) {
    if (error.logged) return error;
    this.log.add({ source, action, sink, details, error: error.message });
    return Object.assign(new Error(error.message), { logged: true });
  }

  ref(id) {
    const sink = this.engine.store.sinks.find((s) => s.id === id);
    return sink && { id, name: sink.name };
  }

  /**
   * `effect` says what the action can change on its own: { id, restarts, status, output, becomes, creates }.
   * While it runs, changes of these wait. Afterwards what it caused joins its entry, and the rest is news.
   */
  #run(...args) {
    const running = this.#perform(...args);
    const settled = running.catch(() => {}).finally(() => this.#pending.delete(settled));
    this.#pending.add(settled);
    return running;
  }

  /** Resolves when no action is under way, also none that waits for the engine to start. */
  async idle() { while (this.#pending.size) await Promise.all(this.#pending); }

  async #perform(source, action, entry, effect, change) {
    this.#held.add(effect);
    try {
      await this.ready();
      const result = await change();
      Object.assign(entry.details, this.#caused(effect));
      this.log.add({ source, action, ...entry });
      return result;
    } catch (error) {
      throw this.failed(source, action, entry, error);
    } finally {
      this.#held.delete(effect);
      this.#observe(this.engine.getState());
    }
  }

  #caused({ id, status, output, becomes }) {
    if (!this.#watching) return {};
    const caused = {};
    const now = this.engine.getState().sinks.find((s) => s.id === id)?.status;
    const old = this.#statuses.get(id);
    if (status && now !== old) {
      caused.status = { from: old, to: now };
      this.#statuses.set(id, now);
    }
    const from = this.#output;
    // Something else can have moved it on from `becomes` already. That is a second change.
    const to = becomes ?? this.engine.graph.defaultSink;
    if (output && from !== to && (becomes || isNodeOf(id, from))) {
      this.#output = to;
      caused.system_output = { from: this.#label(from), to: this.#label(to) };
    }
    return caused;
  }

  #observe({ sinks }) {
    if (!this.#watching) return;
    this.#learnLabels();
    const held = [...this.#held];
    for (const { id, name, status, error } of sinks) {
      const from = this.#statuses.get(id);
      if (held.some((h) => (h.restarts && h.id === id) || (h.creates && !from))) continue;
      this.#statuses.set(id, status);
      if (!from || from === status) continue;
      this.log.add({ source: 'system', action: 'sink_status_changed', sink: { id, name }, details: { from, to: status, ...(error && { reason: error }) } });
    }
    for (const id of this.#statuses.keys()) if (!sinks.some((s) => s.id === id)) this.#statuses.delete(id);
    const [from, to] = [this.#output, this.engine.graph.defaultSink];
    for (const h of held) h.reached ||= h.becomes === to; // what follows belongs after the action's entry
    // The default leaves a sink that restarts, and comes back to it.
    if (from === to || held.some((h) => h.reached || ((h.restarts || h.output) && (isNodeOf(h.id, from) || isNodeOf(h.id, to))))) return;
    this.#output = to;
    this.log.add({ source: 'system', action: 'system_output_changed', details: { from: this.#label(from), to: this.#label(to) } });
  }

  #learnLabels() {
    for (const { name, label } of this.engine.graph.outputs) this.#labels.set(name, label);
    for (const { id, name } of this.engine.store.sinks) this.#labels.set(`ezq.${id}`, name);
  }

  /** The name that a person knows an output or a sink by. */
  #label(node) {
    this.#learnLabels();
    return this.#labels.get(node) ?? node ?? null;
  }
}
