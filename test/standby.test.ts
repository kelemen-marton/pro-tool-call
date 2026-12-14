import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { hiddenWhile, Standby, watchConnectorsMode } from '../src/standby.ts';

const until = async (check: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};

describe('standby while running', () => {
  const dirs: string[] = [];
  after(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it('hides and shows every registered tool, also those registered while standing by, and forgets removed ones', () => {
    const server = new McpServer({ name: 't', version: '0' });
    const standby = new Standby(true);
    standby.attach(server);
    const a = server.registerTool('a', { description: 'a' }, async () => ({ content: [] }));
    assert.equal(a.enabled, false, 'registered while standing by: hidden');
    const changes: boolean[] = [];
    standby.onChange((on) => changes.push(on));
    let listed = 0;
    standby.whenActive(() => listed++);
    assert.equal(listed, 0, 'waits for the switch');
    standby.set(false);
    assert.equal(a.enabled, true);
    assert.equal(listed, 1);
    const b = server.registerTool('b', { description: 'b' }, async () => ({ content: [] }));
    assert.equal(b.enabled, true);
    b.remove();
    standby.set(true);
    standby.set(true);
    assert.equal(a.enabled, false);
    standby.set(false);
    assert.deepEqual(changes, [false, true, false], 'once per switch');
    assert.equal(listed, 1, 'whenActive runs once');
    standby.whenActive(() => listed++);
    assert.equal(listed, 2, 'and at once when already active');
  });

  it('shows an empty map while hidden', () => {
    let hidden = true;
    const view = hiddenWhile(new Map([['x', 1]]), () => hidden);
    assert.equal(view.get('x'), undefined);
    assert.deepEqual([...view.values()], []);
    assert.equal(view.size, 0);
    hidden = false;
    assert.equal(view.get('x'), 1);
    assert.deepEqual([...view], [['x', 1]]);
  });

  it('follows the saved connector mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-standby-'));
    dirs.push(dir);
    const env = { XDG_CONFIG_HOME: dir };
    await mkdir(join(dir, 'pro-tool-call'), { recursive: true });
    const file = join(dir, 'pro-tool-call', 'claude-connectors.json');
    const modes: Array<string | undefined> = [];
    const stop = watchConnectorsMode((mode) => modes.push(mode), env, { settleMs: 20 });
    try {
      await writeFile(file, JSON.stringify({ mode: 'show' }));
      await until(() => modes.at(-1) === 'show', 'show');
      await writeFile(`${file}.tmp`, JSON.stringify({ mode: 'hide' }));
      await rm(file);
      await writeFile(file, JSON.stringify({ mode: 'hide', turnedOff: [] }));
      await until(() => modes.at(-1) === 'hide', 'hide');
    } finally {
      stop();
    }
  });

  it('opens no connection once the server has closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-closed-server-'));
    dirs.push(dir);
    const config = loadConfig({ PTC_CREDENTIALS_DIR: join(dir, 'credentials'), PTC_USER_SITES: join(dir, 'user-sites.json') });
    const profiles = parseProfiles({ agents: { mon: { mcpTools: { url: 'https://127.0.0.1:9/mcp' }, mcpMode: 'plain', auth: { type: 'none' } } } });
    const server = createServer(config, profiles, { plainStartup: false });
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      // What closing does to the server's connections, while the client can still ask (a list change or card refresh still pending).
      server.server.onclose?.();
      const result = await client.callTool({ name: 'mon__connect', arguments: {} });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /has been replaced/);
    } finally {
      await client.close();
    }
  });

  it('hides the integrations from a connected client and brings them back, telling it the list changed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-standby-server-'));
    dirs.push(dir);
    const config = loadConfig({ PTC_CREDENTIALS_DIR: join(dir, 'credentials'), PTC_USER_SITES: join(dir, 'user-sites.json') });
    const profiles = parseProfiles({ agents: { mon: { mcpTools: { url: 'https://mon.example.invalid/mcp' }, mcpMode: 'plain', auth: { type: 'none' } } } });
    const standby = new Standby(true);
    const server = createServer(config, profiles, { plainStartup: false, standby });
    const client = new Client({ name: 'test', version: '0' });
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed++;
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const names = async () => (await client.listTools()).tools.map((t) => t.name);
      await until(async () => (await names()).length === 0, 'the tools to be hidden');
      assert.match(client.getInstructions() ?? '', /these tools are hidden; they come back/);
      const refused = await client.callTool({ name: 'list_agents', arguments: {} });
      assert.equal(refused.isError, true, 'a hidden tool cannot be called');
      standby.set(false);
      await until(async () => (await names()).includes('mon__connect'), 'the tools to come back');
      assert.ok((await names()).includes('list_agents'));
      await until(() => changed > 0, 'tools/list_changed');
      const seen = changed;
      standby.set(true);
      await until(async () => (await names()).length === 0, 'the tools to be hidden again');
      await until(() => changed > seen, 'another tools/list_changed');
    } finally {
      await client.close();
    }
  });
});
