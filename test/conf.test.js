import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controls, sinkConf, sinkFromConf, sinkUnit } from '../src/main/conf.js';
import { sanitizeEq } from '../src/shared/eq.js';

const sink = (name) => ({
  id: 'abcd1234', name, color: '#112233', target: 'alsa_output.x', targetLabel: 'X', enabled: true, preset: null,
  eq: sanitizeEq({ preamp: -3, bands: [{ id: 'one', type: 'highshelf', freq: 4000, gain: 2.5, q: 0.7, channel: 'right' }, { id: 'two', on: false }] }),
});

test('any name survives the conf, and cannot add keys', () => {
  for (const name of ['a "b" \\ c', '} ] # x', '${HOME} $(id) %h', 'Küche 🎧', "it's = {", '\u2028']) {
    const text = sinkConf(sink(name), '/data/ezq_eq.so');
    const [comment, ...rest] = text.split('\n');
    const conf = JSON.parse(rest.join('\n'));
    const { args } = conf['context.modules'].at(-1);
    assert.equal(args['node.description'], name);
    assert.equal(args['playback.props']['target.object'], 'alsa_output.x');
    assert.deepEqual(sinkFromConf(text), sink(name));
    assert.ok(comment.startsWith('# ezq {'));
  }
});

test('playback cannot leave its output', () => {
  const conf = JSON.parse(sinkConf(sink('x'), '/p.so').split('\n').slice(1).join('\n'));
  const { 'playback.props': playback } = conf['context.modules'].at(-1).args;
  for (const key of ['node.dont-fallback', 'node.linger', 'node.dont-move']) assert.equal(playback[key], true);
  assert.notEqual(playback['media.class'], 'Stream/Output/Audio');
});

test('controls carry the EQ, and off slots only their switch', () => {
  const values = controls(sink('x').eq);
  assert.deepEqual(
    ['on', 'type', 'freq', 'gain', 'q', 'channel'].map((k) => values[`eq:${k}1`]), [1, 2, 4000, 2.5, 0.7, 2]);
  assert.equal(values['eq:on2'], 0);
  assert.equal('eq:freq2' in values, false);
  assert.equal(values['eq:on10'], 0);
});

test('the unit escapes its paths and follows PipeWire', () => {
  const unit = sinkUnit('/run/pw', '/home/a b/50%/$x"');
  assert.match(unit, /^ExecStart="\/run\/pw" -c "\/home\/a b\/50%%\/\$\$x\\"\/%i\.conf"$/m);
  assert.match(unit, /^WantedBy=default\.target pipewire\.service$/m);
  assert.match(unit, /^StartLimitBurst=5$/m);
});
