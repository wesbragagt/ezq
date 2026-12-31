import { peakGain } from '../shared/eq.js';
import { h, setText } from './dom.js';
import { shapeIcon, glyph } from './icons.js';
import { TYPE_NAMES, MAX_BANDS, hasGain } from './format.js';
import { createField } from './field.js';
import { ui, sink, band, edit, editBand, removeBand } from './store.js';

const CHANNELS = { both: 'Stereo', left: 'L', right: 'R' };

/** One tab stop per group; arrows move and select. */
function radioGroup(label, entries, pick) {
  const buttons = entries.map(([value, props, content]) =>
    h('button', { type: 'button', role: 'radio', ...props, onclick: () => pick(value) }, content));
  const root = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': label }, buttons);
  root.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const next = (buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length;
    buttons[next].focus();
    pick(entries[next][0]);
  });
  return {
    root,
    set(current) {
      entries.forEach(([value], i) => {
        const on = value === current;
        buttons[i].setAttribute('aria-checked', String(on));
        buttons[i].tabIndex = on || (current === null && i === 0) ? 0 : -1;
        buttons[i].disabled = current === null;
      });
    },
  };
}

export function createStrip(root) {
  const patch = (key) => (value, gesture) => { const b = band(); if (b) editBand(b.id, { [key]: value }, gesture); };
  const types = radioGroup('Band type',
    Object.entries(TYPE_NAMES).map(([type, name]) => [type, { 'aria-label': name, title: name }, shapeIcon(type)]),
    (type) => patch('type')(type));
  const freq = createField({ kind: 'freq', label: 'Frequency', unit: 'Hz', onChange: patch('freq') });
  const gain = createField({ kind: 'gain', label: 'Gain', unit: 'dB', onChange: patch('gain') });
  const q = createField({ kind: 'q', label: 'Q', unit: 'Q', onChange: patch('q') });
  const channel = radioGroup('Channel',
    Object.entries(CHANNELS).map(([value, text]) => [value, { 'aria-label': value === 'both' ? 'Stereo' : `${value} channel only` }, text]),
    (value) => patch('channel')(value));
  const power = h('button', { type: 'button', class: 'icon-btn power', 'aria-label': 'Band on', title: 'Band on/off (Space)', onclick: () => { const b = band(); if (b) editBand(b.id, { on: !b.on }); } }, glyph('power'));
  const remove = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Delete band', title: 'Delete band (Del)', onclick: () => { removeBand(ui.bandId); document.querySelector('.graph').focus({ focusVisible: false }); } }, glyph('trash'));
  const number = h('strong');
  const count = h('span', { class: 'caption' });
  const hint = h('p', { class: 'hint' });
  const controls = h('div', { class: 'band-controls' },
    h('div', { class: 'band-id' }, number, count),
    types.root,
    h('div', { class: 'fields' }, freq.root, gain.root, q.root),
    channel.root,
    h('div', { class: 'band-buttons' }, power, remove));

  const preamp = createField({ kind: 'preamp', label: 'Preamp', unit: 'Preamp dB', onChange: (value, key) => edit((eq) => { eq.preamp = value; }, key) });
  const headValue = h('output', { class: 'value' });
  const headCaption = h('span', { class: 'caption' });
  const headroom = h('div', { class: 'headroom', role: 'status' }, headValue, headCaption);
  root.append(controls, hint, h('div', { class: 'output-level' }, preamp.root, headroom));

  return {
    update() {
      const x = sink();
      root.classList.toggle('empty', !x);
      if (!x) return;
      const b = band();
      controls.hidden = !b;
      hint.hidden = !!b;
      setText(hint, x.eq.bands.length
        ? 'Select a node to edit it. Double-click the graph to add another.'
        : 'Flat response. Double-click the graph to add a band.');
      if (b) {
        setText(number, String(x.eq.bands.indexOf(b) + 1));
        setText(count, `of ${x.eq.bands.length}/${MAX_BANDS}`.replace(/\/.*/, ''));
        controls.classList.toggle('off', !b.on);
        freq.set(b.freq, false, `${x.id}/${b.id}`);
        gain.set(b.gain, !hasGain(b.type), `${x.id}/${b.id}`);
        q.set(b.q, false, `${x.id}/${b.id}`);
        power.setAttribute('aria-pressed', String(b.on));
      }
      types.set(b?.type ?? null);
      channel.set(b?.channel ?? null);
      preamp.set(x.eq.preamp, false, x.id);

      const peak = peakGain(x.eq);
      const over = peak > 0.05;
      headroom.classList.toggle('over', over);
      const amount = Math.abs(peak) < 0.05 ? '0.0' : Math.abs(peak).toFixed(1);
      setText(headValue, over ? `+${amount}` : amount);
      setText(headCaption, over ? 'dB over, can clip' : 'Headroom dB');
      headroom.title = over
        ? `The EQ can push a full-scale signal ${amount} dB past 0 dBFS. Lower the preamp by that much.`
        : 'Estimated room left below 0 dBFS for a full-scale signal.';
    },
  };
}
