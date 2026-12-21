/**
 * Choosing the environment per Claude environment and per session (docs/design/environment-overrides.md): the
 * resolution order, the Claude Desktop lookup and its folder check, session overrides, warnings, the CLI and the
 * live switch.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { activate, chooseEnvironment, claudeEnvironmentProblems, describeActivation } from '../src/activation.ts';
import { claudeAppDir, claudeEnvironmentOf, samePath, savedEnvironments, sessionGone } from '../src/claude-app.ts';
import { environmentsCommand, sessionOf } from '../src/environments.ts';
import type { OwnershipDeps } from '../src/local.ts';
import { setClaudeEnvironment } from '../src/profile-edit.ts';
import { parseProfiles } from '../src/profiles.ts';
import { environmentFields, recordRun, renameRetrying, runningServers, type RunRecord } from '../src/runtime.ts';
import { clearOverride, OVERRIDE_MAX_AGE_MS, overrideFile, pruneOverrides, readOverride, writeOverride } from '../src/session-override.ts';

const hook = (await import(new URL('../plugin/hooks/environment.mjs', import.meta.url).href)) as {
  defaultAppDir: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string;
  samePath: (a: string, b: string, platform: NodeJS.Platform) => boolean;
  environmentCheck: (env: NodeJS.ProcessEnv, configDir: string, appDir?: string) => Promise<{ environment: string; chosenBy: string; claudeEnvironment?: string; warnings: string[] } | undefined>;
};
const sessionStart = (await import(new URL('../plugin/hooks/session-start.mjs', import.meta.url).href)) as {
  sessionStartOutput: (env: NodeJS.ProcessEnv, appDir?: string) => Promise<{ systemMessage: string; hookSpecificOutput?: { additionalContext: string } }>;
};

const agents = {
  rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } },
  mon: { mcpMode: 'plain', url: 'https://mon.example.com/mcp', auth: { type: 'none' } },
};
const environments = { default: 'rovo', payments: 'rovo, mon', observability: 'mon' };
const profiles = (claudeEnvironments?: Record<string, string>) => parseProfiles({ agents, environments, ...(claudeEnvironments ? { claudeEnvironments } : {}) });

const ACCOUNT = '11111111-2222-3333-4444-555555555555';
const SESSION = 'local_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const PRESET = 'preset-1';

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A Claude Desktop data folder with one saved environment and one session record started from it. */
async function appFixture(options: { cwd: string; environmentId?: string; presets?: unknown; name?: string }): Promise<string> {
  const appDir = await tempDir('ptc-app-');
  const folder = join(appDir, 'claude-code-sessions', ACCOUNT, 'aaaa-bbbb');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `${SESSION}.json`),
    JSON.stringify({ sessionId: SESSION, cwd: options.cwd, ...(options.environmentId === undefined ? { startedFromEnvironmentId: PRESET } : options.environmentId ? { startedFromEnvironmentId: options.environmentId } : {}) }),
  );
  const presets = options.presets ?? { byAccount: { [ACCOUNT]: { presets: [{ id: PRESET, name: options.name ?? 'my-app [local]', target: { kind: 'local', cwd: options.cwd } }] } } };
  await writeFile(join(appDir, 'ccd-session-presets.json'), JSON.stringify(presets));
  return appDir;
}

const sessionEnv = (project: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  CLAUDE_CODE_HOST_SESSION_ID: SESSION,
  CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT,
  CLAUDE_PROJECT_DIR: project,
  ...extra,
});

