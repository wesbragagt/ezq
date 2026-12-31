import { h } from './dom.js';
import { RANGE, parseValue, formatValue, round } from './format.js';

// Pointer travel and key steps: octaves for freq and Q, dB for gains.
const DRAG = { freq: 1 / 60, gain: 0.1, preamp: 0.1, q: 1 / 60 };
const STEP = { freq: 1 / 12, gain: 0.5, preamp: 0.5, q: 1 / 6 };
const LOG = { freq: true, q: true };

export const nudge = (kind, value, amount) => round[kind](LOG[kind] ? value * 2 ** amount : value + amount);

/** Numeric control: type a value, drag it vertically, scroll it or use arrow keys. */
export function createField({ kind, label, unit, onChange }) {
  const input = h('input', {
    type: 'text', class: 'value', role: 'spinbutton', 'aria-label': label, autocomplete: 'off', spellcheck: 'false',
    'aria-valuemin': RANGE[kind][0], 'aria-valuemax': RANGE[kind][1],
  });
  const root = h('div', { class: `field field-${kind}` }, input, h('span', { class: 'caption', 'aria-hidden': 'true' }, unit));
  let value = 0;
  let dirty = false;
  let drag = null;
  let gesture = 0;

  const show = () => {
    input.value = formatValue(kind, value);
    input.setAttribute('aria-valuenow', value);
    input.setAttribute('aria-valuetext', `${input.value} ${unit}`);
    dirty = false;
    delete input.dataset.dirty;
    input.removeAttribute('aria-invalid');
  };
  const change = (next, key) => {
    if (next === value) return show();
    value = next;
    show();
    onChange(next, key);
  };
  const commit = () => {
    if (!dirty) return;
    const parsed = parseValue(kind, input.value);
    if (parsed === null) return show();
    change(round[kind](parsed), null);
  };
  const step = (direction, fine) => {
    commit();
    change(nudge(kind, value, direction * STEP[kind] * (fine ? 0.2 : 1)), `field-${kind}-${root.dataset.owner}`);
  };

  input.addEventListener('input', () => {
    dirty = true;
    input.dataset.dirty = 'true';
    input.setAttribute('aria-invalid', String(parseValue(kind, input.value) === null));
  });
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { commit(); input.select(); }
    else if (e.key === 'Escape') { show(); input.blur(); }
    else if (e.key === 'ArrowUp') step(1, e.shiftKey);
    else if (e.key === 'ArrowDown') step(-1, e.shiftKey);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  input.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY || e.deltaX;
    if (delta && !input.disabled) step(delta < 0 ? 1 : -1, e.shiftKey);
  }, { passive: false });
  input.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (document.activeElement === input && dirty)) return;
    e.preventDefault();
    drag = { y: e.clientY, start: e.clientY, moved: false, raw: value, key: `drag-${kind}-${++gesture}-${Date.now()}` };
    input.setPointerCapture(e.pointerId);
  });
  input.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientY - drag.start) < 3) return;
    drag.moved = true;
    root.classList.add('dragging');
    const amount = (drag.y - e.clientY) * DRAG[kind] * (e.shiftKey ? 0.2 : 1);
    drag.y = e.clientY;
    drag.raw = LOG[kind] ? drag.raw * 2 ** amount : drag.raw + amount;
    drag.raw = Math.min(RANGE[kind][1], Math.max(RANGE[kind][0], drag.raw));
    change(round[kind](drag.raw), drag.key);
  });
  const stop = () => {
    drag = null;
    root.classList.remove('dragging');
  };
  const release = () => {
    if (!drag) return;
    if (!drag.moved) { input.focus(); input.select(); }
    stop();
  };
  input.addEventListener('pointerup', release);
  input.addEventListener('pointercancel', release);

  return {
    root,
    set(next, disabled = false, owner = null) {
      // A different band must not inherit half-typed text.
      const moved = owner !== root.dataset.owner;
      root.dataset.owner = owner;
      if (moved) stop(); // the drag belongs to what was shown before
      const switched = disabled !== input.disabled;
      input.disabled = disabled;
      root.classList.toggle('disabled', disabled);
      if (next === value && !moved && !switched) return;
      value = next;
      if (dirty && !moved && !switched) return; // an agent's edit must not wipe what the user types
      show();
      if (disabled) input.value = '\u2013';
    },
  };
}
