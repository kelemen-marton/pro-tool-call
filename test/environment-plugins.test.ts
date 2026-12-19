import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { choosePlugins, installedPlugins } from '../src/environment-plugins.ts';
import { environmentsCommand } from '../src/environments.ts';
import { parseProfiles } from '../src/profiles.ts';

type HookPlugins = { choosePlugins: typeof choosePlugins; environmentPlugins: (envs: unknown, name: string) => string | undefined };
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

  it('chooses by name or id, leaves out with !, keeps Pro-Tool-Call on, and the hook agrees', async () => {
    const plugins = await installedPlugins(env);
    for (const selector of ['typescript-lsp, cloudflare, !frontend-design, missing', 'cloudflare@synced, !cloudflare@market', '']) {
      assert.deepEqual(hookPlugins.choosePlugins(selector, plugins), choosePlugins(selector, plugins), selector);
    }
    assert.deepEqual(choosePlugins('typescript-lsp, cloudflare, !frontend-design, missing', plugins), {
      enabled: { 'pro-tool-call@pro-tool-call': true, 'cloudflare@market': true, 'cloudflare@synced': true, 'frontend-design@synced': false, 'typescript-lsp@synced': true },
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
      enabledPlugins: { 'other@x': true, 'cloudflare@market': true, 'pro-tool-call@pro-tool-call': true, 'cloudflare@synced': true, 'frontend-design@synced': false, 'typescript-lsp@synced': true },
    });
    assert.match(shown.join('\n'), /cloudflare@market: false -> true/);
    assert.ok(JSON.parse(await readFile(join(project, '.claude', 'settings.local.json.bak'), 'utf8')).permissions);
    assert.match(await environmentsCommand(['which'], { ...deps(), env: { ...env, PTC_ENV: 'web' } }), /enables environment web's plugins/);

    // The environment comes from the resolution without --env; one that doesn't manage plugins writes nothing.
    assert.match(await environmentsCommand(['apply', '--yes'], { ...deps(), env: { ...env, PTC_ENV: 'plain' } }), /doesn't manage plugins/);
    await assert.rejects(environmentsCommand(['apply', '--env', 'web'], { ...deps(), interactive: false }), /Pass --yes/);
  });

  it('the start-up hook warns when the folder differs from the environment', async () => {
    const out = await sessionStart.sessionStartOutput({ ...env, PTC_ENV: 'web', CLAUDE_PROJECT_DIR: project }, join(dir, 'no-app'));
    assert.match(out.systemMessage, /this folder's plugins differ from environment web's .*environments apply/);
    await environmentsCommand(['apply', '--env', 'web', '--yes'], deps());
    const after = await sessionStart.sessionStartOutput({ ...env, PTC_ENV: 'web', CLAUDE_PROJECT_DIR: project }, join(dir, 'no-app'));
    assert.doesNotMatch(after.systemMessage, /plugins differ/);
  });
});
