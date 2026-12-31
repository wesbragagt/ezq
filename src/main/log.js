import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { COALESCE_MS } from '../shared/history.js';
import { writeAtomic } from './files.js';

const KEEP = 1000;
const SAVE_MS = 250;
const SAVE_MOVING_MS = 2000; // a drag changes its entry many times per second
const RETRY_MS = 5000;
const RESERVE = 1000;
const MAX_ANSWER = 1e6; // characters of JSON

/** The last actions of everyone, oldest first: { n, time, source, action, sink?, details, error? }. */
export class ActionLog extends EventEmitter {
  #entries = [];
  #last = 0;
  #reserved = 0; // the file says that numbers up to here are taken, so a crash cannot make them come twice
  #lost = 0; // entries up to this number can be gone
  #seen = 0; // highest number that a reader knows
  #moving = null; // the newest entry, while a gesture can still change it
  #settling = null;
  #saving = null;
  #saveAt = Infinity;
  #dirty = false;
  #failed = false;

  constructor(file) {
    super();
    this.setMaxListeners(0);
    this.file = file;
    try {
      const { last, lost, ended, entries } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const number = (value) => (Number.isSafeInteger(value) ? value : 0);
      const known = entries.filter((e) => Number.isSafeInteger(e?.n) && typeof e.action === 'string');
      this.#entries = known.slice(-KEEP);
      this.#last = Math.max(number(last), ...known.map((e) => e.n), 0);
      this.#lost = ended ? number(lost) : this.#last; // after a crash nobody knows what was not saved
    } catch { /* missing or damaged: the log starts again */ }
    this.#reserved = this.#last;
  }

  /**
   * `moving` says that a gesture is under way. Its next step passes this entry as `replaces`, so the gesture
   * stays one entry. The step gets a new number when someone could have read the old one, so readers never miss the final value.
   */
  add({ source, action, sink, details = {}, error }, { replaces, moving = false } = {}) {
    const at = replaces ? this.#entries.lastIndexOf(replaces) : -1;
    if (at >= 0) this.#entries.splice(at, 1);
    const keepsNumber = at >= 0 && replaces.n === this.#last && replaces.n > this.#seen;
    if (!keepsNumber && this.#last >= this.#reserved) this.#write(this.#last + RESERVE);
    const entry = {
      n: keepsNumber ? replaces.n : ++this.#last,
      time: new Date().toISOString(), source, action,
      ...(sink && { sink }), details: structuredClone(details), ...(error && { error }),
    };
    this.#entries.push(entry);
    if (this.#entries.length > KEEP) this.#lost = Math.max(this.#lost, this.#entries.shift().n);
    this.#dirty = true;
    clearTimeout(this.#settling);
    this.#moving = moving ? entry : null;
    if (moving) this.#settling = setTimeout(() => this.#settle(), COALESCE_MS);
    else this.emit('settled');
    this.#saveIn(moving ? SAVE_MOVING_MS : SAVE_MS);
    return entry;
  }

  #settle() {
    this.#moving = null;
    this.emit('settled');
    this.#saveIn(SAVE_MS);
  }

  /** The number to follow the log from. */
  mark() {
    this.#seen = this.#last;
    return this.#last;
  }

  /**
   * The oldest entries after `since`, or the newest ones without it. `more`: newer ones follow after next_since.
   * `actions_lost`: entries after `since` can be gone. `truncated`: the answer has fewer entries than asked, because it was too large.
   */
  read({ since, limit = KEEP, settled = false } = {}) {
    // A number from before the file was lost would hide everything.
    const isUnknown = since > this.#last;
    const from = isUnknown ? 0 : since;
    let found = settled && this.#moving ? this.#entries.slice(0, -1) : this.#entries;
    found = from === undefined ? found.slice(-limit) : found.filter((e) => e.n > from);
    const wanted = found.slice(0, limit);
    // Without `since` the newest ones matter most, so the oldest give way.
    const inOrder = from === undefined ? wanted.toReversed() : wanted;
    let size = 0;
    const fits = inOrder.findIndex((e) => (size += JSON.stringify(e).length) > MAX_ANSWER);
    const kept = fits < 0 ? inOrder : inOrder.slice(0, Math.max(fits, 1));
    const actions = from === undefined ? kept.toReversed() : kept;
    const next = actions.at(-1)?.n ?? from ?? this.#last;
    this.#seen = Math.max(this.#seen, next);
    return {
      actions: structuredClone(actions), next_since: next, more: from !== undefined && found.length > actions.length,
      actions_lost: isUnknown || (since !== undefined && since < this.#lost), truncated: kept.length < wanted.length,
    };
  }

  /** Waits for an action after `since`. A drag counts when it rests, so a follower gets its final value. */
  async follow({ since = this.mark(), limit, ms, signal }) {
    const deadline = Date.now() + ms;
    for (;;) {
      const result = this.read({ since, limit, settled: true });
      if (result.actions.length) return result;
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted) return this.read({ since, limit });
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.off('settled', done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.on('settled', done);
        signal?.addEventListener('abort', done);
      });
    }
  }

  #saveIn(ms) {
    const at = Date.now() + ms;
    if (at >= this.#saveAt) return;
    clearTimeout(this.#saving);
    this.#saveAt = at;
    this.#saving = setTimeout(() => this.save(), ms);
  }

  save() { this.#save(Math.max(this.#reserved, this.#last)); }

  /** From here on the file says that a crash can have cost actions, until end() takes that back. */
  begin() { this.#write(this.#last + RESERVE); }

  /** The last save of this process. It gives unused numbers back. */
  end() {
    this.#dirty = true;
    this.#save(this.#last, true);
    clearTimeout(this.#saving);
    clearTimeout(this.#settling);
  }

  #save(reserved, ended) {
    clearTimeout(this.#saving);
    this.#saveAt = Infinity;
    if (this.#dirty && !this.#write(reserved, ended)) {
      this.#saveIn(RETRY_MS);
      this.#saving.unref();
    }
  }

  #write(reserved, ended = false) {
    try {
      writeAtomic(this.file, JSON.stringify({ last: reserved, lost: this.#lost, ended, entries: this.#entries }));
      this.#reserved = reserved;
      this.#dirty = this.#failed = false;
      return true;
    } catch (error) {
      if (!this.#failed) console.error('EZQ could not save its action log:', error.message);
      this.#failed = true;
      return false;
    }
  }
}
