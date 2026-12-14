import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, ToolListChangedNotificationSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { LiveServer, watchProfileFile, type Served } from '../src/live.ts';
import { Standby } from '../src/standby.ts';

const until = async (check: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const text = (r: unknown) => (r as CallToolResult).content.map((c) => (c.type === 'text' ? c.text : '')).join('');

/** A generation with one tool per name; `slow` waits for `release`, sending progress first. */
function generation(fingerprint: string, tools: string[], hooks: { release?: Promise<void>; closed?: string[] } = {}): Served {
  return {
    fingerprint,
    names: tools,
    create: (standby) => {
      const server = new McpServer({ name: fingerprint, version: '0' });
      standby.attach(server);
      for (const name of tools) server.registerTool(name, { description: name }, async () => ({ content: [{ type: 'text', text: `${name} from ${fingerprint}` }] }));
      server.registerTool('slow', { description: 'waits' }, async (extra) => {
        const token = extra._meta?.progressToken;
        if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 2 } });
        await hooks.release;
        return { content: [{ type: 'text', text: `slow from ${fingerprint}` }] };
      });
      server.registerTool('confirm', { description: 'asks', inputSchema: { q: z.string() } }, async ({ q }) => {
        const answer = await server.server.elicitInput({ mode: 'form', message: q, requestedSchema: { type: 'object', properties: {} } });
        return { content: [{ type: 'text', text: answer.action }] };
      });
      server.server.onclose = () => hooks.closed?.push(fingerprint);
      return server;
    },
  };
}

