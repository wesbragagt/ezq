import { spawn } from 'node:child_process';
import net from 'node:net';

/** A small MCP client on a duplex pair of streams. */
export class Client {
  #next = 1;
  #waiting = new Map();
  #buffer = '';
  messages = [];

  constructor(output, input) {
    this.input = input;
    this.closed = new Promise((resolve) => output.on('close', resolve));
    output.setEncoding('utf8').on('data', (text) => {
      const lines = (this.#buffer + text).split('\n');
      this.#buffer = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line); // anything that is not protocol fails here
        this.messages.push(message);
        this.#waiting.get(message.id)?.(message);
        this.#waiting.delete(message.id);
        this.onMessage?.(message);
      }
    });
    input.on('error', () => {});
  }

  static connect(file) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(file, () => resolve(Object.assign(new Client(socket, socket), { socket })));
      socket.once('error', reject);
    });
  }

  static spawn(command, args, env) {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const client = Object.assign(new Client(child.stdout, child.stdin), { child, stderr: '' });
    child.stderr.setEncoding('utf8').on('data', (text) => { client.stderr += text; });
    client.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
    return client;
  }

  raw(text) { this.input.write(text); }

  /** The next message that has no id to match. */
  next() { return new Promise((resolve) => { this.onMessage = (message) => { this.onMessage = null; resolve(message); }; }); }

  send(method, params, id = this.#next++) {
    const answer = new Promise((resolve) => this.#waiting.set(id, resolve));
    this.raw(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return answer;
  }

  notify(method, params) { this.raw(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); }

  async initialize(name = 'test', protocolVersion = '2025-11-25') {
    const { result } = await this.send('initialize', { protocolVersion, capabilities: {}, clientInfo: { name, version: '1' } });
    this.notify('notifications/initialized');
    return result;
  }

  /** The result of a tool, or an Error with its message. */
  async tool(name, args) {
    const { result, error } = await this.send('tools/call', { name, arguments: args });
    if (error) throw new Error(`protocol error: ${error.message}`);
    if (result.isError) throw new Error(result.content[0].text);
    return result.structuredContent;
  }
}
