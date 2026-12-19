import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { claudeConnectorsCommand } from '../src/claude-connectors.ts';
import { commandKey, pluginServers, replacedPluginServers, serverId, urlKey } from '../src/plugin-servers.ts';
import { parseProfiles } from '../src/profiles.ts';

let dir: string;
let env: NodeJS.ProcessEnv;
const json = (file: string, value: unknown) => mkdir(join(file, '..'), { recursive: true }).then(() => writeFile(file, JSON.stringify(value)));

async function plugin(root: string, name: string, manifest: Record<string, unknown>, mcp?: unknown) {
  await json(join(root, '.claude-plugin', 'plugin.json'), { name, ...manifest });
  if (mcp !== undefined) await json(join(root, '.mcp.json'), mcp);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-plugins-'));
  env = { CLAUDE_CONFIG_DIR: dir, XDG_CONFIG_HOME: join(dir, 'xdg') };
  const installed = join(dir, 'installs', 'grafana');
  await json(join(dir, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'grafana@market': [{ installPath: installed }], 'broken@market': 'x' } });
  await plugin(installed, 'grafana', {}, { mcpServers: { 'grafana-cloud': { type: 'http', url: 'https://MCP.grafana.com/mcp/' } } });
  await plugin(join(dir, 'plugins', 'synced', 'a', 'b'), 'data', { mcpServers: { hex: { url: 'https://app.hex.tech/mcp' }, tool: { command: 'npx', args: ['-y', '@acme/tool@1.2.3'] } } });
  await plugin(join(dir, 'plugins', 'synced', 'a', 'c'), 'escape', { mcpServers: '../../../../outside.json' });
  await json(join(dir, 'outside.json'), { mcpServers: { secret: { url: 'https://x.example' } } });
  await plugin(join(dir, 'plugins', 'synced', 'a', 'd'), 'pro-tool-call', { mcpServers: { 'pro-tool-call': { command: 'npx', args: ['-y', 'pro-tool-call@0.14.0'] } } });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const profiles = (agents: Record<string, unknown>) => parseProfiles({ agents });

describe('plugin servers', () => {
  it('reads installed and synced plugins, and never a file outside the plugin', async () => {
    const ids = (await pluginServers(env)).map(serverId);
    assert.deepEqual(ids, ['plugin:grafana:grafana-cloud', 'plugin:data:hex', 'plugin:data:tool', 'plugin:pro-tool-call:pro-tool-call']);
  });

  it('compares URLs by scheme, host and path, and package runners by package', () => {
    assert.equal(urlKey('https://MCP.grafana.com/mcp/?x=1'), urlKey('https://mcp.grafana.com/mcp'));
    assert.notEqual(urlKey('https://mcp.grafana.com/mcp'), urlKey('https://mcp.grafana.com/other'));
    assert.equal(urlKey('file:///etc/passwd'), undefined);
    assert.equal(commandKey('npx', ['-y', '@acme/tool@1.2.3']), commandKey('/usr/local/bin/npx', ['@acme/tool@latest']));
    assert.equal(commandKey('node', ['server.js']), 'node server.js');
  });

  it('detects copies by URL or command, and replacesPluginServers overrides', async () => {
    const servers = await pluginServers(env);
    const detected = replacedPluginServers(
      profiles({
        grafana: { mcpTools: { url: 'https://mcp.grafana.com/mcp' }, mcpMode: 'plain' },
        tool: { mcpTools: { command: 'npx', args: ['-y', '@acme/tool'] }, mcpMode: 'plain' },
        self: { mcpTools: { command: 'npx', args: ['-y', 'pro-tool-call'] }, mcpMode: 'plain' },
      }).integrations.values(),
      servers,
    );
    assert.deepEqual(detected, [
      { id: 'plugin:data:tool', by: ['tool'], how: 'detected' },
      { id: 'plugin:grafana:grafana-cloud', by: ['grafana'], how: 'detected' },
    ]);
    const set = replacedPluginServers(
      profiles({
        grafana: { mcpTools: { url: 'https://mcp.grafana.com/mcp' }, mcpMode: 'plain', replacesPluginServers: [] },
        hex: { mcpTools: { url: 'https://elsewhere.example/mcp' }, mcpMode: 'plain', replacesPluginServers: ['data:hex'] },
      }).integrations.values(),
      servers,
    );
    assert.deepEqual(set, [{ id: 'plugin:data:hex', by: ['hex'], how: 'set' }]);
    assert.throws(() => profiles({ x: { mcpTools: { url: 'https://x.example/mcp' }, mcpMode: 'plain', replacesPluginServers: ['no-colon'] } }), /<plugin>:<server>/);
  });

  it('claude-connectors denies the copies in hide and keep, and lets them back in on show', async () => {
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ deniedMcpServers: [{ serverName: 'plugin:data:hex' }] }));
    const deps = { pluginCopies: async () => [{ id: 'plugin:grafana:grafana-cloud', by: ['grafana'], how: 'detected' }, { id: 'plugin:data:hex', by: ['hex'], how: 'set' }] };
    const settings = async () => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as Record<string, any>;
    const out = await claudeConnectorsCommand(['hide'], env, deps);
    assert.match(out, /plugin:grafana:grafana-cloud \(by grafana, same URL or command\)/);
    // The user's own entry for hex stays theirs.
    assert.deepEqual((await settings()).deniedMcpServers, [{ serverName: 'plugin:data:hex' }, { serverName: 'plugin:grafana:grafana-cloud' }]);
    assert.match(await claudeConnectorsCommand(['status'], env, deps), /denied in deniedMcpServers: plugin:grafana:grafana-cloud/);

    // A broken profile leaves the copies as they were.
    const broken = { pluginCopies: async () => { throw new Error('Invalid profiles'); } };
    assert.match(await claudeConnectorsCommand(['keep'], env, broken), /left as they were: Invalid profiles/);
    assert.deepEqual((await settings()).deniedMcpServers, [{ serverName: 'plugin:data:hex' }, { serverName: 'plugin:grafana:grafana-cloud' }]);

    await claudeConnectorsCommand(['show'], env, deps);
    assert.deepEqual((await settings()).deniedMcpServers, [{ serverName: 'plugin:data:hex' }]);
  });
});
