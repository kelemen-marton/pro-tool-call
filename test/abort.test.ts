import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { linkSignals } from '../src/abort.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

describe('linked abort signals', () => {
  it('aborts when any source does, with its reason', () => {
    const a = new AbortController();
    const b = new AbortController();
    const linked = linkSignals(a.signal, b.signal);
    assert.equal(linked.signal.aborted, false);
    b.abort(new Error('second'));
    assert.equal(linked.signal.aborted, true);
    assert.equal((linked.signal.reason as Error).message, 'second');
  });

  it('follows no source once disposed', () => {
    const a = new AbortController();
    const linked = linkSignals(a.signal, new AbortController().signal);
    linked.dispose();
    a.abort();
    assert.equal(linked.signal.aborted, false);
  });

  it('is aborted from the start when a source already is, and is the source itself when there is one', () => {
    const done = AbortSignal.abort(new Error('early'));
    const linked = linkSignals(new AbortController().signal, done);
    assert.equal(linked.signal.aborted, true);
    assert.equal((linked.signal.reason as Error).message, 'early');
    const only = new AbortController().signal;
    assert.equal(linkSignals(undefined, only).signal, only);
  });

  it('lets each finished call go while the request it belongs to lives on', async () => {
    // The MCP SDK adds an abort listener to a call's signal and never removes it; what that listener and the
    // call's progress handler hold must still be freed once the call is done.
    const server = new McpServer({ name: 'site', version: '0' });
    server.registerTool('echo', { description: 'echo' }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const client = new Client({ name: 'bridge', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const request = new AbortController();
    let freed = 0;
    const registry = new FinalizationRegistry(() => {
      freed++;
    });
    const calls = 200;
    for (let i = 0; i < calls; i++) {
      const held = { payload: new Uint8Array(1024) };
      registry.register(held, i);
      const idle = new AbortController();
      const linked = linkSignals(request.signal, idle.signal);
      try {
        await client.callTool({ name: 'echo', arguments: {} }, CallToolResultSchema, {
          signal: linked.signal,
          onprogress: () => void held.payload.length,
        });
      } finally {
        linked.dispose();
      }
    }
    for (let i = 0; i < 10 && freed < calls; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 10));
    }
    // All but the latest call or two, which the transport may still refer to.
    assert.ok(freed >= calls - 2, `${freed} of ${calls} calls freed`);
    request.abort();
    await client.close();
  });
});