describe('environment overrides: resolution order', () => {
  const all = profiles({ 'my-app [local]': 'observability' });

  it('goes session override, PTC_ENV, Claude environment, the default option, default, everything', () => {
    const env = { PTC_ENV: 'payments', PTC_DEFAULT_ENV: 'observability' };
    assert.equal(chooseEnvironment(all, env, { session: 'default', claudeEnvironment: 'my-app [local]' }).chosenBy, 'session');
    assert.equal(chooseEnvironment(all, env, { session: 'default', claudeEnvironment: 'my-app [local]' }).requested, 'default');
    // PTC_ENV, as the saved environment or the project's settings set it, wins over the profile's entry.
    const variable = chooseEnvironment(all, env, { claudeEnvironment: 'my-app [local]' });
    assert.deepEqual([variable.chosenBy, variable.requested, variable.variable], ['PTC_ENV', 'payments', 'PTC_ENV']);
    const claude = chooseEnvironment(all, { PTC_DEFAULT_ENV: 'default' }, { claudeEnvironment: 'my-app [local]' });
    assert.deepEqual([claude.chosenBy, claude.requested], ['claudeEnvironment', 'observability']);
    assert.equal(chooseEnvironment(all, { PTC_DEFAULT_ENV: 'payments' }, { claudeEnvironment: 'other [local]' }).chosenBy, 'default option');
    const option = chooseEnvironment(all, { PTC_DEFAULT_ENV: 'observability' });
    assert.deepEqual([option.chosenBy, option.requested, option.defaultOption], ['default option', 'observability', 'observability']);
    assert.equal(chooseEnvironment(all, {}).chosenBy, 'default');
    assert.equal(chooseEnvironment(parseProfiles({ agents, environments: { payments: 'rovo' } }), {}).chosenBy, 'all');
  });

  it('reads the name from before the rename at the PTC_ENV step, and lowercases names', () => {
    const choice = chooseEnvironment(all, { A2A_BRIDGE_ENV: 'Payments' }, { session: ' ' });
    assert.deepEqual([choice.chosenBy, choice.requested, choice.variable, choice.incoming], ['PTC_ENV', 'payments', 'A2A_BRIDGE_ENV', 'payments']);
    assert.equal(chooseEnvironment(all, {}, { session: 'Payments' }).requested, 'payments');
  });

  it('loads what the winning step names, and nothing for an unknown one', () => {
    const loaded = (a: ReturnType<typeof activate>) => [...a.profiles.integrations.keys()].sort().join(',');
    assert.equal(loaded(activate(all, { PTC_ENV: 'default' }, chooseEnvironment(all, { PTC_ENV: 'default' }, { session: 'payments' }))), 'mon,rovo');
    assert.equal(loaded(activate(all, {}, chooseEnvironment(all, {}, { claudeEnvironment: 'my-app [local]' }))), 'mon');
    assert.equal(loaded(activate(all, {}, chooseEnvironment(all, {}, { session: 'all' }))), 'mon,rovo');
    const unknown = activate(all, {}, chooseEnvironment(all, {}, { session: 'nowhere' }));
    assert.equal(loaded(unknown), '');
    assert.match(unknown.disabled!, /this session's override \(nowhere\) matches no environment/);
    // PTC_ENABLED=false still wins over everything.
    assert.match(activate(all, { PTC_ENABLED: 'false' }, chooseEnvironment(all, {}, { session: 'payments' })).disabled!, /PTC_ENABLED=false/);
  });

  it('keeps the messages of a choice by variable as they were', () => {
    assert.match(activate(all, { PTC_ENV: 'typo' }).disabled!, /^PTC_ENV=typo matches no environment in the profile \(it has: default, payments, observability\)/);
    assert.match(activate(all, { PTC_DEFAULT_ENV: 'typo' }).disabled!, /^PTC_DEFAULT_ENV=typo matches no environment/);
  });
});

describe('environment overrides: warnings', () => {
  it('names an override, PTC_ENV, the option or an entry that matches no environment', () => {
    const all = profiles({ 'my-app [local]': 'gone' });
    const choice = chooseEnvironment(all, { PTC_ENV: 'typo', PTC_DEFAULT_ENV: 'other' }, { session: 'nope', claudeEnvironment: 'my-app [local]' });
    const text = choice.warnings.join('\n');
    assert.match(text, /this session's override names environment nope, which the profile doesn't define \(it has: default, payments, observability, all\)/);
    assert.match(text, /claudeEnvironments entry for "my-app \[local\]" names environment gone/);
    assert.match(text, /PTC_ENV names environment typo/);
    assert.match(text, /PTC_DEFAULT_ENV \(the Environment option\) names environment other/);
  });

  it('says when PTC_ENV wins over a different entry, or the session over a different PTC_ENV, and not when they agree', () => {
    const all = profiles({ 'my-app [local]': 'observability' });
    const claude = chooseEnvironment(all, { PTC_ENV: 'payments' }, { claudeEnvironment: 'my-app [local]' });
    assert.equal(claude.requested, 'payments');
    assert.deepEqual(claude.warnings, [
      `"my-app [local]" sets PTC_ENV=payments, or the project's settings do, which wins; the profile's claudeEnvironments entry for it says observability: update or remove the entry`,
    ]);
    assert.deepEqual(chooseEnvironment(all, { PTC_ENV: 'observability' }, { claudeEnvironment: 'my-app [local]' }).warnings, []);
    const session = chooseEnvironment(all, { PTC_ENV: 'payments' }, { session: 'default' });
    assert.deepEqual(session.warnings, ["PTC_ENV is payments; this session's override chooses default"]);
    // The instructions carry them, after the active environment.
    const note = describeActivation(activate(all, { PTC_ENV: 'payments' }, session), all)!;
    assert.match(note, /^Environment: default \(this session's override\)\./);
    assert.match(note, /\nEnvironment warning: PTC_ENV is payments; this session's override chooses default\.$/);
  });

  it("checks the profile's entries against the environments and the saved Claude environments", () => {
    const all = profiles({ 'my-app [local]': 'payments', 'old [local]': 'gone' });
    const problems = claudeEnvironmentProblems(all, ['my-app [local]']);
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /entry "old \[local\]" names environment gone/);
    assert.match(problems[1]!, /entry "old \[local\]" matches no saved Claude Desktop environment \(there are: "my-app \[local\]"\)/);
    // Without the app's list, only the environments are checked.
    assert.equal(claudeEnvironmentProblems(all, undefined).length, 1);
  });

  it('refuses malformed entries in the profile, and lowercases their environments', () => {
    assert.deepEqual(profiles({ 'my-app [local]': 'Payments' }).claudeEnvironments, { 'my-app [local]': 'payments' });
    assert.throws(() => profiles({ 'my-app [local]': 'two words' }), /claudeEnvironments/);
    assert.throws(() => profiles({ 'line\nbreak': 'payments' }), /claudeEnvironments/);
    assert.equal(profiles({}).claudeEnvironments, undefined);
  });
});

describe('environment overrides: the Claude Desktop lookup', () => {
  let project: string;
  before(async () => {
    project = await tempDir('ptc-project-');
  });

  it('finds the saved environment the session was started from, by name', async () => {
    const appDir = await appFixture({ cwd: project });
    assert.deepEqual(await claudeEnvironmentOf(sessionEnv(project), appDir), { name: 'my-app [local]', record: join(appDir, 'claude-code-sessions', ACCOUNT, 'aaaa-bbbb', `${SESSION}.json`) });
    assert.deepEqual(await savedEnvironments(appDir, ACCOUNT), [{ id: PRESET, name: 'my-app [local]' }]);
  });

  it("refuses a session record for another folder: a spoofed session id can't borrow another folder's entry", async () => {
    const appDir = await appFixture({ cwd: join(project, 'elsewhere') });
    const found = await claudeEnvironmentOf(sessionEnv(project), appDir);
    assert.equal(found.name, undefined);
    assert.match(found.note!, /another folder than CLAUDE_PROJECT_DIR/);
    // Without CLAUDE_PROJECT_DIR the folder can't be checked, so nothing is used.
    assert.match((await claudeEnvironmentOf(sessionEnv(project, { CLAUDE_PROJECT_DIR: '' }), appDir)).note!, /CLAUDE_PROJECT_DIR is not set/);
  });

  it('skips, with a note, whatever is missing, malformed or gone', async () => {
    const appDir = await appFixture({ cwd: project });
    assert.deepEqual(await claudeEnvironmentOf({}, appDir), {}, 'not an app session');
    assert.match((await claudeEnvironmentOf(sessionEnv(project), undefined)).note!, /data folder is unknown/);
    assert.match((await claudeEnvironmentOf(sessionEnv(project, { CLAUDE_CODE_HOST_SESSION_ID: '../../etc' }), appDir)).note!, /missing or malformed/);
    assert.match((await claudeEnvironmentOf(sessionEnv(project, { CLAUDE_CODE_HOST_SESSION_ID: 'local_other' }), appDir)).note!, /record wasn't found/);
    // A session started without a saved environment has none, and that is no problem.
    const plain = await appFixture({ cwd: project, environmentId: '' });
    assert.equal((await claudeEnvironmentOf(sessionEnv(project), plain)).note, undefined);
    assert.equal((await claudeEnvironmentOf(sessionEnv(project), plain)).name, undefined);
    // The saved environment deleted since, or the list unreadable.
    const deleted = await appFixture({ cwd: project, environmentId: 'preset-gone' });
    assert.match((await claudeEnvironmentOf(sessionEnv(project), deleted)).note!, /no longer in Claude Desktop's list/);
    const broken = await appFixture({ cwd: project });
    await writeFile(join(broken, 'ccd-session-presets.json'), '{ not json');
    assert.match((await claudeEnvironmentOf(sessionEnv(project), broken)).note!, /list of saved environments can't be read/);
    assert.equal(await savedEnvironments(broken, ACCOUNT), undefined);
    const record = join(broken, 'claude-code-sessions', ACCOUNT, 'aaaa-bbbb', `${SESSION}.json`);
    await writeFile(record, '{ not json');
    assert.match((await claudeEnvironmentOf(sessionEnv(project), broken)).note!, /record can't be read/);
  });

  it("looks in Electron's data folder on each platform, the plugin's hook too", () => {
    const env = { HOME: '/home/me', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' };
    const expected: Array<[NodeJS.Platform, string]> = [
      ['darwin', join('/home/me', 'Library', 'Application Support', 'Claude')],
      ['win32', join('C:\\Users\\me\\AppData\\Roaming', 'Claude')],
      ['linux', join('/home/me', '.config', 'Claude')],
    ];
    for (const [platform, dir] of expected) {
      assert.equal(claudeAppDir(env, platform), dir, platform);
      assert.equal(hook.defaultAppDir(env, platform), dir, `hook on ${platform}`);
    }
    assert.equal(claudeAppDir({ HOME: '/home/me', XDG_CONFIG_HOME: '/cfg' }, 'linux'), join('/cfg', 'Claude'));
  });

  it('compares folders without case or separators on Windows only, the same in the hook', () => {
    const cases: Array<[string, string, NodeJS.Platform, boolean]> = [
      ['C:\\Users\\Me\\Proj', 'c:/users/me/proj/', 'win32', true],
      ['C:\\Users\\Me\\Proj', 'C:\\Users\\Me\\Other', 'win32', false],
      ['/home/me/Proj', '/home/me/proj', 'linux', false],
      ['/home/me/proj/', '/home/me/proj', 'linux', true],
    ];
    for (const [a, b, platform, same] of cases) {
      assert.equal(samePath(a, b, platform), same, `${a} ${b} ${platform}`);
      assert.equal(hook.samePath(a, b, platform), same, `hook: ${a} ${b} ${platform}`);
    }
  });

  it("matches a Windows session record's folder written another way", async () => {
    const appDir = await appFixture({ cwd: 'C:\\Users\\Me\\Proj' });
    const found = await claudeEnvironmentOf(sessionEnv('c:/users/me/proj'), appDir, 'win32');
    assert.equal(found.name, 'my-app [local]');
    assert.match((await claudeEnvironmentOf(sessionEnv('c:/users/me/other'), appDir, 'win32')).note!, /another folder/);
  });

  it("tells a session whose record is gone, but not when the account's folder is missing", async () => {
    const appDir = await appFixture({ cwd: project });
    assert.equal(await sessionGone(appDir, ACCOUNT, SESSION), false);
    assert.equal(await sessionGone(appDir, ACCOUNT, 'local_gone'), true);
    assert.equal(await sessionGone(appDir, 'other-account', 'local_gone'), false);
    assert.equal(await sessionGone(undefined, ACCOUNT, 'local_gone'), false);
  });
});

describe('environment overrides: session overrides', () => {
  it('are written privately, read back, cleared, and refuse bad names', async () => {
    const env = { XDG_CONFIG_HOME: await tempDir('ptc-override-') };
    assert.equal(await readOverride(SESSION, env), undefined);
    const file = await writeOverride(SESSION, 'payments', env, 1_000);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readOverride(SESSION, env), { environment: 'payments', setAt: 1_000 });
    await assert.rejects(writeOverride(SESSION, 'Two Words', env), /not an environment name/);
    assert.throws(() => overrideFile('../escape', env), /not a Claude session id/);
    assert.equal(await clearOverride(SESSION, env), true);
    assert.equal(await clearOverride(SESSION, env), false);
  });

  it("are removed once the session's record is gone, or when old and no server belongs to them", async () => {
    const env = { XDG_CONFIG_HOME: await tempDir('ptc-prune-') };
    const now = Date.now();
    await writeOverride('local_live', 'payments', env, now - 2 * OVERRIDE_MAX_AGE_MS);
    await writeOverride('local_old', 'payments', env, now - 2 * OVERRIDE_MAX_AGE_MS);
    await writeOverride('local_recent', 'payments', env, now);
    await writeOverride('local_gone', 'payments', env, now);
    const removed = await pruneOverrides(new Set(['local_live']), async (s) => s === 'local_gone', env, now);
    assert.deepEqual(removed.sort(), ['local_gone', 'local_old']);
    assert.ok(await readOverride('local_live', env));
    assert.ok(await readOverride('local_recent', env));
  });
});

describe('environment overrides: the run record', () => {
  it('keeps the choice by name only, and follows it as it changes', async () => {
    const env = { XDG_CONFIG_HOME: await tempDir('ptc-run-') };
    const all = profiles({ 'my-app [local]': 'observability' });
    const first = activate(all, { PTC_ENV: 'payments', PTC_DEFAULT_ENV: 'default' }, chooseEnvironment(all, { PTC_ENV: 'payments', PTC_DEFAULT_ENV: 'default' }, { claudeEnvironment: 'my-app [local]' }));
    const update = await recordRun({ installation: 'plugin', profilesFile: '/p.json', standby: false, session: SESSION, ...environmentFields(first) }, env);
    const read = async () => (await runningServers(env, { bootedAt: 0 })).find((r) => r.pid === process.pid)!;
    let record = await read();
    assert.deepEqual(
      { environment: record.environment, chosenBy: record.chosenBy, incomingEnv: record.incomingEnv, defaultEnv: record.defaultEnv, claudeEnvironment: record.claudeEnvironment, session: record.session },
      { environment: 'payments', chosenBy: 'PTC_ENV', incomingEnv: 'payments', defaultEnv: 'default', claudeEnvironment: 'my-app [local]', session: SESSION },
    );
    assert.equal(record.warnings?.length, 1);
    // The update's promise settles once the record is written: no polling, which a slow runner could outlast.
    await update({ environment: environmentFields(activate(all, {}, chooseEnvironment(all, {}, { session: 'payments' }))) });
    record = await read();
    assert.equal(record.chosenBy, 'session');
    assert.equal(record.environment, 'payments');
    assert.equal(record.incomingEnv, undefined, 'fields of the earlier choice are dropped');
    assert.equal(record.warnings, undefined);
  });
});

describe('environment overrides: the CLI', () => {
  const ownership: OwnershipDeps = { stat, uid: typeof process.getuid === 'function' ? process.getuid() : undefined, platform: process.platform, env: { PTC_LOCAL_SERVERS: '1' } };
  let config: string;
  let file: string;
  let project: string;
  let appDir: string;
  const shown: string[] = [];
  const records: RunRecord[] = [];
  const deps = (env: NodeJS.ProcessEnv, extra: object = {}) => ({
    file,
    env: { XDG_CONFIG_HOME: config, ...env },
    appDir,
    records: async () => records,
    ownership,
    show: (t: string) => shown.push(t),
    confirm: async () => true,
    cwd: project,
    ...extra,
  });
  before(async () => {
    config = await tempDir('ptc-cli-');
    project = await tempDir('ptc-cli-project-');
    file = join(config, 'integrations.json');
    await writeFile(file, JSON.stringify({ integrations: agents, environments }), { mode: 0o600 });
    appDir = await appFixture({ cwd: project });
  });

  it('writes and removes a Claude environment entry, checking both names and keeping .bak', async () => {
    const env = { CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT };
    await assert.rejects(environmentsCommand(['use', 'nope [local]', 'payments', '--yes'], deps(env)), /no saved environment "nope \[local\]"\. Its saved environments: "my-app \[local\]"/);
    await assert.rejects(environmentsCommand(['use', 'my-app [local]', 'nowhere', '--yes'], deps(env)), /no environment nowhere\. Its environments: default, payments, observability, all/);
    await assert.rejects(environmentsCommand(['use', 'my-app [local]', 'payments'], deps(env, { interactive: false })), /Pass --yes/);
    records.push({ pid: 42, installation: 'plugin', profilesFile: file, standby: false, startedAt: 0, session: SESSION, claudeEnvironment: 'my-app [local]', incomingEnv: 'default', environment: 'default', chosenBy: 'PTC_ENV' });
    const out = await environmentsCommand(['use', 'my-app [local]', 'Payments', '--yes'], deps(env));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).claudeEnvironments, { 'my-app [local]': 'payments' });
    assert.ok(await stat(`${file}.bak`));
    assert.match(out, /Sessions started from "my-app \[local\]" without a PTC_ENV now load environment payments/);
    assert.match(out, new RegExp(`Warning: open session ${SESSION} has PTC_ENV=default, which wins: this entry \\(payments\\) doesn't apply to it`));
    assert.match(shown.join('\n'), /claudeEnvironments\["my-app \[local\]"\]/);
    const cleared = await environmentsCommand(['use', 'my-app [local]', '--clear', '--yes'], deps(env));
    assert.equal(JSON.parse(await readFile(file, 'utf8')).claudeEnvironments, undefined);
    assert.match(cleared, /without a PTC_ENV are back to the Environment option or the defaults/);
    await assert.rejects(environmentsCommand(['use', 'my-app [local]', '--clear', '--yes'], deps(env)), /no claudeEnvironments entry for "my-app \[local\]"/);
    records.length = 0;
  });

  it("sets this session's override from CLAUDE_CODE_HOST_SESSION_ID or --session-id, and refuses without either", async () => {
    await assert.rejects(environmentsCommand(['use', '--session', 'payments'], deps({})), /No Claude session: CLAUDE_CODE_HOST_SESSION_ID is not set/);
    await assert.rejects(environmentsCommand(['use', '--session', 'nowhere'], deps({ CLAUDE_CODE_HOST_SESSION_ID: SESSION })), /no environment nowhere/);
    const out = await environmentsCommand(['use', '--session', 'payments'], deps({ CLAUDE_CODE_HOST_SESSION_ID: SESSION }));
    assert.match(out, new RegExp(`This session \\(${SESSION}\\) now loads environment payments`));
    assert.match(out, /No running .* server belongs to this session yet/);
    assert.equal((await readOverride(SESSION, { XDG_CONFIG_HOME: config }))?.environment, 'payments');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).claudeEnvironments, undefined, 'the profile is not touched');
    await environmentsCommand(['use', '--session-id', 'local_other', 'observability'], deps({}));
    assert.equal((await readOverride('local_other', { XDG_CONFIG_HOME: config }))?.environment, 'observability');
    assert.match(await environmentsCommand(['use', '--session-id', 'local_other', '--clear'], deps({})), /Removed this session's override/);
    await assert.rejects(environmentsCommand(['use', '--session-id', '../x', 'payments'], deps({})), /not a Claude session id/);
  });

  it('shows the resolution for the session step by step, and lists the Claude environments', async () => {
    await writeFile(file, JSON.stringify({ integrations: agents, environments, claudeEnvironments: { 'my-app [local]': 'observability', 'old [local]': 'payments' } }), { mode: 0o600 });
    const env = sessionEnv(project, { PTC_ENV: 'default' });
    await writeOverride(SESSION, 'payments', { XDG_CONFIG_HOME: config });
    const text = await environmentsCommand(['which'], deps(env));
    assert.match(text, /1\. Session override: payments {2}<- chosen/);
    assert.match(text, /2\. PTC_ENV: default\n/);
    assert.match(text, /3\. Claude environment: "my-app \[local\]", claudeEnvironments entry: observability\n/);
    assert.match(text, /Warning: PTC_ENV is default; this session's override chooses payments\./);
    await clearOverride(SESSION, { XDG_CONFIG_HOME: config });
    const json = JSON.parse(await environmentsCommand(['which', '--json'], deps(env)));
    assert.equal(json.choice.chosenBy, 'PTC_ENV');
    assert.match(json.choice.warnings[0], /which wins; the profile's claudeEnvironments entry for it says observability/);
    const unset = JSON.parse(await environmentsCommand(['which', '--json'], deps(sessionEnv(project))));
    assert.deepEqual([unset.choice.chosenBy, unset.choice.requested], ['claudeEnvironment', 'observability']);
    // A running server's record is what counts: it says what reached the server.
    records.push({ pid: 7, installation: 'plugin', profilesFile: file, standby: false, startedAt: 0, session: SESSION, incomingEnv: 'payments', environment: 'payments', chosenBy: 'PTC_ENV' });
    const running = await environmentsCommand(['which'], deps(env));
    assert.match(running, /Running server \(process 7\): environment payments, chosen by PTC_ENV\./);
    assert.match(running, /2\. PTC_ENV: payments {2}<- chosen/);
    records.length = 0;
    const list = await environmentsCommand(['list'], deps(env));
    assert.match(list, /- "my-app \[local\]": observability/);
    assert.match(list, /Warning: claudeEnvironments entry "old \[local\]" matches no saved Claude Desktop environment/);
  });

  it("shows the loaded environment's default sites in which and list", async () => {
    const sites = { ...agents, mon: { ...agents.mon, mcpTools: { url: 'https://{site}/mcp' }, url: undefined, sites: ['a.example.com', 'b.example.com'], defaultSite: 'a.example.com' } };
    const withSites = { ...environments, observability: { select: 'mon', defaultSites: { mon: 'b.example.com' } }, child: { extends: 'observability' } };
    await writeFile(file, JSON.stringify({ integrations: sites, environments: withSites }), { mode: 0o600 });
    assert.match(await environmentsCommand(['which'], deps({ PTC_ENV: 'child' })), /Loads: child, from PTC_ENV\.\nDefault sites \(over the integrations' own\): mon: b\.example\.com \(inherited\)\./);
    assert.doesNotMatch(await environmentsCommand(['which'], deps({ PTC_ENV: 'payments' })), /Default sites/);
    assert.match(await environmentsCommand(['list'], deps({})), /- observability\n {2}selects: mon\n {2}default sites: mon: b\.example\.com\n/);
  });

  it('knows the session only from a valid id', () => {
    assert.equal(sessionOf({ CLAUDE_CODE_HOST_SESSION_ID: SESSION }), SESSION);
    assert.equal(sessionOf({ CLAUDE_CODE_HOST_SESSION_ID: '../x' }), undefined);
    assert.equal(sessionOf({}), undefined);
  });

  it('edits only the entry, refusing an environment the profile lacks', () => {
    const raw = { environments: { a: 'x' }, claudeEnvironments: { keep: 'a' } };
    assert.deepEqual(setClaudeEnvironment(raw, 'new', 'all').raw.claudeEnvironments, { keep: 'a', new: 'all' });
    assert.throws(() => setClaudeEnvironment(raw, 'new', 'b'), /no environment b/);
    assert.deepEqual(setClaudeEnvironment(raw, 'keep', undefined).raw, { environments: { a: 'x' } });
  });
});

describe('environment overrides: the SessionStart hook', () => {
  it('warns a new session about a mismatch and names no other variable', async () => {
    const config = await tempDir('ptc-hook-');
    const project = await tempDir('ptc-hook-project-');
    await mkdir(join(config, 'pro-tool-call'), { recursive: true });
    await writeFile(join(config, 'pro-tool-call', 'integrations.json'), JSON.stringify({ integrations: agents, environments, claudeEnvironments: { 'my-app [local]': 'observability' } }));
    const appDir = await appFixture({ cwd: project });
    const env = sessionEnv(project, { PTC_ENV: 'payments', XDG_CONFIG_HOME: config, SECRET_THING: 'x' });
    const check = (await hook.environmentCheck(env, join(config, 'pro-tool-call'), appDir))!;
    assert.equal(check.environment, 'payments');
    assert.equal(check.claudeEnvironment, 'my-app [local]');
    assert.deepEqual(check.warnings, [
      `"my-app [local]" sets PTC_ENV=payments, or the project's settings do, which wins; the profile's claudeEnvironments entry for it says observability: update or remove the entry`,
    ]);
    const { PTC_ENV: _unset, ...withoutVariable } = env;
    assert.equal((await hook.environmentCheck(withoutVariable, join(config, 'pro-tool-call'), appDir))!.environment, 'observability');
    // A session override wins, and an unknown one is named.
    await mkdir(join(config, 'pro-tool-call', 'run', 'sessions'), { recursive: true });
    await writeFile(join(config, 'pro-tool-call', 'run', 'sessions', `${SESSION}.json`), JSON.stringify({ environment: 'nowhere', setAt: 1 }));
    const override = (await hook.environmentCheck(env, join(config, 'pro-tool-call'), appDir))!;
    assert.equal(override.environment, 'nowhere');
    assert.match(override.warnings.join('\n'), /this session's override names environment nowhere/);
    const output = await sessionStart.sessionStartOutput(env, appDir);
    assert.match(output.systemMessage, /Pro-Tool-Call loads environment nowhere \(this session's override\), with warnings: /);
    assert.match(output.hookSpecificOutput!.additionalContext, /Mention this to the user once/);
    assert.doesNotMatch(JSON.stringify(output), /SECRET_THING/);
    // A spoofed session (record for another folder) gets no Claude environment.
    const spoofed = (await hook.environmentCheck(sessionEnv(join(project, 'x'), { XDG_CONFIG_HOME: config }), join(config, 'other'), appDir));
    assert.equal(spoofed, undefined, 'no profile there');
    await rm(join(config, 'pro-tool-call', 'run'), { recursive: true });
    const elsewhere = (await hook.environmentCheck(sessionEnv(join(project, 'x'), { PTC_ENV: 'payments' }), join(config, 'pro-tool-call'), appDir))!;
    assert.equal(elsewhere.claudeEnvironment, undefined);
    assert.equal(elsewhere.environment, 'payments');
  });
});

describe('environment overrides: the running server', () => {
  const presets = (name: string) => JSON.stringify({ byAccount: { [ACCOUNT]: { presets: [{ id: PRESET, name }] } } });

  /** A server over stdio for one Claude session, with a profile of three loopback integrations and (on macOS) the app's files. */
  async function startServer(variables: NodeJS.ProcessEnv) {
    const home = await tempDir('ptc-live-env-');
    const config = join(home, 'pro-tool-call');
    await mkdir(config, { recursive: true });
    const file = join(config, 'integrations.json');
    // Loopback only: nothing listens there, so listing the tools fails at once.
    const plain = (name: string, port: number) => ({ [name]: { mcpTools: { url: `https://127.0.0.1:${port}/mcp` }, mcpMode: 'plain', auth: { type: 'none' } } });
    const integrations = { ...plain('alpha', 9), ...plain('beta', 10), ...plain('gamma', 11) };
    const write = (claudeEnvironments?: object) =>
      writeFile(file, JSON.stringify({ integrations, environments: { work: 'alpha', other: 'beta', third: 'gamma' }, ...(claudeEnvironments ? { claudeEnvironments } : {}) }));
    await write();
    const project = join(home, 'project');
    await mkdir(project);
    // The app's folder follows HOME and XDG_CONFIG_HOME (APPDATA on Windows), so it is the fixture's.
    const variablesOf = { HOME: home, XDG_CONFIG_HOME: home, APPDATA: join(home, 'AppData') };
    const appDir = claudeAppDir(variablesOf, process.platform);
    await mkdir(join(appDir, 'claude-code-sessions', ACCOUNT, 'f'), { recursive: true });
    await writeFile(join(appDir, 'claude-code-sessions', ACCOUNT, 'f', `${SESSION}.json`), JSON.stringify({ cwd: project, startedFromEnvironmentId: PRESET }));
    await writeFile(join(appDir, 'ccd-session-presets.json'), presets('my-app [local]'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
      env: { PATH: process.env['PATH'] ?? '', ...variablesOf, ...variables, ...sessionEnv(project) },
      stderr: 'pipe',
    });
    const out = { log: '' };
    transport.stderr?.on('data', (d) => (out.log += String(d)));
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    const until = async (check: () => boolean | Promise<boolean>, what: string): Promise<void> => {
      for (let i = 0; i < 400; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`timed out waiting for ${what}; log:\n${out.log}`);
    };
    const connects = async () => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.endsWith('__connect')).sort().join(',');
    return { client, out, until, connects, write, appDir, env: { XDG_CONFIG_HOME: home } };
  }

  it("switches live when this session's override changes, and warns when PTC_ENV wins over the profile's entry", async () => {
    const { client, out, until, connects, write, env } = await startServer({ PTC_ENV: 'work' });
    try {
      assert.equal(await connects(), 'alpha__connect');
      await writeOverride(SESSION, 'other', env);
      await until(async () => (await connects()) === 'beta__connect', 'the override');
      assert.match(out.log, /This session's environment override changed: integrations now beta/);
      const listed = (await client.callTool({ name: 'list_agents', arguments: {} })) as CallToolResult;
      assert.match((listed.content[0] as { text: string }).text, /^Environment warning: PTC_ENV is work; this session's override chooses other\./);
      // The record is written after the switch, so it can lag what the tools already show.
      await until(async () => (await runningServers(env)).find((r) => r.session === SESSION)?.chosenBy === 'session', 'the record');
      await clearOverride(SESSION, env);
      await until(async () => (await connects()) === 'alpha__connect', 'the override removed');
      await write({ 'my-app [local]': 'third' });
      await until(() => /"my-app \[local\]" sets PTC_ENV=work, or the project's settings do, which wins/.test(out.log), 'the stale entry warning');
      assert.match(out.log, /Claude environment: "my-app \[local\]"/);
      assert.equal(await connects(), 'alpha__connect', 'PTC_ENV still wins');
    } finally {
      await client.close();
    }
  });

  it("switches live when the profile's entry for the session's saved environment changes, or the saved environment is renamed", async () => {
    // No PTC_ENV: the plugin's Environment option is the fallback the entry wins over.
    const { client, out, until, connects, write, appDir, env } = await startServer({ PTC_DEFAULT_ENV: 'work' });
    const chosenBy = async () => (await runningServers(env)).find((r) => r.session === SESSION)?.chosenBy;
    try {
      assert.equal(await connects(), 'alpha__connect');
      assert.equal(await chosenBy(), 'default option');
      await write({ 'my-app [local]': 'third' });
      await until(async () => (await connects()) === 'gamma__connect', 'the new entry');
      assert.match(out.log, /The profile file changed: integrations now gamma/);
      await until(async () => (await chosenBy()) === 'claudeEnvironment', 'the record');
      await write({ 'my-app [local]': 'other' });
      await until(async () => (await connects()) === 'beta__connect', 'the changed entry');
      // Renamed in Claude Desktop: the entry no longer matches, so the option applies again.
      await writeFile(join(appDir, 'ccd-session-presets.json'), presets('my-app [renamed]'));
      await until(async () => (await connects()) === 'alpha__connect', 'the rename');
      assert.match(out.log, /Claude Desktop's saved environments changed: integrations now alpha/);
      await writeFile(join(appDir, 'ccd-session-presets.json'), presets('my-app [local]'));
      await until(async () => (await connects()) === 'beta__connect', 'the name back');
      await write();
      await until(async () => (await connects()) === 'alpha__connect', 'the entry removed');
    } finally {
      await client.close();
    }
  });
});

describe('renameRetrying', () => {
  it("tries again on Windows' transient errors only, and gives up after the last attempt", async () => {
    const failing = (codes: string[]) => {
      let calls = 0;
      const move = async () => {
        const code = codes[calls++];
        if (code) throw Object.assign(new Error(code), { code });
      };
      return { move: move as unknown as typeof import('node:fs/promises').rename, calls: () => calls };
    };
    const busy = failing(['EPERM', 'EBUSY', 'EACCES']);
    await renameRetrying('a', 'b', 10, busy.move);
    assert.equal(busy.calls(), 4);
    const missing = failing(['ENOENT']);
    await assert.rejects(renameRetrying('a', 'b', 10, missing.move), /ENOENT/);
    assert.equal(missing.calls(), 1);
    const stuck = failing(['EPERM', 'EPERM', 'EPERM']);
    await assert.rejects(renameRetrying('a', 'b', 3, stuck.move), /EPERM/);
    assert.equal(stuck.calls(), 3);
  });
});
