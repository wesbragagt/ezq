import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { writeAtomic, writeIfChanged } from '../src/main/files.js';
import { Store } from '../src/main/store.js';
import { cleanName, cleanSink } from '../src/main/validate.js';
import { newBand } from '../src/shared/eq.js';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezq-store-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const sink = (id = 'abcd1234') => cleanSink({
  id, name: 'Music', color: '#112233', target: 'alsa_output.x', targetLabel: 'X', enabled: true, preset: null,
  eq: { preamp: -3, bypass: false, bands: [newBand({ id: 'one', gain: 4 })] },
});

const load = () => {
  const store = new Store(dir);
  store.load();
  return store;
};

test('a first start is empty, and saved data comes back', () => {
  const store = load();
  assert.deepEqual([store.sinks, store.presets, store.previousDefault], [[], [], null]);
  store.sinks = [sink()];
  store.presets = [{ name: 'Mine', builtin: false, eq: sink().eq }];
  store.previousDefault = 'alsa_output.x';
  store.save();
  const again = load();
  assert.deepEqual([again.sinks, again.presets, again.previousDefault], [store.sinks, store.presets, store.previousDefault]);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('a corrupt file is kept aside and sinks come back from their confs', () => {
  for (const text of ['{"sinks": [', '[]', 'null', '']) {
    fs.rmSync(dir, { recursive: true, force: true });
    const store = load();
    store.writeConf(sink(), '/p.so');
    fs.writeFileSync(path.join(store.confDir, 'junk.conf'), '# ezq {');
    fs.writeFileSync(store.file, text);
    const again = load();
    assert.deepEqual(again.sinks, [sink()]);
    again.save();
    again.save();
    const kept = fs.readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt-'));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), text);
  }
});

test('bad entries are dropped and bad fields repaired', () => {
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    sinks: [null, 5, { id: '../../etc' }, { ...sink(), name: '' }, { ...sink(), color: 'red', eq: 7, preset: 9 }],
    presets: [null, { name: 'P', builtin: true, eq: null }],
    previousDefault: 3,
  }));
  const store = load();
  assert.equal(store.sinks.length, 1);
  assert.deepEqual(store.sinks[0].eq, { preamp: 0, bypass: false, bands: [] });
  assert.match(store.sinks[0].color, /^#[0-9a-f]{6}$/);
  assert.deepEqual(store.presets, [{ name: 'P', builtin: false, eq: { preamp: 0, bypass: false, bands: [] } }]);
  assert.equal(store.previousDefault, null);
});

test('a damaged sink comes back from its conf, and the damaged file is kept', () => {
  const store = load();
  store.writeConf(sink(), '/p.so');
  fs.writeFileSync(store.file, JSON.stringify({ sinks: [{ ...sink(), name: '' }], presets: [{ name: 'flat', eq: {} }] }));
  const again = load();
  again.save();
  assert.deepEqual(again.sinks, [sink()]);
  assert.deepEqual(again.presets.map((p) => p.name), ['flat (mine)']);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-')).length, 1);
});

test('a sink with a damaged id comes back from its conf', () => {
  const store = load();
  store.writeConf(sink('aaaa1111'), '/p.so');
  store.writeConf(sink('bbbb2222'), '/p.so');
  fs.writeFileSync(store.file, JSON.stringify({ sinks: [{ ...sink('aaaa1111'), name: 'Newer' }, { ...sink(), id: 7 }], presets: [] }));
  assert.deepEqual(load().sinks.map((s) => [s.id, s.name]), [['aaaa1111', 'Newer'], ['bbbb2222', 'Music']]);
});

test('a failed write keeps the old file and leaves no temporary file', () => {
  const file = path.join(dir, 'a');
  writeAtomic(file, 'old');
  assert.throws(() => writeAtomic(file, { not: 'writable' }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['a']);
  assert.equal(writeIfChanged(file, 'old'), false);
  assert.equal(writeIfChanged(file, 'new'), true);
});

test('names are cleaned or refused', () => {
  assert.equal(cleanName('  a\n\tb\u0000 '), 'a b');
  for (const bad of ['', ' \n', null, {}, 'x'.repeat(65)]) assert.throws(() => cleanName(bad), /Enter|at most/);
});
