/**
 * OAuth 2.0 for A2A agents and MCP servers: RFC 9728 / RFC 8414 discovery, the
 * published client identity (Client ID Metadata Document) or RFC 7591 dynamic
 * client registration, authorization code + PKCE (S256) through a
 * loopback redirect, and refresh-token renewal.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CardOAuthHints } from './card.ts';
import { CLIENT_METADATA_URL, publishedIdentityCovers } from './client-identity.ts';
import { assertNoDowngrade, assertSecureUrl, errorMessage, getJson, HttpError, plainCode, postForm, postJson, sameOrigin, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { DISPLAY_NAME } from './meta.ts';
import { isTransientNetworkError } from './retry.ts';
import type { SiteIdentity } from './sites.ts';
import type { AuthStore, ClientRegistration, StoredAuth, TokenSet } from './store.ts';

/** Shown on authorization consent screens. */
const CLIENT_NAME = DISPLAY_NAME;

// ---------------------------------------------------------------- PKCE (RFC 7636)

export interface Pkce {
  verifier: string;
  challenge: string;
  method: 'S256';
}

export function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function createPkce(): Pkce {
  // 32 random bytes -> 43 base64url characters, the minimum verifier length.
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: codeChallenge(verifier), method: 'S256' };
}

export function randomState(): string {
  return randomBytes(16).toString('base64url');
}

// ---------------------------------------------------------------- Discovery

const trimPath = (url: URL): string => (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));

/** RFC 9728 §3.1: the well-known segment goes between the host and the resource path. */
export function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  return `${url.origin}/.well-known/oauth-protected-resource${trimPath(url)}`;
}

/**
 * Where to look for protected-resource metadata, in the MCP authorization
 * spec's order: the RFC 9728 path-suffixed well-known URL, then the one at the
 * origin root. A `resource_metadata` URL from a 401 goes before both.
 */
export function protectedResourceMetadataUrls(resource: string, fromChallenge?: string): string[] {
  const url = new URL(resource);
  const urls = [protectedResourceMetadataUrl(resource), `${url.origin}/.well-known/oauth-protected-resource`];
  return [...new Set(fromChallenge ? [fromChallenge, ...urls] : urls)];
}

/** RFC 9728 §5.1: the `resource_metadata` parameter of a `WWW-Authenticate` challenge. */
export function resourceMetadataFromChallenge(header: string | null | undefined): string | undefined {
  const match = header?.match(/(?:^|[\s,])resource_metadata\s*=\s*(?:"([^"]*)"|([^\s,]+))/i);
  return match ? (match[1] ?? match[2]) : undefined;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Asks the endpoint itself, unauthenticated, where its metadata is: the MCP
 * authorization spec has clients read `resource_metadata` from the 401's
 * `WWW-Authenticate` header first. Discovery runs before the first call, so
 * this is a GET of our own (no body, nothing to replay; redirects not
 * followed). Any failure just means the well-known URLs are used.
 *
 * Only a URL on the endpoint's own origin is taken. The metadata names the
 * authorization server we send the user to, and a 401 is unauthenticated
 * input: a cross-origin URL would let whoever can shape that response (a
 * proxy, a shared host) point sign-in elsewhere. Same-origin keeps the trust
 * we already place in the well-known URLs on that origin.
 */
async function challengedMetadataUrl(endpointUrl: string, fetchFn: FetchFn): Promise<string | undefined> {
  let header: string | null;
  try {
    const res = await fetchFn(endpointUrl, {
      headers: { accept: 'application/json, text/event-stream' },
      redirect: 'manual',
      signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 401) return undefined;
    header = res.headers.get('www-authenticate');
  } catch (err) {
    log(`Discovery: ${endpointUrl} did not answer an unauthenticated request (${errorMessage(err)})`);
    return undefined;
  }
  const raw = resourceMetadataFromChallenge(header);
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw, endpointUrl);
  } catch {
    log(`Discovery: ignoring malformed resource_metadata ${JSON.stringify(raw)}`);
    return undefined;
  }
  if (url.origin !== new URL(endpointUrl).origin) {
    log(`Discovery: ignoring resource_metadata ${url.href}, which is not on ${new URL(endpointUrl).origin}`);
    return undefined;
  }
  return url.href;
}

