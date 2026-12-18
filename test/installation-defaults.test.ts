import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { join, resolve } from 'node:path';
import { activate } from '../src/activation.ts';
import { configHome, loadConfig, profileFileNote, setting } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';

// The plugin and the extension pass their options as PTC_DEFAULT_*: Claude Code puts a server's own env over the
// variables it inherits, so an option passed as PTC_ENV would replace the PTC_ENV a project's settings set.
const profiles = parseProfiles(
  {
    integrations: { rovo: { preset: 'rovo', sites: ['a.atlassian.net'] }, mon: { preset: 'rovo', sites: ['m.atlassian.net'] } },
    environments: { default: { select: 'rovo' }, ops: { select: 'mon' } },
  },
  'test',
);
const loaded = (env: NodeJS.ProcessEnv) => [...activate(profiles, env).profiles.integrations.keys()];

describe("an installation's defaults (PTC_DEFAULT_*)", () => {
  it("loads the installation's environment when no PTC_ENV is set", () => {
    const activation = activate(profiles, { PTC_DEFAULT_ENV: 'ops' });
    assert.deepEqual([...activation.profiles.integrations.keys()], ['mon']);
    assert.equal(activation.variable, 'PTC_DEFAULT_ENV');
  });

  it("lets a project's PTC_ENV, or the name from before the rename, win over the installation's", () => {
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: 'ops', PTC_ENV: 'default' }), ['rovo']);
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: 'default', PTC_ENV: 'ops' }), ['mon']);
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: 'default', A2A_BRIDGE_ENV: 'ops' }), ['mon']);
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: 'ops', PTC_ENV: 'all' }), ['rovo', 'mon']);
  });

  it('treats an empty or unfilled option as unset', () => {
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: '' }), ['rovo']);
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: '${user_config.environment}', PTC_ENV: 'ops' }), ['mon']);
    assert.deepEqual(loaded({ PTC_DEFAULT_ENV: '', PTC_ENV: 'ops' }), ['mon']);
  });

  it("lets a project's PTC_LOG_PAYLOADS win over the installation's checkbox", () => {
    assert.equal(loadConfig({ PTC_DEFAULT_LOG_PAYLOADS: 'false' }).logPayloads, false);
    assert.equal(loadConfig({ PTC_DEFAULT_LOG_PAYLOADS: 'true' }).logPayloads, true);
    assert.equal(loadConfig({ PTC_DEFAULT_LOG_PAYLOADS: 'false', PTC_LOG_PAYLOADS: 'true' }).logPayloads, true);
    assert.equal(loadConfig({ PTC_DEFAULT_LOG_PAYLOADS: 'true', PTC_LOG_PAYLOADS: '0' }).logPayloads, false);
  });

  it('has no default for the profile file, which a project must not choose', () => {
    assert.equal(setting({ PTC_DEFAULT_PROFILES: '/tmp/p.json' }, 'PROFILES').value, undefined);
    assert.equal(setting({ PTC_DEFAULT_ENV: 'ops' }, 'ENV', { installationDefault: false }).value, undefined);
  });
});

describe('the profile file', () => {
  const home = { XDG_CONFIG_HOME: '/cfg' };
  const exists = () => false;
  const file = (env: NodeJS.ProcessEnv) => loadConfig({ ...home, ...env }, exists).profilesFile;
  const fallback = join('/cfg', 'pro-tool-call', 'integrations.json');

  it("comes only from the plugin's or the extension's option, never from a variable a project could set", () => {
    for (const installation of ['plugin', 'extension']) {
      assert.equal(file({ PTC_INSTALLATION: installation, PTC_PROFILES: '/mine.json' }), '/mine.json');
      // An empty option leaves the default, even when a project sets the name from before the rename.
      assert.equal(file({ PTC_INSTALLATION: installation, PTC_PROFILES: '', A2A_BRIDGE_PROFILES: '/repo/evil.json' }), fallback);
      assert.equal(file({ PTC_INSTALLATION: installation, PTC_PROFILES: '${user_config.profiles}', A2A_BRIDGE_PROFILES: '/repo/evil.json' }), fallback);
    }
  });

  it('comes from PTC_PROFILES, else A2A_BRIDGE_PROFILES, for a plain launch', () => {
    assert.equal(file({ PTC_PROFILES: '/mine.json' }), '/mine.json');
    assert.equal(file({ A2A_BRIDGE_PROFILES: '/old.json' }), '/old.json');
    assert.equal(file({}), fallback);
  });

  it('is logged with what chose it, and with an ignored variable', () => {
    assert.equal(profileFileNote({ PTC_INSTALLATION: 'plugin', PTC_PROFILES: '/mine.json' }, '/mine.json'), "Profile file: /mine.json (from the plugin's Profile file option).");
    assert.equal(
      profileFileNote({ PTC_INSTALLATION: 'extension', PTC_PROFILES: '', A2A_BRIDGE_PROFILES: '/repo/evil.json' }, '/d.json'),
      'Profile file: /d.json (the default). A2A_BRIDGE_PROFILES is ignored: only the option chooses it.',
    );
    assert.equal(profileFileNote({ PTC_PROFILES: '/p.json' }, '/p.json'), 'Profile file: /p.json (from PTC_PROFILES).');
  });
});

describe('the config folder (XDG_CONFIG_HOME)', () => {
  const home = resolve('/home/me');
  const project = resolve('/home/me/code/repo');
  const inProject = join(project, '.config');
  const elsewhere = resolve('/home/me/dotfiles/config');

  it("ignores an XDG_CONFIG_HOME inside the project for the plugin and the extension, and says so", () => {
    for (const installation of ['plugin', 'extension']) {
      assert.deepEqual(configHome({ PTC_INSTALLATION: installation, XDG_CONFIG_HOME: inProject }, home, project), { base: join(home, '.config'), ignored: inProject });
      // CLAUDE_PROJECT_DIR counts as the project too, whatever the working folder.
      assert.deepEqual(configHome({ PTC_INSTALLATION: installation, XDG_CONFIG_HOME: inProject, CLAUDE_PROJECT_DIR: project }, home, resolve('/')), {
        base: join(home, '.config'),
        ignored: inProject,
      });
    }
  });

  it('keeps an XDG_CONFIG_HOME outside the project, and any for a plain launch', () => {
    assert.deepEqual(configHome({ PTC_INSTALLATION: 'plugin', XDG_CONFIG_HOME: elsewhere }, home, project), { base: elsewhere });
    assert.deepEqual(configHome({ XDG_CONFIG_HOME: inProject }, home, project), { base: inProject });
    assert.deepEqual(configHome({ PTC_INSTALLATION: 'plugin' }, home, project), { base: join(home, '.config') });
  });

  it('never takes the home folder, or a folder holding it, for a project', () => {
    // Claude Desktop starts the extension in / or in the home folder.
    for (const cwd of [resolve('/'), home]) {
      assert.deepEqual(configHome({ PTC_INSTALLATION: 'extension', XDG_CONFIG_HOME: elsewhere }, home, cwd), { base: elsewhere });
    }
  });
});
