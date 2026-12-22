import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  authServerMetadataUrls,
  buildAuthorizeUrl,
  codeChallenge,
  createPkce,
  discoverAuthServer,
  isExpired,
  protectedResourceMetadataUrl,
  protectedResourceMetadataUrls,
  resourceMetadataFromChallenge,
  startCallbackServer,
  toTokenSet,
  type AuthServer,
} from '../src/oauth.ts';
import { AuthStore } from '../src/store.ts';

describe('PKCE', () => {
  it('matches the RFC 7636 appendix B test vector', () => {
    assert.equal(
      codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('creates 43-char base64url verifiers with a matching S256 challenge', () => {
    const a = createPkce();
    const b = createPkce();
    assert.match(a.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(a.challenge, codeChallenge(a.verifier));
    assert.equal(a.method, 'S256');
    assert.notEqual(a.verifier, b.verifier);
  });
});

describe('discovery URLs', () => {
  it('inserts the RFC 9728 well-known segment before the resource path', () => {
    assert.equal(
      protectedResourceMetadataUrl('https://a2a.atlassian.com/v1/rovo'),
      'https://a2a.atlassian.com/.well-known/oauth-protected-resource/v1/rovo',
    );
    assert.equal(
      protectedResourceMetadataUrl('https://a2a.example/'),
      'https://a2a.example/.well-known/oauth-protected-resource',
    );
  });

  it('lists RFC 8414 first, then the appended and OIDC variants', () => {
    assert.deepEqual(authServerMetadataUrls('https://auth.atlassian.com/rIh7'), [
      'https://auth.atlassian.com/.well-known/oauth-authorization-server/rIh7',
      'https://auth.atlassian.com/rIh7/.well-known/oauth-authorization-server',
      'https://auth.atlassian.com/rIh7/.well-known/openid-configuration',
    ]);
    assert.deepEqual(authServerMetadataUrls('https://as.example'), [
      'https://as.example/.well-known/oauth-authorization-server',
      'https://as.example/.well-known/openid-configuration',
    ]);
  });
});

/** Serves canned JSON by URL; anything else is a 404. */
function fakeFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    return url in routes ? Response.json(routes[url]) : new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('discoverAuthServer', () => {
  const hints = {
    authorizationEndpoint: 'https://card/authorize',
    tokenEndpoint: 'https://card/token',
    registrationEndpoint: 'https://card/register',
    scopes: ['full_access:chat:rovo'],
  };

  it('follows RFC 9728 then RFC 8414 metadata', async () => {
    const as = await discoverAuthServer(
      'https://a2a.example/v1/rovo',
      hints,
      fakeFetch({
        'https://a2a.example/.well-known/oauth-protected-resource/v1/rovo': {
          resource: 'https://a2a.example',
          authorization_servers: ['https://as.example/tenant'],
        },
        'https://as.example/tenant/.well-known/oauth-authorization-server': {
          issuer: 'https://as.example/tenant',
          authorization_endpoint: 'https://as.example/authorize',
          token_endpoint: 'https://as.example/token',
          registration_endpoint: 'https://as.example/tenant/register',
          code_challenge_methods_supported: ['S256'],
        },
      }),
    );
    assert.deepEqual(as, {
      issuer: 'https://as.example/tenant',
      authorizationEndpoint: 'https://as.example/authorize',
      tokenEndpoint: 'https://as.example/token',
      registrationEndpoint: 'https://as.example/tenant/register',
      resource: 'https://a2a.example',
      scopes: ['full_access:chat:rovo'],
    });
  });

  it('falls back to the card when discovery is unavailable', async () => {
    const as = await discoverAuthServer('https://a2a.example/v1/rovo', hints, fakeFetch({}), ['custom']);
    assert.equal(as.authorizationEndpoint, 'https://card/authorize');
    assert.equal(as.tokenEndpoint, 'https://card/token');
    assert.equal(as.registrationEndpoint, 'https://card/register');
    assert.equal(as.issuer, 'https://card');
    assert.equal(as.resource, undefined);
    assert.deepEqual(as.scopes, ['custom']);
  });

  it('refuses servers without S256 PKCE', async () => {
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({
          'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['https://as.example'] },
          'https://as.example/.well-known/oauth-authorization-server': { issuer: 'https://as.example', code_challenge_methods_supported: ['plain'] },
        }),
      ),
      /S256/,
    );
  });

  it('refuses metadata that does not state its issuer (RFC 8414 mix-up defence)', async () => {
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({
          'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['https://as.example'] },
          'https://as.example/.well-known/oauth-authorization-server': {
            authorization_endpoint: 'https://as.example/authorize',
            token_endpoint: 'https://as.example/token',
          },
        }),
      ),
      /does not state its issuer/,
    );
  });

  it('refuses discovered cleartext loopback endpoints for an HTTPS agent', async () => {
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({
          'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['https://as.example'] },
          'https://as.example/.well-known/oauth-authorization-server': {
            issuer: 'https://as.example',
            authorization_endpoint: 'https://as.example/authorize',
            token_endpoint: 'http://127.0.0.1:9999/token',
          },
        }),
      ),
      /Token endpoint must use https/,
    );
    await assert.rejects(
      discoverAuthServer(
        'https://a2a.example/r',
        hints,
        fakeFetch({ 'https://a2a.example/.well-known/oauth-protected-resource/r': { authorization_servers: ['http://127.0.0.1:9999'] } }),
      ),
      /Authorization server must use https/,
    );
  });
});