/** RFC 8414 §3.1 location first, then the "appended" and OIDC variants some servers use instead. */
export function authServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = trimPath(url);
  const urls = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}${path}/.well-known/oauth-authorization-server`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
  return [...new Set(urls)];
}

/**
 * RFC 9728 §3.3: the protected-resource metadata must describe the resource we
 * are calling. A resource may name an origin or a path prefix of the endpoint
 * (Atlassian's names the origin).
 */
export function resourceCovers(resource: string, endpoint: string): boolean {
  let r: URL;
  let e: URL;
  try {
    r = new URL(resource);
    e = new URL(endpoint);
  } catch {
    return false;
  }
  if (r.origin !== e.origin) return false;
  const base = trimPath(r);
  return base === '' || e.pathname === base || e.pathname.startsWith(`${base}/`);
}

/** RFC 8414 §3.3: metadata must name the issuer it was fetched for (mix-up protection). */
export const sameIssuer = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

interface AuthServerMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
  authorization_response_iss_parameter_supported?: boolean;
}

export interface AuthServer {
  /** Key under which the client registration is stored. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** The server takes the URL of a Client ID Metadata Document as the client id. */
  metadataDocuments?: true;
  /** The server lists its token endpoint's authentication methods, without `none`. */
  noPublicClients?: true;
  /** RFC 9207: the server says its authorization responses always name it (`iss`). */
  namesIssuer?: true;
  /** RFC 8707 resource indicator, when the protected resource names one. */
  resource?: string;
  scopes: string[];
}

async function tryJson<T>(url: string, fetchFn: FetchFn, options?: { redirect?: 'error' }): Promise<T | undefined> {
  try {
    return await getJson<T>(url, fetchFn, options);
  } catch (err) {
    log(`Discovery: ${url} unavailable (${errorMessage(err)})`);
    return undefined;
  }
}

async function firstJson<T>(urls: string[], fetchFn: FetchFn): Promise<T | undefined> {
  for (const url of urls) {
    const json = await tryJson<T>(url, fetchFn);
    if (json) return json;
  }
  return undefined;
}

/**
 * The endpoint's protected-resource metadata, from the first of `protectedResourceMetadataUrls` that has it.
 *
 * The path-suffixed URL is for this very endpoint, so a document there for another resource is an error. One at the
 * URL the 401 named, or at the origin's root (which services on one host share), is passed over instead (RFC 9728
 * §3.3: it must not be used). The 401 is asked for alongside the path-suffixed URL, which most servers have.
 */
async function protectedResourceMetadata(endpointUrl: string, fetchFn: FetchFn): Promise<ProtectedResourceMetadata | undefined> {
  const suffixed = protectedResourceMetadataUrl(endpointUrl);
  const suffixedMetadata = tryJson<ProtectedResourceMetadata>(suffixed, fetchFn);
  const challenged = await challengedMetadataUrl(endpointUrl, fetchFn);
  for (const url of protectedResourceMetadataUrls(endpointUrl, challenged)) {
    // A redirect from the URL the 401 named could leave the origin it was just checked to be on.
    const metadata = await (url === suffixed
      ? suffixedMetadata
      : tryJson<ProtectedResourceMetadata>(url, fetchFn, url === challenged ? { redirect: 'error' } : undefined));
    if (!metadata) continue;
    if (!metadata.resource || resourceCovers(metadata.resource, endpointUrl)) return metadata;
    const problem = `Protected-resource metadata is for ${metadata.resource}, not ${endpointUrl}`;
    if (url === suffixed) throw new Error(problem);
    log(`Discovery: ignoring ${url}: ${problem}`);
  }
  return undefined;
}

/**
 * Resolves the authorization server for an A2A endpoint. Standard discovery is
 * preferred; anything it does not yield is filled in from the Agent Card.
 */
export async function discoverAuthServer(
  endpointUrl: string,
  hints: CardOAuthHints,
  fetchFn: FetchFn = fetch,
  scopeOverride?: string[],
): Promise<AuthServer> {
  const prm = await protectedResourceMetadata(endpointUrl, fetchFn);
  const issuer = prm?.authorization_servers?.[0];
  if (issuer) {
    assertSecureUrl(issuer, 'Authorization server');
    assertNoDowngrade(issuer, endpointUrl, 'Authorization server');
  }
  const meta = issuer ? await firstJson<AuthServerMetadata>(authServerMetadataUrls(issuer), fetchFn) : undefined;

  // RFC 8414 §3.3: the metadata must name the issuer it was fetched for (mix-up defence).
  if (issuer && meta) {
    if (!meta.issuer) throw new Error(`Authorization server metadata for ${issuer} does not state its issuer`);
    if (!sameIssuer(meta.issuer, issuer)) {
      throw new Error(`Authorization server metadata names issuer ${meta.issuer}, expected ${issuer}`);
    }
  }
  if (meta?.code_challenge_methods_supported && !meta.code_challenge_methods_supported.includes('S256')) {
    throw new Error('Authorization server does not support PKCE S256');
  }

  const authorizationEndpoint = meta?.authorization_endpoint ?? hints.authorizationEndpoint;
  const tokenEndpoint = meta?.token_endpoint ?? hints.tokenEndpoint;
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new Error('Could not discover OAuth endpoints from protected-resource metadata or the agent card');
  }
  const registrationEndpoint = meta?.registration_endpoint ?? hints.registrationEndpoint;
  assertSecureUrl(authorizationEndpoint, 'Authorization endpoint');
  assertSecureUrl(tokenEndpoint, 'Token endpoint');
  if (registrationEndpoint) assertSecureUrl(registrationEndpoint, 'Registration endpoint');
  // Discovered endpoints come from remote data: no cleartext loopback for an HTTPS agent.
  assertNoDowngrade(authorizationEndpoint, endpointUrl, 'Authorization endpoint');
  assertNoDowngrade(tokenEndpoint, endpointUrl, 'Token endpoint');
  if (registrationEndpoint) assertNoDowngrade(registrationEndpoint, endpointUrl, 'Registration endpoint');

  const authMethods = meta?.token_endpoint_auth_methods_supported;

  const scopes = scopeOverride?.length
    ? scopeOverride
    : hints.scopes.length
      ? hints.scopes
      : (prm?.scopes_supported ?? []);

  return {
    issuer: meta?.issuer ?? issuer ?? new URL(authorizationEndpoint).origin,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    ...(meta?.client_id_metadata_document_supported === true ? { metadataDocuments: true as const } : {}),
    ...(Array.isArray(authMethods) && !authMethods.includes('none') ? { noPublicClients: true as const } : {}),
    ...(meta?.authorization_response_iss_parameter_supported === true ? { namesIssuer: true as const } : {}),
    resource: prm?.resource,
    scopes,
  };
}

export interface ConfiguredAuthServer {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  issuer?: string;
  resource?: string;
  scopes?: string[];
}

/** An authorization server set in the agent profile, for agents without discovery metadata. */
export function configuredAuthServer(cfg: ConfiguredAuthServer, hints: CardOAuthHints): AuthServer {
  assertSecureUrl(cfg.authorizationEndpoint, 'Authorization endpoint');
  assertSecureUrl(cfg.tokenEndpoint, 'Token endpoint');
  return {
    issuer: cfg.issuer ?? new URL(cfg.authorizationEndpoint).origin,
    authorizationEndpoint: cfg.authorizationEndpoint,
    tokenEndpoint: cfg.tokenEndpoint,
    resource: cfg.resource,
    scopes: cfg.scopes ?? hints.scopes,
  };
}

// ---------------------------------------------------------------- Authorization request

export function buildAuthorizeUrl(
  as: AuthServer,
  client: ClientRegistration,
  pkce: Pkce,
  state: string,
  extraParams: Record<string, string> = {},
): string {
  const url = new URL(as.authorizationEndpoint);
  // Extra (profile) parameters go first so the protocol parameters below always win.
  for (const [key, value] of Object.entries(extraParams)) url.searchParams.set(key, value);
  const params: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: as.scopes.join(' '),
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: pkce.method,
    resource: as.resource,
  };
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

// ---------------------------------------------------------------- Tokens

interface TokenResponse {
  access_token?: string;
  token_type?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/** Converts a token endpoint response, keeping the previous refresh token if the server did not rotate it. */
export function toTokenSet(resp: TokenResponse, now = Date.now(), previousRefreshToken?: string): TokenSet {
  if (!resp.access_token) {
    const code = plainCode(resp.error);
    throw new Error(`Token endpoint returned no access_token${code ? ` (${code})` : ''}`);
  }
  if (resp.token_type && resp.token_type.toLowerCase() !== 'bearer') {
    throw new Error(`Unsupported token type "${plainCode(resp.token_type) ?? 'not shown'}"`);
  }
  return {
    accessToken: resp.access_token,
    refreshToken: resp.refresh_token ?? previousRefreshToken,
    expiresAt: typeof resp.expires_in === 'number' ? now + resp.expires_in * 1000 : undefined,
    scope: resp.scope,
  };
}

/** Treats tokens as expired a minute early so a request never races the deadline. */
export function isExpired(tokens: TokenSet, now = Date.now(), skewMs = 60_000): boolean {
  return tokens.expiresAt !== undefined && tokens.expiresAt - skewMs <= now;
}

// ---------------------------------------------------------------- Loopback redirect

interface Callback {
  redirectUri: string;
  code: Promise<string>;
  close(): void;
}

const callbackPage = (title: string, detail: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui;margin:3rem"><h1>${title}</h1><p>${detail}</p></body>`;

