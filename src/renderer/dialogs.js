import { h } from './dom.js';
import { glyph } from './icons.js';
import { closeMenu } from './menu.js';
import { ui, sink, sinkOf, selectSink, markPreset } from './store.js';

/** Modal form. `submit` may throw to keep the dialog open with the message, or return false to stay. */
function open({ title, body, confirm, danger, submit, focus }) {
  closeMenu(false);
  const opener = document.activeElement;
  const error = h('p', { class: 'dialog-error', role: 'alert' });
  const ok = h('button', { type: 'submit', class: danger ? 'btn danger' : 'btn primary' }, confirm);
  const cancel = h('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, 'Cancel');
  const form = h('form', { method: 'dialog', novalidate: true },
    h('h2', { id: 'dialog-title' }, title), body, error,
    h('div', { class: 'dialog-buttons' }, cancel, ok));
  const dialog = h('dialog', { 'aria-labelledby': 'dialog-title' }, form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    ok.disabled = true;
    try {
      if (await submit({ ok, error }) !== false) dialog.close();
    } catch (err) {
      error.textContent = err?.message || String(err);
    } finally {
      ok.disabled = false;
    }
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    // A delete removes its own opener; fall back to the current tab.
    (opener?.isConnected ? opener : document.querySelector('[role=tab][aria-selected=true]'))?.focus();
  });
  document.body.append(dialog);
  dialog.showModal();
  (focus ?? cancel).focus();
}

const field = (label, input) => h('label', { class: 'dialog-field' }, h('span', {}, label), input);

export function createSinkDialog() {
  const { outputs, sinks, defaultOutput } = ui.state;
  const selected = outputs.find((o) => o.name === defaultOutput) ?? outputs[0];
  const suggestion = ['Music', 'Calls', 'Games', 'Video'].find((n) => !sinks.some((x) => x.name === n)) ?? '';
  const name = h('input', { type: 'text', value: suggestion, maxlength: '64', autocomplete: 'off', spellcheck: 'false' });
  const list = h('fieldset', { class: 'outputs' }, h('legend', {}, 'Plays to'),
    outputs.length
      ? outputs.map((o) => h('label', { class: 'output-option' },
        h('input', { type: 'radio', name: 'output', value: o.name, checked: o === selected }),
        glyph(o.kind), h('span', {}, o.label), h('em', {}, o.kind === 'hdmi' ? 'HDMI' : o.kind === 'usb' ? 'USB' : o.kind)))
      : h('p', { class: 'menu-empty' }, 'No hardware output found. Connect one and try again.'));
  open({
    title: 'New sink',
    body: [field('Name', name), list],
    confirm: 'Create sink',
    focus: name,
    async submit() {
      const value = name.value.trim();
      const target = list.querySelector('input:checked')?.value;
      if (!value) throw new Error('Give the sink a name.');
      if (!target) throw new Error('Choose an output.');
      const created = await window.ezq.createSink({ name: value, target });
      // onState may arrive after the promise resolves.
      if (!ui.state.sinks.some((x) => x.id === created.id)) ui.state.sinks.push(created);
      selectSink(created.id);
    },
  });
  name.select();
}

export function confirmDialog({ title, message, confirm, action }) {
  open({ title, body: h('p', {}, message), confirm, danger: true, submit: action });
}

export function saveAsDialog() {
  const x = sink();
  const current = ui.state.presets.find((p) => p.name === x.preset);
  const name = h('input', { type: 'text', value: current && !current.builtin ? current.name : '', maxlength: '64', autocomplete: 'off', spellcheck: 'false', placeholder: 'My preset' });
  const warning = h('p', { class: 'dialog-warning', role: 'status' });
  let confirmed = null;
  name.addEventListener('input', () => {
    confirmed = null;
    warning.textContent = '';
    document.querySelector('dialog .btn.primary').textContent = 'Save preset';
  });
  open({
    title: `Save the EQ of \u201c${x.name}\u201d`,
    body: [field('Name', name), warning],
    confirm: 'Save preset',
    focus: name,
    async submit({ ok }) {
      const value = name.value.trim();
      if (!value) throw new Error('Give the preset a name.');
      const existing = ui.state.presets.find((p) => p.name.toLowerCase() === value.toLowerCase());
      if (existing?.builtin) throw new Error(`\u201c${existing.name}\u201d is built in. Choose another name.`);
      if (existing && confirmed !== value) {
        confirmed = value;
        warning.textContent = `\u201c${existing.name}\u201d already exists. Saving replaces it.`;
        ok.textContent = 'Overwrite';
        return false;
      }
      await window.ezq.savePreset(value, structuredClone(sinkOf(x.id).eq));
      markPreset(value, x.id);
      return true;
    },
  });
  name.select();
}
