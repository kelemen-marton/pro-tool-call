import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { watchForChanges } from '../src/watch.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
};

describe('watching a file', () => {
  const dirs: string[] = [];
  after(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });
  const folder = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-watch-'));
    dirs.push(dir);
    return dir;
  };

  it('sees the file written, replaced by a rename and deleted, but not other files in its folder', async () => {
    const dir = await folder();
    const file = join(dir, 'profiles.json');
    let calls = 0;
    const stop = watchForChanges(file, () => calls++, { settleMs: 30 });
    try {
      await writeFile(join(dir, 'sessions.json'), '{}');
      await sleep(150);
      assert.equal(calls, 0);
      await writeFile(file, '{}');
      await until(() => calls === 1, 'the write');
      await writeFile(`${file}.tmp`, '{"a": 1}');
      await rename(`${file}.tmp`, file);
      await until(() => calls === 2, 'the rename');
      await rm(file);
      await until(() => calls === 3, 'the delete');
    } finally {
      stop();
    }
    await writeFile(file, '{"after": true}');
    await sleep(150);
    assert.equal(calls, 3);
  });

  it('polls where the folder is not there yet, and sees the file once it is', async () => {
    const dir = join(await folder(), 'later');
    const file = join(dir, 'profiles.json');
    let calls = 0;
    const stop = watchForChanges(file, () => calls++, { settleMs: 10, pollMs: 20 });
    try {
      await mkdir(dir);
      await writeFile(file, '{}');
      await until(() => calls > 0, 'the file created');
    } finally {
      stop();
    }
  });

  it('follows a folder that is removed and created again', async () => {
    const dir = join(await folder(), 'config');
    await mkdir(dir);
    const file = join(dir, 'profiles.json');
    await writeFile(file, '{}');
    let calls = 0;
    const stop = watchForChanges(file, () => calls++, { settleMs: 10, pollMs: 20 });
    try {
      await rm(dir, { recursive: true });
      await until(() => calls > 0, 'the folder removed');
      const seen = calls;
      await mkdir(dir);
      await writeFile(file, '{"again": true}');
      await until(() => calls > seen, 'the file in the new folder');
    } finally {
      stop();
    }
  });

  it('sees a change made while the folder watch is still starting', async () => {
    // macOS starts a folder's events stream after watch() returns and misses what happens before; done many times
    // at once, some of these changes fall into that gap there.
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const dir = await folder();
        const file = join(dir, 'profiles.json');
        await writeFile(file, '{}');
        let calls = 0;
        const stop = watchForChanges(file, () => calls++, { settleMs: 10 });
        try {
          await writeFile(file, '{"changed": true}');
          await until(() => calls > 0, 'the change');
        } finally {
          stop();
        }
      }),
    );
  });

  it('reports a change once, whether its event comes late or never, and nothing when there is none', async () => {
    const dir = await folder();
    const file = join(dir, 'profiles.json');
    const other = join(dir, 'other.json');
    await writeFile(other, '{}');
    // A folder watch whose events never come: what a change gets while the system's events are still starting.
    const deaf = ((path: string, options: { persistent: boolean }) => watch(path, options, () => undefined)) as typeof watch;
    // One whose event for the change comes only after a startup check has already reported it: the test sends it.
    let late: ((event: string, name: string | null) => void) | undefined;
    const slow = ((path: string, options: { persistent: boolean }, listener: (event: string, name: string | null) => void) => {
      late = listener;
      return watch(path, options, () => undefined);
    }) as typeof watch;
    let deafCalls = 0;
    let slowCalls = 0;
    let quiet = 0;
    const lateFile = join(dir, 'late.json');
    const stops = [
      watchForChanges(file, () => deafCalls++, { settleMs: 10, watchFolder: deaf }),
      watchForChanges(lateFile, () => slowCalls++, { settleMs: 10, watchFolder: slow }),
      watchForChanges(other, () => quiet++, { settleMs: 10, watchFolder: deaf }),
    ];
    try {
      await writeFile(file, '{}');
      await writeFile(lateFile, '{}');
      await until(() => deafCalls === 1 && slowCalls === 1, 'the writes');
      late!('change', 'late.json');
      await sleep(1_200);
      assert.equal(deafCalls, 1, 'no event: once');
      assert.equal(slowCalls, 1, 'a late event: once');
      assert.equal(quiet, 0, 'an unchanged file');
    } finally {
      for (const stop of stops) stop();
    }
  });

  it('sees a change to what a symbolic link points to, in another folder', async (t) => {
    const target = join(await folder(), 'profiles.json');
    const link = join(await folder(), 'profiles.json');
    await writeFile(target, '{}');
    try {
      await symlink(target, link);
    } catch {
      return t.skip('symbolic links are not available here');
    }
    let calls = 0;
    const stop = watchForChanges(link, () => calls++, { settleMs: 10, pollMs: 20 });
    try {
      await sleep(50);
      await writeFile(target, '{"changed": true}');
      await until(() => calls > 0, 'the target changed');
    } finally {
      stop();
    }
  });
});