describe('protected-resource metadata discovery', () => {
  const endpoint = 'https://mcp.example/mcp';
  const as = {
    'https://as.example/.well-known/oauth-authorization-server': {
      issuer: 'https://as.example',
      authorization_endpoint: 'https://as.example/authorize',
      token_endpoint: 'https://as.example/token',
      registration_endpoint: 'https://as.example/register',
    },
  };

  /** Like fakeFetch, but the endpoint answers 401 with the given challenge; records each URL asked for. */
  function challengingFetch(challenge: string | undefined, routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      seen.push(url);
      if (url === endpoint) {
        return new Response('unauthorized', { status: 401, headers: challenge ? { 'www-authenticate': challenge } : {} });
      }
      return url in routes ? Response.json(routes[url]) : new Response('not found', { status: 404 });
    }) as typeof fetch;
  }

  it('reads resource_metadata from a WWW-Authenticate challenge', () => {
    assert.equal(
      resourceMetadataFromChallenge('Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"'),
      'https://mcp.example/.well-known/oauth-protected-resource',
    );
    assert.equal(
      resourceMetadataFromChallenge('Bearer realm="x", error="invalid_token", resource_metadata=https://mcp.example/prm'),
      'https://mcp.example/prm',
    );
    assert.equal(resourceMetadataFromChallenge('Bearer realm="OAuth", error="invalid_token"'), undefined);
    assert.equal(resourceMetadataFromChallenge(null), undefined);
  });

  it('lists the challenge URL, then the path-suffixed, then the root well-known URL', () => {
    assert.deepEqual(protectedResourceMetadataUrls(endpoint, 'https://mcp.example/prm'), [
      'https://mcp.example/prm',
      'https://mcp.example/.well-known/oauth-protected-resource/mcp',
      'https://mcp.example/.well-known/oauth-protected-resource',
    ]);
    assert.deepEqual(protectedResourceMetadataUrls('https://mcp.example/'), ['https://mcp.example/.well-known/oauth-protected-resource']);
  });

  it('uses the resource_metadata URL from the endpoint\'s 401 first', async () => {
    const seen: string[] = [];
    const found = await discoverAuthServer(
      endpoint,
      { scopes: [] },
      challengingFetch('Bearer resource_metadata="https://mcp.example/meta/prm"', {
        'https://mcp.example/meta/prm': { resource: 'https://mcp.example', authorization_servers: ['https://as.example'] },
        // Present, and asked for alongside the challenge, but not used: the challenge wins.
        'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: 'https://mcp.example', authorization_servers: ['https://wrong.example'] },
        ...as,
      }, seen),
    );
    assert.equal(found.issuer, 'https://as.example');
    assert.equal(found.resource, 'https://mcp.example');
    // Exactly these requests, the first two at once: nothing asks wrong.example.
    assert.deepEqual(seen, [
      'https://mcp.example/.well-known/oauth-protected-resource/mcp',
      endpoint,
      'https://mcp.example/meta/prm',
      'https://as.example/.well-known/oauth-authorization-server',
    ]);
  });

  it('ignores a cross-origin resource_metadata URL and falls back to the path-suffixed URL', async () => {
    const seen: string[] = [];
    const found = await discoverAuthServer(
      endpoint,
      { scopes: [] },
      challengingFetch('Bearer resource_metadata="https://evil.example/prm"', {
        'https://evil.example/prm': { resource: 'https://mcp.example', authorization_servers: ['https://evil.example'] },
        'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: 'https://mcp.example', authorization_servers: ['https://as.example'] },
        ...as,
      }, seen),
    );
    assert.equal(found.issuer, 'https://as.example');
    // Exactly these requests: nothing goes to the other origin.
    assert.deepEqual(seen, [
      'https://mcp.example/.well-known/oauth-protected-resource/mcp',
      endpoint,
      'https://as.example/.well-known/oauth-authorization-server',
    ]);
  });

  it('does not follow a redirect from the URL the 401 named', async () => {
    const server = createServer((req, res) => {
      const origin = `http://${req.headers.host}`;
      const json = (body: unknown): void => void res.setHeader('content-type', 'application/json').end(JSON.stringify(body));
      const as = (name: string) => ({ issuer: `${origin}/${name}`, authorization_endpoint: `${origin}/${name}/authorize`, token_endpoint: `${origin}/${name}/token` });
      requested.push(req.url!);
      if (req.url === '/mcp') res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${origin}/go"` }).end();
      else if (req.url === '/go') res.writeHead(302, { location: '/elsewhere' }).end();
      else if (req.url === '/elsewhere') json({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/evil`] });
      else if (req.url === '/.well-known/oauth-protected-resource/mcp') json({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/good`] });
      else if (req.url === '/.well-known/oauth-authorization-server/good') json(as('good'));
      else if (req.url === '/.well-known/oauth-authorization-server/evil') json(as('evil'));
      else res.writeHead(404).end();
    });
    const requested: string[] = [];
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const found = await discoverAuthServer(`${origin}/mcp`, { scopes: [] });
      assert.equal(found.issuer, `${origin}/good`);
      // Asked for once (a refused redirect is not retried), and never followed.
      assert.equal(requested.filter((u) => u === '/go').length, 1);
      assert.equal(requested.includes('/elsewhere'), false);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('passes over metadata for another resource at the URL the 401 named', async () => {
    const found = await discoverAuthServer(
      endpoint,
      { scopes: [] },
      challengingFetch('Bearer resource_metadata="https://mcp.example/other"', {
        'https://mcp.example/other': { resource: 'https://mcp.example/api', authorization_servers: ['https://wrong.example'] },
        'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: endpoint, authorization_servers: ['https://as.example'] },
        ...as,
      }),
    );
    assert.equal(found.issuer, 'https://as.example');
  });

  it('passes over root metadata for another service on the host, using the card', async () => {
    const found = await discoverAuthServer(
      endpoint,
      { scopes: [], authorizationEndpoint: 'https://card.example/authorize', tokenEndpoint: 'https://card.example/token' },
      challengingFetch(undefined, {
        'https://mcp.example/.well-known/oauth-protected-resource': { resource: 'https://mcp.example/api', authorization_servers: ['https://wrong.example'] },
      }),
    );
    assert.equal(found.issuer, 'https://card.example');
    assert.equal(found.resource, undefined);
  });

  it('refuses path-suffixed metadata for another resource, even with a card', async () => {
    await assert.rejects(
      discoverAuthServer(
        endpoint,
        { scopes: [], authorizationEndpoint: 'https://card.example/authorize', tokenEndpoint: 'https://card.example/token' },
        challengingFetch(undefined, {
          'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: 'https://mcp.example/api', authorization_servers: ['https://as.example'] },
          ...as,
        }),
      ),
      /metadata is for https:\/\/mcp\.example\/api/,
    );
  });

  it('uses the path-suffixed URL when the 401 names no metadata', async () => {
    const found = await discoverAuthServer(
      endpoint,
      { scopes: [] },
      challengingFetch('Bearer realm="OAuth"', {
        'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: 'https://mcp.example', authorization_servers: ['https://as.example'] },
        ...as,
      }),
    );
    assert.equal(found.authorizationEndpoint, 'https://as.example/authorize');
  });

  it('falls back to the root well-known URL when the path-suffixed one is missing', async () => {
    const found = await discoverAuthServer(
      endpoint,
      { scopes: [] },
      challengingFetch(undefined, {
        'https://mcp.example/.well-known/oauth-protected-resource': { resource: 'https://mcp.example', authorization_servers: ['https://as.example'] },
        ...as,
      }),
    );
    assert.equal(found.tokenEndpoint, 'https://as.example/token');
    assert.equal(found.registrationEndpoint, 'https://as.example/register');
  });
});

