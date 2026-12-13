import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { claudeConnectorsCommand, connectorsState, isOff, setConnectors } from '../src/claude-connectors.ts';

type Hook = {
  sessionStart: (env: NodeJS.ProcessEnv) => Promise<string>;
  sessionStartOutput: (env: NodeJS.ProcessEnv) => Promise<{ systemMessage: string; hookSpecificOutput?: { hookEventName: string; additionalContext: string } }>;
  VARIABLE: string;
};
const hook = (await import(new URL('../plugin/hooks/session-start.mjs', import.meta.url).href)) as Hook;

let dir: string;
let env: NodeJS.ProcessEnv;
const settingsFile = () => join(dir, 'settings.json');
const readSettings = async () => JSON.parse(await readFile(settingsFile(), 'utf8')) as Record<string, any>;
const writeSettings = (value: unknown) => writeFile(settingsFile(), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o644 });
async function installPlugins(...ids: string[]) {
  await mkdir(join(dir, 'plugins'), { recursive: true });
  await writeFile(join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: Object.fromEntries(ids.map((id) => [id, []])) }));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-claude-'));
  env = { CLAUDE_CONFIG_DIR: dir, XDG_CONFIG_HOME: join(dir, 'xdg') };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('claude-connectors', () => {
  it('reads the usual spellings of off', () => {
    for (const off of ['false', 'FALSE', ' 0 ', 'no', 'off', false]) assert.equal(isOff(off), true);
    for (const on of [undefined, '', 'true', '1', true]) assert.equal(isOff(on), false);
  });

  it('hide sets the variable and enables the plugin, keeping every other setting', async () => {
    await installPlugins('pro-tool-call@pro-tool-call', 'pro-tool-call@lookalike', 'other@market');
    await writeSettings({ model: 'opus', env: { KEEP: '1' }, enabledPlugins: { 'other@market': true, 'pro-tool-call@pro-tool-call': false } });
    const { state, changed } = await setConnectors(true, env);
    assert.equal(changed, true);
    assert.deepEqual(await readSettings(), {
      model: 'opus',
      env: { KEEP: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
      enabledPlugins: { 'other@market': true, 'pro-tool-call@pro-tool-call': true },
    });
    assert.equal(state.hidden, true);
    // A same-named plugin from another marketplace is never touched.
    assert.deepEqual(state.plugins, [{ id: 'pro-tool-call@pro-tool-call', enabled: true }]);
    assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('.tmp')), []);
    // Windows has no POSIX file modes.
    if (process.platform !== 'win32') assert.equal((await stat(settingsFile())).mode & 0o777, 0o644);
    assert.equal((await setConnectors(true, env)).changed, false);
  });

  it('show removes the variable and disables the plugin', async () => {
    await installPlugins('pro-tool-call@pro-tool-call');
    await writeSettings({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, enabledPlugins: { 'pro-tool-call@pro-tool-call': true } });
    const out = await claudeConnectorsCommand(['show'], env);
    assert.deepEqual(await readSettings(), { enabledPlugins: { 'pro-tool-call@pro-tool-call': false } });
    assert.match(out, /connectors in new Claude Code sessions in a terminal: shown/);
    assert.match(out, /pro-tool-call@pro-tool-call: disabled/);
    assert.match(out, /sessions already open keep what they loaded/);
  });

  it('works without a settings file or a plugin, and says so', async () => {
    const out = await claudeConnectorsCommand(['hide'], env);
    assert.deepEqual(await readSettings(), { env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    assert.match(out, /plugin: not installed/);
    assert.match(out, /register pro-tool-call with Claude Code yourself/);
    assert.match(await claudeConnectorsCommand([], env), /hidden \(ENABLE_CLAUDEAI_MCP_SERVERS=false\)/);
  });

  it('refuses to touch a broken settings file or a missing config folder', async () => {
    await writeSettings('{ not json');
    await assert.rejects(setConnectors(true, env), /is not valid JSON/);
    assert.equal(await readFile(settingsFile(), 'utf8'), '{ not json');
    await writeSettings({ env: 'x' });
    await assert.rejects(connectorsState(env), /"env" in .* is not an object/);
    await assert.rejects(setConnectors(true, { CLAUDE_CONFIG_DIR: join(dir, 'missing') }), /No Claude Code config folder/);
  });

  it('rejects unknown actions', async () => {
    await assert.rejects(claudeConnectorsCommand(['toggle'], env), /Usage: claude-connectors hide .*\| show .*\| keep .*\| status/);
    await assert.rejects(claudeConnectorsCommand(['hide', 'now'], env), /Usage/);
    await assert.rejects(claudeConnectorsCommand(['show', '--turned-off', 'Slack'], env), /Usage/);
    await assert.rejects(claudeConnectorsCommand(['hide', '--turned-on', 'Slack'], env), /Usage/);
    await assert.rejects(claudeConnectorsCommand(['status', '--turned-off', 'Slack'], env), /Usage/);
    await assert.rejects(claudeConnectorsCommand(['hide', '--turned-off', 'a\nb'], env), /is not a connector name/);
  });

  it('keep sets the variable to true and enables the plugin', async () => {
    await installPlugins('pro-tool-call@pro-tool-call');
    await writeSettings({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, enabledPlugins: { 'pro-tool-call@pro-tool-call': false } });
    const out = await claudeConnectorsCommand(['keep'], env);
    assert.deepEqual(await readSettings(), { env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' }, enabledPlugins: { 'pro-tool-call@pro-tool-call': true } });
    assert.match(out, /^Mode: keep \(Pro-Tool-Call and the claude.ai connectors\)/);
    assert.match(out, /shown \(ENABLE_CLAUDEAI_MCP_SERVERS=true\)/);
    assert.equal((await connectorsState(env)).mode, 'keep');
  });

  it('names the mode: an enabled plugin without the variable hides them from the next session', async () => {
    await installPlugins('pro-tool-call@pro-tool-call');
    await writeSettings({ enabledPlugins: { 'pro-tool-call@pro-tool-call': true } });
    assert.equal((await connectorsState(env)).mode, 'hide');
    await writeSettings({ enabledPlugins: { 'pro-tool-call@pro-tool-call': false } });
    assert.equal((await connectorsState(env)).mode, 'show');
  });

  it('records the account connectors hide switched off, and forgets those switched back on', async () => {
    await claudeConnectorsCommand(['hide', '--turned-off', 'Grafana Cloud', 'Slack', 'Slack'], env);
    const record = join(dir, 'xdg', 'pro-tool-call', 'claude-connectors.json');
    assert.deepEqual(JSON.parse(await readFile(record, 'utf8')), { turnedOff: ['Grafana Cloud', 'Slack'] });
    if (process.platform !== 'win32') assert.equal((await stat(record)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await claudeConnectorsCommand(['status', '--json'], env)).turnedOff, ['Grafana Cloud', 'Slack']);
    assert.match(await claudeConnectorsCommand(['status'], env), /switched off by \/pro-tool-call:connectors hide: Grafana Cloud, Slack/);
    // Already hidden: only the record changes.
    assert.match(await claudeConnectorsCommand(['hide', '--turned-off', 'Gmail'], env), /Recorded the switched connectors/);
    await claudeConnectorsCommand(['keep', '--turned-on', 'Slack', 'Gmail'], env);
    assert.deepEqual(JSON.parse(await readFile(record, 'utf8')), { turnedOff: ['Grafana Cloud'] });
    const status = JSON.parse(await claudeConnectorsCommand(['status', '--json'], env));
    assert.equal(status.mode, 'keep');
    // A broken record reads as empty rather than failing the command.
    await writeFile(record, '{ broken');
    assert.deepEqual((await connectorsState(env)).turnedOff, []);
  });

  it('says that Claude Desktop follows the account switches, not the variable', async () => {
    assert.match(await claudeConnectorsCommand(['status'], env), /Claude Desktop's Code tab.*\/pro-tool-call:connectors <mode>/);
  });
});

describe('plugin SessionStart hook', () => {
  it('only reports when the session already started with the connectors hidden', async () => {
    await writeSettings({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    const before = await readFile(settingsFile(), 'utf8');
    const message = await hook.sessionStart({ ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
    assert.match(message, /^Your claude.ai connectors are hidden while Pro-Tool-Call is on/);
    assert.doesNotMatch(message, /next/);
    assert.equal(await readFile(settingsFile(), 'utf8'), before);
  });

  it('hides them from the next session when this one started without the variable', async () => {
    await writeSettings({ model: 'opus', env: { KEEP: '1' } });
    const message = await hook.sessionStart(env);
    assert.deepEqual(await readSettings(), { model: 'opus', env: { KEEP: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    assert.match(message, /from your next Claude Code session.*this one still has them/);
    assert.match(message, /claude-connectors show/);
    // Set in the file since the session started: nothing to write, still "next session".
    assert.match(await hook.sessionStart(env), /from your next Claude Code session/);
  });

  it('creates the settings file and leaves a broken one alone', async () => {
    await hook.sessionStart(env);
    assert.deepEqual(await readSettings(), { env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    await writeSettings('{ broken');
    assert.match(await hook.sessionStart(env), /could not read .* left the claude.ai connectors as they are/);
    assert.equal(await readFile(settingsFile(), 'utf8'), '{ broken');
    await writeSettings({ env: [] });
    assert.match(await hook.sessionStart(env), /no "env" object/);
  });

  it('leaves keep alone', async () => {
    await writeSettings({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' } });
    const before = await readFile(settingsFile(), 'utf8');
    const output = await hook.sessionStartOutput({ ...env, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
    assert.match(output.systemMessage, /both on \(`claude-connectors keep`\)/);
    assert.equal(output.hookSpecificOutput, undefined, 'nothing to offer while keeping both');
    assert.equal(await readFile(settingsFile(), 'utf8'), before);
  });

  it('asks Claude to offer the command only in Claude Desktop, while hiding', async () => {
    await writeSettings({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    const desktop = await hook.sessionStartOutput({ ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
    assert.equal(desktop.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(desktop.hookSpecificOutput!.additionalContext, /session_connectors_status.*\/pro-tool-call:connectors hide.*Switch nothing without a yes/s);
    const terminal = await hook.sessionStartOutput({ ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_ENTRYPOINT: 'cli' });
    assert.equal(terminal.hookSpecificOutput, undefined);
    assert.equal(terminal.systemMessage, desktop.systemMessage);
  });

  it('uses the same variable as the command', () => {
    assert.equal(hook.VARIABLE, 'ENABLE_CLAUDEAI_MCP_SERVERS');
  });
});
