import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { A2AClient } from '../src/a2a.ts';
import { formatError } from '../src/format.ts';
import { HttpError } from '../src/http.ts';
import { childEnvironment } from '../src/local.ts';
import { log } from '../src/log.ts';
import { PlainMcpClient } from '../src/plain-client.ts';
import { readSecret } from '../src/profiles.ts';
import { hideSecrets, hideSecretsIn, holdSecrets } from '../src/secrets.ts';
import { AuthStore } from '../src/store.ts';
import { oneLine } from '../src/text.ts';

const TOKEN = 'CANARY-access.token~0123456789';
const LEAK = /CANARY|0123456789/;

describe('hideSecrets', () => {
  it('hides a credential as sent, form-encoded and quoted in JSON', () => {
    holdSecrets('CANARY+a/b="q"==');
    for (const text of ['CANARY+a/b="q"==', new URLSearchParams({ t: 'CANARY+a/b="q"==' }).toString(), JSON.stringify({ t: 'CANARY+a/b="q"==' })]) {
      assert.doesNotMatch(hideSecrets(`x ${text} y`), LEAK);
    }
  });

  it('hides a header value also without its scheme', () => {
    holdSecrets('Basic CANARY-basic-1');
    assert.equal(hideSecrets('got CANARY-basic-1.'), 'got ***.');
  });

  it('hides the longer of two credentials whole', () => {
    holdSecrets('CANARY-one', 'CANARY-one-two');
    assert.equal(hideSecrets('CANARY-one-two CANARY-one'), '*** ***');
  });

  it('leaves short values and other text alone', () => {
    holdSecrets('short', '', undefined, 5);
    assert.equal(hideSecrets('a short text, 5'), 'a short text, 5');
  });

  it('hides before shortening, so no part of a credential is left', () => {
    holdSecrets(TOKEN);
    assert.doesNotMatch(oneLine(`${'x'.repeat(290)}${TOKEN}`, 300), LEAK);
  });

  it('keeps JSON values intact', () => {
    holdSecrets(TOKEN);
    const same = { a: [1, null, 'b'] };
    assert.equal(hideSecretsIn(same), same);
    assert.equal(hideSecretsIn(undefined), undefined);
    assert.deepEqual(hideSecretsIn({ a: `x ${TOKEN}`, b: 1 }), { a: 'x ***', b: 1 });
  });

  it('forgets the ones used longest ago, not the ones in use', () => {
    holdSecrets('CANARY-in-use');
    for (let i = 0; i < 600; i++) {
      holdSecrets(`filler-value-${i}`);
      if (i % 100 === 0) holdSecrets('CANARY-in-use');
    }
    assert.equal(hideSecrets('CANARY-in-use filler-value-599 filler-value-5!'), '*** *** filler-value-5!');
  });
});

describe('credentials a server repeats', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ptc-secrets-'));
    // As at run time: the client's token has passed through the credentials file.
    const file = join(dir, 'auth.json');
    await new AuthStore(file).save({ issuer: 'i', tokenEndpoint: 't', endpoint: 'e', client: { clientId: 'c', redirectUri: 'r' }, tokens: { accessToken: TOKEN } });
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const auth = { accessToken: async () => TOKEN, renew: async () => ({ accessToken: TOKEN }) };
  const sent = (init: RequestInit): string => new Headers(init.headers).get('authorization') ?? '';
  const server = (status: number, body: (header: string, id: unknown, method: string) => string): typeof fetch =>
    (async (_url: string, init: RequestInit) => {
      const request = init.body ? (JSON.parse(String(init.body)) as { id?: unknown; method: string }) : { method: '' };
      if (request.method === 'initialize' && status === 200) {
        return Response.json({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } } });
      }
      if (request.method.startsWith('notifications/')) return new Response(null, { status: 202 });
      if (!init.body) return new Response(null, { status: 405 });
      return new Response(body(sent(init), request.id, request.method), { status, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
  const rpcError = (header: string, id: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `bad ${header}`, data: { header } } });

  const failure = async (run: Promise<unknown>): Promise<Error & { data?: unknown; body?: string }> => {
    try {
      await run;
    } catch (err) {
      return err as Error;
    }
    throw new Error('expected a failure');
  };
  const a2a = (fetchFn: typeof fetch) => new A2AClient({ url: 'https://a.example/a2a', version: '1.0' } as never, auth, { fetchFn });
  const plain = (fetchFn: typeof fetch) => new PlainMcpClient({ url: 'https://a.example/mcp' } as never, {} as never, auth, { fetchFn, label: 'x' } as never);

  it('are hidden in A2A errors', async (t) => {
    t.mock.method(console, 'error', () => undefined);
    for (const fetchFn of [server(400, (h) => `bad header ${h}`), server(400, (h) => 'x'.repeat(280) + h), server(200, rpcError)]) {
      const err = await failure(a2a(fetchFn).getTask('t'));
      assert.doesNotMatch(formatError(err) + (err.body ?? ''), LEAK);
    }
  });

  it('are hidden in plain MCP errors, their data and the log', async (t) => {
    const lines: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => void lines.push(args.join(' ')));
    for (const fetchFn of [server(400, (h) => `bad header ${h}`), server(200, rpcError)]) {
      const client = plain(fetchFn);
      const err = await failure(client.listTools());
      assert.match(err.message, /bad .*\*\*\*/);
      assert.doesNotMatch(err.message + JSON.stringify(err.data ?? null) + (err.body ?? ''), LEAK);
      await client.close();
    }
    assert.doesNotMatch(lines.join('\n'), LEAK);
  });

  it('are hidden in a tool’s error result, while a successful result is unchanged', async (t) => {
    t.mock.method(console, 'error', () => undefined);
    for (const isError of [true, false]) {
      const client = plain(server(200, (h, id) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: h }], isError } })));
      const result = await client.callTool('x', {});
      assert.deepEqual(result.content, [{ type: 'text', text: isError ? 'Bearer ***' : `Bearer ${TOKEN}` }]);
      await client.close();
    }
  });

  it('are hidden for API keys and local servers’ secrets', (t) => {
    const lines: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => void lines.push(args.join(' ')));
    readSecret('PTC_SECRET_KEY', { PTC_SECRET_KEY: 'CANARY-api-key' });
    childEnvironment({ command: 'x', args: [], env: {}, secretEnv: { K: 'PTC_SECRET_LOCAL' } } as never, { PTC_SECRET_LOCAL: 'CANARY-local-secret' });
    log('server (stderr): using CANARY-api-key and CANARY-local-secret');
    assert.match(lines[0]!, /using \*\*\* and \*\*\*$/);
    assert.equal(new HttpError('https://a', 400, 'key CANARY-api-key').message, 'HTTP 400 from https://a: key ***');
  });
});
