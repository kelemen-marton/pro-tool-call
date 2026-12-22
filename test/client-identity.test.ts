/** The published client identity (Client ID Metadata Document): when it is used, checked, saved and passed over. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { CLIENT_METADATA_URL, publishedIdentityCovers } from '../src/client-identity.ts';
import { loadConfig } from '../src/config.ts';
import { DISPLAY_NAME, REPOSITORY_URL } from '../src/meta.ts';
import { discoverAuthServer, OAuthSession, readAuthorizationResponse, type AuthServer, type OAuthSessionOptions } from '../src/oauth.ts';
import { parseProfiles } from '../src/profiles.ts';
import { AuthStore } from '../src/store.ts';
import { startMockAuthServer, type MockAuthServer } from './fixtures/mock-auth-server.ts';

const published = JSON.parse(await readFile(new URL('../oauth/oauth-client.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const LISTED = 'http://127.0.0.1:33418/callback';
const ENDPOINT = 'https://mcp.example/mcp';

let dir: string;
let logged: string[] = [];
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ptc-identity-'));
  mock.method(console, 'error', (...args: unknown[]) => void logged.push(args.join(' ')));
});
beforeEach(() => (logged = []));
after(async () => {
  mock.restoreAll();
  await rm(dir, { recursive: true, force: true });
});

/** A free port stands in for 33418, which a real sign-in on this machine may be using. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
const callbackAt = (port: number): string => `http://127.0.0.1:${port}/callback`;
const documentFor = (port: number) => ({ ...published, redirect_uris: [callbackAt(port)] });

/** Answers requests for the document with `answer`; anything else goes to `rest`. */
const serving = (answer: () => Response | Promise<Response>, rest: typeof fetch = fetch) => {
  const calls: RequestInit[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== CLIENT_METADATA_URL) return rest(url, init);
    calls.push(init ?? {});
    return answer();
  }) as typeof fetch;
  return { fetchFn, calls };
};

describe('the published document', () => {
  it('names itself, the product and the default callback, as a public client without secrets', () => {
    assert.equal(published['client_id'], CLIENT_METADATA_URL);
    assert.equal(published['client_name'], DISPLAY_NAME);
    assert.equal(published['client_uri'], REPOSITORY_URL);
    assert.ok((published['redirect_uris'] as string[]).includes(`http://127.0.0.1:${loadConfig({}).callbackPort}/callback`));
    assert.equal(published['token_endpoint_auth_method'], 'none');
    assert.deepEqual(published['token_endpoint_auth_methods_supported'], ['none']);
    assert.equal('client_secret' in published, false);
  });

  it('lists loopback callbacks only', () => {
    for (const uri of published['redirect_uris'] as string[]) assert.match(uri, /^http:\/\/(127\.0\.0\.1|localhost):\d+\//);
  });

  it('has a URL the specification accepts as a client id', () => {
    const url = new URL(CLIENT_METADATA_URL);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.href, CLIENT_METADATA_URL, 'already normalized');
    assert.notEqual(url.pathname, '/');
    assert.equal(url.search + url.hash + url.username + url.password, '');
  });
});

describe('publishedIdentityCovers', () => {
  it('accepts the document for a listed callback, asking once without following redirects', async () => {
    const { fetchFn, calls } = serving(() => Response.json(published));
    assert.equal(await publishedIdentityCovers(LISTED, fetchFn), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.redirect, 'error');
  });

  const refused: [string, () => Response | Promise<Response>, string?][] = [
    ['a missing document', () => new Response('nope', { status: 404 })],
    ['a server error, without retrying', () => new Response('', { status: 503 })],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['a page that is not JSON', () => new Response('<!doctype html>')],
    ['JSON null', () => Response.json(null)],
    ['a document for another client id', () => Response.json({ ...published, client_id: `${CLIENT_METADATA_URL}/` })],
    ['callbacks that are not a list', () => Response.json({ ...published, redirect_uris: LISTED })],
    ['a callback on another port', () => Response.json(published), 'http://127.0.0.1:4000/callback'],
  ];
  for (const [name, answer, callback] of refused) {
    it(`refuses ${name}`, async () => {
      const { fetchFn, calls } = serving(answer);
      assert.equal(await publishedIdentityCovers(callback ?? LISTED, fetchFn), false);
      assert.equal(calls.length, 1);
      assert.match(logged.join('\n'), /Not using the published client identity/);
    });
  }
});

