import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { accountConnectorsListedAt, cachedAccountConnectors, ensureAccountConnectors, parseMcpList, refreshAccountConnectors, withDetectedConnectors } from '../src/account-connectors.ts';
import { claudeConnectorsCommand, describeReplaced, knownConnectors } from '../src/claude-connectors.ts';
import { parseProfiles } from '../src/profiles.ts';

const LIST = [
  'Checking MCP server health…',
  '',
  'claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✓ Connected',
  'claude.ai Grafana Cloud: https://mcp.grafana.com/mcp - ! Needs authentication',
  'claude.ai Box: https://mcp.box.com/ (HTTP) - ! Needs authentication',
  'plugin:grafana-cloud-mcp:grafana-cloud: https://mcp.grafana.com/mcp (HTTP) - ✓ Connected',
  'filesystem: npx -y server-fs - ✓ Connected',
  'claude.ai Bad\u0007Name: https://x.example.com - ✓ Connected',
].join('\n');

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-account-'));
  env = { XDG_CONFIG_HOME: join(dir, 'xdg'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), HOME: dir };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const integrations = (agents: Record<string, unknown>) => [...parseProfiles({ agents }).integrations.values()];
const grafana = (extra: Record<string, unknown> = {}) => ({ mcpMode: 'plain', mcpTools: { url: 'https://mcp.grafana.com/mcp/' }, ...extra });

describe('account connectors', () => {
  it("reads the claude.ai lines of claude mcp list, nothing else", () => {
    assert.deepEqual(parseMcpList(LIST), [
      { name: 'Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1' },
      { name: 'Grafana Cloud', url: 'https://mcp.grafana.com/mcp' },
      { name: 'Box', url: 'https://mcp.box.com/' },
    ]);
  });

  it('caches the list, and keeps the last one when Claude Code lists none or fails', async () => {
    assert.deepEqual(await cachedAccountConnectors(env), []);
    assert.equal((await refreshAccountConnectors(env, async () => LIST))!.length, 3);
    assert.equal(await refreshAccountConnectors(env, async () => 'No MCP servers configured.'), undefined);
    assert.equal(await refreshAccountConnectors(env, async () => { throw new Error('no claude'); }), undefined);
    assert.deepEqual((await cachedAccountConnectors(env)).map((c) => c.name), ['Gmail', 'Grafana Cloud', 'Box']);
  });

  it('lists again only when the cache is missing, a day old or from the future, or when forced', async () => {
    let runs = 0;
    const run = async () => (runs++, LIST);
    const day = 24 * 60 * 60 * 1000;
    await ensureAccountConnectors(env, { run });
    const at = (await accountConnectorsListedAt(env))!.getTime();
    await ensureAccountConnectors(env, { run, now: () => at + day - 1 });
    assert.equal(runs, 1);
    await ensureAccountConnectors(env, { run, now: () => at + day });
    await ensureAccountConnectors(env, { run, now: () => at - 1 });
    await ensureAccountConnectors(env, { run, force: true });
    assert.equal(runs, 4);
  });

  it('lists again when Claude Code has connected a connector the list lacks, once', async () => {
    let runs = 0;
    let output = LIST;
    const run = async () => (runs++, output);
    const connect = (...names: string[]) =>
      mkdir(join(dir, 'claude'), { recursive: true }).then(() => writeFile(join(dir, 'claude', '.claude.json'), JSON.stringify({ claudeAiMcpEverConnected: names.map((n) => `claude.ai ${n}`) })));
    // Old Name is gone from the account but stays in Claude Code's file.
    await connect('Gmail', 'Old Name');
    await ensureAccountConnectors(env, { run });
    await ensureAccountConnectors(env, { run });
    assert.equal(runs, 1);
    await connect('Gmail', 'Old Name', 'Linear');
    output = `${LIST}\nclaude.ai Linear: https://mcp.linear.app/mcp - ✓ Connected`;
    await ensureAccountConnectors(env, { run });
    assert.deepEqual((await cachedAccountConnectors(env)).map((c) => c.name), ['Gmail', 'Grafana Cloud', 'Box', 'Linear']);
    await ensureAccountConnectors(env, { run });
    assert.equal(runs, 2);
  });

  it('fills replacesConnectors by URL where the profile leaves it unset; a set list, [] included, wins', () => {
    const list = parseMcpList(LIST);
    const all = integrations({ auto: grafana(), mine: grafana({ replacesConnectors: ['Grafana Prod'] }), none: grafana({ replacesConnectors: [] }), other: { mcpMode: 'plain', mcpTools: { url: 'https://other.example.com/mcp' } } });
    withDetectedConnectors(all, list);
    assert.deepEqual(Object.fromEntries(all.map((i) => [i.name, i.replacesConnectors ?? null])), { auto: ['Grafana Cloud'], mine: ['Grafana Prod'], none: [], other: null });
    assert.deepEqual(all.filter((i) => i.replacesConnectorsDetected).map((i) => i.name), ['auto']);
    assert.match(describeReplaced(all), /auto: Grafana Cloud \(detected: the same URL/);
  });

  it('hide --keep-exceptions and list cover the listed connectors Claude Code never connected', async () => {
    await mkdir(join(dir, 'claude'), { recursive: true });
    await writeFile(join(dir, 'claude', '.claude.json'), JSON.stringify({ claudeAiMcpEverConnected: ['claude.ai Gmail'] }));
    const refresh = () => refreshAccountConnectors(env, async () => LIST);
    let forced: boolean | undefined;
    await claudeConnectorsCommand(['list', '--refresh', '--json'], env, { refreshAccountConnectors: async (force) => ((forced = force), undefined) });
    assert.equal(forced, true);
    assert.match(await claudeConnectorsCommand(['list'], env, { refreshAccountConnectors: refresh }), /Gmail.*\n.*Grafana Cloud.*\n.*Box/);
    assert.deepEqual(await knownConnectors(env), ['Gmail', 'Grafana Cloud', 'Box']);
    await claudeConnectorsCommand(['hide', '--keep-exceptions'], env, { keepConnectors: async () => ['Gmail'], refreshAccountConnectors: refresh });
    const settings = JSON.parse(await readFile(join(dir, 'claude', 'settings.json'), 'utf8'));
    assert.deepEqual(settings.deniedMcpServers, [{ serverName: 'claude.ai Grafana Cloud' }, { serverName: 'claude.ai Box' }]);
  });
});
