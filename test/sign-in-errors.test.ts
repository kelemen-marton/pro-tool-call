import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HttpError, postForm, postJson } from '../src/http.ts';
import { OAuthSession, toTokenSet, type AuthServer } from '../src/oauth.ts';
import { AuthStore } from '../src/store.ts';

const SECRETS = /CANARY/;
const URL_ = 'https://as.example/token';
const answer = (body: string, status: number): typeof fetch => (async () => new Response(body, { status })) as typeof fetch;

const failure = async (run: Promise<unknown>): Promise<Error> => {
  try {
    await run;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a failure');
};

describe('sign-in errors never quote the answer', () => {
  const posts = {
    postForm: (f: typeof fetch) => postForm(URL_, new URLSearchParams({ a: 'b' }), f),
    postJson: (f: typeof fetch) => postJson(URL_, { a: 'b' }, f),
  };
  for (const [name, post] of Object.entries(posts)) {
    it(`${name}: keeps the status and error code of a failure, not its text`, async () => {
      const err = await failure(post(answer(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh_token=CANARY' }), 400)));
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 400);
      assert.match(err.message, /HTTP 400 .*: invalid_grant$/);
      assert.doesNotMatch(err.message + err.body, SECRETS);
    });

    it(`${name}: shows no text for other failures`, async () => {
      for (const body of ['refresh_token=CANARY', '{"error":"CANARY-1"}', '{"error":{"a":"CANARY"}}', '"CANARY"', 'null', '']) {
        const err = await failure(post(answer(body, 500)));
        assert.ok(err instanceof HttpError, body);
        assert.equal(err.message, `HTTP 500 from ${URL_}`);
        assert.equal(err.body, '');
      }
    });

    it(`${name}: does not quote a successful answer that is not JSON`, async () => {
      for (const body of ['access_token=CANARY&token_type=bearer', '{"access_token":"CANARY",']) {
        const err = await failure(post(answer(body, 200)));
        assert.match(err.message, /^Invalid JSON from https:\/\/as\.example\/token/);
        assert.doesNotMatch(err.message, SECRETS);
      }
    });
  }

  it('toTokenSet: names plain codes only', () => {
    assert.throws(() => toTokenSet({ error: 'invalid_grant' }), /\(invalid_grant\)/);
    assert.throws(() => toTokenSet({ error: 'refresh_token=CANARY' }), (err: Error) => !SECRETS.test(err.message));
    assert.throws(() => toTokenSet({ access_token: 'x', token_type: 'mac' }), /"mac"/);
    assert.throws(() => toTokenSet({ access_token: 'x', token_type: 'CANARY 1' }), (err: Error) => !SECRETS.test(err.message));
  });

  it('a failed refresh logs no credential the server repeats', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ptc-sign-in-'));
    const lines: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    try {
      const as: AuthServer = { issuer: 'https://as.example', authorizationEndpoint: 'https://as.example/authorize', tokenEndpoint: URL_, scopes: [] };
      const endpoint = 'https://a.example/a2a';
      const store = new AuthStore(join(dir, 'auth.json'));
      await store.save({
        issuer: as.issuer, tokenEndpoint: URL_, endpoint,
        client: { clientId: 'c', clientSecret: 'CANARY-SECRET', redirectUri: 'http://127.0.0.1:1/callback' },
        tokens: { accessToken: 'CANARY-ACCESS', refreshToken: 'CANARY-REFRESH', expiresAt: 1 },
      });
      const echo = (async (_url: string, init: RequestInit) =>
        Response.json({ error: 'invalid_grant', error_description: String(init.body) }, { status: 400 })) as unknown as typeof fetch;
      // No registration endpoint, so the sign-in after the failed refresh stops at once.
      const session = new OAuthSession(as, { store, endpoint, callbackPort: 0, loginTimeoutMs: 1_000, fetchFn: echo, openBrowser: () => {} });
      const err = await failure(session.renew());
      const logged = lines.join('\n');
      assert.match(logged, /Token refresh failed.*invalid_grant/);
      assert.doesNotMatch(logged + err.message, SECRETS);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
