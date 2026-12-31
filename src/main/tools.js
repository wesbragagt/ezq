import { BAND_TYPES, CHANNELS, eqResponse, LIMITS, newBand, peakGain, sameEq } from '../shared/eq.js';
import { problems } from './schema.js';
import { POINTS } from './spectrum.js';

const RANGES = [6, 12, 24];
const DETAILS_MAX = 4000;

const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = (description, more) => ({ type: 'string', minLength: 1, maxLength: 512, description, ...more });
const flag = (description) => ({ type: 'boolean', description });
const number = ({ min, max }, description) => ({ type: 'number', minimum: min, maximum: max, description });
const integer = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, description });

const SINK = text('Id or name of the sink.');
const BAND = text('Id of the band, from get_state.');
const PREAMP = number(LIMITS.preamp, 'dB. Lower it when peak_gain_db is above 0.');
const BAND_FIELDS = {
  type: { type: 'string', enum: BAND_TYPES, description: 'lowpass, highpass and notch ignore gain.' },
  freq: number(LIMITS.freq, 'Hz'),
  gain: number(LIMITS.gain, 'dB'),
  q: number(LIMITS.q, 'Width: a higher Q is narrower.'),
  channel: { type: 'string', enum: CHANNELS },
  on: flag('A band that is off stays in the list.'),
};
const NEW_BAND = Object.fromEntries(Object.entries(BAND_FIELDS).map(([key, field]) => [key, { ...field, default: newBand()[key] }]));

const sinkView = (sink, presets, defaultSinkId) => {
  const { id, name, color, target, targetLabel, enabled, status, error, preset, eq, canUndo, canRedo } = sink;
  const source = presets.find((p) => p.name === preset);
  return {
    id, name, color, output: { name: target, label: targetLabel }, on: enabled, status, error, is_system_output: id === defaultSinkId,
    preset, preset_edited: Boolean(source && !sameEq(source.eq, eq)), eq,
    peak_gain_db: Math.round(peakGain(eq) * 100) / 100, can_undo: canUndo, can_redo: canRedo,
  };
};

/**
 * What an agent can do: everything the window offers. A tool is { name, title, description, inputSchema, annotations, run }.
 * `call(name, args, { by, signal })` checks the arguments and runs one; a rejection is a message for the agent.
 */
