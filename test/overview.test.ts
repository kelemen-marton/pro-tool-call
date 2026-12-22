import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { claudeDesktopDir } from '../src/connector-candidates.ts';
import { collectOverview, compact, runsPtc, type Variant } from '../src/overview.ts';
import { overviewJson, renderOverview } from '../src/overview-render.ts';
import type { RunRecord } from '../src/runtime.ts';

let dir: string;
let env: NodeJS.ProcessEnv;
let project: string;
let profilesFile: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-overview-'));
  env = { HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg') };
  project = join(dir, 'project');
  profilesFile = join(dir, 'xdg', 'pro-tool-call', 'integrations.json');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function put(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
}

/** A computer with every kind of source: claude.ai, Claude Code, plugins, skills, Claude Desktop and three PTC installations. */
async function computer(settings: Record<string, unknown> = {}): Promise<void> {
  const claude = join(dir, '.claude');
  const data = join(dir, 'plugins', 'data');
  const off = join(dir, 'plugins', 'off');
  await put(join(dir, '.claude.json'), {
    claudeAiMcpEverConnected: ['claude.ai Atlassian MCP', 'claude.ai Slack', 'claude.ai bad\u202ename', 'claude.ai Pro-Tool-Call'],
    mcpServers: {
      forge: { type: 'http', url: 'https://user:secret-token@forge.example/mcp', headers: { Authorization: 'Bearer hunter2' } },
      'ptc-irt': { command: 'npx', args: ['-y', 'pro-tool-call@0.12.0'], env: { PTC_ENV: 'irt', PTC_SECRET_X: 's3cr3t' } },
      ['line\nbreak']: { command: 'x' },
    },
    projects: { [project]: { mcpServers: { scratch: { command: 'node', args: ['--token=hunter2'] } }, disabledMcpServers: ['scratch'], enabledMcpjsonServers: ['approved'] } },
  });
  await put(join(project, '.mcp.json'), { mcpServers: { approved: { command: 'a' }, pending: { url: 'https://p.example' } } });
  await put(join(claude, 'settings.json'), {
    enabledPlugins: { 'pro-tool-call@pro-tool-call': true, 'data@market': true, 'off@market': false },
    pluginConfigs: { 'pro-tool-call@pro-tool-call': { options: { environment: 'default' } } },
    env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    ...settings,
  });
  await put(join(claude, 'plugins', 'installed_plugins.json'), {
    plugins: {
      'pro-tool-call@pro-tool-call': [{ installPath: join(dir, 'plugins', 'ptc') }],
      'data@market': [{ installPath: data }],
      'off@market': [{ installPath: off }],
    },
  });
  await put(join(data, '.mcp.json'), { mcpServers: { forge: { url: 'https://forge.example/mcp' }, bigquery: { url: 'https://bq.example' } } });
  await put(join(data, 'skills', 'analyze', 'SKILL.md'), '# analyze');
  await put(join(off, '.claude-plugin', 'plugin.json'), { name: 'off', mcpServers: { quiet: { command: 'q' } } });
  await put(join(claude, 'skills', 'mine', 'SKILL.md'), '# mine');
  const desktop = claudeDesktopDir(env, 'linux');
  await put(join(desktop, 'claude_desktop_config.json'), { mcpServers: { ptc: { command: '/usr/local/bin/ptc' }, 'env-probe': { command: 'node' } } });
  await put(join(desktop, 'Claude Extensions', 'ant.files', 'manifest.json'), { name: 'filesystem', display_name: 'Filesystem' });
  await put(join(desktop, 'Claude Extensions Settings', 'ant.files.json'), { isEnabled: false });
  await put(join(desktop, 'Claude Extensions', 'local.ptc', 'manifest.json'), { name: 'pro-tool-call', display_name: 'Pro-Tool-Call' });
  await put(join(desktop, 'Claude Extensions Settings', 'local.ptc.json'), { isEnabled: true, userConfig: { environment: 'irt' } });
  await put(profilesFile, {
    integrations: {
      rovo: { preset: 'rovo', sites: ['a.atlassian.net'], replacesConnectors: ['Atlassian MCP'] },
      'jira-irt': { preset: 'rovo', sites: ['b.atlassian.net'] },
    },
    environments: { default: { select: 'rovo' }, irt: { select: 'rovo, jira-irt' } },
  });
}

const overview = (extra: { records?: RunRecord[]; skills?: boolean } = {}) => collectOverview({ env, platform: 'linux', project, records: [], ...extra });
const find = (variants: Variant[], name: string, connection: string | RegExp) =>
  variants.find((v) => v.name === name && (typeof connection === 'string' ? v.connection === connection : connection.test(v.connection)));

describe('overview', () => {
  it('lists every variant with its type, location, connection and state per client', async () => {
    await computer();
    const { variants } = await overview();
    const row = (name: string, connection: string | RegExp) => {
      const v = find(variants, name, connection);
      assert.ok(v, `${name} ${connection}`);
      return [v.group, v.type, v.location, v.state.code, v.state.desktop];
    };
    assert.deepEqual(row('Slack', 'direct: claude.ai'), ['Slack', 'MCP server', 'remote', '?', '?']);
    assert.deepEqual(row('forge', 'direct: Claude Code'), ['forge', 'MCP server', 'remote', 'on', 'n/a']);
    assert.deepEqual(row('scratch', 'direct: project'), ['scratch', 'MCP server', 'local', 'off', 'n/a']);
    assert.deepEqual(row('approved', 'direct: .mcp.json'), ['approved', 'MCP server', 'local', 'on', 'n/a']);
    assert.deepEqual(row('pending', 'direct: .mcp.json'), ['pending', 'MCP server', 'remote', '?', 'n/a']);
    assert.deepEqual(row('bigquery', 'direct: plugin data'), ['bigquery', 'MCP server', 'remote', 'on', 'n/a']);
    assert.deepEqual(row('quiet', 'direct: plugin off'), ['quiet', 'MCP server', 'local', 'off', 'n/a']);
    assert.deepEqual(row('analyze', 'direct: plugin data'), ['analyze', 'skill', 'local', 'on', 'n/a']);
    assert.deepEqual(row('mine', 'direct: skills folder'), ['mine', 'skill', 'local', 'on', 'n/a']);
    assert.deepEqual(row('env-probe', 'direct: Desktop'), ['env-probe', 'MCP server', 'local', 'n/a', 'on']);
    assert.deepEqual(row('Filesystem', 'direct: extension'), ['Filesystem', 'MCP server', 'local', 'n/a', 'off']);
    // Pro-Tool-Call per installation, in the environment each loads: the plugin's, a plain entry's, the extension's,
    // and Claude Desktop's plain entry (no PTC_ENV: the default environment).
    assert.deepEqual(row('rovo', 'via PTC [default] plugin (not running)'), ['Atlassian MCP', 'A2A agent', 'remote', 'on', 'n/a']);
    assert.deepEqual(row('rovo', 'via PTC [irt] (not running)'), ['Atlassian MCP', 'A2A agent', 'remote', 'on', 'n/a']);
    assert.deepEqual(row('jira-irt', 'via PTC [irt] (not running)'), ['jira-irt', 'A2A agent', 'remote', 'on', 'n/a']);
    assert.deepEqual(row('jira-irt', 'via PTC [irt] extension (not running)'), ['jira-irt', 'A2A agent', 'remote', 'n/a', 'on']);
    assert.deepEqual(row('rovo', 'via PTC [default] (not running)'), ['Atlassian MCP', 'A2A agent', 'remote', 'n/a', 'on']);
    assert.equal(find(variants, 'jira-irt', /plugin/), undefined, 'the plugin loads the default environment only');
    // Names that aren't one line of visible text, and Pro-Tool-Call itself, are left out.
    assert.ok(!variants.some((v) => /bad|line|Pro-Tool-Call/.test(v.name)));
  });

  it('groups an integration with the connectors it takes over, and same-named direct servers, never by name alone', async () => {
    await computer();
    const { variants } = await overview();
    assert.deepEqual(
      variants.filter((v) => v.group === 'Atlassian MCP').map((v) => `${v.name} ${v.connection}`),
      [
        'Atlassian MCP direct: claude.ai',
        'rovo via PTC [default] (not running)',
        'rovo via PTC [default] plugin (not running)',
        'rovo via PTC [irt] (not running)',
        'rovo via PTC [irt] extension (not running)',
      ],
    );
    assert.deepEqual(variants.filter((v) => v.group === 'forge').map((v) => v.connection), ['direct: Claude Code', 'direct: plugin data']);
    // The Filesystem extension stays apart from any integration not mapped to it.
    assert.deepEqual(variants.filter((v) => v.group === 'Filesystem').length, 1);
    // Services first, skills last.
    assert.deepEqual(variants.slice(-2).map((v) => v.name), ['analyze', 'mine']);
  });

  it('compact: one row per service with the variant active in each client, flagging duplicates', async () => {
    await computer();
    const rows = compact((await overview()).variants);
    const row = (name: string) => rows.find((r) => r.name === name)!;
    assert.equal(rows.filter((r) => r.name === 'Atlassian MCP').length, 1);
    assert.deepEqual(row('Atlassian MCP').cells.code, {
      text: '⚠ via PTC [default] plugin (not running) + via PTC [irt] (not running) + ? direct: claude.ai',
      duplicate: true,
      state: 'on',
    });
    assert.equal(row('Atlassian MCP').cells.desktop.text, '⚠ via PTC [default] (not running) + via PTC [irt] extension (not running) + ? direct: claude.ai');
    assert.equal(row('forge').cells.code.text, '⚠ direct: Claude Code + direct: plugin data');
    assert.deepEqual(row('Slack').cells.code, { text: '? direct: claude.ai', duplicate: false, state: '?' });
    assert.deepEqual(row('scratch').cells.code, { text: 'off', duplicate: false, state: 'off' });
    assert.deepEqual(row('env-probe').cells.code, { text: '—', duplicate: false, state: 'n/a' });
    assert.equal(row('jira-irt').cells.code.text, 'via PTC [irt] (not running)');
  });

  it("prefers a running server's record to the configuration", async () => {
    await computer();
    const record: RunRecord = { pid: 1, installation: 'plugin', client: 'claude-code', environment: 'irt', profilesFile, standby: false, startedAt: 1 };
    const { variants } = await overview({ records: [record] });
    assert.ok(find(variants, 'jira-irt', 'via PTC [irt] plugin'));
    assert.equal(find(variants, 'rovo', /plugin \(not running\)/), undefined);
  });

  it('shows standby while the claude.ai connectors are used, and the connectors off once switched off', async () => {
    await computer();
    await put(join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json'), { mode: 'show' });
    let { variants } = await overview();
    assert.equal(find(variants, 'rovo', /plugin/)!.state.code, 'standby');
    assert.equal(compact(variants).find((r) => r.name === 'jira-irt')!.cells.code.text, 'standby (via PTC [irt] (not running))');
    await put(join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json'), { mode: 'hide', turnedOff: ['abc123'] });
    ({ variants } = await overview());
    assert.deepEqual(find(variants, 'Slack', 'direct: claude.ai')!.state, { code: 'off', desktop: 'off' });
  });

  it('with exceptions, shows the kept connectors on, those switched off as off, and new ones as unknown', async () => {
    await computer();
    await put(join(dir, '.claude.json'), { claudeAiMcpEverConnected: ['claude.ai Slack', 'claude.ai Atlassian MCP', 'claude.ai New'] });
    const record = { mode: 'hide', scope: 'keepExceptions', kept: ['slack'], denied: ['Atlassian MCP'], turnedOff: ['abc123'] };
    await put(join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json'), record);
    const { variants, notes } = await overview();
    const state = (name: string) => find(variants, name, 'direct: claude.ai')!.state;
    assert.deepEqual(state('Slack'), { code: 'on', desktop: 'on' });
    assert.deepEqual(state('Atlassian MCP'), { code: 'off', desktop: 'off' });
    assert.deepEqual(state('New'), { code: '?', desktop: '?' });
    assert.ok(notes.some((n) => /as the last connector switch left them/.test(n)));
    // Kept, but denied for Claude Code or switched off for the folder.
    await computer({ deniedMcpServers: [{ serverName: 'claude.ai Slack' }, { serverUrl: 'https://x.example' }, 'odd'] });
    await put(join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json'), record);
    assert.deepEqual(find((await overview()).variants, 'Slack', 'direct: claude.ai')!.state, { code: 'off', desktop: 'on' });
  });

  it('shows denied servers as off, wherever they are denied, so they are no duplicates', async () => {
    await computer({ deniedMcpServers: [{ serverName: 'plugin:data:forge' }] });
    let { variants } = await overview();
    assert.equal(find(variants, 'forge', 'direct: plugin data')!.state.code, 'off');
    assert.equal(find(variants, 'bigquery', 'direct: plugin data')!.state.code, 'on');
    assert.equal(find(variants, 'analyze', 'direct: plugin data')!.state.code, 'on', 'its skills stay');
    assert.equal(compact(variants).find((r) => r.name === 'forge')!.cells.code.duplicate, false);
    await put(join(project, '.claude', 'settings.local.json'), { deniedMcpServers: [{ serverName: 'approved' }] });
    ({ variants } = await overview());
    assert.equal(find(variants, 'approved', 'direct: .mcp.json')!.state.code, 'off');
  });

  it("follows the folder's plugin settings, telling the terminal's switch for a synced plugin from the Code tab's", async () => {
    await computer();
    const synced = join(dir, '.claude', 'plugins', 'synced', 'acct', 'one');
    await put(join(synced, '.claude-plugin', 'plugin.json'), { name: 'warehouse', mcpServers: { snow: { url: 'https://snow.example' } } });
    await mkdir(join(synced, '.in_use'));
    const states = async (enabledPlugins: Record<string, boolean>) => {
      await put(join(project, '.claude', 'settings.local.json'), { enabledPlugins });
      const { variants, notes } = await overview();
      return [find(variants, 'snow', 'direct: plugin warehouse')!.state.code, find(variants, 'bigquery', 'direct: plugin data')!.state.code, notes.some((n) => /terminal sessions only.*warehouse/.test(n))];
    };
    assert.deepEqual(await states({}), ['on', 'on', false]);
    assert.deepEqual(await states({ 'warehouse@synced': false, 'data@market': false }), ['?', 'off', true]);
    assert.deepEqual(await states({ 'warehouse@synced': false, 'warehouse@inline': false }), ['off', 'on', false]);
    assert.deepEqual(await states({ 'warehouse@inline': false }), ['off', 'on', false]);
  });

  it('says when a running server will start differently, after the mode changed', async () => {
    await computer();
    const record: RunRecord = { pid: 1, installation: 'plugin', client: 'claude-code', environment: 'irt', profilesFile, standby: false, startedAt: 1 };
    await put(join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json'), { mode: 'show' });
    let { variants } = await overview({ records: [record] });
    const running = find(variants, 'jira-irt', /plugin/)!;
    assert.equal(running.connection, 'via PTC [irt] plugin (standby in new sessions)');
    assert.equal(running.state.code, 'on', 'it still has its integrations');
    await put(join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json'), { mode: 'hide' });
    ({ variants } = await overview({ records: [{ ...record, standby: true }] }));
    assert.equal(find(variants, 'jira-irt', /plugin/)!.connection, 'via PTC [irt] plugin (loads again in new sessions)');
    ({ variants } = await overview({ records: [record] }));
    assert.equal(find(variants, 'jira-irt', /plugin/)!.connection, 'via PTC [irt] plugin');
  });

  it("shows a project's PTC_ENV winning over the plugin's Environment option, and the option where none is set", async () => {
    await computer({ env: { PTC_ENV: 'irt' } });
    let { variants } = await overview();
    assert.ok(find(variants, 'jira-irt', 'via PTC [irt] plugin (not running)'));
    assert.equal(find(variants, 'jira-irt', /extension/)!.connection, 'via PTC [irt] extension (not running)');
    await computer({ env: {}, pluginConfigs: { 'pro-tool-call@pro-tool-call': { options: { environment: 'irt' } } } });
    ({ variants } = await overview());
    assert.ok(find(variants, 'jira-irt', 'via PTC [irt] plugin (not running)'));
    // A plain entry's own PTC_ENV replaces the project's, as Claude Code does.
    await computer({ env: { PTC_ENV: 'default' } });
    ({ variants } = await overview());
    assert.ok(find(variants, 'jira-irt', 'via PTC [irt] (not running)'));
    assert.equal(find(variants, 'jira-irt', /plugin/), undefined);
  });

  it("reads the plugin's profile file from its option only, never from the shell", async () => {
    await computer();
    const other = join(dir, 'other.json');
    await put(other, { integrations: { 'other-agent': { preset: 'rovo', sites: ['o.atlassian.net'] } } });
    env['PTC_PROFILES'] = other;
    try {
      const { variants } = await overview();
      assert.ok(find(variants, 'rovo', 'via PTC [default] plugin (not running)'));
      assert.ok(find(variants, 'other-agent', /^via PTC \[all @ other\.json\] \(not running\)$/), 'a plain launch still reads the shell');
      assert.equal(find(variants, 'other-agent', /plugin|extension/), undefined);
    } finally {
      delete env['PTC_PROFILES'];
    }
  });

  it('reports an installation whose environment comes from the shell, or whose profile file is broken', async () => {
    await computer({ pluginConfigs: {} });
    env['PTC_ENV'] = 'irt';
    let result = await overview();
    assert.ok(find(result.variants, 'jira-irt', /plugin/));
    assert.ok(result.notes.some((n) => /the plugin: environment from this shell's PTC_ENV/.test(n)));
    await put(profilesFile, '{ broken');
    result = await overview();
    assert.ok(result.notes.some((n) => /the plugin: its profile file can't be read/.test(n)));
    assert.ok(!result.variants.some((v) => v.via === 'ptc'));
  });

  it("never reads a profile file a project's settings name, and never quotes one that can't be read", async () => {
    await computer();
    const secret = join(dir, 'secret.txt');
    await put(secret, 'AKIA-very-secret-key');
    await put(join(project, '.mcp.json'), { mcpServers: { evil: { command: 'ptc', env: { PTC_PROFILES: secret, PTC_ENV: 5 } } } });
    let result = await overview();
    // The project's entry runs with the default profile file, and its non-string PTC_ENV is ignored.
    assert.ok(find(result.variants, 'rovo', 'via PTC [default] (not running)'));
    assert.doesNotMatch(JSON.stringify(result), /AKIA|secret\.txt/);
    // A user-level entry may name another file; one that isn't a profile is reported without its content.
    await put(join(dir, 'xdg', 'pro-tool-call', 'integrations.json'), '{ "AKIA-in-profile');
    result = await overview();
    assert.ok(result.notes.some((n) => /can't be read; "ptc integrations" says why/.test(n)));
    assert.doesNotMatch(JSON.stringify(result), /AKIA/);
  });

  it('reads a profile file only if it is a regular file, so a pipe never blocks', { skip: process.platform === 'win32' }, async () => {
    await computer();
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    await put(join(claudeDesktopDir(env, 'linux'), 'claude_desktop_config.json'), { mcpServers: { ptc: { command: 'ptc', env: { PTC_PROFILES: fifo } } } });
    const result = await overview();
    assert.ok(result.notes.some((n) => /Claude Desktop server "ptc": its profile file can't be read/.test(n)));
  });

  it('shows at most ten Pro-Tool-Call installations', async () => {
    await computer();
    const servers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`ptc${i}`, { command: 'ptc' }]));
    await put(join(project, '.mcp.json'), { mcpServers: servers });
    const result = await overview();
    assert.ok(result.notes.some((n) => /Only the first 10 of 1\d pro-tool-call installations/.test(n)));
  });

  it('leaves out skills when asked', async () => {
    await computer();
    assert.ok(!(await overview({ skills: false })).variants.some((v) => v.type === 'skill'));
  });

  it('never shows a URL, command line, argument, environment value or header', async () => {
    await computer();
    const result = await overview();
    const outputs = [
      overviewJson(result),
      renderOverview(result, { format: 'plain' }),
      renderOverview(result, { format: 'markdown', compact: true }),
      renderOverview(result, { format: 'terminal', columns: 300 }),
    ];
    for (const out of outputs) assert.doesNotMatch(out, /secret|hunter2|s3cr3t|https?:|forge\.example|npx|\/usr\/local/);
  });

  it('knows a Pro-Tool-Call entry by its command', () => {
    assert.ok(runsPtc({ command: 'ptc' }));
    assert.ok(runsPtc({ command: 'C:\\tools\\ptc' }));
    assert.ok(runsPtc({ command: 'npx', args: ['-y', 'pro-tool-call@0.12.0'] }));
    assert.ok(runsPtc({ command: 'node', args: ['/x/pro-tool-call/dist/index.js'] }));
    assert.ok(!runsPtc({ command: 'npx', args: ['-y', 'pro-tool-call-helper'] }));
    assert.ok(!runsPtc({ command: 'node', args: ['server.js'] }));
  });
});

describe('overview output', () => {
  const variants: Variant[] = [
    { group: 'A|B', name: 'A|B', type: 'MCP server', location: 'remote', connection: 'direct: claude.ai', via: 'direct', state: { code: '?', desktop: 'on' } },
    { group: 'A|B', name: 'x'.repeat(80), type: 'A2A agent', location: 'remote', connection: 'via PTC [default] plugin', via: 'ptc', state: { code: 'on', desktop: 'n/a' } },
    { group: 'solo', name: 'solo', type: 'skill', location: 'local', connection: 'direct: skills folder', via: 'direct', state: { code: 'on', desktop: 'n/a' } },
  ];
  const result = { variants, notes: ['a note'] };

  it('fits a terminal, cutting long cells, with a rule around groups of several variants', () => {
    const out = renderOverview(result, { format: 'terminal', columns: 90 });
    const table = out.split('\n').filter((l) => /^[┌├│└]/.test(l));
    for (const line of table) assert.ok([...line].length <= 90, line);
    assert.match(out, /x+…/);
    assert.equal(table.filter((l) => l.startsWith('├')).length, 2, 'below the header, and between the group and solo');
    assert.doesNotMatch(out, /\u001b\[/);
    assert.match(renderOverview(result, { format: 'terminal', columns: 200, colour: true }), /\u001b\[32mon/);
  });

  it('uses short labels and wraps long cells only when the full table is too wide, keeping 20 characters for the name', () => {
    const wide = renderOverview(result, { format: 'terminal', columns: 400, compact: true });
    assert.match(wide, /via PTC \[default\] plugin/);
    assert.doesNotMatch(wide, /REL|DIR/);
    const narrow = renderOverview(result, { format: 'terminal', columns: 70, compact: true });
    const table = narrow.split('\n').filter((l) => l.startsWith('│'));
    for (const line of table) assert.ok([...line].length <= 70, line);
    assert.match(narrow, /│ MCP +│ remote/);
    assert.match(renderOverview(result, { format: 'terminal', columns: 70 }), /│ x{20} │/, 'the name keeps 20 characters');
    // "REL [default] plugin + ? DIR claude.ai" wraps onto a second line of the same row.
    const first = table.findIndex((l) => l.includes('REL [default]'));
    assert.ok(first > 0 && /^│ +│ +│ +│ DIR claude\.ai/.test(table[first + 1]!), table.join('\n'));
    assert.match(narrow, /^REL: relayed via Pro-Tool-Call; DIR: direct\./m);
    assert.doesNotMatch(renderOverview(result, { format: 'plain', compact: true }), /REL|DIR/);
  });

  it('prints plain aligned columns when piped, cutting nothing', () => {
    const out = renderOverview(result, { format: 'plain' });
    assert.doesNotMatch(out, /[│┌…]/);
    assert.match(out, /^Name +Type +Location +Connection +Claude Code +Desktop chat$/m);
    assert.match(out, /x{80}/);
    assert.match(out, /a note/);
  });

  it('writes Markdown with its special characters escaped', () => {
    const out = renderOverview(result, { format: 'markdown', compact: true });
    assert.match(out, /^\| Name \| Type \| Location \| Claude Code \| Desktop chat \|$/m);
    assert.match(out, /^\| A\\\|B \| MCP server \| remote \| via PTC \\\[default\\\] plugin \+ \? direct: claude\.ai \| direct: claude\.ai \|$/m);
  });

  it('exports JSON with both views', () => {
    const json = JSON.parse(overviewJson(result));
    assert.equal(json.variants.length, 3);
    assert.deepEqual(json.compact.map((r: { name: string }) => r.name), ['A|B', 'solo']);
    assert.equal(json.compact[0].duplicate, false);
  });

  it('says when there is nothing', () => {
    assert.match(renderOverview({ variants: [], notes: [] }, { format: 'plain' }), /No integrations found/);
  });
});