/**
 * Listens on 127.0.0.1 for the authorization redirect carrying `expectedState`.
 * When the redirect names its issuer (RFC 9207 `iss`), it must be `expectedIssuer`.
 */
/** Hosts a loopback callback may use (RFC 8252 §7.3); `localhost` is served on IPv4 and IPv6. */
const LOOPBACK_CALLBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Whether a redirect URI is a loopback callback the bridge listens on itself. */
export function isLoopbackRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && LOOPBACK_CALLBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Checks an authorization response (the callback URL's query): `state` must
 * match (constant time), `iss` must be the expected issuer when present
 * (RFC 9207) and may only be missing if the server doesn't promise it
 * (`issuerRequired`), and there must be a code and no error.
 */
export function readAuthorizationResponse(
  url: URL,
  expectedState: string,
  expectedIssuer?: string,
  issuerRequired = false,
): { code: string } | { error: string } | undefined {
  if (!safeEqual(url.searchParams.get('state'), expectedState)) return undefined;
  const iss = url.searchParams.get('iss');
  if (iss !== null && expectedIssuer !== undefined && !sameIssuer(iss, expectedIssuer)) return { error: `issuer mismatch (${iss})` };
  if (iss === null && issuerRequired) return { error: 'the response does not name its issuer, although the server says it always does' };
  const error = url.searchParams.get('error');
  if (error) return { error: `${error} ${url.searchParams.get('error_description') ?? ''}`.trim() };
  const code = url.searchParams.get('code');
  return code ? { code } : { error: 'no code' };
}

export async function startCallbackServer(
  port: number,
  expectedState: string,
  timeoutMs: number,
  expectedIssuer?: string,
  { host = '127.0.0.1', path = '/callback', issuerRequired = false }: { host?: string; path?: string; issuerRequired?: boolean } = {},
): Promise<Callback> {
  const listen = (server: ReturnType<typeof createServer>, address: string, p: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, address, () => {
        server.off('error', reject);
        resolve();
      });
    });
  // Loopback only: `localhost` may resolve to either address in the browser.
  const servers = [createServer()];
  const primary = host === '[::1]' ? '::1' : '127.0.0.1';
  await listen(servers[0]!, primary, port);
  const actualPort = (servers[0]!.address() as AddressInfo).port;
  if (host === 'localhost') {
    const v6 = createServer();
    try {
      await listen(v6, '::1', actualPort);
      servers.push(v6);
    } catch (err) {
      // Only a machine without IPv6 loopback may skip it. If another process holds
      // [::1]:port, a browser preferring IPv6 would send it the code: refuse instead.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') {
        servers[0]!.close();
        throw new Error(`Cannot listen on [::1]:${actualPort} for the localhost callback (${code ?? errorMessage(err)})`);
      }
    }
  }
  const redirectUri = `http://${host}:${actualPort}${path}`;

  let settle: (err: Error | undefined, code?: string) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error('Timed out waiting for the browser sign-in')), timeoutMs);
    let settled = false;
    settle = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
      if (err) reject(err);
      else resolve(value ?? '');
    };
  });
  // Callers may never await `code` if they bail out early; don't let that become an unhandled rejection.
  code.catch(() => {});

  const onRequest: Parameters<typeof createServer>[1] = (req, res) => {
    const url = new URL(req.url ?? '/', redirectUri);
    const response = req.method === 'GET' && url.pathname === path ? readAuthorizationResponse(url, expectedState, expectedIssuer, issuerRequired) : undefined;
    if (!response) {
      res.writeHead(404).end();
      return;
    }
    const ok = 'code' in response;
    res
      .writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
      .end(
        ok
          ? callbackPage('Signed in', 'You can close this tab and return to your MCP client.')
          : callbackPage('Sign-in failed', `Check the terminal running ${DISPLAY_NAME} for details.`),
      );
    if ('code' in response) settle(undefined, response.code);
    else settle(new Error(`Authorization failed: ${response.error}`));
  };
  for (const server of servers) server.on('request', onRequest);

  return { redirectUri, code, close: () => settle(new Error('Sign-in aborted')) };
}

