import fs from 'node:fs';
import path from 'node:path';
import { sinkConf, sinkFromConf } from './conf.js';
import { writeAtomic, writeIfChanged } from './files.js';
import { cleanPreset, cleanSink, cleanTarget, isBuiltin, isId } from './validate.js';

const uniqueBy = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];

/** state.json plus one PipeWire conf per sink. The conf carries the EQ, so the sink works without the app. */
export class Store {
  #damaged = false; // the file on disk holds something that load() could not use

  constructor(dir) {
    this.file = path.join(dir, 'state.json');
    this.confDir = path.join(dir, 'sinks');
    this.sinks = [];
    this.presets = [];
    this.previousDefault = null;
  }

  load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || !Array.isArray(raw.sinks) || !Array.isArray(raw.presets)) throw new Error('wrong shape');
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error;
      this.#damaged = !error.code;
      raw = { sinks: [], presets: [], previousDefault: raw?.previousDefault };
    }
    const sinks = raw.sinks.map((sink) => cleanSink(sink) ?? (isId(sink?.id) ? cleanSink(this.#sinkFromConf(`${sink.id}.conf`)) : null));
    const presets = raw.presets.map(cleanPreset);
    this.#damaged ||= raw.sinks.some((sink) => !cleanSink(sink)) || presets.includes(null);
    // The first one wins, and a conf can be older than the state.
    const known = [...sinks, ...(this.#damaged ? this.#sinksFromConfs().map(cleanSink) : [])].filter(Boolean);
    this.sinks = known.filter((sink, i) => known.findIndex((other) => other.id === sink.id) === i);
    // A later version can add a built-in preset with a name that the user already took.
    this.presets = uniqueBy(presets.filter(Boolean).map((p) => (isBuiltin(p.name) ? { ...p, name: `${p.name.slice(0, 57)} (mine)` } : p)),
      (p) => p.name.toLowerCase());
    try {
      this.previousDefault = cleanTarget(raw.previousDefault);
    } catch {
      this.previousDefault = null;
    }
  }

  save() {
    const { sinks, presets, previousDefault } = this;
    if (this.#damaged) fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`);
    this.#damaged = false;
    writeAtomic(this.file, `${JSON.stringify({ version: 1, sinks, presets, previousDefault }, null, 2)}\n`);
  }

  /** Changes fields and saves them. When the write fails, the old values stay. */
  commit(next) {
    const old = Object.fromEntries(Object.keys(next).map((key) => [key, this[key]]));
    Object.assign(this, next);
    try {
      this.save();
    } catch (error) {
      Object.assign(this, old);
      throw error;
    }
  }

  confFile(id) { return path.join(this.confDir, `${id}.conf`); }

  writeConf(sink, plugin) { return writeIfChanged(this.confFile(sink.id), sinkConf(sink, plugin)); }

  removeConf(id) { fs.rmSync(this.confFile(id), { force: true }); }

  #sinksFromConfs() {
    let names = [];
    try {
      names = fs.readdirSync(this.confDir).filter((name) => name.endsWith('.conf'));
    } catch { /* no sinks yet */ }
    return names.map((name) => this.#sinkFromConf(name));
  }

  #sinkFromConf(name) {
    try {
      return sinkFromConf(fs.readFileSync(path.join(this.confDir, name), 'utf8'));
    } catch {
      return null;
    }
  }
}
