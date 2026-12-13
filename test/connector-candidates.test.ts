import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { claudeConnectorsCommand } from '../src/claude-connectors.ts';
import { claudeDesktopDir, claudeJsonFile, connectorCandidates, pickConnectors } from '../src/connector-candidates.ts';

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-cand-'));
  env = { HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg') };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function claudeFiles() {
  await writeFile(
    join(dir, '.claude.json'),
    JSON.stringify({
      claudeAiMcpEverConnected: ['claude.ai Gmail', 'claude.ai Grafana Cloud', 'claude.ai Gmail', 'Odd one', 'bad\nname', 'flip\u202eped', 'c1\u0085', 42],
      mcpServers: { forge: {}, 'pro-tool-call': {}, ['x'.repeat(101)]: {} },
      projects: { '/p': { mcpServers: { engram: {}, forge: {} } }, '/q': 'junk' },
    }),
  );
  const desktop = claudeDesktopDir(env, 'linux');
  await mkdir(join(desktop, 'Claude Extensions', 'ant.files'), { recursive: true });
  await mkdir(join(desktop, 'Claude Extensions', 'local.ptc'), { recursive: true });
  await writeFile(join(desktop, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: { 'env-probe': {} } }));
  await writeFile(join(desktop, 'Claude Extensions', 'ant.files', 'manifest.json'), JSON.stringify({ name: 'filesystem', display_name: 'Filesystem' }));
  await writeFile(join(desktop, 'Claude Extensions', 'local.ptc', 'manifest.json'), JSON.stringify({ name: 'pro-tool-call', display_name: 'Pro-Tool-Call' }));
}

describe('connector candidates', () => {
  it('reads the claude.ai connectors, Claude Code and Claude Desktop servers and extensions, leaving out Pro-Tool-Call', async () => {
    await claudeFiles();
    assert.deepEqual(await connectorCandidates(env, 'linux'), [
      { name: 'Gmail', source: 'claude.ai' },
      { name: 'Grafana Cloud', source: 'claude.ai' },
      { name: 'Odd one', source: 'claude.ai' },
      { name: 'forge', source: 'Claude Code' },
      { name: 'engram', source: 'Claude Code' },
      { name: 'env-probe', source: 'Claude Desktop' },
      { name: 'Filesystem', source: 'Claude Desktop' },
    ]);
  });

  it('finds the files where each client keeps them', () => {
    assert.equal(claudeJsonFile({ HOME: '/h' }), join('/h', '.claude.json'));
    assert.equal(claudeJsonFile({ HOME: '/h', CLAUDE_CONFIG_DIR: '/c' }), join('/c', '.claude.json'));
    assert.equal(claudeDesktopDir({ HOME: '/h' }, 'darwin'), join('/h', 'Library', 'Application Support', 'Claude'));
    assert.equal(claudeDesktopDir({ HOME: '/h', APPDATA: '/a' }, 'win32'), join('/a', 'Claude'));
    assert.equal(claudeDesktopDir({ HOME: '/h' }, 'linux'), join('/h', '.config', 'Claude'));
  });

  it('reads only regular files, so a pipe or a folder in place of a file never blocks', { skip: process.platform === 'win32' }, async () => {
    const desktop = claudeDesktopDir(env, 'linux');
    await mkdir(join(desktop, 'Claude Extensions', 'pipe'), { recursive: true });
    await mkdir(join(desktop, 'Claude Extensions', 'folder', 'manifest.json'), { recursive: true });
    execFileSync('mkfifo', [join(desktop, 'Claude Extensions', 'pipe', 'manifest.json')]);
    execFileSync('mkfifo', [join(dir, '.claude.json')]);
    assert.deepEqual(await connectorCandidates(env, 'linux'), []);
  });

  it('has none without the files, or with broken ones', async () => {
    assert.deepEqual(await connectorCandidates(env, 'linux'), []);
    await writeFile(join(dir, '.claude.json'), '{ not json');
    assert.deepEqual(await connectorCandidates(env, 'linux'), []);
  });

  it('turns numbers into the candidates they stand for, keeping other names', () => {
    const candidates = [{ name: 'Gmail', source: 'claude.ai' as const }];
    assert.deepEqual(pickConnectors('1, Dropbox,1,', candidates), ['Gmail', 'Dropbox']);
    assert.deepEqual(pickConnectors('  ', candidates), []);
    assert.throws(() => pickConnectors('0', candidates), /no candidate 0/);
  });

  it('claude-connectors list shows them numbered, or as JSON', async () => {
    assert.match(await claudeConnectorsCommand(['list'], { ...env, CLAUDE_CONFIG_DIR: join(dir, 'none') }), /No connectors or MCP servers found/);
    await claudeFiles();
    const listEnv = { ...env, CLAUDE_CONFIG_DIR: dir };
    if (process.platform === 'linux') assert.match(await claudeConnectorsCommand(['list'], listEnv), /  1\. Gmail \(claude\.ai\)\n  2\. Grafana Cloud \(claude\.ai\)/);
    assert.deepEqual(JSON.parse(await claudeConnectorsCommand(['list', '--json'], listEnv)).slice(0, 2), [
      { name: 'Gmail', source: 'claude.ai' },
      { name: 'Grafana Cloud', source: 'claude.ai' },
    ]);
    await assert.rejects(claudeConnectorsCommand(['list', '--all'], listEnv), /Usage/);
  });
});
