import { h, setText, showError } from './dom.js';
import { glyph } from './icons.js';

if (!window.ezq) await import('./mock.js');

const { ui, subscribe, setState, setView, emit, sink, selectBand, removeBand, toggleBypass, travel } = await import('./store.js');
const { createTopbar } = await import('./topbar.js');
const { createGraph } = await import('./graph.js');
const { createAnalyzer } = await import('./analyzer.js');
const { createStrip } = await import('./strip.js');
const { createSinkDialog } = await import('./dialogs.js');

const byId = (id) => document.getElementById(id);
const stage = byId('stage');

const plot = h('div', { class: 'plot' });
stage.append(plot);
const graph = createGraph(plot);
const analyzer = createAnalyzer(plot);
const topbar = createTopbar(byId('topbar'));
const strip = createStrip(byId('strip'));

const ranges = [6, 12, 24].map((r) => h('button', {
  type: 'button', 'aria-label': `Vertical range plus or minus ${r} dB`,
  onclick: () => { ui.range = r; emit(); },
}, String(r)));
const rangeBox = h('div', { class: 'range', role: 'group', 'aria-label': 'Vertical range' },
  h('span', { 'aria-hidden': 'true' }, '\u00b1 dB'), ranges);
const bypassed = h('div', { class: 'badge', hidden: true }, 'EQ bypassed');
const empty = h('div', { class: 'empty-state', hidden: true },
  h('h1', {}, 'No sinks yet'),
  h('p', {}, 'A sink is a virtual output that apps play into, with its own EQ, on the way to your speakers or headphones.'),
  h('button', { type: 'button', class: 'btn primary', onclick: createSinkDialog }, glyph('plus'), h('span', {}, 'Create a sink')));
plot.append(rangeBox, bypassed, empty);

const notice = byId('notice');
let dismissed = false;
const noticeText = h('span');
notice.append(
  noticeText,
  h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Dismiss', onclick: () => { dismissed = true; emit(); } }, glyph('close')));
notice.setAttribute('role', 'status');

subscribe(() => {
  if (!ui.state) return;
  const x = sink();
  const { problem, easyEffects } = ui.state;
  notice.hidden = !problem && (dismissed || !easyEffects);
  notice.classList.toggle('problem', !!problem);
  setText(noticeText, problem ?? 'Easy Effects is running and may process the same audio twice.');
  document.body.classList.toggle('no-sinks', !x);
  empty.hidden = !!x;
  rangeBox.hidden = !x;
  bypassed.hidden = !x?.eq.bypass;
  ranges.forEach((b) => b.setAttribute('aria-pressed', String(Number(b.textContent) === ui.range)));
  stage.style.setProperty('--sink', x?.color ?? '#888888');
  setText(document.querySelector('title'), x ? `EZQ \u2013 ${x.name}` : 'EZQ');
  topbar.update();
  graph.update();
  analyzer.update();
  strip.update();
});

// A value field with nothing typed in it has no text to undo, so app shortcuts still apply.
const typing = (el) => el.matches?.('input:not([type=radio]):not(.value), .value[data-dirty], textarea');

addEventListener('keydown', (e) => {
  if (e.defaultPrevented || document.querySelector('dialog[open], .menu') || typing(e.target)) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
    travel(key === 'y' || e.shiftKey ? 'redo' : 'undo');
  } else if (e.key === 'Escape' && ui.bandId) {
    selectBand(null);
    graph.svg.focus();
  } else if (key === 'b' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    toggleBypass();
  } else if (e.key === 'Delete' && ui.bandId && !e.target.matches('input')) {
    removeBand(ui.bandId);
    graph.svg.focus();
  } else if (ui.bandId && e.key.startsWith('Arrow') && e.target === document.body) {
    if (!graph.onKey(e)) return;
  } else return;
  e.preventDefault();
});

window.ezq.onState(setState);
window.ezq.onSetView(setView);
window.ezq.onNotice((text) => showError(byId('topbar'), new Error(text)));
try {
  const state = await window.ezq.getState();
  if (!ui.state) setState(state); // an event that came first is as new
} catch (error) {
  setText(noticeText, error.message);
  notice.classList.add('problem');
  notice.hidden = false;
}
