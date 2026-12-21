/**
 * A profile reload keeps what it doesn't change: two local servers (test/fixtures/stdio-mcp-server.ts) behind a live
 * server; an edit to one starts that one again and leaves the other running, its tools listed as they were.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { activate } from '../src/activation.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { LiveServer, type Served } from '../src/live.ts';
import { ConnectionPool, integrationSignature } from '../src/pool.ts';
import { PlainMcpClient } from '../src/plain-client.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { Standby } from '../src/standby.ts';
import type { Bridge } from '../src/bridge.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/stdio-mcp-server.ts', import.meta.url));
/** Profiles as the server loads them: local servers get their command line from activation. */
const activated = (raw: unknown) => activate(parseProfiles(raw), {}).profiles;
const textOf = (result: CallToolResult): string => result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
const answer = (result: CallToolResult): string => /<tool-result>\n([\s\S]*?)\n<\/tool-result>/.exec(textOf(result))?.[1] ?? textOf(result);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (check: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
};

let dir: string;
let config: Config;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-reuse-'));
  config = loadConfig({ PTC_CREDENTIALS_DIR: join(dir, 'credentials') });
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const profileWith = (otherArgs: string[]) =>
  activated({
    agents: {
      kept: { mcpMode: 'plain', mcpTools: { command: process.execPath, args: [FIXTURE, 'kept'] } },
      edited: { mcpMode: 'plain', mcpTools: { command: process.execPath, args: [FIXTURE, ...otherArgs] } },
    },
  });

describe('reusing integrations across reloads', () => {
  it('keeps the local server of an unchanged integration running and starts the edited one again', async () => {
    const pool = new ConnectionPool();
    const served = (fingerprint: string, args: string[]): Served => ({
      fingerprint,
      names: ['kept', 'edited'],
      create: (standby) => createServer(config, profileWith(args), { standby, pool }),
    });
    let next = served('two', ['v2']);
    const live = new LiveServer({ instructions: '', first: served('one', ['v1']), read: async () => next, standby: new Standby(), drainMs: 1_000 });
    const client = new Client({ name: 'reuse', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([live.server.connect(b), client.connect(a)]);
    const call = async (name: string) => JSON.parse(answer((await client.callTool({ name, arguments: {} }, CallToolResultSchema, { timeout: 30_000 })) as CallToolResult));
    try {
      const listed = async (): Promise<boolean> => {
        const names = (await client.listTools()).tools.map((t) => t.name);
        return names.includes('kept__whoami') && names.includes('edited__whoami');
      };
      await until(listed, 'the tools');
      const kept = (await call('kept__whoami')).pid as number;
      const edited = await call('edited__whoami');
      assert.deepEqual(edited.args, ['v1']);

      const listings: string[] = [];
      const listTools = PlainMcpClient.prototype.listTools;
      PlainMcpClient.prototype.listTools = function (this: PlainMcpClient) {
        listings.push(this.endpoint.url);
        return listTools.call(this);
      };
      try {
        assert.equal(await live.reload(), 'reloaded');
        await until(() => listings.length > 0, 'the edited integration to be listed');
        await new Promise((r) => setTimeout(r, 200));
      } finally {
        PlainMcpClient.prototype.listTools = listTools;
      }
      assert.equal(listings.length, 1, `only the edited integration is listed again: ${listings.join(', ')}`);
      // Listed at once: the kept site's list came with its connection, and the edited one is listed again.
      await until(listed, 'the tools after the reload');
      assert.equal((await call('kept__whoami')).pid, kept, 'the unchanged server kept running');
      const again = await call('edited__whoami');
      assert.deepEqual(again.args, ['v2']);
      assert.notEqual(again.pid, edited.pid);
      await until(() => !alive(edited.pid), 'the edited server’s earlier process to stop');
      assert.ok(alive(kept));

      // A reload that drops an integration stops its server.
      next = {
        fingerprint: 'three',
        names: ['edited'],
        create: (standby) => createServer(config, activated({ agents: { edited: { mcpMode: 'plain', mcpTools: { command: process.execPath, args: [FIXTURE, 'v2'] } } } }), { standby, pool }),
      };
      assert.equal(await live.reload(), 'reloaded');
      await until(() => !alive(kept), 'the dropped server to stop');
      assert.ok(alive(again.pid));
    } finally {
      await client.close();
    }
  });
});

describe('connection pool', () => {
  const bridge = (closed: string[], name: string) => ({ bridge: Promise.resolve({ close: async () => void closed.push(name) } as unknown as Bridge), at: 0 });

  it('closes a connection once no server claims its signature', async () => {
    const pool = new ConnectionPool();
    const closed: string[] = [];
    const first = {};
    const second = {};
    pool.claim(first, ['s1', 's2']);
    pool.connections.set(ConnectionPool.key('s1', 'a', undefined), bridge(closed, 'a'));
    pool.connections.set(ConnectionPool.key('s2', 'b', 'site'), bridge(closed, 'b'));
    pool.claim(second, ['s1', 's3']);
    pool.release(first);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(closed, ['b']);
    assert.deepEqual([...pool.connections.keys()], [ConnectionPool.key('s1', 'a', undefined)]);
    pool.release(second);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(closed, ['b', 'a']);
  });

  it('asks the newest server for the workspace folder', async () => {
    const pool = new ConnectionPool();
    const first = {};
    pool.claim(first, [], async () => '/one');
    pool.claim({}, [], async () => '/two');
    assert.equal(await pool.workspaceFolder(), '/two');
  });

  it('keeps the workspace folder given to a server that had already claimed a signature', async () => {
    const pool = new ConnectionPool();
    const owner = {};
    pool.claim(owner, ['s1']);
    pool.claim(owner, ['s1', 's2'], async () => '/w');
    assert.equal(await pool.workspaceFolder(), '/w');
  });

  it('gives an integration the same signature for the same profile and settings, another when either changes', () => {
    const read = (url: string) =>
      parseProfiles({ agents: { mon: { mcpMode: 'plain', mcpTools: { url }, auth: { type: 'none' }, sites: ['a.example.com', 'b.example.com'] } } }).integrations.get('mon')!;
    const same = integrationSignature(read('https://mcp.example.com/mcp'), config);
    assert.equal(integrationSignature(read('https://mcp.example.com/mcp'), config), same);
    assert.notEqual(integrationSignature(read('https://other.example.com/mcp'), config), same);
    assert.notEqual(integrationSignature(read('https://mcp.example.com/mcp'), { ...config, requestTimeoutMs: config.requestTimeoutMs + 1 }), same);
  });

  it("keeps an integration's signature when only its default site changes", () => {
    const profile = parseProfiles({
      agents: { mon: { mcpMode: 'plain', mcpTools: { url: 'https://mcp.example.com/mcp' }, auth: { type: 'none' }, sites: ['a.example.com', 'b.example.com'] } },
    }).integrations.get('mon')!;
    const same = integrationSignature(profile, config);
    assert.equal(integrationSignature({ ...profile, defaultSite: 'b.example.com', defaultSiteFrom: 'work' }, config), same);
    assert.notEqual(integrationSignature({ ...profile, sites: ['a.example.com'] }, config), same);
  });
});
