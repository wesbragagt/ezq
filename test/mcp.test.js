import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '../src/main/mcp.js';
import { problems } from '../src/main/schema.js';
import { Client } from './support/client.js';

const MODERN = '2026-07-28';
const meta = (version = MODERN, more = {}) => ({ _meta: {
  'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'modern', version: '1' }, ...more } });

let dir, server, file;
const calls = [];
const tools = {
  list: [{ name: 'echo', inputSchema: { type: 'object' } }],
  has: (name) => ['echo', 'get_actions', 'slow', 'big'].includes(name),
  async call(name, args, { by, signal }) {
    calls.push([name, args, by]);
    if (args.fail) throw new Error('It did not work.');
    if (name === 'get_actions') await new Promise((resolve) => { signal.addEventListener('abort', () => { calls.push('aborted'); resolve(); }); });
    if (name === 'slow') { await sleep(150); calls.push('slow done'); }
    if (name === 'big') return { text: 'x'.repeat(1e7) };
    return { args, by };
  },
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ezq-mcp-'));
  file = path.join(dir, 'ezq/mcp.sock');
  server = new McpServer({ file, tools, version: '9.9' });
  await server.start();
});
after(() => {
  server.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
const connect = () => Client.connect(file);

test('the socket is private, and one that a crash left behind is replaced', async () => {
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const stale = path.join(dir, 'stale/mcp.sock');
  fs.mkdirSync(path.dirname(stale), { mode: 0o755 });
  fs.writeFileSync(stale, '');
  const other = new McpServer({ file: stale, tools, version: '1' });
  await other.start();
  const client = await Client.connect(stale);
  assert.deepEqual((await client.send('ping')).result, {});
  other.stop();
  await client.closed;
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.statSync(path.dirname(stale)).mode & 0o777, 0o700);
});

test('initialize agrees on a version', async () => {
  for (const [asked, given] of [['2025-11-25', '2025-11-25'], ['2025-06-18', '2025-06-18'], ['2024-11-05', '2024-11-05'], ['1999-01-01', '2025-11-25'], [MODERN, '2025-11-25']]) {
    const client = await connect();
    const result = await client.initialize('x', asked);
    assert.equal(result.protocolVersion, given);
    assert.deepEqual([result.capabilities, result.serverInfo.name, result.serverInfo.version], [{ tools: {} }, 'ezq', '9.9']);
    assert.deepEqual((await client.send('tools/list')).result, { tools: tools.list });
    client.socket.destroy();
  }
});

test('the current version works without a handshake', async () => {
  const client = await connect();
  const { result } = await client.send('server/discover', meta());
  assert.deepEqual([result.resultType, result.supportedVersions[0], result.capabilities, result.cacheScope], ['complete', MODERN, { tools: {} }, 'public']);
  assert.ok(result.ttlMs > 0 && result._meta['io.modelcontextprotocol/serverInfo'].name === 'ezq');
  const list = (await client.send('tools/list', meta())).result;
  assert.deepEqual([list.tools, list.resultType, list.cacheScope], [tools.list, 'complete', 'public']);
  const call = (await client.send('tools/call', { ...meta(), name: 'echo' })).result;
  assert.deepEqual([call.resultType, call.structuredContent.by], ['complete', 'agent:modern']);

  const { error } = await client.send('tools/list', meta('2099-01-01'));
  assert.deepEqual([error.code, error.data.requested, error.data.supported[0]], [-32022, '2099-01-01', MODERN]);
  assert.equal((await client.send('tools/list', meta(MODERN, { 'io.modelcontextprotocol/clientCapabilities': undefined }))).error.code, -32602);
  assert.equal((await client.send('ping', meta())).error.code, -32601);
  assert.equal((await client.send('tools/list')).error.code, -32602, 'one request does not vouch for the next');

  const ack = client.next();
  const listening = client.send('subscriptions/listen', { ...meta(), notifications: { toolsListChanged: true } }, 'sub');
  assert.deepEqual(await ack, { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': 'sub' }, notifications: {} } });
  client.socket.end();
  assert.equal((await listening).result.resultType, 'complete');
});

test('wrong messages get the right error, and the connection goes on', async () => {
  const client = await connect();
  const raw = async (text) => { const answer = client.next(); client.raw(`${text}\n`); return answer; };
  const code = async (text) => { const { id, error } = await raw(text); return [id, error.code]; };
  assert.deepEqual(await code('{nope'), [undefined, -32700]);
  assert.deepEqual(await code('5'), [undefined, -32600]);
  assert.deepEqual(await code('null'), [undefined, -32600]);
  assert.deepEqual(await code('[]'), [undefined, -32600]);
  assert.deepEqual(await code('{"id":1,"method":"ping"}'), [1, -32600]);
  assert.deepEqual(await code('{"jsonrpc":"2.0","id":2}'), [2, -32600]);
  assert.deepEqual(await code('{"jsonrpc":"2.0","id":null,"method":"ping"}'), [undefined, -32600]);
  assert.deepEqual(await code('{"jsonrpc":"2.0","id":3,"method":"tools/list"}'), [3, -32602]);
  assert.deepEqual(await code('{"jsonrpc":"2.0","id":4,"method":"initialize","params":{}}'), [4, -32602]);
  await client.initialize();
  assert.deepEqual(await code('[{"jsonrpc":"2.0","id":5,"method":"ping"}]'), [undefined, -32600]);
  assert.deepEqual(await code('{"jsonrpc":"2.0","id":6,"method":"nope"}'), [6, -32601]);
  assert.deepEqual(await code('{"jsonrpc":"2.0","id":7,"method":"ping","params":[1]}'), [7, -32602]);
  assert.equal((await client.send('tools/call', { name: 'nope' })).error.code, -32602);
  assert.equal((await client.send('tools/call', { name: 'echo', arguments: [] })).error.code, -32602);
  assert.equal((await client.send('tools/list', { cursor: 'x' })).error.code, -32602);

  const { error } = await raw(`{"jsonrpc":"2.0","id":8,"method":"${'x'.repeat(700000)}"}`);
  assert.match(error.message, /at most 262144/);
  const count = client.messages.length;
  client.raw('\n\r\n{"jsonrpc":"2.0","method":"notifications/what"}\n{"jsonrpc":"2.0","id":9,"result":{}}\n');
  assert.deepEqual((await client.send('ping', undefined, 'last')).result, {});
  assert.equal(client.messages.length, count + 1, 'one error for the long line, and silence for notifications and responses');
  client.socket.destroy();
});

test('batches exist in 2025-03-26 only', async () => {
  const client = await connect();
  await client.initialize('x', '2025-03-26');
  const answer = client.next();
  client.raw('[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/x"},{"jsonrpc":"2.0","id":2,"method":"nope"}]\n');
  assert.deepEqual((await answer).map((m) => [m.id, m.error?.code]), [[1, undefined], [2, -32601]]);
  const large = client.next();
  client.raw(`${JSON.stringify(Array.from({ length: 40 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'slow' } })))}\n`);
  assert.deepEqual((await large).map((m) => [m.id, m.error?.code]), Array.from({ length: 40 }, (_, id) => [id, id < 32 ? undefined : -32600]));
  client.socket.destroy();
});

test('messages can arrive in any pieces', async () => {
  const client = await connect();
  await client.initialize('Zoë');
  const bytes = Buffer.from('{"jsonrpc":"2.0","id":"p","method":"tools/call","params":{"name":"echo","arguments":{"text":"Küche 🎧"}}}\n');
  const answer = client.next();
  for (const byte of bytes) { client.socket.write(Buffer.from([byte])); await new Promise(setImmediate); }
  assert.deepEqual((await answer).result.structuredContent, { args: { text: 'Küche 🎧' }, by: 'agent:Zoë' });
  client.socket.destroy();
});

test('results carry text and structured content, and a failure is a result', async () => {
  const client = await connect();
  await client.initialize('a\nb');
  const { result } = await client.send('tools/call', { name: 'echo', arguments: { a: 1 } });
  assert.deepEqual(result.structuredContent, { args: { a: 1 }, by: 'agent:a b' });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const failed = (await client.send('tools/call', { name: 'echo', arguments: { fail: true } })).result;
  assert.deepEqual([failed.isError, failed.content[0].text], [true, 'It did not work.']);
  client.socket.destroy();
});

test('a waiting call does not block others, and can be cancelled', async () => {
  const client = await connect();
  await client.initialize();
  let answered = false;
  client.send('tools/call', { name: 'get_actions' }, 'wait').then(() => { answered = true; });
  assert.deepEqual((await client.send('ping')).result, {});
  assert.equal((await client.send('ping', {}, 'wait')).error.code, -32600, 'the id is in use');
  client.send('tools/call', { name: 'get_actions' }, 'wait2').then(() => { answered = true; });
  await client.send('ping');
  answered = false;
  calls.length = 0;
  client.notify('notifications/cancelled', { requestId: 'wait2' });
  client.notify('notifications/cancelled', { requestId: 'unknown' });
  client.notify('notifications/cancelled');
  await client.send('ping');
  await sleep(20);
  assert.deepEqual([calls, answered], [['aborted'], false]);
  client.socket.destroy();
});

test('a client that ends its side gets its answers, and one that vanishes breaks nothing', async () => {
  const polite = await connect();
  polite.send('initialize', { protocolVersion: '2025-11-25' });
  const answer = polite.send('tools/call', { name: 'slow' });
  const wait = polite.send('tools/call', { name: 'get_actions' });
  polite.socket.end();
  assert.ok((await answer).result && (await wait).result);
  await polite.closed;

  const rude = await connect();
  await rude.initialize();
  calls.length = 0;
  rude.send('tools/call', { name: 'slow' });
  rude.send('tools/call', { name: 'get_actions' });
  rude.raw('{"jsonrpc":"2.0","id":');
  await sleep(30);
  assert.equal(server.agents > 0, true);
  rude.socket.destroy();
  await sleep(250);
  assert.ok(calls.includes('slow done') && calls.includes('aborted'), 'what began is finished');
  const other = await connect();
  assert.deepEqual((await other.send('ping')).result, {});
  other.socket.destroy();
  await sleep(20);
  assert.equal(server.agents, 0);
});

test('a client that asks too much is limited, and one that does not read must catch up first', async () => {
  const greedy = await connect();
  await greedy.initialize();
  const answers = Array.from({ length: 40 }, () => greedy.send('tools/call', { name: 'slow' }));
  assert.equal((await Promise.all(answers)).filter((a) => a.error?.code === -32600).length, 8);
  const { result } = await greedy.send('tools/call', { name: 'big' }); // far more than the limit for unread answers
  assert.equal(result.structuredContent.text.length, 1e7);
  assert.deepEqual((await greedy.send('ping')).result, {});
  greedy.socket.destroy();

  const slow = await connect();
  await slow.initialize();
  slow.socket.pause();
  calls.length = 0;
  const big = [];
  for (let i = 0; i < 6; i++) { big.push(slow.send('tools/call', { name: 'big' })); await sleep(40); }
  assert.equal(calls.length, 1, 'no more requests while the first answer is unread');
  assert.equal(server.agents, 1);
  slow.socket.resume();
  assert.equal((await Promise.all(big)).every((a) => a.result.structuredContent.text.length === 1e7), true);
  slow.socket.destroy();

  const deaf = await connect();
  await deaf.initialize();
  deaf.socket.pause();
  deaf.send('tools/call', { name: 'big' });
  await sleep(50);
  deaf.socket.destroy();
  await sleep(50);
  assert.equal(server.agents, 0, 'one that leaves without reading is gone');
});

test('arguments are checked with messages that name the way out', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['sink'], properties: {
    sink: { type: ['string', 'null'], minLength: 1, maxLength: 5 }, n: { type: 'integer', minimum: 1, maximum: 9 }, kind: { type: 'string', enum: ['a', 'b'] },
    color: { type: 'string', pattern: '^#[0-9a-f]{6}$' },
    list: { type: 'array', maxItems: 2, items: { type: 'object', properties: { freq: { type: 'number', minimum: 20, maximum: 20000 } } } } } };
  assert.deepEqual(problems(schema, { sink: null, n: 3, kind: 'a', color: '#aabbcc', list: [{ freq: 20 }] }), []);
  const only = (value) => { const found = problems(schema, { sink: 'x', ...value }); assert.equal(found.length, 1, found.join()); return found[0]; };
  assert.equal(problems(schema, {})[0], 'sink is required.');
  assert.equal(only({ n: 10 }), 'n must be at most 9, not 10.');
  assert.equal(only({ n: 1.5 }), 'n must be integer, not number.');
  assert.equal(only({ n: '3' }), 'n must be integer, not string.');
  assert.equal(only({ sink: '' }), 'sink must not be empty.');
  assert.equal(only({ sink: 'abcdef' }), 'sink can have at most 5 characters.');
  assert.equal(only({ kind: 'c' }), 'kind must be one of: a, b.');
  assert.match(only({ color: 'red' }), /must match/);
  assert.match(only({ colour: 'red' }), /Unknown argument "colour"\. Known: sink, n, kind, color, list\./);
  assert.match(only({ ['__proto__x']: 1 }), /Unknown/);
  assert.match(only(JSON.parse('{"__proto__": 1}')), /Unknown/);
  assert.equal(only({ list: [{ freq: 20 }, { freq: 5 }] }), 'list[1].freq must be at least 20, not 5.');
  assert.match(only({ list: [1, 2, 3] }), /at most 2 items/);
  assert.match(only({ n: JSON.parse('1e999') }), /at most 9|integer/);
});