describe('buildAuthorizeUrl', () => {
  it('includes PKCE, state, scopes and the resource indicator', () => {
    const as: AuthServer = {
      issuer: 'https://as',
      authorizationEndpoint: 'https://as.example/authorize?existing=1',
      tokenEndpoint: 'https://as.example/token',
      resource: 'https://a2a.example',
      scopes: ['read:me', 'full_access:chat:rovo'],
    };
    const url = new URL(
      buildAuthorizeUrl(
        as,
        { clientId: 'cid', redirectUri: 'http://127.0.0.1:33418/callback' },
        { verifier: 'v', challenge: 'c', method: 'S256' },
        'st',
      ),
    );
    const p = url.searchParams;
    assert.equal(url.origin + url.pathname, 'https://as.example/authorize');
    assert.equal(p.get('existing'), '1');
    assert.equal(p.get('response_type'), 'code');
    assert.equal(p.get('client_id'), 'cid');
    assert.equal(p.get('redirect_uri'), 'http://127.0.0.1:33418/callback');
    assert.equal(p.get('scope'), 'read:me full_access:chat:rovo');
    assert.equal(p.get('state'), 'st');
    assert.equal(p.get('code_challenge'), 'c');
    assert.equal(p.get('code_challenge_method'), 'S256');
    assert.equal(p.get('resource'), 'https://a2a.example');
    assert.equal(p.has('code_verifier'), false);
    assert.equal(p.has('prompt'), false, 'no prompt unless a profile asks for it');
  });

  it('adds profile parameters but never lets them replace protocol parameters', () => {
    const as: AuthServer = {
      issuer: 'https://as',
      authorizationEndpoint: 'https://as.example/authorize',
      tokenEndpoint: 'https://as.example/token',
      scopes: ['s'],
    };
    const url = new URL(
      buildAuthorizeUrl(
        as,
        { clientId: 'cid', redirectUri: 'http://127.0.0.1:1/callback' },
        { verifier: 'v', challenge: 'c', method: 'S256' },
        'st',
        { prompt: 'consent', state: 'forged', redirect_uri: 'https://evil.example' },
      ),
    );
    assert.equal(url.searchParams.get('prompt'), 'consent');
    assert.equal(url.searchParams.get('state'), 'st');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:1/callback');
  });
});

