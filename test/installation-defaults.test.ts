import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activate } from '../src/activation.ts';
import { loadConfig, setting } from '../src/config.ts';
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
