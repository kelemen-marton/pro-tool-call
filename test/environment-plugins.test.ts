import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { choosePlugins, installedPlugins } from '../src/environment-plugins.ts';
import { environmentsCommand } from '../src/environments.ts';
import { parseProfiles, type PluginSelector } from '../src/profiles.ts';

type HookPlugins = { choosePlugins: typeof choosePlugins; environmentPlugins: (envs: unknown, name: string) => PluginSelector | undefined };
const hookPlugins = (await import(new URL('../plugin/hooks/plugins.mjs', import.meta.url).href)) as HookPlugins;
const sessionStart = (await import(new URL('../plugin/hooks/session-start.mjs', import.meta.url).href)) as {
  sessionStartOutput: (env: NodeJS.ProcessEnv, appDir?: string) => Promise<{ systemMessage: string }>;
};

let dir: string;
let env: NodeJS.ProcessEnv;
let project: string;
let profileFile: string;
const json = (file: string, value: unknown) => mkdir(join(file, '..'), { recursive: true }).then(() => writeFile(file, JSON.stringify(value)));
const agents = { rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } } };
const environments = {
  base: { select: 'rovo', plugins: 'typescript-lsp, frontend-design' },
  web: { extends: 'base', plugins: 'cloudflare, !frontend-design' },
  plain: 'rovo',
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-env-plugins-'));
  project = join(dir, 'project');
  profileFile = join(dir, 'xdg', 'pro-tool-call', 'integrations.json');
  env = { CLAUDE_CONFIG_DIR: join(dir, 'claude'), XDG_CONFIG_HOME: join(dir, 'xdg'), HOME: dir };
  await mkdir(project, { recursive: true });
  await json(join(dir, 'claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'pro-tool-call@pro-tool-call': [], 'cloudflare@market': [] } });
  for (const name of ['typescript-lsp', 'frontend-design', 'cloudflare']) {
    await json(join(dir, 'claude', 'plugins', 'synced', 'acct', name, '.claude-plugin', 'plugin.json'), { name });
  }
  await json(profileFile, { agents, environments });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const deps = (shown: string[] = []) => ({
  file: profileFile,
  env,
  appDir: undefined,
  records: async () => [],
  cwd: project,
  confirm: async () => true,
  show: (t: string) => void shown.push(t),
  interactive: true,
});

describe('environment plugins', () => {
  it('lists registry and synced plugins', async () => {
    assert.deepEqual((await installedPlugins(env)).map((p) => p.id), ['pro-tool-call@pro-tool-call', 'cloudflare@market', 'cloudflare@synced', 'frontend-design@synced', 'typescript-lsp@synced']);
  });

  it('inherits plugins through extends, and an environment may only choose plugins', () => {
    const profiles = parseProfiles({ agents, environments: { ...environments, tools: { plugins: 'docker-skills' } } });
    assert.equal(profiles.environmentPlugins!['web'], 'typescript-lsp, frontend-design, cloudflare, !frontend-design');
    assert.equal(profiles.environmentPlugins!['tools'], 'docker-skills');
    assert.equal(profiles.environmentPlugins!['plain'], undefined);
    assert.equal(hookPlugins.environmentPlugins(environments, 'web'), profiles.environmentPlugins!['web']);
  });

  it('extending several: enables what any parent does, applies only its own exclusions to the union, each plugin once', async () => {
    const several = {
      ...environments,
      lsp: { plugins: 'typescript-lsp, cloudflare' },
      every: { extends: ['web', 'base', 'lsp'], plugins: 'cloudflare' },
      trimmed: { extends: ['web', 'lsp'], plugins: '!cloudflare' },
      child: { extends: 'every', plugins: '!typescript-lsp' },
      none: { extends: ['plain', 'plain2'], select: 'rovo' },
      plain2: 'rovo',
    };
    const profiles = parseProfiles({ agents, environments: several });
    const web = 'typescript-lsp, frontend-design, cloudflare, !frontend-design';
    assert.deepEqual(profiles.environmentPlugins!['every'], { from: [web, 'typescript-lsp, frontend-design', 'typescript-lsp, cloudflare'], select: 'cloudflare' });
    assert.deepEqual(profiles.environmentPlugins!['child'], { from: [web, 'typescript-lsp, frontend-design', 'typescript-lsp, cloudflare'], select: 'cloudflare, !typescript-lsp' });
    assert.equal(profiles.environmentPlugins!['none'], undefined);
    for (const name of ['every', 'trimmed', 'child', 'none', 'web']) assert.deepEqual(hookPlugins.environmentPlugins(several, name), profiles.environmentPlugins![name], name);

    const plugins = await installedPlugins(env);
    const on = (name: string) => Object.entries(choosePlugins(profiles.environmentPlugins![name]!, plugins).enabled).filter(([, v]) => v).map(([id]) => id);
    // web leaves frontend-design out, but base enables it: the union wins.
    assert.deepEqual(on('every'), ['pro-tool-call@pro-tool-call', 'cloudflare@market', 'cloudflare@synced', 'cloudflare@inline', 'frontend-design@synced', 'frontend-design@inline', 'typescript-lsp@synced', 'typescript-lsp@inline']);
    assert.deepEqual(on('trimmed'), ['pro-tool-call@pro-tool-call', 'typescript-lsp@synced', 'typescript-lsp@inline']);
    assert.deepEqual(on('child'), ['pro-tool-call@pro-tool-call', 'cloudflare@market', 'cloudflare@synced', 'cloudflare@inline', 'frontend-design@synced', 'frontend-design@inline']);
    for (const name of ['every', 'trimmed', 'child']) {
      assert.deepEqual(hookPlugins.choosePlugins(profiles.environmentPlugins![name]!, plugins), choosePlugins(profiles.environmentPlugins![name]!, plugins), name);
    }
    assert.deepEqual(choosePlugins({ from: ['missing', 'missing'], select: 'missing' }, plugins).unknown, ['missing']);
  });

  it('chooses by name or id, leaves out with !, keeps Pro-Tool-Call on, and the hook agrees', async () => {
    const plugins = await installedPlugins(env);
    for (const selector of ['typescript-lsp, cloudflare, !frontend-design, missing', 'cloudflare@synced, !cloudflare@market', '']) {
      assert.deepEqual(hookPlugins.choosePlugins(selector, plugins), choosePlugins(selector, plugins), selector);
    }
    assert.deepEqual(choosePlugins('typescript-lsp, cloudflare, !frontend-design, missing', plugins), {
      enabled: { 'pro-tool-call@pro-tool-call': true, 'cloudflare@market': true, 'cloudflare@synced': true, 'cloudflare@inline': true, 'frontend-design@synced': false, 'frontend-design@inline': false, 'typescript-lsp@synced': true, 'typescript-lsp@inline': true },
      unknown: ['missing'],
    });
  });

  it('apply writes the choice into settings.local.json, keeping the rest, and which reports drift', async () => {
    await json(join(project, '.claude', 'settings.local.json'), { permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'other@x': true, 'cloudflare@market': false } });
    assert.match(await environmentsCommand(['which', '--json'], deps()).then(() => environmentsCommand(['which'], { ...deps(), env: { ...env, PTC_ENV: 'web' } })), /differs from environment web/);
    const shown: string[] = [];
    await environmentsCommand(['apply', '--env', 'web', '--yes'], deps(shown));
    const written = JSON.parse(await readFile(join(project, '.claude', 'settings.local.json'), 'utf8'));
    assert.deepEqual(written, {
      permissions: { allow: ['Bash(ls)'] },
      enabledPlugins: { 'other@x': true, 'cloudflare@market': true, 'pro-tool-call@pro-tool-call': true, 'cloudflare@synced': true, 'cloudflare@inline': true, 'frontend-design@synced': false, 'frontend-design@inline': false, 'typescript-lsp@synced': true, 'typescript-lsp@inline': true },
    });
    assert.match(shown.join('\n'), /cloudflare@market: false -> true/);
    assert.ok(JSON.parse(await readFile(join(project, '.claude', 'settings.local.json.bak'), 'utf8')).permissions);
    assert.match(await environmentsCommand(['which'], { ...deps(), env: { ...env, PTC_ENV: 'web' } }), /enables environment web's plugins/);

    // The environment comes from the resolution without --env; one that doesn't manage plugins writes nothing.
    assert.match(await environmentsCommand(['apply', '--yes'], { ...deps(), env: { ...env, PTC_ENV: 'plain' } }), /doesn't manage plugins/);
    await assert.rejects(environmentsCommand(['apply', '--env', 'web'], { ...deps(), interactive: false }), /Pass --yes/);
  });

  it("apply refuses links a project could plant, keeps the file's mode, and keeps what was written while it asked", async () => {
    const settings = join(project, '.claude', 'settings.local.json');
    await json(settings, { permissions: { allow: [] } });
    await chmod(settings, 0o600);
    // A committed .bak link to a file outside the project.
    const victim = join(dir, 'victim');
    await writeFile(victim, 'untouched');
    await symlink(victim, `${settings}.bak`);
    await environmentsCommand(['apply', '--env', 'web', '--yes'], deps());
    assert.equal(await readFile(victim, 'utf8'), 'untouched');
    assert.equal((await lstat(`${settings}.bak`)).isSymbolicLink(), false);
    // Windows has no POSIX modes to keep.
    if (process.platform !== 'win32') assert.equal((await stat(settings)).mode & 0o777, 0o600);
    // The settings file itself, or .claude, as a link: refused.
    await rm(settings);
    await symlink(victim, settings);
    await assert.rejects(environmentsCommand(['apply', '--env', 'web', '--yes'], deps()), /link/);
    const other = join(dir, 'other');
    await mkdir(join(other, '.claude'), { recursive: true });
    await rm(join(project, '.claude'), { recursive: true });
    await symlink(join(other, '.claude'), join(project, '.claude'));
    await assert.rejects(environmentsCommand(['apply', '--env', 'web', '--yes'], deps()), /link/);
    assert.equal(await stat(join(other, '.claude', 'settings.local.json')).then(() => true, () => false), false);
    // A rule written while the question waited is kept.
    await rm(join(project, '.claude'));
    await json(settings, {});
    const asking = { ...deps(), confirm: async () => (await json(settings, { permissions: { allow: ['Bash(ls)'] } }), true) };
    await environmentsCommand(['apply', '--env', 'web'], asking);
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')).permissions, { allow: ['Bash(ls)'] });
  });

  it('the start-up hook warns when the folder differs from the environment', async () => {
    const out = await sessionStart.sessionStartOutput({ ...env, PTC_ENV: 'web', CLAUDE_PROJECT_DIR: project }, join(dir, 'no-app'));
    assert.match(out.systemMessage, /this folder's plugins differ from environment web's .*environments apply/);
    await environmentsCommand(['apply', '--env', 'web', '--yes'], deps());
    const after = await sessionStart.sessionStartOutput({ ...env, PTC_ENV: 'web', CLAUDE_PROJECT_DIR: project }, join(dir, 'no-app'));
    assert.doesNotMatch(after.systemMessage, /plugins differ/);
  });
});
