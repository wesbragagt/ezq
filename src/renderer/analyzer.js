import { eqResponse } from '../shared/eq.js';
import { logFreqs, freqToX } from './axis.js';
import { h, setText, wheelScroll } from './dom.js';
import { ui, sink, emit } from './store.js';

const POINTS = 192;
const FREQS = logFreqs(POINTS);
const FLOOR = -90;
const CEIL = 0;
const FALL_DB_PER_S = 28;
const STALE_MS = 300;

/** Live spectra, post EQ, one per running sink; the active sink is drawn strongest. */
export function createAnalyzer(container) {
  const canvas = h('canvas', { class: 'spectrum', 'aria-hidden': 'true' });
  const list = h('div', { class: 'legend-items' });
  wheelScroll(list);
  const legend = h('div', { class: 'legend', role: 'group', 'aria-label': 'Analyzer: show spectrum per sink' },
    h('span', { class: 'legend-title', 'aria-hidden': 'true' }, 'Analyzer'), list);
  container.prepend(canvas);
  container.append(legend);
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const traces = new Map(); // id -> { target, shown, at, response, eq }
  const buttons = new Map();
  let wanted = '';
  let width = 0;
  let height = 0;
  let last = performance.now();

  const trace = (id) => {
    if (!traces.has(id)) traces.set(id, { target: null, shown: new Float32Array(POINTS).fill(FLOOR), at: 0, eq: null, response: null });
    return traces.get(id);
  };

  window.ezq.onSpectrum(({ id, db }) => {
    const t = trace(id);
    t.target = db;
    t.at = performance.now();
  });

  function capture() {
    const ids = document.hidden ? [] : (ui.state?.sinks ?? [])
      .filter((x) => x.status === 'running' && !ui.hidden.has(x.id)).map((x) => x.id);
    const key = ids.join(',');
    if (key === wanted) return;
    wanted = key;
    window.ezq.setAnalyzer(ids);
  }
  document.addEventListener('visibilitychange', capture);
  addEventListener('beforeunload', () => window.ezq.setAnalyzer([]));

  function update() {
    const running = (ui.state?.sinks ?? []).filter((x) => x.status === 'running');
    for (const [id, button] of buttons) {
      if (!running.some((x) => x.id === id)) { button.root.remove(); buttons.delete(id); }
    }
    for (const x of running) {
      if (!buttons.has(x.id)) {
        const swatch = h('i', { class: 'swatch' });
        const name = h('span');
        const root = h('button', {
          type: 'button', class: 'legend-item',
          onclick: () => {
            if (!ui.hidden.delete(x.id)) ui.hidden.add(x.id);
            emit();
          },
        }, name, swatch);
        buttons.set(x.id, { root, name, swatch });
        list.append(root);
      }
      const b = buttons.get(x.id);
      setText(b.name, x.name);
      b.root.title = x.name;
      b.swatch.style.setProperty('--sink', x.color);
      b.root.setAttribute('aria-pressed', String(!ui.hidden.has(x.id)));
      b.root.classList.toggle('active', x.id === ui.sinkId);
    }
    legend.hidden = !running.length;
    capture();
  }

  function draw(t, color, active) {
    const bottom = height;
    const y = (db) => bottom - ((Math.max(FLOOR, db) - FLOOR) / (CEIL - FLOOR)) * (height - 40);
    const line = new Path2D();
    let px = 0;
    let py = y(t.shown[0]);
    line.moveTo(px, py);
    for (let i = 1; i < POINTS; i++) {
      const nx = freqToX(FREQS[i], width);
      const ny = y(t.shown[i]);
      line.quadraticCurveTo(px, py, (px + nx) / 2, (py + ny) / 2);
      px = nx;
      py = ny;
    }
    line.lineTo(width, py);
    const area = new Path2D(line);
    area.lineTo(width, bottom + 2);
    area.lineTo(0, bottom + 2);
    area.closePath();
    const gradient = ctx.createLinearGradient(0, height * 0.25, 0, height);
    gradient.addColorStop(0, `${color}${active ? '5c' : '24'}`);
    gradient.addColorStop(1, `${color}${active ? '14' : '08'}`);
    ctx.fillStyle = gradient;
    ctx.fill(area);
    ctx.strokeStyle = `${color}${active ? 'e6' : '70'}`;
    ctx.lineWidth = active ? 1.4 : 1;
    ctx.stroke(line);
  }

  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    ctx.clearRect(0, 0, width, height);
    const sinks = ui.state?.sinks ?? [];
    const active = sink();
    for (const x of [...sinks.filter((y) => y !== active), active]) {
      if (!x || x.status !== 'running' || ui.hidden.has(x.id)) continue;
      const t = traces.get(x.id);
      if (!t?.target) continue;
      if (t.eq !== x.eq) {
        t.eq = x.eq;
        t.response = [eqResponse(x.eq, FREQS, 'left'), eqResponse(x.eq, FREQS, 'right')];
      }
      const stale = now - t.at > STALE_MS;
      const attack = reduced.matches ? 1 : 1 - Math.exp(-dt / 0.035);
      for (let i = 0; i < POINTS; i++) {
        const goal = stale ? FLOOR : Math.max(FLOOR, t.target[i] + Math.max(t.response[0][i], t.response[1][i]));
        const v = t.shown[i];
        t.shown[i] = goal > v ? v + (goal - v) * attack : reduced.matches ? goal : Math.max(goal, v - FALL_DB_PER_S * dt);
      }
      draw(t, x.color, x === active);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  new ResizeObserver(([entry]) => {
    ({ width, height } = entry.contentRect);
    canvas.width = Math.round(width * devicePixelRatio);
    canvas.height = Math.round(height * devicePixelRatio);
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  }).observe(container);

  return { update };
}
