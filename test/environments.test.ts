/**
 * Environment descriptions and `extends`: what an environment is for, and one environment starting from another.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activate, describeActivation, describeEnvironments } from '../src/activation.ts';
import { parseProfiles, type Integration } from '../src/profiles.ts';

const agents = {
  rovo: { cardUrl: 'https://rovo.example.com/card.json', auth: { type: 'none' } },
  mon: {
    mcpMode: 'plain',
    auth: { type: 'none' },
    sites: { stage: { url: 'https://stage.example.com/mcp', tags: ['stage'] }, prod: { url: 'https://prod.example.com/mcp', tags: ['prod'] } },
  },
  files: { mcpMode: 'plain', mcpTools: { command: 'npx', args: ['-y', 'server-fs'] } },
};
const profiles = (environments: Record<string, unknown>) => parseProfiles({ agents, environments });
const loaded = (a: ReturnType<typeof activate>) =>
  Object.fromEntries([...a.profiles.integrations.values()].map((p: Integration) => [p.name, p.sites.length ? p.sites.join(',') : 'all']));

describe('environments: extends', () => {
  it('starts from the parent and adds its own selectors', () => {
    const all = profiles({ dev: 'rovo', irt: { extends: 'dev', select: 'mon' } });
    assert.equal(all.environments!['irt'], 'rovo, mon');
    assert.deepEqual(all.environmentParents, { irt: ['dev'] });
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'irt' })), { rovo: 'all', mon: 'stage,prod' });
  });

  it('follows changes to the parent, through several levels', () => {
    const all = profiles({ base: 'rovo', dev: { extends: 'base', select: 'files' }, irt: { extends: 'dev', select: 'mon:prod' } });
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'irt' })), { rovo: 'all', mon: 'prod', files: 'all' });
  });

  it('works without its own selectors, and an exclusion can drop what the parent selects', () => {
    const all = profiles({ dev: 'rovo, mon', same: { extends: 'dev' }, quiet: { extends: 'dev', select: '!mon:stage' } });
    assert.equal(all.environments!['same'], 'rovo, mon');
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'quiet' })), { rovo: 'all', mon: 'prod' });
  });

  it("takes over the parent's own instances, and its own replace them", () => {
    const all = profiles({
      dev: { select: 'files', instances: { files: { args: ['/dev'] } } },
      irt: { extends: 'dev' },
      ops: { extends: 'dev', instances: { files: { args: ['/ops'] } } },
    });
    assert.deepEqual(all.environmentInstances!['irt'], { files: { args: ['/dev'] } });
    assert.deepEqual(all.environmentInstances!['ops'], { files: { args: ['/ops'] } });
    assert.deepEqual(activate(all, { PTC_ENV: 'ops' }).profiles.integrations.get('files')!.localRun!.args, ['-y', 'server-fs', '/ops']);
  });

  it("drops a parent's own instance when the environment leaves the server out or picks a named instance", () => {
    const local = { ...agents, files: { ...agents.files, instances: { inbox: { args: ['/inbox'] } } } };
    const all = parseProfiles({
      agents: local,
      environments: {
        dev: { select: 'rovo, files', instances: { files: { args: ['/dev'] } } },
        quiet: { extends: 'dev', select: '!files' },
        inbox: { extends: 'dev', select: 'files:inbox' },
      },
    });
    assert.equal(all.environmentInstances!['quiet'], undefined);
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'quiet' })), { rovo: 'all' });
    assert.equal(all.environmentInstances!['inbox'], undefined);
    assert.deepEqual(activate(all, { PTC_ENV: 'inbox' }).profiles.integrations.get('files')!.localRun!.args, ['-y', 'server-fs', '/inbox']);
  });

  it('refuses an unknown parent, all, a loop and an object with none of select, extends and plugins', () => {
    assert.throws(() => profiles({ irt: { extends: 'dev', select: 'mon' } }), /environment irt extends dev, which the profile doesn't define/);
    assert.throws(() => profiles({ irt: { extends: 'all' } }), /extends "all", which is not an environment/);
    assert.throws(() => profiles({ a: { extends: 'b' }, b: { extends: 'a' } }), /extend each other in a loop: a -> b -> a/);
    assert.throws(() => profiles({ a: { extends: 'a' } }), /loop: a -> a/);
    assert.throws(() => profiles({ a: { description: 'nothing' } }), /needs "select", "extends" or "plugins"/);
  });

  it('refuses a chain deeper than ten environments', () => {
    const chain: Record<string, unknown> = { e0: 'rovo' };
    for (let i = 1; i <= 11; i++) chain[`e${i}`] = { extends: `e${i - 1}` };
    assert.throws(() => profiles(chain), /more than 10 environments deep/);
  });
});

describe('environments: extends several', () => {
  const local = { ...agents, files: { ...agents.files, instances: { inbox: { args: ['/inbox'] } } } };

  it('starts from the union of the parents, then adds its own selectors', () => {
    const all = profiles({ dev: 'rovo', ops: 'mon:prod', both: { extends: ['dev', 'ops'], select: 'files' } });
    assert.deepEqual(all.environmentParents, { both: ['dev', 'ops'] });
    assert.deepEqual(all.environmentBases, { both: ['dev', 'ops'] });
    assert.equal(all.environments!['both'], 'files');
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'both' })), { rovo: 'all', mon: 'prod', files: 'all' });
  });

  it("keeps a parent's exclusion to that parent, and applies its own to the union", () => {
    const all = profiles({
      dev: 'rovo, mon',
      quiet: { extends: 'dev', select: '!mon:stage' },
      both: { extends: ['quiet', 'dev'] },
      less: { extends: ['quiet', 'dev'], select: '!mon:prod' },
    });
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'quiet' })), { rovo: 'all', mon: 'prod' });
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'both' })), { rovo: 'all', mon: 'stage,prod' });
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'less' })), { rovo: 'all', mon: 'stage' });
  });

  it('passes the union on through a single extends', () => {
    const all = profiles({ dev: 'rovo', ops: 'mon', both: { extends: ['dev', 'ops'], select: 'files' }, child: { extends: 'both', select: '!mon:stage' } });
    assert.deepEqual(all.environmentBases!['child'], ['dev', 'ops']);
    assert.equal(all.environments!['child'], 'files, !mon:stage');
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'child' })), { rovo: 'all', mon: 'prod', files: 'all' });
  });

  it('accepts a diamond, and takes what the shared parent selects once', () => {
    const all = profiles({
      base: { select: 'rovo', instances: { files: { args: ['/base'] } } },
      left: { extends: 'base', select: 'files, rovo' },
      right: { extends: 'base', select: 'mon:prod, rovo' },
      top: { extends: ['left', 'right'] },
    });
    assert.equal(all.environments!['left'], 'rovo, files');
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'top' })), { rovo: 'all', files: 'all', mon: 'prod' });
    assert.deepEqual(all.environmentInstances!['top'], { files: { args: ['/base'] } });
  });

  it("takes the parents' own instances, later ones replacing earlier ones, and its own replacing them all", () => {
    const all = profiles({
      a: { select: 'files', instances: { files: { args: ['/a'] } } },
      b: { select: 'rovo', instances: { files: { args: ['/b'] } } },
      ab: { extends: ['a', 'b'] },
      ba: { extends: ['b', 'a'] },
      own: { extends: ['a', 'b'], instances: { files: { args: ['/own'] } } },
    });
    assert.deepEqual(all.environmentInstances!['ab'], { files: { args: ['/b'] } });
    assert.deepEqual(all.environmentInstances!['ba'], { files: { args: ['/a'] } });
    assert.deepEqual(activate(all, { PTC_ENV: 'own' }).profiles.integrations.get('files')!.localRun!.args, ['-y', 'server-fs', '/own']);
  });

  it("drops the parents' own instances when it leaves the server out", () => {
    const all = parseProfiles({
      agents: local,
      environments: { a: { select: 'rovo, files', instances: { files: { args: ['/a'] } } }, b: 'mon', none: { extends: ['a', 'b'], select: '!files' } },
    });
    assert.equal(all.environmentInstances!['none'], undefined);
    assert.deepEqual(loaded(activate(all, { PTC_ENV: 'none' })), { rovo: 'all', mon: 'stage,prod' });
  });

  it('refuses a loop through any parent, a parent named twice, an unknown parent, an empty list and a chain too deep', () => {
    assert.throws(() => profiles({ a: 'rovo', b: { extends: ['a', 'c'] }, c: { extends: 'b' } }), /loop: b -> c -> b/);
    assert.throws(() => profiles({ a: 'rovo', b: { extends: ['a', 'a'] } }), /environment b extends a twice/);
    assert.throws(() => profiles({ a: 'rovo', b: { extends: ['a', 'x'] } }), /environment b extends x, which the profile doesn't define/);
    assert.throws(() => profiles({ a: 'rovo', b: { extends: ['a', 'all'] } }), /extends "all"/);
    assert.throws(() => profiles({ a: { extends: [] } }));
    const chain: Record<string, unknown> = { e0: 'rovo', side: 'mon' };
    for (let i = 1; i <= 10; i++) chain[`e${i}`] = { extends: i === 10 ? ['side', `e${i - 1}`] : `e${i - 1}` };
    assert.throws(() => profiles(chain), /environment e10 is more than 10 environments deep/);
  });

  it('is listed with every parent', () => {
    const all = profiles({ dev: 'rovo', ops: 'mon', both: { extends: ['dev', 'ops'], select: 'files' }, same: { extends: ['dev', 'ops'] } });
    assert.equal(
      describeEnvironments(all),
      [
        'Environments:',
        '- dev',
        '  selects: rovo',
        '- ops',
        '  selects: mon',
        '- both',
        '  extends dev, ops; selects: what dev, ops select, then files',
        '- same',
        '  extends dev, ops; selects: what dev, ops select',
      ].join('\n'),
    );
  });
});

describe('environments: description', () => {
  it('is kept, and named in the server instructions for the active and the other environments', () => {
    const all = profiles({ dev: { description: 'App development', select: 'rovo' }, irt: { description: 'Incident response', extends: 'dev', select: 'mon' }, plain: 'rovo' });
    assert.deepEqual(all.environmentDescriptions, { dev: 'App development', irt: 'Incident response' });
    const note = describeActivation(activate(all, { PTC_ENV: 'irt' }), all)!;
    assert.match(note, /^Environment: irt: Incident response \(PTC_ENV\)\. Other environments in the profile: dev \(App development\), plain\./);
  });

  it('keeps descriptions to one line in the instructions, and the other environments\' short', () => {
    const all = profiles({ dev: { description: 'Line one\nline two', select: 'rovo' }, irt: { description: 'x'.repeat(300), select: 'mon' } });
    const note = describeActivation(activate(all, { PTC_ENV: 'dev' }), all)!;
    assert.match(note, /^Environment: dev: Line one line two \(PTC_ENV\)\./);
    assert.match(note, /irt \(x{100}…\)/);
  });

  it('is bounded', () => {
    assert.throws(() => profiles({ dev: { description: 'x'.repeat(501), select: 'rovo' } }));
  });

  it('is listed by `agents` with what each environment extends and selects', () => {
    const all = profiles({ dev: { description: 'App development', select: 'rovo' }, irt: { extends: 'dev', select: 'mon' }, empty: '' });
    assert.equal(
      describeEnvironments(all),
      ['Environments:', '- dev: App development', '  selects: rovo', '- irt', '  extends dev; selects: rovo, mon', '- empty', '  selects: (nothing)'].join('\n'),
    );
    assert.equal(describeEnvironments(parseProfiles({ agents })), undefined);
  });
});