/**
 * How the CLI asks the user to paste the address a browser was redirected to,
 * for callbacks the bridge cannot listen on (e.g. an https callback URL
 * required by the provider). Unset in the MCP server: no terminal there.
 */
export const signInPrompt: { paste?: (question: string, signal: AbortSignal) => Promise<string> } = {};

/**
 * "Paste mode" for a non-loopback callback: after consent the browser lands on
 * the configured URL (the page itself may not exist); the user pastes that
 * address, and its query is checked like a loopback callback's.
 */
function pastedCallback(redirectUri: string, expectedState: string, timeoutMs: number, expectedIssuer?: string, issuerRequired = false): Callback {
  const ask = signInPrompt.paste;
  if (!ask) {
    const code = Promise.reject(
      new Error(`This agent signs in through ${redirectUri}, which needs a terminal: run the CLI \`login\` command for it`),
    );
    code.catch(() => {});
    return { redirectUri, code, close: () => {} };
  }
  const expected = new URL(redirectUri);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  // Asked only when awaited, i.e. after the sign-in URL was shown and the browser opened.
  const read = async (): Promise<string> => {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Timed out waiting for the browser sign-in'));
        // Then close the terminal prompt, so `login` does not wait for Enter after a timeout.
        controller.abort();
      }, timeoutMs);
    });
    const pasted = (await Promise.race([ask('After approving, paste the full address your browser was sent to: ', controller.signal), timeout])).trim();
    let url: URL;
    try {
      url = new URL(pasted);
    } catch {
      throw new Error('That is not a URL; sign in again and paste the whole address');
    }
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      throw new Error(`That address is not the callback ${redirectUri}`);
    }
    const response = readAuthorizationResponse(url, expectedState, expectedIssuer, issuerRequired);
    if (!response) throw new Error('That address belongs to another sign-in attempt (state does not match)');
    if ('error' in response) throw new Error(`Authorization failed: ${response.error}`);
    return response.code;
  };
  let code: Promise<string> | undefined;
  return {
    redirectUri,
    get code() {
      code ??= read().finally(() => clearTimeout(timer));
      return code;
    },
    close: () => clearTimeout(timer),
  };
}