async function connect(live: LiveServer): Promise<{ client: Client; changed: () => number }> {
  const client = new Client({ name: 'test-client', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changed++;
  });
  client.setRequestHandler(ElicitRequestSchema, async (request) => ({ action: request.params.message === 'yes?' ? 'accept' : 'decline', content: {} }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([live.server.connect(b), client.connect(a)]);
  return { client, changed: () => changed };
}

describe('live profile reload', () => {
  const dirs: string[] = [];
  after(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it('switches to a new reading in one step, and keeps the current one when the file is the same or unusable', async () => {
    const closed: string[] = [];
    let next: () => Promise<Served> = async () => generation('one', ['a'], { closed });
    const live = new LiveServer({ instructions: 'Use the tools.', first: generation('one', ['a'], { closed }), read: () => next(), standby: new Standby(), drainMs: 1_000 });
    const { client, changed } = await connect(live);
    const names = async () => (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(await names(), ['a', 'confirm', 'slow']);
    assert.match(client.getInstructions() ?? '', /^Use the tools\.\nThe integrations follow .* profile file while it runs/);
    assert.equal(await live.reload(), 'unchanged');
    next = async () => {
      throw new Error('not valid JSON');
    };
    assert.equal(await live.reload(), 'kept');
    assert.deepEqual(await names(), ['a', 'confirm', 'slow']);
    const seen = changed();
    next = async () => generation('two', ['b'], { closed });
    assert.equal(await live.reload(), 'reloaded');
    assert.deepEqual(await names(), ['b', 'confirm', 'slow']);
    assert.equal(text(await client.callTool({ name: 'b', arguments: {} })), 'b from two');
    await until(() => changed() > seen, 'tools/list_changed');
    await until(() => closed.includes('one'), 'the first generation to close');
    assert.deepEqual(closed, ['one']);
    await client.close();
    await until(() => closed.includes('two'), 'the last generation to close with the client');
  });

  it('lets a running call finish on its own generation, passing progress and questions through', async () => {
    let release!: () => void;
    const closed: string[] = [];
    const first = generation('one', ['a'], { release: new Promise<void>((r) => (release = r)), closed });
    const live = new LiveServer({ instructions: '', first, read: async () => generation('two', ['b'], { closed }), standby: new Standby(), drainMs: 5_000 });
    const { client } = await connect(live);
    await client.listTools();
    const progress: number[] = [];
    const running = client.callTool({ name: 'slow', arguments: {} }, undefined, { onprogress: (p) => progress.push(p.progress) });
    await until(() => progress.length > 0, 'progress');
    assert.equal(await live.reload(), 'reloaded');
    assert.equal(closed.length, 0, 'the first generation waits for its call');
    release();
    assert.equal(text(await running), 'slow from one');
    await until(() => closed.includes('one'), 'the first generation to close');
    assert.equal(text(await client.callTool({ name: 'confirm', arguments: { q: 'yes?' } })), 'accept');
    assert.equal(text(await client.callTool({ name: 'confirm', arguments: { q: 'no?' } })), 'decline');
    await client.close();
  });

  it('starts one generation however often the client says it is initialized, and never sends a request to a retired one', async () => {
    let built = 0;
    const counted = (served: Served): Served => ({ ...served, create: (standby) => (built++, served.create(standby)) });
    let n = 0;
    const live = new LiveServer({ instructions: '', first: counted(generation('g0', ['a'])), read: async () => counted(generation(`g${++n}`, ['a'])), standby: new Standby(), drainMs: 5_000 });
    const { client } = await connect(live);
    await client.listTools();
    await client.notification({ method: 'notifications/initialized' });
    await client.listTools();
    assert.equal(built, 1);
    // Calls racing the switches all land on a generation that is still open.
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      calls.push(client.callTool({ name: 'a', arguments: {} }));
      if (i % 4 === 0) calls.push(live.reload());
    }
    const results = await Promise.allSettled(calls);
    assert.deepEqual(results.filter((r) => r.status === 'rejected'), []);
    await client.close();
  });

  it('keeps standby across generations', async () => {
    const standby = new Standby(true);
    const live = new LiveServer({ instructions: '', first: generation('one', ['a']), read: async () => generation('two', ['b']), standby, drainMs: 1_000 });
    const { client } = await connect(live);
    const names = async () => (await client.listTools()).tools.map((t) => t.name);
    assert.deepEqual(await names(), []);
    assert.equal(await live.reload(), 'reloaded');
    assert.deepEqual(await names(), [], 'the new generation stands by too');
    standby.set(false);
    await until(async () => (await names()).includes('b'), 'the tools to come back');
    await client.close();
  });

  it('serves edits to the profile file from the command line, refusing one that would leave the environment empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-live-cli-'));
    dirs.push(dir);
    await mkdir(join(dir, 'pro-tool-call'), { recursive: true });
    const file = join(dir, 'pro-tool-call', 'integrations.json');
    // Loopback only: nothing listens there, so listing the tools fails at once.
    const plain = (name: string, port: number) => ({ [name]: { mcpTools: { url: `https://127.0.0.1:${port}/mcp` }, mcpMode: 'plain', auth: { type: 'none' } } });
    const profile = (integrations: object, environments: object) => JSON.stringify({ integrations, environments });
    await writeFile(file, profile(plain('alpha', 9), { work: 'alpha' }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
      env: { PATH: process.env['PATH'] ?? '', HOME: dir, XDG_CONFIG_HOME: dir, PTC_ENV: 'work' },
      stderr: 'pipe',
    });
    let log = '';
    transport.stderr?.on('data', (d) => (log += String(d)));
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    try {
      const connects = async () => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.endsWith('__connect')).sort().join(',');
      assert.equal(await connects(), 'alpha__connect');
      await writeFile(file, profile({ ...plain('alpha', 9), ...plain('beta', 10) }, { work: 'alpha, beta' }));
      await until(async () => (await connects()) === 'alpha__connect,beta__connect', 'beta');
      // The environment this server runs is gone from the file: kept as it was.
      await writeFile(file, profile(plain('gamma', 11), { home: 'gamma' }));
      await until(() => /it would load nothing/.test(log), 'the refusal');
      assert.equal(await connects(), 'alpha__connect,beta__connect');
      await writeFile(file, '{ "integrations": ');
      await until(() => /not valid JSON/.test(log), 'the broken file');
      assert.equal(await connects(), 'alpha__connect,beta__connect');
      // An environment naming an integration the file doesn't have would stop the server at its next start.
      await writeFile(file, profile(plain('alpha', 9), { work: 'alpha, nowhere' }));
      await until(() => /environment work/.test(log), 'the environment check');
      assert.equal(await connects(), 'alpha__connect,beta__connect');
      await rm(file);
      await until(() => /is missing/.test(log), 'the missing file');
      assert.equal(await connects(), 'alpha__connect,beta__connect');
    } finally {
      await client.close();
    }
  });

  it('reloads once after several quick writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-live-'));
    dirs.push(dir);
    const file = join(dir, 'integrations.json');
    let calls = 0;
    const stop = watchProfileFile(file, () => calls++, { intervalMs: 20, settleMs: 200 });
    try {
      for (let i = 0; i < 3; i++) {
        await writeFile(file, `{"n": ${i}}`);
        await new Promise((r) => setTimeout(r, 40));
      }
      await until(() => calls > 0, 'a reload');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(calls, 1);
    } finally {
      stop();
    }
  });
});
