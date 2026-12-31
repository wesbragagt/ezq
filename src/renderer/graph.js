import { eqResponse, bandResponse } from '../shared/eq.js';
import { F_MIN, F_MAX, clamp, freqToX, xToFreq, dbToY, yToDb, logFreqs } from './axis.js';
import { RANGE, TYPE_NAMES, hasGain, formatFreq, formatDb, formatQ, round } from './format.js';
import { differs } from './model.js';
import { nudge } from './field.js';
import { h, s, setText, announce, attempt } from './dom.js';
import { shapeIcon } from './icons.js';
import { openMenu } from './menu.js';
import { ui, sink, emit, selectBand, addBand, editBand, removeBand, setBandType } from './store.js';

export const PAD_TOP = 46;
export const PAD_BOTTOM = 30;

const LABELLED = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const MINOR = [30, 40, 60, 70, 80, 90, 300, 400, 600, 700, 800, 900, 3000, 4000, 6000, 7000, 8000, 9000];

export function createGraph(container) {
  const grid = s('g', { class: 'grid', 'aria-hidden': 'true' });
  const bandLayer = s('g', { class: 'bands', 'aria-hidden': 'true' });
  const fill = s('path', { class: 'total-fill' });
  const ghost = s('path', { class: 'total ghost' });
  const totalL = s('path', { class: 'total' });
  const totalR = s('path', { class: 'total right' });
  const preview = s('path', { class: 'total preview' });
  const tagL = s('text', { class: 'channel-tag' }, 'L');
  const tagR = s('text', { class: 'channel-tag' }, 'R');
  const nodeLayer = s('g', { class: 'nodes' });
  const curves = s('g', { 'aria-hidden': 'true' }, fill, ghost, totalL, totalR, preview, tagL, tagR);
  const svg = s('svg', {
    class: 'graph', tabindex: '0', role: 'group',
    'aria-label': 'EQ graph. Press Enter to add a band, Tab to move between bands.',
  }, grid, bandLayer, curves, nodeLayer);
  const readout = h('div', { class: 'readout', hidden: true, 'aria-hidden': 'true' });
  container.append(svg, readout);

  const nodes = new Map();
  let width = 0;
  let height = 0;
  let gridKey = '';
  let hover = null;
  let drag = null;

  const X = (f) => freqToX(f, width);
  const Y = (db) => dbToY(db, ui.range, PAD_TOP, height - PAD_BOTTOM);
  const nodeX = (b) => clamp(X(b.freq), 11, width - 11);
  const nodeY = (b) => clamp(Y(hasGain(b.type) ? b.gain : 0), PAD_TOP, height - PAD_BOTTOM);

  const path = (freqs, dbs) => freqs.map((f, i) =>
    `${i ? 'L' : 'M'}${X(f).toFixed(1)} ${clamp(Y(dbs[i]), -20, height + 20).toFixed(1)}`).join('');

  function drawGrid() {
    const key = `${width}x${height}@${ui.range}`;
    if (key === gridKey) return;
    gridKey = key;
    grid.replaceChildren();
    const vline = (f, cls) => grid.append(s('line', { class: cls, x1: Math.round(X(f)) + 0.5, x2: Math.round(X(f)) + 0.5, y1: 0, y2: height }));
    MINOR.forEach((f) => vline(f, 'minor'));
    LABELLED.slice(1, -1).forEach((f) => vline(f, 'major'));
    for (const f of LABELLED) {
      const anchor = f === F_MIN ? 'start' : f === F_MAX ? 'end' : 'middle';
      const x = f === F_MIN ? 8 : f === F_MAX ? width - 8 : X(f);
      grid.append(s('text', { x, y: height - 7, 'text-anchor': anchor }, f >= 1000 ? `${f / 1000}k` : String(f)));
    }
    const stepDb = ui.range / 4;
    for (let i = -4; i <= 4; i++) {
      const db = i * stepDb;
      const y = Math.round(Y(db)) + 0.5;
      grid.append(s('line', { class: db === 0 ? 'zero' : i % 2 ? 'minor' : 'major', x1: 0, x2: width, y1: y, y2: y }));
      if (i % 2 === 0) grid.append(s('text', { x: 8, y: y - 4 }, db > 0 ? `+${db}` : db < 0 ? `\u2212${-db}` : '0 dB'));
    }
  }

  function describe(b, i) {
    return `Band ${i + 1}, ${TYPE_NAMES[b.type]}, ${formatFreq(b.freq)} hertz`
      + `${hasGain(b.type) ? `, ${formatDb(b.gain)} dB` : ''}, Q ${formatQ(b.q)}, `
      + `${b.channel === 'both' ? 'stereo' : `${b.channel} only`}, ${b.on ? 'on' : 'off'}`;
  }

  function showReadout() {
    const b = sink()?.eq.bands.find((x) => x.id === (drag?.id ?? hover));
    readout.hidden = !b;
    if (!b) return;
    setText(readout, [`${formatFreq(b.freq)} Hz`, hasGain(b.type) ? `${formatDb(b.gain)} dB` : null, `Q ${formatQ(b.q)}`].filter(Boolean).join('   '));
    const x = clamp(nodeX(b) - readout.offsetWidth / 2, 6, width - readout.offsetWidth - 6);
    const y = nodeY(b) - 42;
    readout.style.left = `${x}px`;
    readout.style.top = `${y < 6 ? nodeY(b) + 18 : y}px`;
  }

  function createNode(id) {
    const label = s('text', { 'text-anchor': 'middle', dy: '0.34em' });
    const node = s('g', { class: 'node', tabindex: '0', role: 'button' },
      s('circle', { class: 'hit', r: 16 }), s('circle', { class: 'ring', r: 13 }), s('circle', { class: 'dot', r: 8.5 }), label);
    const current = () => sink()?.eq.bands.find((b) => b.id === id);

    node.addEventListener('focus', () => { selectBand(id); hover = id; showReadout(); });
    node.addEventListener('blur', () => { if (hover === id) hover = null; showReadout(); });
    node.addEventListener('pointerenter', () => { hover = id; showReadout(); });
    node.addEventListener('pointerleave', () => { if (hover === id) hover = null; showReadout(); });
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      node.focus();
      selectBand(id);
      const b = current();
      node.setPointerCapture(e.pointerId);
      drag = { id, sinkId: ui.sinkId, x: e.clientX, y: e.clientY, freqX: X(b.freq), gain: b.gain, moved: false, key: `drag-node-${id}-${Date.now()}` };
    });
    node.addEventListener('pointermove', (e) => {
      if (drag?.id !== id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      const scale = e.shiftKey ? 0.2 : 1;
      drag.x = e.clientX;
      drag.y = e.clientY;
      drag.freqX = clamp(drag.freqX + dx * scale, 0, width);
      const perPx = (2 * ui.range) / (height - PAD_TOP - PAD_BOTTOM);
      const b = current();
      if (!b) return; // an agent removed it
      const patch = { freq: round.freq(xToFreq(drag.freqX, width)) };
      if (hasGain(b.type)) {
        drag.gain = clamp(drag.gain - dy * perPx * scale, ...RANGE.gain);
        patch.gain = round.gain(drag.gain);
      }
      editBand(id, patch, drag.key);
    });
    const release = () => { drag = null; emit(); };
    node.addEventListener('pointerup', release);
    node.addEventListener('pointercancel', release);
    node.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      editBand(id, { on: !current().on });
    });
    node.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = e.deltaY || e.deltaX;
      if (!delta) return;
      selectBand(id);
      editBand(id, { q: nudge('q', current().q, (delta < 0 ? 1 : -1) * (e.shiftKey ? 0.04 : 0.2)) }, `wheel-${id}`);
    }, { passive: false });
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      typeMenu(id, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : undefined);
    });
    return { node, label };
  }

  function typeMenu(id, point) {
    const b = sink()?.eq.bands.find((x) => x.id === id);
    if (!b) return;
    const { sinkId } = ui;
    const box = nodes.get(id).node.getBoundingClientRect();
    const anchor = { getBoundingClientRect: () => box }; // the node itself can be gone
    openMenu({
      at: point ?? { x: box.right, y: box.top },
      label: 'Band type',
      groups: [{
        title: 'Band type',
        items: Object.entries(TYPE_NAMES).map(([type, name]) => ({
          label: name, icon: shapeIcon(type), checked: b.type === type, onPick: () => attempt(anchor, (async () => setBandType(sinkId, id, type))()),
        })),
      }],
    });
  }

  /** Keyboard commands for the selected band. Returns true when handled. */
  function onKey(e) {
    if (e.ctrlKey || e.metaKey) return false;
    const b = sink()?.eq.bands.find((x) => x.id === ui.bandId);
    if (e.key === 'Enter' && e.target === svg) {
      const id = addBand({ type: 'peak', freq: 1000, gain: 0, q: 1 });
      if (id) queueMicrotask(() => queueMicrotask(() => nodes.get(id)?.node.focus()));
      return true;
    }
    if (!b) return false;
    const fine = e.shiftKey;
    const move = (kind, amount) => editBand(b.id, { [kind]: nudge(kind, b[kind], amount) }, `key-${kind}-${b.id}`);
    const q = (dir) => move('q', dir * (fine ? 0.05 : 0.25));
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') move('freq', (e.key === 'ArrowLeft' ? -1 : 1) / (fine ? 60 : 12));
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const dir = e.key === 'ArrowUp' ? 1 : -1;
      if (e.altKey) q(dir);
      else if (hasGain(b.type)) move('gain', dir * (fine ? 0.1 : 0.5));
    } else if (e.key === ']' || e.key === '}') q(1);
    else if (e.key === '[' || e.key === '{') q(-1);
    else if (e.key === 'Delete' || e.key === 'Backspace') { removeBand(b.id); svg.focus(); }
    else if (e.key === ' ') editBand(b.id, { on: !b.on });
    else if (e.key === 't' || e.key === 'T') typeMenu(b.id);
    else return false;
    return true;
  }

  svg.addEventListener('keydown', (e) => {
    if (!onKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const b = sink()?.eq.bands.find((x) => x.id === ui.bandId);
    if (b) announce(`${formatFreq(b.freq)} hertz, ${formatDb(b.gain)} dB, Q ${formatQ(b.q)}`);
  });
  svg.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.node') || e.button !== 0) return;
    svg.focus({ focusVisible: false }); // first, so a typed value still reaches its band
    selectBand(null);
    e.preventDefault();
  });
  svg.addEventListener('dblclick', (e) => {
    if (e.target.closest('.node') || !sink()) return;
    const r = svg.getBoundingClientRect();
    const id = addBand({
      type: 'peak',
      freq: round.freq(xToFreq(e.clientX - r.left, width)),
      gain: round.gain(clamp(yToDb(e.clientY - r.top, ui.range, PAD_TOP, height - PAD_BOTTOM), -ui.range, ui.range)),
      q: 1,
    });
    if (id) queueMicrotask(() => queueMicrotask(() => nodes.get(id)?.node.focus({ focusVisible: false })));
  });

  function drawNodes(eq) {
    const sorted = eq ? [...eq.bands].sort((a, b) => a.freq - b.freq) : [];
    for (const [id, { node }] of nodes) {
      if (sorted.some((b) => b.id === id)) continue;
      node.remove();
      nodes.delete(id);
      if (drag?.id === id) drag = null; // an agent removed the band under the pointer
    }
    sorted.forEach((b) => {
      if (!nodes.has(b.id)) {
        nodes.set(b.id, createNode(b.id));
        nodeLayer.append(nodes.get(b.id).node);
      }
      const { node, label } = nodes.get(b.id);
      const number = eq.bands.indexOf(b) + 1;
      node.setAttribute('transform', `translate(${nodeX(b).toFixed(1)} ${nodeY(b).toFixed(1)})`);
      node.setAttribute('aria-label', describe(b, number - 1));
      node.setAttribute('aria-pressed', String(b.id === ui.bandId));
      node.classList.toggle('selected', b.id === ui.bandId);
      node.classList.toggle('off', !b.on);
      setText(label, b.channel === 'both' ? String(number) : b.channel === 'left' ? 'L' : 'R');
    });
    // Tab order follows frequency. Moving a node drops focus, so wait until the drag ends.
    if (drag) return;
    const wanted = sorted.map((b) => nodes.get(b.id).node);
    if (wanted.every((n, i) => nodeLayer.children[i] === n)) return;
    const focused = document.activeElement;
    nodeLayer.append(...wanted);
    if (wanted.includes(focused)) focused.focus();
  }

  function update() {
    if (!width) return;
    drawGrid();
    const x = sink();
    if (drag && drag.sinkId !== ui.sinkId) drag = null; // bands of two sinks can have the same id
    drawNodes(x?.eq);
    if (!x) {
      bandLayer.replaceChildren();
      for (const el of [fill, ghost, totalL, totalR, preview]) el.setAttribute('d', '');
      tagL.style.display = tagR.style.display = 'none';
      readout.hidden = true;
      return;
    }
    const eq = x.eq;
    const freqs = [...logFreqs(Math.max(200, Math.round(width / 2.5))), ...eq.bands.map((b) => b.freq)].sort((a, b) => a - b);

    bandLayer.replaceChildren(...eq.bands.filter((b) => b.on || b.id === ui.bandId).map((b) => {
      const d = path(freqs, bandResponse({ ...b, on: true }, freqs));
      const selected = b.id === ui.bandId;
      const g = s('g', { class: `band${selected ? ' selected' : ''}${b.on && !eq.bypass ? '' : ' off'}` });
      if (selected) g.append(s('path', { class: 'band-fill', d: `${d}L${width} ${Y(0)}L0 ${Y(0)}Z` }));
      g.append(s('path', { class: 'band-line', d }));
      return g;
    }));

    // Preamp moves the whole curve away from the nodes, so the graph shows shape only.
    const shape = { ...eq, preamp: 0, bypass: false };
    const left = eqResponse(shape, freqs, 'left');
    const right = eqResponse(shape, freqs, 'right');
    const split = differs(left, right);
    const flat = freqs.map(() => 0);
    const liveL = eq.bypass ? flat : left;
    totalL.setAttribute('d', path(freqs, liveL));
    totalR.setAttribute('d', split && !eq.bypass ? path(freqs, right) : '');
    ghost.setAttribute('d', eq.bypass ? path(freqs, left) : '');
    fill.setAttribute('d', `${path(freqs, liveL)}L${width} ${Y(0)}L0 ${Y(0)}Z`);
    tagL.style.display = tagR.style.display = split && !eq.bypass ? '' : 'none';
    if (split) {
      // Label each curve where the two are furthest apart.
      let at = 0;
      freqs.forEach((_, i) => { if (Math.abs(left[i] - right[i]) > Math.abs(left[at] - right[at])) at = i; });
      for (const [tag, value, other] of [[tagL, left, right], [tagR, right, left]]) {
        tag.setAttribute('x', clamp(X(freqs[at]), 20, width - 20));
        tag.setAttribute('y', Y(value[at]) + (value[at] >= other[at] ? -7 : 15));
      }
    }
    preview.setAttribute('d', ui.preview ? path(freqs, eqResponse({ ...ui.preview, preamp: 0, bypass: false }, freqs, 'left')) : '');
    svg.classList.toggle('previewing', !!ui.preview);
    showReadout();
  }

  new ResizeObserver(([entry]) => {
    width = entry.contentRect.width;
    height = entry.contentRect.height;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    update();
  }).observe(container);

  return { update, onKey, svg };
}
