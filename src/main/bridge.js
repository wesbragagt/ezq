// ezq-mcp: connects an MCP client on stdin and stdout to the app, and starts the app when it does not run.
// stdout belongs to the protocol, so messages for people go to stderr.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { socketPath } from './socket.js';

const START_MS = 20000;
const RETRY_MS = 100;

const { env, stdin, stdout } = process;
const file = socketPath(env);
let unanswered = []; // what the client sent before the app's first answer
let stopped = false;
let started = false;

function fail(message) {
  process.stderr.write(`ezq-mcp: ${message}\n`);
  process.exit(1);
}

const connect = () => new Promise((resolve, reject) => {
  const socket = net.connect({ path: file, allowHalfOpen: true }, () => resolve(socket.off('error', reject)));
  socket.once('error', reject);
});

function startApp() {
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    fail('EZQ is not running, and it cannot start here because neither DISPLAY nor WAYLAND_DISPLAY is set. Open EZQ and try again.');
  }
  // EZQ_COMMAND is set by the package. A checkout runs this file with the Electron of its dev shell.
  const [command, ...args] = env.EZQ_COMMAND ? [env.EZQ_COMMAND] : ['electron', fileURLToPath(new URL('../..', import.meta.url))];
  const { ELECTRON_RUN_AS_NODE, ...rest } = env;
  const app = spawn(command, [...args, '--background'], { env: { ...rest, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` }, cwd: '/', detached: true, stdio: 'ignore' });
  app.on('error', (error) => fail(`EZQ could not start: ${error.message}`));
  // It ends with 0 when another EZQ runs already, or when an agent that came and left was its only one.
  app.on('exit', (code, signal) => {
    started = false;
    if (code || signal) fail(`EZQ could not start (${signal ?? `exit code ${code}`}). Run "ezq" in a terminal to see why.`);
  });
  app.unref();
}

/** Resolves to true when the app closed the connection before it answered anything, as an app does that is about to end. */
const pipe = (socket) => new Promise((resolve) => {
  const forward = (chunk) => {
    unanswered?.push(chunk);
    if (!socket.write(chunk)) stdin.pause();
  };
  const end = () => socket.end();
  socket.on('drain', () => stdin.resume());
  socket.on('error', () => {}); // 'close' follows
  socket.on('data', (chunk) => {
    unanswered = null;
    if (!stdout.write(chunk)) {
      socket.pause();
      stdout.once('drain', () => socket.resume());
    }
  });
  socket.on('end', () => socket.end());
  socket.on('close', () => {
    stdin.off('data', forward);
    stdin.off('end', end);
    stdin.pause();
    resolve(Boolean(unanswered));
  });
  for (const chunk of unanswered) socket.write(chunk);
  if (stopped) end();
  stdin.on('data', forward);
  stdin.on('end', end);
  stdin.resume();
});

stdin.on('end', () => { stopped = true; });
stdin.on('error', () => {});
stdout.on('error', () => process.exit()); // the client is gone

const deadline = Date.now() + START_MS;
for (;;) {
  const socket = await connect().catch((error) => {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) fail(`cannot connect to ${file}: ${error.message}`);
  });
  if (socket) {
    const again = await pipe(socket);
    if (!again) break;
    if (stopped && !unanswered.length) break;
  } else if (!started) {
    started = true;
    startApp();
  }
  if (Date.now() > deadline) fail(`EZQ did not open ${file} in ${START_MS / 1000} seconds.`);
  await sleep(RETRY_MS);
}
if (!stopped) fail('EZQ closed the connection.');
stdout.write('', () => process.exit());
