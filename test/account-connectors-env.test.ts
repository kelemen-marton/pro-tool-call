import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { NO_REFRESH_VAR, runClaudeMcpList } from '../src/account-connectors.ts';

it("runs claude mcp list without the profile's secrets", { skip: process.platform === 'win32' && 'uses a shell script' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ptc-claude-'));
  try {
    await writeFile(join(dir, 'claude'), '#!/bin/sh\necho "$@"\n/usr/bin/env\n');
    await chmod(join(dir, 'claude'), 0o755);
    const out = await runClaudeMcpList({ PATH: dir, KEPT: 'yes', PTC_SECRET_A: 'secret-a', A2A_BRIDGE_SECRET_B: 'secret-b' });
    assert.match(out, /^mcp list$/m);
    assert.match(out, /^KEPT=yes$/m);
    assert.match(out, new RegExp(`^${NO_REFRESH_VAR}=1$`, 'm'));
    assert.doesNotMatch(out, /secret-[ab]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