function safeEqual(actual: string | null, expected: string): boolean {
  if (actual === null) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function openBrowser(url: string): void {
  // Only ever hand http(s) URLs to the OS opener, never file: or custom schemes.
  assertSecureUrl(url, 'Sign-in URL');
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => log('Could not open a browser; open the URL above manually.'));
    child.unref();
  } catch {
    log('Could not open a browser; open the URL above manually.');
  }
}

/**
 * How sign-in URLs are opened. Replaceable so end-to-end tests can play the
 * browser; the bridge itself always uses the system opener.
 */
export const browser = { open: openBrowser };

// ---------------------------------------------------------------- Session

export interface OAuthSessionOptions {
  store: AuthStore;
  /** The A2A endpoint the tokens are sent to; stored credentials are bound to it. */
  endpoint: string;
  callbackPort: number;
  loginTimeoutMs: number;
  /** A pre-registered client; without it, the published identity or dynamic client registration is used. */
  staticClient?: { clientId: string; clientSecret?: string };
  /** `dynamic` never uses the published identity. Default: `auto`. */
  clientRegistration?: 'auto' | 'dynamic';
  /** Extra authorization request parameters (e.g. `prompt`). */
  authorizeParams?: Record<string, string>;
  /** The site to choose on the consent screen, mentioned in the sign-in prompt. */
  site?: string;
  /**
   * The registered callback URL. A loopback `http://127.0.0.1|localhost|[::1]:<port>/<path>`
   * is served by the bridge; any other (https) URL uses paste mode (CLI only).
   * Default: `http://127.0.0.1:<callbackPort>/callback`.
   */
  redirectUri?: string;
  fetchFn?: FetchFn;
  openBrowser?: (url: string) => void;
}

/** A browser sign-in would be needed, but the caller ran in `withoutSignIn`. */
export class SignInRequiredError extends Error {
  constructor() {
    super('Not signed in (or the sign-in expired); the next ask_agent call or the CLI `login` command signs in');
    this.name = 'SignInRequiredError';
  }
}

const noSignIn = new AsyncLocalStorage<true>();

/**
 * Runs `fn` with saved or refreshable credentials only: anything that would
 * open a browser sign-in fails with SignInRequiredError instead (for
 * read-only background work such as refreshing a listing).
 */
