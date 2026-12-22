import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { accountConnectorsFile, accountConnectorsFingerprint, accountConnectorsListedAt, cachedAccountConnectors, ensureAccountConnectors, findClaude, parseMcpList, refreshAccountConnectors, withDetectedConnectors } from '../src/account-connectors.ts';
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

describe('account connectors: denied ones', () => {
  const settingsFile = () => join(dir, 'claude', 'settings.json');
  const denied = async () => ((JSON.parse(await readFile(settingsFile(), 'utf8')) as { deniedMcpServers?: Array<{ serverName: string }> }).deniedMcpServers ?? []).map((e) => e.serverName);
  /** `claude mcp list` as Claude Code gives it: without the connectors the settings deny. */
  const list = async () => {
    const hidden = await denied();
    return LIST.split('\n').filter((line) => !hidden.some((name) => line.startsWith(`${name}: `))).join('\n');
  };
  const refresh = () => refreshAccountConnectors(env, list);
  const hide = () => claudeConnectorsCommand(['hide', '--keep-exceptions'], env, { keepConnectors: async () => ['Gmail'], refreshAccountConnectors: async () => undefined });
  const names = async () => (await cachedAccountConnectors(env)).map((c) => c.name);
  beforeEach(async () => {
    await mkdir(join(dir, 'claude'), { recursive: true });
    await writeFile(settingsFile(), '{}');
  });

  it('a refresh keeps the connectors the settings deny, and hide keeps denying them', async () => {
    await refresh();
    await hide();
    const before = await denied();
    assert.deepEqual(before, ['claude.ai Grafana Cloud', 'claude.ai Box']);
    await refresh();
    assert.deepEqual(await names(), ['Gmail', 'Grafana Cloud', 'Box']);
    assert.match(await hide(), /Nothing to change/);
    assert.deepEqual(await denied(), before);
  });

  it('hide denies again what it denied before, also when the saved list has lost it', async () => {
    await refresh();
    await hide();
    // The list as an earlier version left it after a refresh.
    const file = accountConnectorsFile(env);
    const saved = JSON.parse(await readFile(file, 'utf8')) as { connectors: Array<{ name: string }> };
    await writeFile(file, JSON.stringify({ ...saved, connectors: saved.connectors.filter((c) => c.name === 'Gmail') }));
    await hide();
    assert.deepEqual(await denied(), ['claude.ai Grafana Cloud', 'claude.ai Box']);
  });

  it('a refresh forgets a connector the account no longer has once nothing denies it', async () => {
    await refresh();
    await refreshAccountConnectors(env, async () => LIST.split('\n').filter((line) => !line.startsWith('claude.ai Box')).join('\n'));
    assert.deepEqual(await names(), ['Gmail', 'Grafana Cloud']);
  });
});

describe('account connectors: refreshing', () => {
  it('lists once when several processes start together, and a stale lock is taken over', async () => {
    let runs = 0;
    const run = async () => (runs++, await new Promise((r) => setTimeout(r, 50)), LIST);
    await Promise.all([1, 2, 3].map(() => ensureAccountConnectors(env, { run })));
    assert.equal(runs, 1);
    const lock = `${accountConnectorsFile(env)}.lock`;
    await writeFile(lock, '1');
    await ensureAccountConnectors(env, { run, force: true });
    assert.equal(runs, 1, 'a recent lock means another process is listing');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(lock, old, old);
    await ensureAccountConnectors(env, { run, force: true });
    assert.equal(runs, 2);
  });

  it('records an empty listing, keeping the last list, so the next start does not list again', async () => {
    let runs = 0;
    let output = LIST;
    const run = async () => (runs++, output);
    await ensureAccountConnectors(env, { run, maxAgeMs: 0 });
    output = 'No MCP servers configured.';
    await ensureAccountConnectors(env, { run, maxAgeMs: 0 });
    await ensureAccountConnectors(env, { run });
    assert.equal(runs, 2);
    assert.equal((await cachedAccountConnectors(env)).length, 3);
  });

  it('fingerprints the connectors, not when they were listed', async () => {
    await refreshAccountConnectors(env, async () => LIST);
    const before = await accountConnectorsFingerprint(env);
    await new Promise((r) => setTimeout(r, 5));
    await refreshAccountConnectors(env, async () => LIST.split('\n').reverse().join('\n'));
    assert.equal(await accountConnectorsFingerprint(env), before);
    await refreshAccountConnectors(env, async () => `${LIST}\nclaude.ai Linear: https://mcp.linear.app/mcp - ✓ Connected`);
    assert.notEqual(await accountConnectorsFingerprint(env), before);
  });

  it('finds claude only in absolute PATH folders', async () => {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'claude'), '');
    // Each platform's rules on its own paths: a Windows path holds a colon, which separates PATH entries elsewhere.
    if (process.platform === 'win32') {
      await writeFile(join(bin, 'claude.cmd'), '');
      assert.match((await findClaude({ PATH: `.;relative;;${bin}`, PATHEXT: '.EXE;.CMD' }, 'win32')) ?? '', /claude\.cmd$/);
      assert.equal(await findClaude({ PATH: '.;relative', PATHEXT: '.EXE;.CMD' }, 'win32'), undefined);
    } else {
      assert.equal(await findClaude({ PATH: `:.:relative:${bin}` }, 'linux'), join(bin, 'claude'));
      assert.equal(await findClaude({ PATH: ':.:relative' }, 'linux'), undefined);
    }
  });
});
