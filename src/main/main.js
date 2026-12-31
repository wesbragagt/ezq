import { app, BrowserWindow, ipcMain, net, protocol, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Actions } from './actions.js';
import { Engine } from './engine.js';
import { SystemdLauncher } from './launcher.js';
import { ActionLog } from './log.js';
import { McpServer } from './mcp.js';
import { socketPath } from './socket.js';
import { createTools } from './tools.js';
import { View } from './view.js';

const SRC = path.resolve(import.meta.dirname, '..');
const PAGE = 'ezq://app/renderer/index.html';
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; "
  + "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const BACKGROUND = process.argv.includes('--background'); // started for an agent, without a window
const FIRST_AGENT_MS = 30000;

const { env } = process;
const xdg = (name, fallback) => (path.isAbsolute(env[name] ?? '') ? env[name] : path.join(app.getPath('home'), fallback));
const configHome = xdg('XDG_CONFIG_HOME', '.config');

/** A store path in a unit breaks after a garbage collection, so the path of the running system comes first. */
function findPipewire() {
  const dirs = ['/run/current-system/sw/bin', '/usr/bin', ...(env.PATH ?? '').split(':')];
  const found = dirs.map((dir) => path.join(dir, 'pipewire')).find((file) => path.isAbsolute(file) && fs.existsSync(file));
  if (!found) throw new Error('PipeWire is not installed.');
  return found;
}

app.setName('ezq');
// Electron would put its cache next to the sinks in ~/.config/ezq.
app.setPath('userData', path.join(xdg('XDG_CACHE_HOME', '.cache'), 'ezq'));
protocol.registerSchemesAsPrivileged([{ scheme: 'ezq', privileges: { standard: true, secure: true } }]);

let window = null;
let engine = null;
let log = null;
let view = null;
let mcp = null;
let actions = null;
let ready = null; // the start of the engine
let isWindowWanted = !BACKGROUND;
let stopped = false;
let quitting = false;

/** Serves the renderer and the shared modules, and nothing else. */
function serve(request) {
  const { host, pathname } = new URL(request.url);
  const file = path.join(SRC, path.normalize(decodeURIComponent(pathname)));
  const allowed = ['renderer', 'shared'].some((dir) => file.startsWith(path.join(SRC, dir) + path.sep));
  if (host !== 'app' || !allowed) return new Response('Not found', { status: 404 });
  return net.fetch(pathToFileURL(file).href).then((response) => new Response(response.body, {
    headers: {
      'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
    },
  }), () => new Response('Not found', { status: 404 }));
}