export function withoutSignIn<T>(fn: () => Promise<T>): Promise<T> {
  return noSignIn.run(true, fn);
}

/** The agent's endpoint or authorization server changed since the saved sign-in. */
export class BindingChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingChangedError';
  }
}

/** The authorization server could not answer now (down, busy, unreachable): says nothing about the sign-in itself. */
function isTemporary(err: unknown): boolean {
  if (err instanceof HttpError) return err.status >= 500 || err.status === 429;
  return isTransientNetworkError(err) || (err instanceof Error && err.name === 'TimeoutError');
}

/** Whether a saved client is the published identity rather than a registration. */
const isPublished = (client: ClientRegistration): boolean => client.published === true || client.clientId === CLIENT_METADATA_URL;

/** Hands out access tokens, refreshing or running the browser sign-in as needed. */
export class OAuthSession {
  readonly as: AuthServer;
  readonly #opts: Required<Omit<OAuthSessionOptions, 'staticClient' | 'site' | 'redirectUri'>> &
    Pick<OAuthSessionOptions, 'staticClient' | 'site' | 'redirectUri'>;
  #renewal: Promise<TokenSet> | undefined;

  constructor(as: AuthServer, opts: OAuthSessionOptions) {
    this.as = as;
    this.#opts = { fetchFn: fetch, openBrowser: (url) => browser.open(url), authorizeParams: {}, clientRegistration: 'auto', ...opts };
  }

