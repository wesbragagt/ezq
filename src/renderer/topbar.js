import { sameEq } from '../shared/eq.js';
import { h, setText, attempt, announce, showError, wheelScroll } from './dom.js';
import { glyph, wordmark } from './icons.js';
import { openMenu } from './menu.js';
import { createSinkDialog, confirmDialog, saveAsDialog } from './dialogs.js';
import { statusText } from './model.js';
import { ui, sink, emit, selectSink, applyPreset, toggleBypass, travel } from './store.js';

const STATUS = { running: 'running', waiting: 'waiting for output', off: 'off', error: 'error' };

export function createTopbar(root) {
  // Row 1: wordmark and sink tabs.
  const tablist = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Sinks' });
  const add = h('button', { type: 'button', class: 'icon-btn add', 'aria-label': 'New sink', title: 'New sink', onclick: createSinkDialog }, glyph('plus'));
  wheelScroll(tablist);
  const tabs = new Map();
  let shown = null;
  let renaming = null;
  let endRename = null;

  function rename(id) {
    const tab = tabs.get(id);
    const x = ui.state.sinks.find((y) => y.id === id);
    renaming = id;
    const input = h('input', { class: 'rename', type: 'text', value: x.name, maxlength: '64', 'aria-label': `Rename sink ${x.name}`, spellcheck: 'false' });
    let finished = false;
    const finish = (save, refocus) => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      input.remove();
      tab.root.classList.remove('renaming');
      renaming = null;
      if (save && name && name !== x.name) attempt(tab.root, window.ezq.updateSink(id, { name }));
      if (refocus) tab.button.focus();
      emit();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(e.key === 'Enter', true);
      }
    });
    input.addEventListener('blur', () => finish(true, false));
    endRename = finish;
    tab.root.classList.add('renaming');
    tab.root.append(input);
    input.focus();
    input.select();
  }

  function removeSink(id) {
    const x = ui.state.sinks.find((y) => y.id === id);
    confirmDialog({
      title: `Delete \u201c${x.name}\u201d?`,
      message: 'Apps playing into this sink lose it, and its EQ settings are removed.',
      confirm: 'Delete sink',
      action: () => window.ezq.deleteSink(id),
    });
  }

  function createTab(id) {
    const tick = h('i', { class: 'tick', 'aria-hidden': 'true' });
    const name = h('span', { class: 'name' });
    const dot = h('i', { class: 'dot', 'aria-hidden': 'true' });
    const button = h('button', {
      type: 'button', role: 'tab', 'aria-controls': 'stage',
      onclick: () => selectSink(id),
      ondblclick: () => rename(id),
    }, tick, name, dot);
    const close = h('button', { type: 'button', class: 'tab-close', onclick: () => removeSink(id) }, glyph('close'));
    const el = h('div', { class: 'tab', role: 'presentation' }, button, close);
    button.addEventListener('keydown', (e) => {
      const ids = ui.state.sinks.map((x) => x.id);
      const i = ids.indexOf(id);
      const next = { ArrowRight: ids[(i + 1) % ids.length], ArrowLeft: ids[(i - 1 + ids.length) % ids.length], Home: ids[0], End: ids.at(-1) }[e.key];
      if (next) { selectSink(next); tabs.get(next).button.focus(); }
      else if (e.key === 'F2') rename(id);
      else if (e.key === 'Delete') removeSink(id);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    return { root: el, button, name, close };
  }

  // Row 2: preset, output, sink switches.
  const presetName = h('span', { class: 'picker-value' });
  const edited = h('span', { class: 'edited', title: 'Changed since the preset was loaded' }, 'Edited');
  const presetBtn = h('button', { type: 'button', class: 'picker preset', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: presetMenu },
    h('span', { class: 'picker-label' }, 'Preset'), presetName, edited, glyph('chevron'));
  const saveAs = h('button', { type: 'button', class: 'btn ghost save', onclick: saveAsDialog, title: 'Save as a new preset' }, glyph('save'), h('span', {}, 'Save as'));

  const outputName = h('span', { class: 'picker-value' });
  const outputIcon = h('span', { class: 'picker-icon' });
  const outputBtn = h('button', { type: 'button', class: 'picker output', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: outputMenu },
    outputIcon, outputName, glyph('chevron'));
  const status = h('span', { class: 'status', role: 'status' });

  const toggle = (cls, label, title, onclick) => {
    const text = h('span', {}, label);
    return h('button', { type: 'button', class: `toggle ${cls}`, 'aria-pressed': 'false', title, onclick }, h('i', { 'aria-hidden': 'true' }), text);
  };
  const system = toggle('system', 'System output', 'Make this sink the system default output', () => {
    attempt(system, window.ezq.setDefault(ui.state.defaultSinkId === ui.sinkId ? null : ui.sinkId));
  });
  const enabled = toggle('enabled', 'Sink on', 'Turn this sink on or off', () => {
    attempt(enabled, window.ezq.updateSink(ui.sinkId, { enabled: !sink().enabled }));
  });
  const bypass = toggle('bypass', 'Bypass', 'Bypass the EQ (B)', toggleBypass);
  const undo = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Undo', title: 'Undo (Ctrl+Z)', onclick: () => travel('undo') }, glyph('undo'));
  const redo = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Redo', title: 'Redo (Ctrl+Shift+Z)', onclick: () => travel('redo') }, glyph('redo'));

  function outputMenu() {
    const x = sink();
    const items = ui.state.outputs.map((o) => ({
      label: o.label, icon: glyph(o.kind), checked: o.name === x.target,
      onPick: () => attempt(outputBtn, window.ezq.updateSink(x.id, { target: o.name })),
    }));
    if (!ui.state.outputs.some((o) => o.name === x.target)) {
      items.push({ label: x.targetLabel || x.target, hint: 'Disconnected', checked: true, disabled: true });
    }
    openMenu({ at: outputBtn, label: 'Output', groups: [{ title: 'Play to', items }] });
  }

  function presetMenu() {
    const x = sink();
    const item = (p) => ({
      label: p.name,
      checked: p.name === x.preset,
      onActive: () => { ui.preview = ui.sinkId === x.id ? p.eq : null; emit(); },
      onPick: () => attempt(presetBtn, (async () => applyPreset(p, x.id))()),
      action: p.builtin ? undefined : {
        label: `Delete preset ${p.name}`,
        run: () => confirmDialog({
          title: `Delete preset \u201c${p.name}\u201d?`,
          message: 'Sinks keep their current EQ. Only the saved preset is removed.',
          confirm: 'Delete preset',
          action: () => window.ezq.deletePreset(p.name),
        }),
      },
    });
    openMenu({
      at: presetBtn, label: 'Presets', cls: 'presets',
      onClose: () => { ui.preview = null; emit(); },
      groups: [
        { title: 'Built-in', items: ui.state.presets.filter((p) => p.builtin).map(item) },
        { title: 'Yours', items: ui.state.presets.filter((p) => !p.builtin).map(item), empty: 'Nothing saved yet' },
      ],
    });
  }

  const controls = h('div', { class: 'row controls' },
    h('div', { class: 'cluster' }, presetBtn, saveAs),
    h('div', { class: 'cluster history' }, undo, redo),
    h('div', { class: 'cluster route' }, outputBtn, status),
    h('div', { class: 'cluster switches' }, system, enabled, bypass));
  root.append(h('div', { class: 'row top' }, wordmark(), tablist, add), controls);

  return {
    update() {
      const sinks = ui.state.sinks;
      for (const [id, tab] of tabs) {
        if (sinks.some((x) => x.id === id)) continue;
        if (renaming === id) {
          endRename(false, false);
          showError(add, new Error('This sink was deleted meanwhile.'));
        }
        tab.root.remove();
        tabs.delete(id);
      }
      sinks.forEach((x, i) => {
        if (!tabs.has(x.id)) tabs.set(x.id, createTab(x.id));
        const tab = tabs.get(x.id);
        if (tablist.children[i] !== tab.root) tablist.insertBefore(tab.root, tablist.children[i] ?? null);
        const selected = x.id === ui.sinkId;
        tab.root.classList.toggle('selected', selected);
        tab.root.style.setProperty('--sink', x.color);
        tab.root.dataset.status = x.status;
        if (renaming !== x.id) setText(tab.name, x.name);
        tab.button.setAttribute('aria-selected', String(selected));
        tab.button.setAttribute('aria-label', `${x.name}, ${STATUS[x.status]}${ui.state.defaultSinkId === x.id ? ', system output' : ''}`);
        tab.button.title = `${x.name}: ${statusText(x)}. Double-click or F2 to rename.`;
        tab.button.tabIndex = selected ? 0 : -1;
        tab.close.setAttribute('aria-label', `Delete sink ${x.name}`);
        tab.close.title = 'Delete sink';
        tab.close.tabIndex = selected ? 0 : -1;
      });

      if (shown !== ui.sinkId) {
        shown = ui.sinkId;
        tabs.get(shown)?.root.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }

      const x = sink();
      controls.classList.toggle('empty', !x);
      controls.inert = !x;
      if (!x) {
        setText(presetName, 'None');
        setText(outputName, 'No output');
        setText(status, '');
        edited.hidden = true;
        return;
      }
      const preset = ui.state.presets.find((p) => p.name === x.preset);
      setText(presetName, preset?.name ?? 'None');
      const changed = !!preset && !sameEq(x.eq, preset.eq);
      edited.hidden = !changed;
      presetBtn.setAttribute('aria-label', `Preset: ${preset?.name ?? 'none'}${changed ? ', edited' : ''}`);

      const output = ui.state.outputs.find((o) => o.name === x.target);
      const label = output?.label ?? x.targetLabel ?? x.target;
      setText(outputName, label);
      if (outputIcon.dataset.kind !== (output?.kind ?? 'analog')) {
        outputIcon.dataset.kind = output?.kind ?? 'analog';
        outputIcon.replaceChildren(glyph(outputIcon.dataset.kind));
      }
      outputBtn.setAttribute('aria-label', `Output: ${label}`);
      // The picker already names the device, so the running case stays short.
      const text = x.status === 'running' ? 'Playing' : statusText(x);
      if (status.textContent !== text && x.status !== 'running') announce(text);
      setText(status, text);
      status.title = statusText(x);
      status.dataset.status = x.status;

      system.setAttribute('aria-pressed', String(ui.state.defaultSinkId === x.id));
      enabled.setAttribute('aria-pressed', String(x.enabled));
      bypass.setAttribute('aria-pressed', String(x.eq.bypass));
      undo.disabled = !x.canUndo;
      redo.disabled = !x.canRedo;
    },
  };
}
