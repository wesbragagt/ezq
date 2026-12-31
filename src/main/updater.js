const RETRIES = 3;

/**
 * Sends control values with at most one send in flight per sink. Values that arrive
 * meanwhile are merged, so a drag costs one process at a time and the last value always wins.
 * `send(id, changed)` resolves to false when the sink is gone; reset() resumes then.
 */
export class Updater {
  #sinks = new Map();

  constructor(send, retryDelay = 200) {
    this.send = send;
    this.retryDelay = retryDelay;
  }

  push(id, controls) {
    const sink = this.#sinks.get(id) ?? { sent: {}, busy: false };
    this.#sinks.set(id, sink);
    sink.want = controls;
    if (!sink.busy) sink.work = this.#pump(id, sink);
    return sink.work;
  }

  /** Resolves when nothing is being sent. */
  idle() { return Promise.all([...this.#sinks.values()].map((sink) => sink.work)); }

  /** The sink process is new, so nothing that was sent before counts. */
  reset(id, controls) {
    const sink = this.#sinks.get(id);
    if (sink) sink.sent = {};
    return this.push(id, controls);
  }

  forget(id) { this.#sinks.delete(id); }

  async #pump(id, sink) {
    sink.busy = true;
    for (let failures = 0; failures < RETRIES && this.#sinks.get(id) === sink;) {
      const { sent, want } = sink;
      const changed = Object.fromEntries(Object.entries(want).filter(([key, value]) => sent[key] !== value));
      if (!Object.keys(changed).length) break;
      try {
        const delivered = await this.send(id, changed);
        // After a reset during the send, `sent` is a discarded object and the loop sends everything again.
        if (delivered) Object.assign(sent, changed);
        else if (sink.sent === sent) break;
        failures = 0;
      } catch {
        failures = sink.sent === sent ? failures + 1 : 0;
        await new Promise((resolve) => setTimeout(resolve, this.retryDelay));
      }
    }
    sink.busy = false;
  }
}