describe('discovery', () => {
  const discover = (extra: object) => {
    const answers: Record<string, unknown> = {
      'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: ENDPOINT, authorization_servers: ['https://as.example'] },
      'https://as.example/.well-known/oauth-authorization-server': {
        issuer: 'https://as.example',
        authorization_endpoint: 'https://as.example/authorize',
        token_endpoint: 'https://as.example/token',
        ...extra,
      },
    };
    const fetchFn = (async (url: unknown) => {
      const answer = answers[String(url)];
      return answer ? Response.json(answer) : new Response('', { status: 404 });
    }) as typeof fetch;
    return discoverAuthServer(ENDPOINT, { scopes: [] }, fetchFn);
  };

  it('reads the support flags, only when they are exactly true', async () => {
    const as = await discover({
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    });
    assert.deepEqual([as.metadataDocuments, as.namesIssuer, as.noPublicClients], [true, true, true]);
    const off = await discover({
      client_id_metadata_document_supported: 'true',
      authorization_response_iss_parameter_supported: 1,
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
    });
    assert.deepEqual([off.metadataDocuments, off.namesIssuer, off.noPublicClients], [undefined, undefined, undefined]);
  });
});

describe('choosing the client', () => {
  const AS: AuthServer = {
    issuer: 'https://as.example',
    authorizationEndpoint: 'https://as.example/authorize',
    tokenEndpoint: 'https://as.example/token',
    registrationEndpoint: 'https://as.example/register',
    metadataDocuments: true,
    scopes: [],
  };
  let port: number;
  before(async () => void (port = await freePort()));

  /** Signs in up to the browser; returns the client id the browser would have been sent with. */
  async function chosen(as: AuthServer, opts: Partial<OAuthSessionOptions> = {}, up = true, store = new AuthStore(join(dir, `${++n}.json`))) {
    let registrations = 0;
    const { fetchFn, calls } = serving(
      () => (up ? Response.json(documentFor(port)) : new Response('', { status: 404 })),
      (async () => {
        registrations++;
        return Response.json({ client_id: 'registered' });
      }) as typeof fetch,
    );
    let authorize: URL | undefined;
    const session = new OAuthSession(as, {
      store,
      endpoint: ENDPOINT,
      callbackPort: port,
      loginTimeoutMs: 5_000,
      fetchFn,
      openBrowser: (url) => {
        authorize = new URL(url);
        throw new Error('stop before the browser');
      },
      ...opts,
    });
    await assert.rejects(session.login(), /stop before the browser/);
    sent = authorize!.searchParams;
    return { clientId: sent.get('client_id'), registrations, checks: calls.length };
  }
  let sent = new URLSearchParams();

  it('uses the published identity where the server supports it, registering nothing', async () => {
    assert.deepEqual(await chosen(AS), { clientId: CLIENT_METADATA_URL, registrations: 0, checks: 1 });
  });

  it('registers when the server does not support it, without asking for the document', async () => {
    const { metadataDocuments: _, ...as } = AS;
    assert.deepEqual(await chosen(as), { clientId: 'registered', registrations: 1, checks: 0 });
  });

  it('registers when the document is unavailable', async () => {
    assert.deepEqual(await chosen(AS, {}, false), { clientId: 'registered', registrations: 1, checks: 1 });
  });

  it('registers with "clientRegistration": "dynamic"', async () => {
    assert.deepEqual(await chosen(AS, { clientRegistration: 'dynamic' }), { clientId: 'registered', registrations: 1, checks: 0 });
  });

  it('registers where the token endpoint takes no public clients, unless there is no registration', async () => {
    assert.equal((await chosen({ ...AS, noPublicClients: true })).clientId, 'registered');
    const { registrationEndpoint: _, ...as } = AS;
    assert.equal((await chosen({ ...as, noPublicClients: true })).clientId, CLIENT_METADATA_URL);
  });

  it('always asks for consent and names the resource, but only with the published identity', async () => {
    await chosen(AS);
    assert.deepEqual([sent.get('prompt'), sent.get('resource')], ['consent', ENDPOINT], 'the endpoint when the metadata names none');
    await chosen({ ...AS, resource: 'https://mcp.example' });
    assert.equal(sent.get('resource'), 'https://mcp.example');
    await chosen(AS, { authorizeParams: { prompt: 'select_account consent' } });
    assert.equal(sent.get('prompt'), 'select_account consent', "the profile's prompt wins");
    await chosen(AS, { clientRegistration: 'dynamic' });
    assert.deepEqual([sent.get('prompt'), sent.get('resource')], [null, null], 'registered clients send what they did before');
  });

  it("registers where another server's sign-in page may be paired with the token endpoint", async () => {
    const split = { ...AS, authorizationEndpoint: 'https://honest.example/authorize' };
    assert.equal((await chosen(split)).clientId, 'registered');
    assert.equal((await chosen({ ...split, namesIssuer: true })).clientId, CLIENT_METADATA_URL);
  });

  it('prefers a client of the profile', async () => {
    assert.deepEqual(await chosen(AS, { staticClient: { clientId: 'mine' } }), { clientId: 'mine', registrations: 0, checks: 0 });
  });

  it('keeps an existing registration, but chooses again after the published identity', async () => {
    const store = new AuthStore(join(dir, `${++n}.json`));
    const base = { issuer: AS.issuer, tokenEndpoint: AS.tokenEndpoint, endpoint: ENDPOINT };
    await store.save({ ...base, client: { clientId: 'earlier', redirectUri: callbackAt(port) } });
    assert.deepEqual(await chosen(AS, {}, true, store), { clientId: 'earlier', registrations: 0, checks: 0 });
    await store.save({ ...base, client: { clientId: CLIENT_METADATA_URL, redirectUri: callbackAt(port), published: true } });
    assert.equal((await chosen(AS, {}, true, store)).clientId, CLIENT_METADATA_URL);
    await store.save({ ...base, client: { clientId: CLIENT_METADATA_URL, redirectUri: callbackAt(port) } });
    assert.equal((await chosen(AS, { clientRegistration: 'dynamic' }, true, store)).clientId, 'registered', 'known by its URL too');
    assert.equal((await chosen(AS, {}, false, store)).clientId, 'registered');
    assert.equal((await chosen(AS, { clientRegistration: 'dynamic' }, true, store)).clientId, 'registered');
  });

  it('says so when neither way works', async () => {
    const { registrationEndpoint: _, ...as } = AS;
    const session = new OAuthSession(as, {
      store: new AuthStore(join(dir, `${++n}.json`)),
      endpoint: ENDPOINT,
      callbackPort: 0,
      loginTimeoutMs: 1_000,
      fetchFn: serving(() => Response.json(published)).fetchFn,
      openBrowser: () => assert.fail('no browser'),
    });
    await assert.rejects(session.login(), /does not advertise a dynamic client registration endpoint, and the published client identity could not be used/);
  });
});

