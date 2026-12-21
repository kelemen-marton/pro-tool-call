/**
 * Per-environment default sites (`defaultSites`): validation, inheritance through `extends`, and what activation,
 * the server instructions and the CLI make of them.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activate, checkEnvironments, describeEnvironments } from '../src/activation.ts';
import { parseProfiles, type Profiles } from '../src/profiles.ts';
import { serverInstructions } from '../src/server.ts';

const agents = {
  rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } },
  kb: {
    mcpMode: 'plain',
    mcpTools: { url: 'https://{site}/mcp' },
    auth: { type: 'none' },
    sites: ['one.example.com', 'two.example.com', 'three.example.com'],
    defaultSite: 'one.example.com',
  },
  mon: {
    mcpMode: 'plain',
    auth: { type: 'none' },
    sites: { stage: { url: 'https://stage.example.com/mcp', aliases: ['s'] }, prod: { url: 'https://prod.example.com/mcp' } },
  },
  files: { mcpMode: 'plain', mcpTools: { command: 'npx', args: ['-y', 'server-fs'] } },
};
const profiles = (environments: Record<string, unknown>): Profiles => {
  const parsed = parseProfiles({ agents, environments });
  checkEnvironments(parsed);
  return parsed;
};
const defaultOf = (all: Profiles, env: string | undefined, agent = 'kb') => {
  const loaded = activate(all, env ? { PTC_ENV: env } : {}).profiles.integrations.get(agent);
  return loaded && { site: loaded.defaultSite, from: loaded.defaultSiteFrom };
};

describe('environment default sites: validation', () => {
  it('takes a hostname, a bare-case variant, a label or an alias, and keeps the site', () => {
    const all = profiles({ work: { select: 'kb, mon', defaultSites: { kb: 'TWO.example.com', mon: 'S' } } });
    assert.deepEqual(all.environmentDefaultSites, { work: { kb: 'two.example.com', mon: 'stage' } });
    assert.deepEqual(all.environmentOwnDefaultSites, { work: { kb: 'two.example.com', mon: 'stage' } });
  });

  it('refuses a site that is not one of the integration\'s, an unknown integration, an A2A agent and a local server', () => {
    assert.throws(() => profiles({ work: { select: 'kb', defaultSites: { kb: 'four.example.com' } } }), /environment work has defaultSites\.kb "four\.example\.com", which is not one of its sites \(one\.example\.com, two\.example\.com, three\.example\.com\)/);
    assert.throws(() => profiles({ work: { select: 'kb', defaultSites: { nobody: 'one.example.com' } } }), /environment work has defaultSites\.nobody, but there is no integration nobody/);
    assert.throws(() => profiles({ work: { select: 'rovo', defaultSites: { rovo: 'one.example.com' } } }), /defaultSites\.rovo, but a default site is used only with "mcpMode": "plain"/);
    assert.throws(() => profiles({ work: { select: 'files', defaultSites: { files: 'one.example.com' } } }), /defaultSites\.files "one\.example\.com", which is not one of its sites \(none\)/);
  });

  it('refuses a non-string or empty site and an unknown key', () => {
    assert.throws(() => profiles({ work: { select: 'kb', defaultSites: { kb: 3 } } }));
    assert.throws(() => profiles({ work: { select: 'kb', defaultSites: { kb: ' ' } } }));
    assert.throws(() => profiles({ work: { select: 'kb', defaultSite: 'one.example.com' } }));
  });

  it("refuses an environment's own default site that it doesn't select, when the environments are checked", () => {
    assert.throws(() => profiles({ work: { select: 'kb:one.example.com', defaultSites: { kb: 'two.example.com' } } }), /environment work: its defaultSites\.kb is two\.example\.com, which it doesn't select/);
    assert.throws(() => profiles({ work: { select: 'mon', defaultSites: { kb: 'two.example.com' } } }), /its defaultSites\.kb is two\.example\.com, which it doesn't select/);
  });
});

describe('environment default sites: inheritance', () => {
  it('is inherited through extends, over several levels, and the own entry wins', () => {
    const all = profiles({
      base: { select: 'kb', defaultSites: { kb: 'two.example.com' } },
      mid: { extends: 'base' },
      leaf: { extends: 'mid', defaultSites: { kb: 'three.example.com' } },
    });
    assert.deepEqual(all.environmentDefaultSites, { base: { kb: 'two.example.com' }, mid: { kb: 'two.example.com' }, leaf: { kb: 'three.example.com' } });
    assert.deepEqual(all.environmentOwnDefaultSites, { base: { kb: 'two.example.com' }, leaf: { kb: 'three.example.com' } });
    assert.deepEqual(defaultOf(all, 'mid'), { site: 'two.example.com', from: 'mid' });
    assert.deepEqual(defaultOf(all, 'leaf'), { site: 'three.example.com', from: 'leaf' });
  });

  it('takes the first parent in extends order when several parents disagree, and each parent with what it inherits', () => {
    const all = profiles({
      a: { select: 'kb', defaultSites: { kb: 'two.example.com' } },
      b: { select: 'kb, mon', defaultSites: { kb: 'three.example.com', mon: 'prod' } },
      a2: { extends: 'a' },
      ab: { extends: ['a', 'b'] },
      ba: { extends: ['b', 'a'] },
      a2b: { extends: ['a2', 'b'] },
      own: { extends: ['a', 'b'], defaultSites: { kb: 'one.example.com' } },
    });
    assert.deepEqual(all.environmentDefaultSites!['ab'], { kb: 'two.example.com', mon: 'prod' });
    assert.deepEqual(all.environmentDefaultSites!['ba'], { kb: 'three.example.com', mon: 'prod' });
    assert.deepEqual(all.environmentDefaultSites!['a2b'], { kb: 'two.example.com', mon: 'prod' });
    assert.deepEqual(all.environmentDefaultSites!['own'], { kb: 'one.example.com', mon: 'prod' });
    assert.deepEqual(defaultOf(all, 'ab', 'mon'), { site: 'prod', from: 'ab' });
  });

  it('leaves out an inherited default site the environment does not select, falling back to the integration\'s own', () => {
    const all = profiles({
      base: { select: 'kb', defaultSites: { kb: 'two.example.com' } },
      narrow: { extends: 'base', select: '!kb:two.example.com' },
      none: { extends: 'base', select: '!kb:one.example.com, !kb:two.example.com' },
    });
    assert.deepEqual(defaultOf(all, 'narrow'), { site: 'one.example.com', from: undefined });
    assert.deepEqual(defaultOf(all, 'none'), { site: undefined, from: undefined });
  });
});

describe('environment default sites: activation and output', () => {
  const all = profiles({
    default: 'kb',
    work: { select: 'kb, mon', defaultSites: { kb: 'three.example.com', mon: 'prod' } },
    child: { extends: 'work' },
  });

  it("replaces the integration's defaultSite only in the environment that sets it", () => {
    assert.deepEqual(defaultOf(all, 'work'), { site: 'three.example.com', from: 'work' });
    assert.deepEqual(defaultOf(all, 'default'), { site: 'one.example.com', from: undefined });
    assert.deepEqual(defaultOf(all, undefined), { site: 'one.example.com', from: undefined });
    assert.deepEqual(defaultOf(all, 'all'), { site: 'one.example.com', from: undefined });
    assert.equal(all.integrations.get('kb')!.defaultSite, 'one.example.com', 'the parsed profile is unchanged');
  });

  it('names the default site and the environment that set it in the server instructions', () => {
    const work = serverInstructions(activate(all, { PTC_ENV: 'work' }).profiles);
    assert.match(work, /- kb: .* Sites: one\.example\.com, two\.example\.com, three\.example\.com\. Default site: three\.example\.com \(set by environment work\)\./);
    assert.match(work, /Default site: prod \(set by environment work\)\./);
    assert.match(serverInstructions(activate(all, { PTC_ENV: 'default' }).profiles), /three\.example\.com\. Default site: one\.example\.com\. /);
  });

  it('is listed with each environment, marking what it inherits', () => {
    const listed = describeEnvironments(all)!;
    assert.match(listed, /- work\n {2}selects: kb, mon\n {2}default sites: kb: three\.example\.com, mon: prod\n/);
    assert.match(listed, /- child\n {2}extends work; selects: kb, mon\n {2}default sites: kb: three\.example\.com \(inherited\), mon: prod \(inherited\)/);
    assert.doesNotMatch(listed, /- default\n.*\n {2}default sites/);
  });
});