function createWindow() {
  window = new BrowserWindow({
    width: 1180, height: 720, minWidth: 900, minHeight: 560,
    title: 'EZQ',
    backgroundColor: '#15171a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  window.removeMenu();
  const { webContents } = window;
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-navigate', (event) => event.preventDefault());
  const pageGone = () => {
    engine.setAnalyzer([]); // the old page cannot ask for a stop
    view.reset();
  };
  webContents.on('did-start-navigation', pageGone);
  webContents.on('render-process-gone', pageGone);
  for (const event of ['show', 'restore']) window.on(event, () => engine.spectrum.setVisible(true));
  for (const event of ['hide', 'minimize']) window.on(event, () => engine.spectrum.setVisible(false));
  window.on('closed', () => {
    window = null;
    pageGone();
    engine.spectrum.setVisible(true); // it can have been minimized
    if (!quitting) view.closed();
  });
  window.loadURL(PAGE);
}

function showWindow() {
  if (!window) return createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** The app lives while someone uses it: the user through a window, or an agent. */
function quitWhenUnused() { if (!window && !mcp?.agents) app.quit(); }

const send = (channel, ...data) => { if (window && !window.webContents.isDestroyed()) window.webContents.send(channel, ...data); };
const trusted = (event) => event.senderFrame === window?.webContents.mainFrame && event.senderFrame?.url.startsWith('ezq://app/');

function connect(loaded, actions) {
  const calls = {
    getState: () => engine.getState(),
    ...Object.fromEntries(['createSink', 'updateSink', 'deleteSink', 'setDefault', 'savePreset', 'deletePreset', 'undo', 'redo']
      .map((method) => [method, (...args) => actions[method]('window', ...args)])),
  };
  // An error travels as data, because Electron puts "Error invoking remote method" in front of a thrown one.
  ipcMain.handle('ezq:call', async (event, method, ...args) => {
    try {
      if (!trusted(event) || !Object.hasOwn(calls, method)) throw new Error('This call is not allowed.');
      await loaded;
      return { value: await calls[method](...args) };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.on('ezq:setEq', (event, id, eq, preset, edit) => {
    if (!trusted(event)) return;
    try {
      actions.setEq('window', id, eq, preset, { key: edit.key, seq: edit.seq, rev: edit.rev });
    } catch { /* the sink was deleted during a drag */ }
  });
  ipcMain.on('ezq:setAnalyzer', (event, ids) => { if (trusted(event)) engine.setAnalyzer(ids); });
  ipcMain.on('ezq:view', (event, shown, call) => { if (trusted(event)) view.report(shown, call); });
  engine.on('state', (state) => send('ezq:state', state));
  engine.on('spectrum', (frame) => send('ezq:spectrum', frame));
}

async function main() {
  // Electron handles only the first signal. A second one would kill the app in the middle of a change.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => app.quit());
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  protocol.handle('ezq', serve);
  engine = new Engine({
    env,
    configDir: path.join(configHome, 'ezq'),
    dataDir: path.join(xdg('XDG_DATA_HOME', '.local/share'), 'ezq'),
    pluginSource: env.EZQ_PLUGIN ?? path.join(SRC, '../build/ezq_eq.so'),
    launcher: new SystemdLauncher({ env, configHome, pipewire: findPipewire() }),
  });
  const loaded = (async () => engine.load())();
  // The next call tries again after a failure.
  const start = () => {
    ready ??= loaded.then(() => engine.start()).catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  };
  log = new ActionLog(path.join(xdg('XDG_STATE_HOME', '.local/state'), 'ezq/actions.json'));
  log.begin();
  actions = new Actions({ engine, log, ready: start, notify: (text) => send('ezq:notice', text) });
  view = new View({ engine, log, host: { isOpen: () => Boolean(window), show: showWindow, close: () => window.close(), send } });
  start().catch((error) => console.error('EZQ could not start its audio engine:', error)).finally(() => actions.watch());
  connect(loaded, actions);
  if (isWindowWanted) openWindow();
  const tools = createTools({ engine, actions, view, log, ready: start });
  mcp = new McpServer({ file: socketPath(env), tools, version: app.getVersion() });
  mcp.on('agents', () => { if (!mcp.agents) quitWhenUnused(); });
  await mcp.start().catch((error) => console.error('EZQ cannot be used by agents:', error));
  if (BACKGROUND) setTimeout(quitWhenUnused, FIRST_AGENT_MS);
}

/** For the user. An agent goes through its tools. */
function openWindow() { view.show('window').catch(() => {}); } // closed again before it had loaded

if (app.requestSingleInstanceLock({ background: BACKGROUND })) {
  let relaunched = false;
  app.on('second-instance', (_event, _argv, _cwd, { background }) => {
    if (background) return; // ezq-mcp uses the app that runs, or tries again when this one has ended
    if (stopped) {
      if (relaunched) return;
      relaunched = true;
      app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== '--background') }); // starts after this process has ended
    }
    else if (view) openWindow();
    else isWindowWanted = true;
  });
  app.on('window-all-closed', quitWhenUnused);
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', (event) => {
    if (!engine) return;
    event.preventDefault();
    if (stopped) return; // app.exit() below ends the app, also when an agent that leaves asks to quit again
    stopped = true;
    mcp?.stop();
    log?.save();
    // A change can still wait for the start.
    Promise.resolve(ready).catch(() => {}).then(() => actions.idle()).then(() => engine.stop()).catch((error) => console.error(error)).finally(() => {
      log?.end(); // with what was still under way
      app.exit();
    });
  });
  app.whenReady().then(main).catch((error) => {
    console.error(error);
    app.exit(1);
  });
} else app.quit();