  async accessToken(): Promise<string> {
    const tokens = (await this.#load())?.tokens;
    if (tokens && !isExpired(tokens)) return tokens.accessToken;
    return (await this.renew(tokens?.accessToken)).accessToken;
  }

  /**
   * Refreshes the token (or signs in again). `rejectedToken` is the token that
   * just expired or got a 401; if another process already replaced it, the
   * replacement is used instead. Concurrent callers share one renewal.
   */
  renew(rejectedToken?: string): Promise<TokenSet> {
    // Not shared with interactive callers: their renewal may sign in, this one may not.
    if (noSignIn.getStore()) return this.#refreshOrLogin(rejectedToken);
    this.#renewal ??= this.#refreshOrLogin(rejectedToken).finally(() => {
      this.#renewal = undefined;
    });
    return this.#renewal;
  }

  /** Interactive sign-in: registers a client if needed, then runs the PKCE browser flow. */
  async login(): Promise<TokenSet> {
    if (noSignIn.getStore()) throw new SignInRequiredError();
    const state = randomState();
    const configured = this.#opts.redirectUri;
    let callback: Callback;
    if (configured && !isLoopbackRedirect(configured)) {
      // Fail before registering or opening a browser when nobody can paste the address.
      if (!signInPrompt.paste) {
        throw new Error(`This agent signs in through ${configured}, which needs a terminal: run the CLI \`login\` command for it`);
      }
      callback = pastedCallback(configured, state, this.#opts.loginTimeoutMs, this.as.issuer, this.as.namesIssuer);
    } else {
      const loopback = configured ? new URL(configured) : undefined;
      callback = await startCallbackServer(
        loopback ? Number(loopback.port) : this.#opts.callbackPort,
        state,
        this.#opts.loginTimeoutMs,
        this.as.issuer,
        { ...(loopback ? { host: loopback.hostname, path: loopback.pathname } : {}), issuerRequired: this.as.namesIssuer === true },
      );
    }
    try {
      const saved = await this.#load();
      const { staticClient } = this.#opts;
      const client = staticClient
        ? { ...staticClient, redirectUri: callback.redirectUri }
        : saved?.client.redirectUri === callback.redirectUri && !isPublished(saved.client)
          ? saved.client
          : await this.#newClient(callback.redirectUri);
      // A new registration is saved together with the tokens, after the sign-in
      // succeeds: an abandoned sign-in must not overwrite the saved credentials.

      const pkce = createPkce();
      // Every integration and site shares the published identity, so a server could take an approval given for another
      // one as covering this sign-in too. Always ask, and always say which resource the sign-in is for.
      const url = buildAuthorizeUrl({ ...this.as, resource: this.#resource(client) }, client, pkce, state, {
        ...(client.published ? { prompt: 'consent' } : {}),
        ...this.#opts.authorizeParams,
      });
      const site = this.#opts.site ? ` Choose the site ${this.#opts.site} if asked.` : '';
      log(`Sign in to allow ${DISPLAY_NAME} access (opening your browser).${site}\n  ${url}`);
      if (!isLoopbackRedirect(callback.redirectUri)) {
        log(`After approving, your browser goes to ${callback.redirectUri}; that page may not load. Copy the whole address from the address bar.`);
      }
      this.#opts.openBrowser(url);

      const tokens = await callback.code
        .then((code) =>
          this.#token(client, { grant_type: 'authorization_code', code, redirect_uri: client.redirectUri, code_verifier: pkce.verifier }),
        )
        .catch((err: unknown) => {
          if (client.published) this.#addRegistrationHint(err);
          throw err;
        });
      await this.#save(this.#record(client, tokens));
      log('Signed in.');
      return tokens;
    } finally {
      callback.close();
    }
  }

  async #refreshOrLogin(rejectedToken: string | undefined): Promise<TokenSet> {
    // Every MCP client starts its own bridge process, and many providers rotate
    // refresh tokens: refresh under a file lock so only one process uses each.
    const refreshed = await this.#opts.store.withLock(async () => {
      const saved = await this.#load();
      const current = saved?.tokens;
      if (current && current.accessToken !== rejectedToken && !isExpired(current)) return current;
      if (!saved || !current?.refreshToken) return undefined;
      try {
        const tokens = await this.#token(
          this.#withSecret(saved.client),
          { grant_type: 'refresh_token', refresh_token: current.refreshToken },
          current.refreshToken,
        );
        await this.#save(this.#record(saved.client, tokens));
        return tokens;
      } catch (err) {
        // An outage must not replace a working sign-in. (A server that can't fetch the published document answers 503.)
        if (isTemporary(err)) {
          throw new Error(
            `The sign-in could not be renewed for now: ${errorMessage(err)}. It is kept; try again later, or sign in again with the CLI \`login\` command.`,
            { cause: err },
          );
        }
        log(`Token refresh failed, signing in again: ${errorMessage(err)}`);
        return undefined;
      }
    });
    if (refreshed) return refreshed;
    const other = await this.#otherBinding();
    if (other) {
      throw new BindingChangedError(
        `The saved sign-in is for ${other}, but the agent now names ${this.#opts.endpoint} with authorization server ` +
          `${this.as.issuer}. Nothing was sent. If you trust the change, sign in again with the CLI \`login\` command.`,
      );
    }
    return this.login();
  }

  /**
   * A saved sign-in (with tokens) for another endpoint or authorization server,
   * e.g. after the agent card changed. Replacing it needs an explicit `login`,
   * so a changed card can neither overwrite it nor send the user to a new
   * sign-in page unasked.
   */
  async #otherBinding(): Promise<string | undefined> {
    const raw = await this.#opts.store.load().catch(() => undefined);
    if (!raw?.tokens || (await this.#load())) return undefined;
    return `${raw.endpoint ?? 'another endpoint'} (authorization server ${raw.issuer})`;
  }

  /** Whether a refresh or sign-in is running (a card refresh waits for it). */
  get renewing(): boolean {
    return this.#renewal !== undefined;
  }

  /**
   * In the MCP authorization spec's order: the published identity where the server supports it, else dynamic client
   * registration. A server that takes no public clients at its token endpoint gets a registration if it offers one.
   *
   * Not for endpoints on two origins, unless responses name their issuer: metadata pairing another server's sign-in
   * page with its own token endpoint would get that server's code, which anyone can redeem for a public client id.
   */
  async #newClient(redirectUri: string): Promise<ClientRegistration> {
    const { metadataDocuments, noPublicClients, registrationEndpoint, namesIssuer, authorizationEndpoint, tokenEndpoint } = this.as;
    const wanted =
      metadataDocuments &&
      this.#opts.clientRegistration === 'auto' &&
      !(noPublicClients && registrationEndpoint) &&
      (namesIssuer || sameOrigin(authorizationEndpoint, tokenEndpoint));
    if (wanted && (await publishedIdentityCovers(redirectUri, this.#opts.fetchFn))) {
      log(`Signing in as ${CLIENT_METADATA_URL}`);
      return { clientId: CLIENT_METADATA_URL, redirectUri, published: true };
    }
    return this.#register(redirectUri);
  }

  /** When the server refused the published identity, or may have (that can show only in the browser): the way out. */
  #addRegistrationHint(err: unknown): void {
    if (!(err instanceof Error) || !this.as.registrationEndpoint) return;
    const refused = /\b(invalid_client|unauthorized_client|invalid_request)\b/.test(err.message);
    if (!refused && !/^Timed out waiting for the browser/.test(err.message)) return;
    err.message += `. ${refused ? 'If' : 'If the browser showed that'} the server refuses the client ${CLIENT_METADATA_URL}, set "clientRegistration": "dynamic" in the integration's auth.`;
  }

  /** RFC 8707: what the tokens are for. The published identity always names it, if only by the endpoint itself. */
  #resource(client: ClientRegistration): string | undefined {
    return this.as.resource ?? (client.published ? this.#opts.endpoint : undefined);
  }

  async #register(redirectUri: string): Promise<ClientRegistration> {
    if (!this.as.registrationEndpoint) {
      throw new Error(
        'The authorization server does not advertise a dynamic client registration endpoint' +
          (this.as.metadataDocuments ? `, and the published client identity could not be used for it with the callback ${redirectUri}` : ''),
      );
    }
    const resp = await postJson<{ client_id?: string; client_secret?: string }>(
      this.as.registrationEndpoint,
      {
        client_name: CLIENT_NAME,
        // Without it a server assumes a web application, whose callbacks can't be loopback (OpenID Connect registration).
        application_type: isLoopbackRedirect(redirectUri) ? 'native' : 'web',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: this.as.scopes.join(' '),
      },
      this.#opts.fetchFn,
    );
    if (!resp.client_id) throw new Error('Dynamic client registration returned no client_id');
    log(`Registered OAuth client ${resp.client_id}`);
    return { clientId: resp.client_id, clientSecret: resp.client_secret, redirectUri };
  }

  async #token(client: ClientRegistration, params: Record<string, string>, previousRefreshToken?: string): Promise<TokenSet> {
    const body = new URLSearchParams({ ...params, client_id: client.clientId });
    if (client.clientSecret) body.set('client_secret', client.clientSecret);
    const resource = client.published ? this.#resource(client) : undefined;
    if (resource) body.set('resource', resource);
    const resp = await postForm<TokenResponse>(this.as.tokenEndpoint, body, this.#opts.fetchFn);
    return toTokenSet(resp, Date.now(), previousRefreshToken);
  }

  /** A configured client secret comes from the environment each time; it is never written to disk. */
  #withSecret(client: ClientRegistration): ClientRegistration {
    const secret = this.#opts.staticClient?.clientSecret;
    return secret ? { ...client, clientSecret: secret } : client;
  }

  #record(client: ClientRegistration, tokens?: TokenSet): StoredAuth {
    const persisted = this.#opts.staticClient ? { clientId: client.clientId, redirectUri: client.redirectUri } : client;
    return {
      issuer: this.as.issuer,
      tokenEndpoint: this.as.tokenEndpoint,
      endpoint: this.#opts.endpoint,
      client: persisted,
      ...(tokens ? { tokens } : {}),
    };
  }

  /**
   * Stored credentials are only reused for the exact issuer, token endpoint and
   * A2A endpoint they were obtained for, so a different (possibly malicious)
   * agent card can never receive or refresh them.
   */
  async #load(): Promise<StoredAuth | undefined> {
    const saved = await this.#opts.store.load();
    const matches =
      saved?.issuer === this.as.issuer &&
      saved.tokenEndpoint === this.as.tokenEndpoint &&
      saved.endpoint === this.#opts.endpoint &&
      (!this.#opts.staticClient || saved.client.clientId === this.#opts.staticClient.clientId);
    return matches ? saved : undefined;
  }

  /** Saves credentials, keeping the recorded site: it is re-checked against each new token. */
  async #save(auth: StoredAuth): Promise<void> {
    const site = auth.site ?? (await this.#load())?.site;
    return this.#opts.store.save(site ? { ...auth, site } : auth);
  }

  /** Whether there are stored tokens (possibly expired but refreshable). */
  async hasTokens(): Promise<boolean> {
    return (await this.#load())?.tokens !== undefined;
  }

  /** The site recorded for these credentials, if any. */
  async storedSite(): Promise<SiteIdentity | undefined> {
    return (await this.#load())?.site;
  }

  async saveSite(site: SiteIdentity): Promise<void> {
    await this.#opts.store.withLock(async () => {
      const saved = await this.#load();
      if (saved) await this.#opts.store.save({ ...saved, site });
    });
  }

  /** Drops the tokens (keeping the client registration), so the next use signs in again. */
  async forgetTokens(): Promise<void> {
    await this.#opts.store.withLock(async () => {
      const saved = await this.#load();
      if (saved) await this.#opts.store.save({ issuer: saved.issuer, tokenEndpoint: saved.tokenEndpoint, endpoint: saved.endpoint, client: saved.client });
    });
  }
}
