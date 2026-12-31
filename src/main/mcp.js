import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const MODERN = '2026-07-28'; // states version and client in every request
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']; // start with initialize
const VERSIONS = [MODERN, ...LEGACY];
const BATCHES = '2025-03-26'; // the only version that has them
const META = 'io.modelcontextprotocol/';
const MAX_LINE = 256 * 1024;
const MAX_CALLS = 32;
const MAX_UNREAD = 1024 * 1024;
const TOOLS_TTL_MS = 3600000;

const INSTRUCTIONS = 'EZQ makes virtual audio sinks on this computer, each with a parametric EQ. Call get_state first. '
  + 'Keep peak_gain_db at or below 0 to avoid clipping.';

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    Object.assign(this, { code, data });
  }
}
const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const cleanClient = (info) => (typeof info?.name === 'string' && info.name.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 64)) || 'unknown';

/** One client: newline-delimited JSON-RPC, which is the stdio transport of MCP. */
class Session {
  #buffer = '';
  #skipping = false; // inside a line that was too long
  #version = null;
  #client = 'unknown';
  #calls = new Map(); // request id -> { controller, waits, cancelled }
  #unanswered = 0; // lines
  #ended = false; // the client sends no more

  constructor(socket, { tools, version }) {
    Object.assign(this, { socket, tools, version });
    socket.setEncoding('utf8');
    socket.on('data', (text) => this.#read(text));
    socket.on('drain', () => socket.resume());
    socket.on('error', () => {}); // 'close' follows
    // A client may send its calls and close its side at once. It still gets the answers, but nothing waits for news.
    socket.on('end', () => { this.#ended = true; this.#abort(true); this.#finish(); });
    socket.on('close', () => this.#abort());
  }

  #abort(onlyWaits = false) {
    for (const call of this.#calls.values()) if (!onlyWaits || call.waits) call.controller.abort();
  }

  #finish() { if (this.#ended && !this.#unanswered) this.socket.end(); }

  #read(text) {
    const lines = (this.#buffer + text).split('\n');
    this.#buffer = lines.pop();
    for (const line of lines) {
      if (this.#skipping) this.#skipping = false;
      else if (line.length > MAX_LINE) this.#tooLong();
      else if (line.trim()) this.#line(line);
    }
    if (this.#buffer.length > MAX_LINE || this.#skipping) {
      if (!this.#skipping) this.#tooLong();
      this.#skipping = true;
      this.#buffer = '';
    }
  }

  #tooLong() { this.#send({ error: { code: INVALID_REQUEST, message: `A message can have at most ${MAX_LINE} characters.` } }); }

  #send(message) {
    if (!this.socket.writable) return;
    this.socket.write(`${JSON.stringify(Array.isArray(message) ? message : { jsonrpc: '2.0', ...message })}\n`);
    // The client reads slowly or not at all: take no more requests until it has caught up.
    if (this.socket.writableLength > MAX_UNREAD) this.socket.pause();
  }

  async #line(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.#send({ error: { code: -32700, message: 'This line is not JSON.' } });
      return;
    }
    this.#unanswered++;
    if (Array.isArray(message) && message.length && this.#version === BATCHES) {
      const answers = (await Promise.all(message.map((one) => this.#answer(one)))).filter(Boolean);
      if (answers.length) this.#send(answers.map((answer) => ({ jsonrpc: '2.0', ...answer })));
    } else {
      const answer = await this.#answer(message);
      if (answer) this.#send(answer);
    }
    this.#unanswered--;
    this.#finish();
  }

  /** Null for a message that gets no answer. */
  async #answer(message) {
    const id = message?.id;
    const hasId = typeof id === 'string' || Number.isInteger(id);
    const fail = (error) => ({ ...(hasId && { id }), error: { code: error.code, message: error.message, ...(error.data && { data: error.data }) } });
    if (!isObject(message) || message.jsonrpc !== '2.0') return fail(new RpcError(INVALID_REQUEST, 'This is not a JSON-RPC 2.0 message.'));
    if (typeof message.method !== 'string') {
      const isResponse = 'result' in message || 'error' in message;
      return isResponse ? null : fail(new RpcError(INVALID_REQUEST, 'The method is missing.'));
    }
    if (!('id' in message)) {
      if (message.method === 'notifications/cancelled') this.#cancel(message.params?.requestId);
      return null;
    }
    if (!hasId) return fail(new RpcError(INVALID_REQUEST, 'The id must be a string or an integer.'));
    if (this.#calls.has(id)) return fail(new RpcError(INVALID_REQUEST, 'A request with this id is still running.'));
    if (this.#calls.size >= MAX_CALLS) return fail(new RpcError(INVALID_REQUEST, `At most ${MAX_CALLS} requests can run at once.`));
    const call = { controller: new AbortController(), waits: false, cancelled: false };
    this.#calls.set(id, call);
    try {
      const result = await this.#request(id, message.method, message.params ?? {}, call);
      return call.cancelled ? null : { id, result };
    } catch (error) {
      if (call.cancelled) return null;
      if (error instanceof RpcError) return fail(error);
      console.error('EZQ could not answer an agent:', error);
      return fail(new RpcError(-32603, 'EZQ has an internal error.'));
    } finally {
      this.#calls.delete(id);
    }
  }

  #cancel(id) {
    const call = this.#calls.get(id);
    if (!call) return;
    call.cancelled = true;
    call.controller.abort();
  }

  async #request(id, method, params, call) {
    if (!isObject(params)) throw new RpcError(INVALID_PARAMS, 'params must be an object.');
    const serverInfo = { name: 'ezq', title: 'EZQ', version: this.version };
    const requested = params._meta?.[`${META}protocolVersion`];
    const isModern = requested !== undefined;
    if (isModern) {
      if (!VERSIONS.includes(requested)) throw new RpcError(-32022, 'Unsupported protocol version', { supported: VERSIONS, requested: String(requested) });
      if (!isObject(params._meta[`${META}clientCapabilities`])) throw new RpcError(INVALID_PARAMS, `_meta needs ${META}clientCapabilities.`);
    } else if (method === 'initialize') {
      const { protocolVersion, clientInfo } = params;
      if (typeof protocolVersion !== 'string') throw new RpcError(INVALID_PARAMS, 'protocolVersion must be a string.');
      this.#version = LEGACY.includes(protocolVersion) ? protocolVersion : LEGACY[0];
      this.#client = cleanClient(clientInfo);
      return { protocolVersion: this.#version, capabilities: { tools: {} }, serverInfo, instructions: INSTRUCTIONS };
    } else if (method === 'ping') return {};
    else if (!this.#version) {
      throw new RpcError(INVALID_PARAMS, `Send initialize first, or put ${META}protocolVersion and ${META}clientCapabilities in _meta. Versions: ${VERSIONS.join(', ')}.`);
    }

    // A modern request stands alone, so nothing is remembered from it.
    const client = isModern ? cleanClient(params._meta[`${META}clientInfo`]) : this.#client;
    const complete = (result) => (isModern ? { ...result, resultType: 'complete', _meta: { ...result._meta, [`${META}serverInfo`]: serverInfo } } : result);
    const cacheable = isModern && { ttlMs: TOOLS_TTL_MS, cacheScope: 'public' };
    if (method === 'tools/call') return complete(await this.#call(params, `agent:${client}`, call));
    if (method === 'tools/list') {
      if (params.cursor !== undefined) throw new RpcError(INVALID_PARAMS, 'This cursor is not valid: the list has one page.');
      return complete({ tools: this.tools.list, ...cacheable });
    }
    if (isModern && method === 'server/discover') {
      return complete({ supportedVersions: VERSIONS, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...cacheable });
    }
    if (isModern && method === 'subscriptions/listen') {
      // The tools never change, so no kind of notification is granted. The stream stays open as the client expects.
      const _meta = { [`${META}subscriptionId`]: id };
      this.#send({ method: 'notifications/subscriptions/acknowledged', params: { _meta, notifications: {} } });
      call.waits = true;
      const { signal } = call.controller;
      if (!signal.aborted && !this.#ended) await new Promise((resolve) => { signal.addEventListener('abort', resolve); });
      return complete({ _meta });
    }
    throw new RpcError(NO_METHOD, `Unknown method: ${method.slice(0, 80)}`);
  }

  async #call({ name, arguments: args = {} }, by, call) {
    if (typeof name !== 'string' || !this.tools.has(name)) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${String(name).slice(0, 80)}`);
    if (!isObject(args)) throw new RpcError(INVALID_PARAMS, 'arguments must be an object.');
    call.waits = name === 'get_actions';
    if (call.waits && this.#ended) call.controller.abort();
    try {
      const result = await this.tools.call(name, args, { by, signal: call.controller.signal });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], structuredContent: { error: error.message }, isError: true };
    }
  }

  stop() {
    this.#abort();
    // The answers of what just ended go out first.
    setImmediate(() => this.socket.destroySoon());
  }
}

/** Serves MCP on a Unix socket that only this user can open. Emits 'agents' when a client comes or goes. */
export class McpServer extends EventEmitter {
  #sessions = new Set();
  #server = null;

  constructor({ file, tools, version }) {
    super();
    Object.assign(this, { file, tools, version });
  }

  get agents() { return this.#sessions.size; }

  /** Only the one instance of the app may call this: it replaces a socket that a crash left behind. */
  async start() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    fs.rmSync(this.file, { force: true });
    this.#server = net.createServer({ allowHalfOpen: true }, (socket) => {
      const session = new Session(socket, this);
      this.#sessions.add(session);
      socket.on('close', () => {
        this.#sessions.delete(session);
        this.emit('agents');
      });
      this.emit('agents');
    });
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.file, resolve);
    });
    this.#server.on('error', (error) => console.error('EZQ could not accept an agent:', error));
  }

  /** Removes the socket at once, so the next client starts a new app. */
  stop() {
    this.#server?.close();
    for (const session of this.#sessions) session.stop();
  }
}