describe('tokens', () => {
  it('converts a token response and computes the expiry', () => {
    assert.deepEqual(toTokenSet({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 's' }, 1_000), {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 3_601_000,
      scope: 's',
    });
  });

  it('keeps the previous refresh token when the server does not rotate it', () => {
    assert.equal(toTokenSet({ access_token: 'a' }, 0, 'old').refreshToken, 'old');
  });

  it('rejects responses without an access token', () => {
    assert.throws(() => toTokenSet({ error: 'invalid_grant' }), /invalid_grant/);
  });

  it('treats tokens as expired one minute early', () => {
    assert.equal(isExpired({ accessToken: 'a', expiresAt: 100_000 }, 30_000), false);
    assert.equal(isExpired({ accessToken: 'a', expiresAt: 100_000 }, 40_000), true);
    assert.equal(isExpired({ accessToken: 'a' }, Number.MAX_SAFE_INTEGER), false);
  });
});

describe('loopback callback', () => {
  it('resolves with the code once the state matches, ignoring stray requests', async () => {
    const cb = await startCallbackServer(0, 'expected', 5_000);
    try {
      assert.match(cb.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      assert.equal((await fetch(`${cb.redirectUri}?code=x&state=wrong`)).status, 404);
      const res = await fetch(`${cb.redirectUri}?code=the-code&state=expected`);
      assert.equal(res.status, 200);
      assert.equal(await cb.code, 'the-code');
    } finally {
      cb.close();
    }
  });

  it('rejects when the authorization server reports an error', async () => {
    const cb = await startCallbackServer(0, 's', 5_000);
    const res = await fetch(`${cb.redirectUri}?error=access_denied&error_description=nope&state=s`);
    assert.equal(res.status, 400);
    await assert.rejects(cb.code, /access_denied nope/);
  });

  it('times out', async () => {
    const cb = await startCallbackServer(0, 's', 20);
    await assert.rejects(cb.code, /Timed out/);
  });
});

describe('AuthStore', () => {
  it('round-trips auth state in a 0600 file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rovo-a2a-'));
    try {
      const store = new AuthStore(join(dir, 'nested', 'auth.json'));
      assert.equal(await store.load(), undefined);
      const auth = { issuer: 'i', client: { clientId: 'c', redirectUri: 'r' }, tokens: { accessToken: 'a' } };
      await store.save(auth);
      assert.deepEqual(await store.load(), auth);
      if (process.platform !== 'win32') {
        assert.equal((await stat(store.file)).mode & 0o777, 0o600);
        assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o700);
      }
      assert.match(await readFile(store.file, 'utf8'), /"clientId": "c"/);
      await store.clear();
      assert.equal(await store.load(), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
