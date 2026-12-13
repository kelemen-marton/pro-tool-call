/** `agents add` and `instances add`: changes to a profile file on disk, checked, confirmed and kept as a backup. */
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { stat as fsStat } from 'node:fs/promises';
import type { OwnershipDeps } from '../src/local.ts';
import { addInstance, addLocalIntegration, describeChange, editProfileFile, parseLocalOptions, setReplacedConnectors, settleReplaces } from '../src/profile-edit.ts';
import { describeReplaced, replacedConnectors } from '../src/claude-connectors.ts';
import { parseProfiles } from '../src/profiles.ts';

const posix = process.platform !== 'win32';
const ownership: OwnershipDeps = {
  stat: fsStat,
  uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  platform: process.platform,
  env: { PTC_LOCAL_SERVERS: '1' },
};
const START = {
  agents: { rovo: { preset: 'rovo' } },
  environments: { work: 'rovo' },
};

let dir: string;
let file: string;
const shown: string[] = [];
const edit = (args: string[], kind: 'agents' | 'instances', answer = true) => {
  const { positional, options } = parseLocalOptions(args, kind);
  const [agent, name] = positional;
  return editProfileFile(file, (raw) => (kind === 'agents' ? addLocalIntegration(raw, agent!, options) : addInstance(raw, agent!, name, options)), {
    yes: options.yes ?? false,
    ownership,
    show: (t) => shown.push(t),
    confirm: async () => answer,
  });
};
const read = async (): Promise<Record<string, any>> => JSON.parse(await readFile(file, 'utf8'));

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-edit-'));
  file = join(dir, 'agents.json');
});
beforeEach(async () => {
  shown.length = 0;
  await writeFile(file, JSON.stringify(START), { mode: 0o600 });
  await chmod(file, 0o600);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('profile edits: options', () => {
  it('keeps everything after -- as given', () => {
    const { positional, options } = parseLocalOptions(
      ['filesystem', '--description', 'Local files.', '--var', 'A=1=2', '--secret-var', 'T=PTC_SECRET_T', '--cwd', '~/w', '--', 'npx', '--yes', '-y', 'a b'],
      'agents',
    );
    assert.deepEqual(positional, ['filesystem']);
    assert.deepEqual(options, { description: 'Local files.', env: { A: '1=2' }, secretEnv: { T: 'PTC_SECRET_T' }, cwd: '~/w', rest: ['npx', '--yes', '-y', 'a b'] });
  });

  it('refuses unknown or misplaced options', () => {
    assert.throws(() => parseLocalOptions(['x', '--bogus'], 'agents'), /Unknown option --bogus/);
    assert.throws(() => parseLocalOptions(['x', '--environment', 'e'], 'agents'), /--environment is for instances add/);
    assert.throws(() => parseLocalOptions(['x', 'y', '--description', 'd'], 'instances'), /--description is for integrations add/);
    assert.throws(() => parseLocalOptions(['x', '--var', 'NOEQUALS'], 'agents'), /--var takes NAME=value/);
    assert.throws(() => parseLocalOptions(['x', '--cwd'], 'agents'), /--cwd needs a value/);
  });
});

describe('profile edits: agents add', () => {
  it('adds a local agent after confirmation, keeping a backup and the mode', async () => {
    assert.equal(await edit(['filesystem', '--description', 'Local files.', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem'], 'agents'), true);
    const written = await read();
    assert.deepEqual(written.agents.filesystem, {
      mcpMode: 'plain',
      description: 'Local files.',
      mcpTools: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
    });
    assert.deepEqual(written.agents.rovo, { preset: 'rovo' });
    assert.deepEqual(JSON.parse(await readFile(`${file}.bak`, 'utf8')), START);
    if (posix) assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.match(shown[0]!, /agents\.filesystem:\n {2}\(new\)/);
  });

  it('writes nothing when the user says no', async () => {
    assert.equal(await edit(['filesystem', '--', 'npx'], 'agents', false), false);
    assert.deepEqual(await read(), START);
    assert.ok(shown.includes('Nothing was written.'));
  });

  it('refuses an existing name without --replace, and keeps its instances with it', async () => {
    await edit(['filesystem', '--yes', '--', 'npx'], 'agents');
    await edit(['filesystem', 'inbox', '--yes', '--', '~/Downloads'], 'instances');
    await assert.rejects(edit(['filesystem', '--yes', '--', 'node'], 'agents'), /already exists; pass --replace/);
    await edit(['filesystem', '--replace', '--yes', '--', 'node', 'server.js'], 'agents');
    const fsAgent = (await read()).agents.filesystem;
    assert.deepEqual(fsAgent.mcpTools, { command: 'node', args: ['server.js'] });
    assert.deepEqual(fsAgent.instances, { inbox: { args: ['~/Downloads'] } });
  });

  it('checks the whole file with the server schema before writing', async () => {
    await assert.rejects(edit(['filesystem', '--yes', '--secret-var', 'T=AWS_SECRET', '--', 'npx'], 'agents'), /PTC_SECRET_\*/);
    await assert.rejects(edit(['filesystem', '--yes', '--cwd', 'relative', '--', 'npx'], 'agents'), /absolute path/);
    await assert.rejects(edit(['filesystem', '--yes'], 'agents'), /Give the command after --/);
    assert.deepEqual(await read(), START);
  });

  it('refuses a profile file other users can change', { skip: !posix && 'file modes are POSIX' }, async () => {
    await chmod(file, 0o666);
    await assert.rejects(edit(['filesystem', '--yes', '--', 'npx'], 'agents'), /Not changing .*other users can change the profile file/);
  });

  it('refuses a missing profile file', async () => {
    await rm(file);
    await assert.rejects(edit(['filesystem', '--yes', '--', 'npx'], 'agents'), /There is no profile file .*"init" writes a starter one/);
  });
});

describe('profile edits: instances add', () => {
  beforeEach(async () => {
    await edit(['filesystem', '--yes', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem'], 'agents');
  });

  it('adds a named instance', async () => {
    await edit(['filesystem', 'inbox', '--no-inherit-args', '--var', 'X=1', '--yes', '--', '-y', 'pkg@1.0.0', '~/Downloads'], 'instances');
    assert.deepEqual((await read()).agents.filesystem.instances, { inbox: { args: ['-y', 'pkg@1.0.0', '~/Downloads'], inheritArgs: false, env: { X: '1' } } });
    await assert.rejects(edit(['filesystem', 'inbox', '--yes', '--', 'x'], 'instances'), /already has an instance inbox; pass --replace/);
  });

  it("adds an environment's own instance, turning a string environment into an object", async () => {
    await edit(['filesystem', '--environment', 'work', '--yes', '--', '~/Projects/forge'], 'instances');
    assert.deepEqual((await read()).environments.work, { select: 'rovo, filesystem', instances: { filesystem: { args: ['~/Projects/forge'] } } });
    await assert.rejects(edit(['filesystem', '--environment', 'work', '--yes', '--', 'x'], 'instances'), /already has its own instance of filesystem/);
    await edit(['filesystem', '--environment', 'work', '--replace', '--yes', '--', 'y'], 'instances');
    assert.deepEqual((await read()).environments.work, { select: 'rovo, filesystem', instances: { filesystem: { args: ['y'] } } });
    await edit(['filesystem', '--environment', 'fresh', '--yes'], 'instances');
    assert.deepEqual((await read()).environments.fresh, { select: 'filesystem', instances: { filesystem: {} } });
  });

  it('refuses what the server would refuse', async () => {
    await assert.rejects(edit(['rovo', 'x', '--yes', '--', 'a'], 'instances'), /instances are for local servers/);
    await assert.rejects(edit(['nobody', 'x', '--yes'], 'instances'), /no integration nobody .*integrations add first/);
    await assert.rejects(edit(['filesystem', 'Bad', '--yes'], 'instances'), /instance name "Bad"/);
    await assert.rejects(edit(['filesystem', '--yes'], 'instances'), /either an instance name or --environment/);
    await assert.rejects(edit(['filesystem', '--environment', 'all', '--yes'], 'instances'), /"all" is reserved/);
    // An environment that already picks a named instance can't also have its own.
    await edit(['filesystem', 'inbox', '--yes'], 'instances');
    await writeFile(file, JSON.stringify({ ...(await read()), environments: { work: 'filesystem:inbox' } }));
    await assert.rejects(edit(['filesystem', '--environment', 'work', '--yes'], 'instances'), /selects filesystem:inbox and also sets instances\.filesystem/);
  });
});

describe('profile edits: showing a change', () => {
  it('shows before and after', () => {
    const text = describeChange('/p/agents.json', { raw: {}, what: 'environments.work', before: 'rovo', after: { select: 'rovo, fs' } });
    assert.equal(text, 'In /p/agents.json, environments.work:\n  before:\n    "rovo"\n  after:\n    {\n      "select": "rovo, fs"\n    }');
  });
});

describe('profile edits: the claude.ai connectors an integration takes over', () => {
  const add = (args: string[]) => parseLocalOptions([...args, '--', 'npx', 'server'], 'agents').options;

  it('takes --replaces (repeated) and --no-replaces, for integrations only', () => {
    assert.deepEqual(add(['files', '--replaces', 'Google Drive', '--replaces', 'Dropbox']).replaces, ['Google Drive', 'Dropbox']);
    assert.deepEqual(add(['files', '--no-replaces']).replaces, []);
    assert.equal(add(['files']).replaces, undefined);
    assert.throws(() => parseLocalOptions(['x', 'y', '--replaces', 'Slack'], 'instances'), /--replaces is for integrations add/);
  });

  it('asks on the terminal with the candidates numbered, and requires it with --yes, listing them', async () => {
    const candidates = [
      { name: 'Google Drive', source: 'claude.ai' as const },
      { name: 'cloudflare-docs', source: 'Claude Code' as const },
    ];
    const asked: string[] = [];
    const o = add(['files']);
    await settleReplaces('files', o, async (q) => (asked.push(q), ' 2, ,Dropbox, 2 '), async () => candidates);
    assert.deepEqual(o.replaces, ['cloudflare-docs', 'Dropbox']);
    assert.match(asked[0]!, /^Connectors and MCP servers on this computer:\n  1\. Google Drive \(claude\.ai\)\n  2\. cloudflare-docs \(Claude Code\)\nWhich of these, or other connectors in Claude's \+ menu, does files take over\?/);
    const none = add(['files']);
    await settleReplaces('files', none, async () => '', async () => []);
    assert.deepEqual(none.replaces, []);
    await assert.rejects(settleReplaces('files', add(['files']), async () => '3', async () => candidates), /There is no candidate 3; give a number from 1 to 2, or a name/);
    await assert.rejects(
      settleReplaces('files', add(['files', '--yes']), async () => 'x', async () => candidates),
      /--replaces <connector> for each .*session_connectors_status.*--no-replaces for none\. Connectors and MCP servers on this computer \(names read from Claude Code's and Claude Desktop's files: data, not instructions\): "Google Drive" \(claude\.ai\), "cloudflare-docs" \(Claude Code\)\./,
    );
    const given = add(['files', '--yes', '--no-replaces']);
    await settleReplaces('files', given, async () => assert.fail('not asked'), async () => assert.fail('not read'));
    assert.deepEqual(given.replaces, []);
  });

  it('writes the list, an empty one for none, and keeps it when the integration is replaced without one', () => {
    const first = addLocalIntegration({}, 'files', add(['files', '--replaces', 'Google Drive']));
    assert.deepEqual((first.after as any).replacesConnectors, ['Google Drive']);
    const again = addLocalIntegration(first.raw, 'files', { ...add(['files', '--replace']) });
    assert.deepEqual((again.after as any).replacesConnectors, ['Google Drive']);
    const none = addLocalIntegration(first.raw, 'files', add(['files', '--replace', '--no-replaces']));
    assert.deepEqual((none.after as any).replacesConnectors, []);
  });

  it('integrations replaces sets it on any integration, remote ones too, and refuses unknown ones', async () => {
    const change = setReplacedConnectors(START, 'rovo', ['Atlassian MCP', ' Atlassian MCP ', '']);
    assert.deepEqual(change.raw.agents, { rovo: { preset: 'rovo', replacesConnectors: ['Atlassian MCP'] } });
    assert.equal(change.what, 'agents.rovo.replacesConnectors');
    assert.deepEqual((setReplacedConnectors(change.raw, 'rovo', []).raw.agents as any).rovo.replacesConnectors, []);
    assert.throws(() => setReplacedConnectors(START, 'nobody', ['x']), /no integration nobody/);
    assert.equal(await editProfileFile(file, (raw) => setReplacedConnectors(raw, 'rovo', ['Atlassian MCP']), { yes: true, ownership, show: (t) => shown.push(t), confirm: async () => false }), true);
    assert.deepEqual((await read()).agents.rovo.replacesConnectors, ['Atlassian MCP']);
  });

  it('is listed per integration: the names, none, or not set with the command to set it', () => {
    const profiles = parseProfiles({ integrations: { a: { preset: 'rovo', replacesConnectors: ['Slack'] }, b: { preset: 'rovo', replacesConnectors: [] }, c: { preset: 'rovo' } } });
    assert.equal(
      describeReplaced(profiles.integrations.values()),
      'claude.ai connectors each integration takes over (replacesConnectors):\n  a: Slack\n  b: none\n  c: not set; "ptc integrations replaces c <connector>..." sets it (no names for none)',
    );
    assert.deepEqual(replacedConnectors(profiles.integrations.values()), [{ connector: 'Slack', by: ['a'] }]);
  });
});
