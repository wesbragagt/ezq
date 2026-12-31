import { setTimeout as sleep } from 'node:timers/promises';

/**
 * The store of the real renderer, joined to the main process by two ordered channels, as Electron's IPC is.
 * `deliver` decides when a message arrives: immediately by default, or later in tests of races.
 */
export async function openWindow({ engine, actions, report = () => {} }, deliver = (_way, message) => message()) {
  const later = (way, message) => deliver(way, message);
  const call = (method) => (...args) => new Promise((resolve, reject) => {
    later('main', async () => {
      try {
        const value = await actions[method]('window', ...structuredClone(args));
        later('window', () => resolve(value));
      } catch (error) {
        later('window', () => reject(error));
      }
    });
  });
  globalThis.document ??= { getElementById: () => ({ textContent: '' }) };
  globalThis.window = {
    ezq: {
      setEq: (id, eq, preset, edit) => {
        const copy = structuredClone([eq, preset, edit]);
        later('main', () => actions.setEq('window', id, copy[0], copy[1], copy[2]));
      },
      undo: call('undo'), redo: call('redo'),
      viewChanged: (view, answer) => later('main', () => report(structuredClone(view), answer)),
    },
  };
  const store = await import('../../src/renderer/store.js');
  const onState = (state) => { const copy = structuredClone(state); later('window', () => store.setState(copy)); };
  engine.on('state', onState);
  store.setState(engine.getState());
  await sleep(0);
  return {
    store,
    setView: (patch, answer) => { const copy = structuredClone(patch); later('window', () => store.setView(copy, answer)); },
    close: () => { engine.off('state', onState); store.ui.state = null; store.ui.sinkId = null; store.ui.bandId = null; },
  };
}
