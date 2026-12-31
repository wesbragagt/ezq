import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Updater } from '../src/main/updater.js';

/** A sink that needs 5 ms per send, like pw-cli, and records what arrived. */
function fake({ fail = () => false } = {}) {
  const sink = { calls: [], values: {}, inFlight: 0, most: 0, present: true };
  sink.send = async (id, changed) => {
    if (!sink.present) return false;
    sink.most = Math.max(sink.most, ++sink.inFlight);
    await sleep(5);
    sink.inFlight--;
    sink.calls.push(changed);
    if (fail(sink.calls.length)) throw new Error('failed');
    Object.assign(sink.values, changed);
    return true;
  };
  return sink;
}

test('a drag has one send in flight, few sends, and ends on the last value', async () => {
  const sink = fake();
  const updater = new Updater(sink.send);
  updater.push('a', { gain: 0, freq: 100 });
  for (let i = 1; i <= 200; i++) {
    updater.push('a', { gain: i, freq: 100 });
    if (i % 10 === 0) await sleep(1);
  }
  await sleep(50);
  assert.equal(sink.most, 1);
  assert.ok(sink.calls.length < 30, `${sink.calls.length} sends`);
  assert.deepEqual(sink.values, { gain: 200, freq: 100 });
  assert.deepEqual(sink.calls.at(-1), { gain: 200 }, 'only changed controls are sent');
});

test('nothing is sent when nothing changed', async () => {
  const sink = fake();
  const updater = new Updater(sink.send);
  await updater.push('a', { gain: 1 });
  await updater.push('a', { gain: 1 });
  assert.equal(sink.calls.length, 1);
});

test('a failed send is repeated with the newest value, and gives up after three', async () => {
  const once = fake({ fail: (n) => n === 1 });
  const updater = new Updater(once.send, 1);
  updater.push('a', { gain: 1 });
  updater.push('a', { gain: 2 });
  await sleep(40);
  assert.deepEqual(once.values, { gain: 2 });

  const broken = fake({ fail: () => true });
  await new Updater(broken.send, 1).push('a', { gain: 1 });
  assert.equal(broken.calls.length, 3);
});

test('a new process gets every control, even when it appears during a send', async () => {
  const sink = fake();
  const updater = new Updater(sink.send);
  updater.push('a', { gain: 1, freq: 100 });
  updater.reset('a', { gain: 1, freq: 100 });
  await sleep(30);
  assert.deepEqual(sink.calls, [{ gain: 1, freq: 100 }, { gain: 1, freq: 100 }]);

  sink.present = false;
  await updater.push('a', { gain: 5, freq: 100 });
  sink.present = true;
  await updater.reset('a', { gain: 5, freq: 100 });
  assert.deepEqual(sink.values, { gain: 5, freq: 100 });
});
