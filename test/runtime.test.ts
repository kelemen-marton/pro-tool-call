import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { installationOf, recordRun, runDir, runningServers } from '../src/runtime.ts';

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-run-'));
  env = { XDG_CONFIG_HOME: dir };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const record = (pid: number, extra: Record<string, unknown> = {}) => ({ pid, installation: 'plugin', profilesFile: '/p/integrations.json', standby: false, startedAt: Date.now(), ...extra });
async function put(name: string, value: unknown): Promise<void> {
  await mkdir(runDir(env), { recursive: true });
  await writeFile(join(runDir(env), name), typeof value === 'string' ? value : JSON.stringify(value));
}

describe('runtime records', () => {
  it('tells the installation from PTC_INSTALLATION, plain otherwise', () => {
    assert.equal(installationOf({ PTC_INSTALLATION: 'plugin' }), 'plugin');
    assert.equal(installationOf({ PTC_INSTALLATION: ' Extension ' }), 'extension');
    assert.equal(installationOf({ A2A_BRIDGE_INSTALLATION: 'plugin' }), 'plugin');
    assert.equal(installationOf({ PTC_INSTALLATION: '${user_config.x}' }), 'plain');
    assert.equal(installationOf({ PTC_INSTALLATION: 'other' }), 'plain');
    assert.equal(installationOf({}), 'plain');
  });

  it("writes this process's record, private to the user, and adds the client's name once known", async () => {
    const update = await recordRun({ installation: 'extension', profilesFile: '/p/i.json', standby: true, environment: 'irt' }, env);
    const file = join(runDir(env), `${process.pid}.json`);
    const first = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(Object.keys(first).sort(), ['environment', 'installation', 'pid', 'profilesFile', 'standby', 'startedAt']);
    assert.equal(first.pid, process.pid);
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(runDir(env))).mode & 0o777, 0o700);
    }
    void update({ client: 'claude-ai' });
    void update({ client: 'bad‮name' });
    void update({ standby: false });
    // Resolves once the record holds this update and the ones before it.
    await update({ standby: true });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).client, 'claude-ai');
    const [running] = await runningServers(env);
    assert.equal(running!.client, 'claude-ai');
    assert.equal(running!.environment, 'irt');
    assert.equal(running!.standby, true);
    await rm(file);
  });

  it('settles an update that changes nothing once the earlier ones are written', async () => {
    const update = await recordRun({ installation: 'plain', profilesFile: '/p/i.json', standby: false }, env);
    const file = join(runDir(env), `${process.pid}.json`);
    void update({ client: 'claude-code' });
    await update({ client: 'claude-code', standby: false });
    assert.equal(JSON.parse(await readFile(file, 'utf8')).client, 'claude-code');
    await rm(file);
  });

  it('keeps the records of running servers and removes the rest', async () => {
    const booted = Date.now() - 60_000;
    await put('101.json', record(101));
    await put('102.json', record(102)); // its process is gone
    await put('103.json', record(103, { startedAt: booted - 1000 })); // from before the last boot: the pid was reused
    await put('104.json', record(999)); // names another process
    await put('105.json', record(105, { installation: 'rogue' }));
    await put('106.json', '{ not json');
    await put('107.json', record(107, { client: 'flip‮ped', environment: 'x'.repeat(65) }));
    await put('0.json', record(0)); // kill(0) reaches the process group: never a server
    await put('1.json', record(1));
    await put('notes.txt', 'kept');
    await put('108.json.abcd.tmp', 'being written');
    const alive = (pid: number) => [0, 1, 101, 103, 104, 105, 106, 107].includes(pid);
    const running = await runningServers(env, { alive, bootedAt: booted });
    assert.deepEqual(running.map((r) => r.pid), [101, 107]);
    assert.equal(running[1]!.client, undefined, 'an unsafe name is dropped');
    assert.equal(running[1]!.environment, undefined);
    // A record a live process wrote in a form this version doesn't read is left to it.
    assert.deepEqual((await readdir(runDir(env))).sort(), ['101.json', '104.json', '105.json', '106.json', '107.json', '108.json.abcd.tmp', 'notes.txt']);
  });

  it('finds nothing without a run folder', async () => {
    assert.deepEqual(await runningServers(env), []);
  });
});