describe('signing in with the published identity', () => {
  let server: MockAuthServer;
  const documents: Record<string, unknown> = {};
  before(async () => (server = await startMockAuthServer({ documents })));
  after(() => server.close());

  const as = (): AuthServer => ({
    issuer: server.issuer,
    authorizationEndpoint: `${server.issuer}/authorize`,
    tokenEndpoint: `${server.issuer}/token`,
    registrationEndpoint: `${server.issuer}/register`,
    metadataDocuments: true,
    namesIssuer: true,
    scopes: [],
  });

  async function session(openBrowser?: (url: string) => void, rest?: typeof fetch) {
    const port = await freePort();
    const doc = documentFor(port);
    documents[CLIENT_METADATA_URL] = doc;
    const store = new AuthStore(join(dir, `${++n}.json`));
    return {
      store,
      session: new OAuthSession(as(), {
        store,
        endpoint: ENDPOINT,
        callbackPort: port,
        loginTimeoutMs: 5_000,
        fetchFn: serving(() => Response.json(doc), rest).fetchFn,
        openBrowser: openBrowser ?? ((url) => void fetch(url)),
      }),
    };
  }

  it('gets tokens, refreshes them with the same client id and never registers', async () => {
    const { store, session: s } = await session();
    const first = await s.login();
    assert.ok(server.isValid(first.accessToken));
    const client = (await store.load())?.client;
    assert.equal(client?.clientId, CLIENT_METADATA_URL);
    assert.equal(client?.published, true);
    const renewed = await s.renew(first.accessToken);
    assert.notEqual(renewed.accessToken, first.accessToken);
    assert.equal(server.counts.refreshes, 1);
    assert.equal(server.counts.registrations, 0);
    assert.equal((await store.load())?.client.published, true, 'still marked after a refresh');
  });

  const answering = (params: Record<string, string>) => (url: string) => {
    const sent = new URL(url).searchParams;
    const back = new URL(sent.get('redirect_uri')!);
    for (const [k, v] of Object.entries({ state: sent.get('state')!, ...params })) back.searchParams.set(k, v);
    void fetch(back);
  };

  it('names the way out when the server refuses the client', async () => {
    const { session: s } = await session(answering({ iss: server.issuer, error: 'unauthorized_client' }));
    await assert.rejects(s.login(), /unauthorized_client.*"clientRegistration": "dynamic"/);
  });

  it('sends the resource with the code and the refresh', async () => {
    const bodies: URLSearchParams[] = [];
    const { session: s } = await session(undefined, (async (url: string, init?: RequestInit) => {
      if (init?.body instanceof URLSearchParams) bodies.push(init.body);
      return fetch(url, init);
    }) as typeof fetch);
    await s.renew((await s.login()).accessToken);
    assert.deepEqual(bodies.map((b) => [b.get('grant_type'), b.get('resource')]), [['authorization_code', ENDPOINT], ['refresh_token', ENDPOINT]]);
  });

  for (const [name, answer] of [
    ['is down', () => new Response('', { status: 503 })],
    ['is busy', () => new Response('', { status: 429 })],
    ['is unreachable', () => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))],
    ['does not answer in time', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
  ] as [string, () => Response | Promise<Response>][]) {
    it(`keeps the sign-in when the server ${name} during a renewal`, async () => {
      let failing = false;
      let browsers = 0;
      const { store, session: s } = await session(
        (url) => void (browsers++, fetch(url)),
        (async (url: string, init?: RequestInit) => (failing ? answer() : fetch(url, init))) as typeof fetch,
      );
      const { accessToken } = await s.login();
      const saved = await store.load();
      failing = true;
      await assert.rejects(s.renew(accessToken), /could not be renewed for now.*It is kept/);
      assert.deepEqual(await store.load(), saved);
      assert.equal(browsers, 1);
      failing = false;
      assert.notEqual((await s.renew(accessToken)).accessToken, accessToken, 'works again afterwards');
    });
  }

  it('gives no such advice for an issuer mismatch', async () => {
    const { session: s } = await session(answering({ iss: 'https://other.example', code: 'c' }));
    await assert.rejects(s.login(), (err: Error) => /issuer mismatch/.test(err.message) && !/clientRegistration/.test(err.message));
  });

  it('gives no such advice when the user declined', async () => {
    const { session: s } = await session(answering({ iss: server.issuer, error: 'access_denied' }));
    await assert.rejects(s.login(), (err: Error) => /access_denied/.test(err.message) && !/clientRegistration/.test(err.message));
  });

  it('sends no code to the token endpoint when a promised issuer is missing', async () => {
    const exchanges = server.counts.codeExchanges;
    const { session: s } = await session(answering({ code: 'abc' }));
    await assert.rejects(s.login(), /does not name its issuer/);
    assert.equal(server.counts.codeExchanges, exchanges);
  });
});

