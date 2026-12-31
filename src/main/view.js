import { EventEmitter } from 'node:events';

const OPEN_MS = 10000;
const ANSWER_MS = 3000;

/**
 * What the window shows. The user changes it there, so the window reports it: { sinkId, bandId, range, hidden: ids }.
 * `host` is the real window: { isOpen(), show(), close(), send(channel, ...data) }.
 */
export class View extends EventEmitter {
  #view = null; // null until the page has loaded
  #call = 0;
  #answered = 0;
  #by = null; // the agent that asked for the change under way

  constructor({ host, engine, log }) {
    super();
    this.setMaxListeners(0);
    Object.assign(this, { host, engine, log });
  }

  async show(by) {
    const wasOpen = this.host.isOpen();
    this.host.show();
    if (!wasOpen || by !== 'window') this.log.add({ source: by, action: 'show_window' });
    await this.#until(() => this.#view, OPEN_MS, 'The window did not open in time.');
  }

  async close(by) {
    this.#mustBeOpen();
    this.#by = by;
    this.host.close();
    try {
      await this.#until(() => !this.host.isOpen(), ANSWER_MS, 'The window did not close.', false);
    } finally {
      this.#by = null;
    }
  }

  closed() {
    this.#view = null;
    this.log.add({ source: this.#by ?? 'window', action: 'close_window' });
    this.emit('change');
  }

  /** The page is gone or loads again. */
  reset() { this.#view = null; }

  /** `call` answers a set(); null says that the view followed from something else than the user's hand. */
  report(view, call) {
    const old = this.#view;
    this.#view = view;
    if (call) this.#answered = call;
    if (call === undefined && old) {
      const [was, now] = [this.#describe(old), this.get()];
      const changed = Object.entries(now).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(was[key]));
      if (changed.length) this.log.add({ source: 'window', action: 'set_view', details: Object.fromEntries(changed) });
    }
    this.emit('change');
  }

  get() { return this.host.isOpen() && this.#view ? this.#describe(this.#view) : { open: false }; }

  /** Changes { sinkId, bandId, range, hidden }; what is left out stays. */
  async set(by, patch) {
    this.#mustBeOpen();
    await this.#until(() => this.#view, OPEN_MS, 'The window did not open in time.');
    const call = ++this.#call;
    this.host.send('ezq:state', this.engine.getState()); // the window may not know a new sink or band yet
    this.host.send('ezq:setView', patch, call);
    await this.#until(() => this.#answered >= call, ANSWER_MS, 'The window did not answer.');
    if (patch.bandId && this.#view.bandId !== patch.bandId) throw new Error('The user is changing this sink, so the band was not selected. Try again.');
    this.log.add({ source: by, action: 'set_view', details: this.get() });
  }

  #mustBeOpen() {
    if (!this.host.isOpen()) throw new Error('No window is open. Call show_window first.');
  }

  #describe({ sinkId, bandId, range, hidden }) {
    const { sinks } = this.engine.store;
    const ref = ({ id, name }) => ({ id, name });
    const sink = sinks.find((s) => s.id === sinkId);
    return {
      open: true,
      sink: sink ? ref(sink) : null,
      band: sink?.eq.bands.some((b) => b.id === bandId) ? bandId : null,
      range_db: range,
      analyzer_sinks: sinks.filter((s) => !hidden?.includes(s.id)).map(ref),
    };
  }

  async #until(test, ms, message, needsWindow = true) {
    if (test()) return;
    await new Promise((resolve, reject) => {
      const done = (error) => {
        clearTimeout(timer);
        this.off('change', check);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        if (test()) done();
        else if (needsWindow && !this.host.isOpen()) done(new Error('The window was closed.'));
      };
      const timer = setTimeout(() => done(new Error(message)), ms);
      this.on('change', check);
    });
  }
}