export function createTools({ engine, actions, view, log, ready }) {
  const tools = [];
  const add = (kind, name, title, description, inputSchema, run) => tools.push({
    name, title, description, inputSchema,
    annotations: { title, readOnlyHint: kind === 'read', destructiveHint: kind === 'destroy', idempotentHint: ['read', 'set', 'destroy'].includes(kind), openWorldHint: false },
    run,
  });

  const findSink = (wanted) => {
    const { sinks } = engine.store;
    const found = sinks.find((s) => s.id === wanted) ?? sinks.find((s) => s.name.toLowerCase() === wanted.trim().toLowerCase());
    if (!found) throw new Error(`There is no sink "${wanted}". ${sinks.length ? `Sinks: ${sinks.map((s) => `${s.name} (${s.id})`).join(', ')}.` : 'Create one with create_sink.'}`);
    return found;
  };
  const findBand = (sink, id) => {
    const found = sink.eq.bands.find((b) => b.id === id);
    if (!found) throw new Error(`The sink "${sink.name}" has no band "${id}". Bands: ${sink.eq.bands.map((b) => b.id).join(', ') || 'none'}.`);
    return found;
  };
  const findOutput = (wanted) => {
    const { outputs } = engine.graph;
    const exact = outputs.find((o) => o.name === wanted);
    const found = exact ? [exact] : outputs.filter((o) => o.label.toLowerCase() === wanted.toLowerCase());
    if (found.length === 1) return found[0].name;
    const list = outputs.map((o) => `${o.name} (${o.label})`).join(', ') || 'none is connected';
    throw new Error(`${found.length ? `Several outputs are called "${wanted}". Use the name` : `There is no output "${wanted}"`}. Outputs: ${list}.`);
  };
  const findPreset = (wanted) => {
    const { presets } = engine;
    const found = presets.find((p) => p.name.toLowerCase() === wanted.trim().toLowerCase());
    if (!found) throw new Error(`There is no preset "${wanted}". Presets: ${presets.map((p) => p.name).join(', ')}.`);
    return found;
  };
  const show = (id) => {
    const { sinks, presets, defaultSinkId } = engine.getState();
    return { sink: sinkView(sinks.find((s) => s.id === id), presets, defaultSinkId) };
  };
  /** Changes the EQ as it is now, so an edit that the user made a moment ago stays. */
  const edit = (by, action, id, eq, preset) => {
    const sink = engine.store.sinks.find((s) => s.id === id);
    actions.setEq(by, id, { ...sink.eq, ...eq }, preset ?? sink.preset, { action });
    return show(id);
  };

  add('read', 'get_state', 'Read the state',
    'Use first, and whenever you need ids, names or current settings. Returns sinks with their EQ, presets, outputs and the system output.',
    object(), async () => {
      await ready().catch(() => {}); // the state says what is wrong
      const { sinks, presets, outputs, defaultSinkId, defaultOutput, easyEffects, problem } = engine.getState();
      return {
        sinks: sinks.map((sink) => sinkView(sink, presets, defaultSinkId)), presets, outputs,
        system_output: engine.graph.defaultSink, hardware_output: defaultOutput, easy_effects_is_running: easyEffects, problem,
        window_is_open: view.get().open, last_action: log.mark(),
      };
    });
  add('read', 'get_spectrum', 'Measure the spectrum',
    'Use to see what is playing before you choose EQ frequencies. Returns levels before the EQ, plus the EQ\'s own gain per frequency.',
    object({
      sink: SINK,
      points: integer(4, POINTS, 'Number of frequencies from 20 Hz to 20 kHz, default 32.'),
      seconds: { type: 'number', minimum: 0.2, maximum: 20, description: 'How long to listen, default 1.' },
    }, ['sink']),
    async ({ sink: wanted, points = 32, seconds = 1 }, { signal }) => {
      await ready().catch(() => {});
      const { id, name, enabled } = findSink(wanted);
      if (!enabled || !engine.spectrum.isPresent(id)) throw new Error(`The sink "${name}" is not running, so it has no spectrum.`);
      const levels = await engine.spectrum.sample(id, seconds * 1000, signal);
      const { eq } = findSink(id);
      const groups = Array.from({ length: points }, (_, i) => [Math.floor((i * POINTS) / points), Math.floor(((i + 1) * POINTS) / points)]);
      const freqs = groups.map(([from, to]) => 20 * 1000 ** ((from + to - 1) / 2 / (POINTS - 1)));
      const [left, right] = [eqResponse(eq, freqs, 'left'), eqResponse(eq, freqs, 'right')];
      const round = (value) => Math.round(value * 10) / 10;
      const mean = (values) => 10 * Math.log10(values.reduce((sum, db) => sum + 10 ** (db / 10), 0) / values.length);
      return {
        sink: { id, name }, silent: !levels, freqs_hz: freqs.map(round),
        peak_db: levels && groups.map((g) => round(Math.max(...levels.peak.slice(...g)))),
        average_db: levels && groups.map((g) => round(mean(levels.average.slice(...g)))),
        eq_db: left.map((db, i) => round(Math.max(db, right[i]))),
      };
    });
  add('read', 'get_actions', 'Read the action log',
    'Use to see what the user (source "window"), an agent or the system did, or to follow the user live. Pass next_since from the last answer as since, and wait_seconds to wait for the next action.',
    object({
      since: integer(0, Number.MAX_SAFE_INTEGER, 'Only actions after this number; without it, the newest ones.'),
      limit: integer(1, 1000, 'Default 100.'),
      wait_seconds: { type: 'number', minimum: 0, maximum: 50, description: 'Longest wait for an action after since, or after now without it.' },
    }),
    ({ since, limit = 100, wait_seconds: wait }, { signal }) => (wait ? log.follow({ since, limit, ms: wait * 1000, signal }) : log.read({ since, limit })));
  add('read', 'get_view', 'Read what the window shows',
    'Use to learn which sink or band the user is looking at, for example when they say "this one".',
    object(), () => view.get());

  add('add', 'create_sink', 'Create a sink',
    'Use when an app or purpose needs its own EQ or output. EZQ cannot move an app into it: the user picks the sink in the app or volume control, or you call set_system_output.',
    object({ name: text('Unused name, shown in volume controls.', { maxLength: 64 }), output: text('Name or label of a hardware output, from get_state.') }, ['name', 'output']),
    async ({ name, output }, { by }) => {
      await ready();
      return show((await actions.createSink(by, { name, target: findOutput(output) })).id);
    });
  add('set', 'update_sink', 'Change a sink',
    'Use to rename a sink, move it to another output, turn it on or off, or recolor it. A new name or output interrupts its sound briefly. EZQ has no mute or volume.',
    object({
      sink: SINK, name: text('New name.', { maxLength: 64 }), output: text('Name or label of a hardware output.'),
      on: flag('Off does not silence apps: they play on through another output, without this EQ. On again does not make it the system output again.'), color: text('For example #4f8ef7.', { pattern: '^#[0-9a-fA-F]{6}$' }),
    }, ['sink']),
    async ({ sink, name, output, on, color }, { by }) => {
      const changes = { name, target: output, enabled: on, color };
      for (const key of Object.keys(changes)) if (changes[key] === undefined) delete changes[key];
      if (!Object.keys(changes).length) throw new Error('Nothing to change. Pass name, output, on or color.');
      await ready();
      const { id } = findSink(sink);
      if (output !== undefined) changes.target = findOutput(output);
      await actions.updateSink(by, id, changes);
      return show(id);
    });
  add('destroy', 'delete_sink', 'Delete a sink',
    'Use only when the sink and its EQ should be gone for good; undo cannot restore it. To switch it off for now, use update_sink with on: false.',
    object({ sink: SINK }, ['sink']), async ({ sink }, { by }) => {
      const { id, name } = findSink(sink);
      await actions.deleteSink(by, id);
      return { deleted: { id, name } };
    });
  add('set', 'set_system_output', 'Choose the system output',
    'Use to make a sink the system output, which apps play to unless they have an output of their own. Pass null to go back to the previous output.',
    object({ sink: { ...SINK, type: ['string', 'null'], description: 'Id or name of the sink, or null.' } }, ['sink']), async ({ sink }, { by }) => {
      await actions.setDefault(by, sink === null ? null : findSink(sink).id);
      return { system_output: engine.graph.defaultSink };
    });

  add('add', 'add_band', 'Add an EQ band',
    'Use to boost or cut one more frequency area. To adjust an existing band, use update_band.',
    object({ sink: SINK, ...NEW_BAND }, ['sink']), ({ sink: wanted, ...fields }, { by }) => {
      const sink = findSink(wanted);
      if (sink.eq.bands.length >= LIMITS.bands) throw new Error(`All ${LIMITS.bands} bands are in use. Remove one first.`);
      const band = newBand(fields);
      return { band: band.id, ...edit(by, 'add_band', sink.id, { bands: [...sink.eq.bands, band] }) };
    });
  add('set', 'update_band', 'Change an EQ band',
    'Use to adjust one existing band. Fields you leave out stay the same.',
    object({ sink: SINK, band: BAND, ...BAND_FIELDS }, ['sink', 'band']), ({ sink: wanted, band: id, ...fields }, { by }) => {
      const sink = findSink(wanted);
      const band = findBand(sink, id);
      if (!Object.keys(fields).length) throw new Error(`Nothing to change. Pass ${Object.keys(BAND_FIELDS).join(', ')}.`);
      return edit(by, 'update_band', sink.id, { bands: sink.eq.bands.map((b) => (b === band ? { ...b, ...fields } : b)) });
    });
  add('destroy', 'remove_band', 'Remove an EQ band',
    'Use to drop one band. To compare with and without it, use update_band with on: false.',
    object({ sink: SINK, band: BAND }, ['sink', 'band']), ({ sink: wanted, band: id }, { by }) => {
      const sink = findSink(wanted);
      const band = findBand(sink, id);
      return edit(by, 'remove_band', sink.id, { bands: sink.eq.bands.filter((b) => b !== band) });
    });
  add('set', 'set_eq', 'Set the whole EQ',
    'Use to set the preamp or bypass, or to replace all bands in one step. For one band, use add_band or update_band.',
    object({
      sink: SINK, preamp: PREAMP, bypass: flag('True turns the EQ off without changing it.'),
      bands: { type: 'array', maxItems: LIMITS.bands, description: 'The complete new list: bands you leave out are removed.', items: object({ id: text('Id of an existing band, which keeps the fields you leave out. Omit for a new band.', { maxLength: 64 }), ...NEW_BAND }) },
    }, ['sink']), ({ sink: wanted, ...eq }, { by }) => {
      const sink = findSink(wanted);
      if (!Object.keys(eq).length) throw new Error('Nothing to change. Pass preamp, bypass or bands.');
      const ids = eq.bands?.map((b) => b.id).filter(Boolean) ?? [];
      if (new Set(ids).size < ids.length) throw new Error('Each band needs its own id. Leave the id out for a new band.');
      const bands = eq.bands?.map(({ id, ...band }) => (id ? { ...findBand(sink, id), ...band } : newBand(band)));
      return edit(by, 'set_eq', sink.id, bands ? { ...eq, bands } : eq);
    });
  add('set', 'apply_preset', 'Apply a preset',
    'Use to start from a known sound. It replaces the sink\'s preamp and bands.',
    object({ sink: SINK, preset: text('Name of the preset.') }, ['sink', 'preset']), ({ sink, preset: wanted }, { by }) => {
      const { id } = findSink(sink);
      const { name, eq } = findPreset(wanted);
      return edit(by, 'apply_preset', id, { preamp: eq.preamp, bands: eq.bands.map(({ id: _, ...band }) => newBand(band)) }, name);
    });
  add('destroy', 'save_preset', 'Save a preset',
    'Use to keep a sink\'s current EQ for reuse on any sink.',
    object({ sink: SINK, name: text('Name of the preset.', { maxLength: 64 }), replace: flag('Needed to overwrite a preset of that name.') }, ['sink', 'name']),
    async ({ sink, name, replace = false }, { by }) => {
      const { id, eq } = findSink(sink);
      const old = engine.presets.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
      if (old && !old.builtin && !replace) throw new Error(`The preset "${old.name}" exists. Pass replace: true to overwrite it.`);
      await actions.savePreset(by, name, eq, id);
      const saved = findPreset(name);
      // The user can have changed or deleted the sink meanwhile. Only the name of its preset is set.
      const now = engine.store.sinks.find((s) => s.id === id);
      if (now) engine.setEq(id, now.eq, saved.name);
      return { preset: saved, ...(now && show(id)) };
    });
  add('destroy', 'delete_preset', 'Delete a preset',
    'Use to remove a preset the user saved. Sinks that use it keep their EQ.',
    object({ name: text('Name of the preset.') }, ['name']), async ({ name }, { by }) => {
      const preset = findPreset(name);
      await actions.deletePreset(by, preset.name);
      return { deleted: preset.name };
    });
  for (const [direction, what] of [['undo', 'Use to take back the last EQ edit on a sink, whoever made it. Does not cover bypass, sink settings or saved presets.'], ['redo', 'Use to restore the EQ edit that undo just took back.']]) {
    add('add', direction, direction === 'undo' ? 'Undo' : 'Redo', what, object({ sink: SINK }, ['sink']), ({ sink }, { by }) => {
      const { id } = findSink(sink);
      actions[direction](by, id);
      return show(id);
    });
  }

  add('set', 'show_window', 'Open the window',
    'Use when the user should see EZQ. Only set_view and close_window need an open window.', object(), async (_args, { by }) => {
    await view.show(by);
    return view.get();
  });
  add('set', 'close_window', 'Close the window',
    'Use when the user wants the window gone. Sinks keep playing.', object(), async (_args, { by }) => {
    await view.close(by);
    return view.get();
  });
  add('set', 'set_view', 'Change what the window shows',
    'Use to show the user a sink, band or graph range. Changes only the view, never the sound.',
    object({
      sink: SINK, band: { ...BAND, type: ['string', 'null'], description: 'Id of a band of the selected sink, or null for none.' },
      range_db: { type: 'integer', enum: RANGES, description: 'The graph shows plus and minus this many dB.' },
      analyzer_sinks: { type: 'array', maxItems: 1000, items: SINK, description: 'The only sinks whose spectrum is drawn.' },
    }), async ({ sink, band, range_db: range, analyzer_sinks: shown }, { by }) => {
      if ([sink, band, range, shown].every((value) => value === undefined)) throw new Error('Nothing to change. Pass sink, band, range_db or analyzer_sinks.');
      const now = view.get();
      if (!now.open && band && !sink) throw new Error('No window is open. Call show_window first.');
      const target = sink === undefined ? band && findSink(now.sink?.id ?? '') : findSink(sink);
      if (band) findBand(target, band);
      const ids = shown?.map((wanted) => findSink(wanted).id);
      await view.set(by, {
        ...(sink !== undefined && { sinkId: target.id }), ...(band !== undefined && { bandId: band }), ...(range && { range }),
        ...(ids && { hidden: engine.store.sinks.map((s) => s.id).filter((id) => !ids.includes(id)) }),
      });
      return view.get();
    });

  return {
    list: tools.map(({ run, ...tool }) => tool),
    has: (name) => tools.some((tool) => tool.name === name),
    async call(name, args, { by, signal }) {
      const tool = tools.find((t) => t.name === name);
      try {
        const wrong = problems(tool.inputSchema, args);
        if (wrong.length) throw new Error(wrong.slice(0, 5).join(' '));
        return await tool.run(args, { by, signal });
      } catch (error) {
        if (tool.annotations.readOnlyHint) throw error;
        const sink = engine.store.sinks.find((s) => s.id === args.sink || s.name === args.sink);
        const details = JSON.stringify(args).length < DETAILS_MAX ? args : {};
        throw actions.failed(by, name, { sink: sink && { id: sink.id, name: sink.name }, details }, error);
      }
    },
  };
}