describe('RFC 9207 issuer', () => {
  const response = (query: string) => new URL(`http://127.0.0.1/callback?state=s&${query}`);
  it('may be missing only when the server does not promise it', () => {
    assert.deepEqual(readAuthorizationResponse(response('code=c'), 's', 'https://as.example'), { code: 'c' });
    assert.match(JSON.stringify(readAuthorizationResponse(response('code=c'), 's', 'https://as.example', true)), /does not name its issuer/);
    assert.deepEqual(readAuthorizationResponse(response('code=c&iss=https://as.example'), 's', 'https://as.example', true), { code: 'c' });
  });
  it('is checked before the error is shown', () => {
    const answer = JSON.stringify(readAuthorizationResponse(response('error=boom'), 's', 'https://as.example', true));
    assert.doesNotMatch(answer, /boom/);
  });
});

describe('the clientRegistration setting', () => {
  const parse = (auth: object) => parseProfiles({ integrations: { x: { endpoint: { url: ENDPOINT, version: '1.0' }, auth: { type: 'oauth', ...auth } } } });
  it('takes auto and dynamic, and not together with clientId', () => {
    parse({ clientRegistration: 'auto' });
    parse({ clientRegistration: 'dynamic' });
    parse({ clientId: 'https://example.com/my-client.json' });
    assert.throws(() => parse({ clientRegistration: 'static' }), /integrations\.x\.auth/);
    assert.throws(() => parse({ clientRegistration: 'dynamic', clientId: 'a' }), /integrations\.x\.auth/);
  });
});
