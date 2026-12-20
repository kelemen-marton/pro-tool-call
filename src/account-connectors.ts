/**
 * The claude.ai connectors of the user's account, with their URLs, as Claude Code lists them (`claude mcp list`, the
 * only place that has the URLs: Claude Code's files keep only the names of those it has connected). The list is
 * cached in Pro-Tool-Call's config folder (`account-connectors.json`), so reading it costs nothing. `claude mcp list`
 * takes seconds (it checks each server), so the server refreshes a list older than a day in the background when it
 * starts, and `claude-connectors list` and `hide --keep-exceptions` run it themselves only when the list is older
 * (`list --refresh` always does). The list is used where:
 * - `hide --keep-exceptions` denies every account connector, not only those Claude Code has connected;
 * - an integration whose `replacesConnectors` is unset takes over the connectors at its own URL (detected).
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { configDir } from './config.ts';
import { connectorCandidates } from './connector-candidates.ts';
import { UNSAFE_NAME_CHARS } from './text.ts';
import { integrationKeys, urlKey } from './plugin-servers.ts';
import type { Integration } from './profiles.ts';

export interface AccountConnector {
  name: string;
  url: string;
}

const MAX_CONNECTORS = 200;
const usable = (name: string): boolean => name.length > 0 && name.length <= 100 && name.trim() === name && !UNSAFE_NAME_CHARS.test(name);

export const accountConnectorsFile = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'account-connectors.json');

/** The `claude.ai <name>: <url> - <status>` lines of `claude mcp list`. */
export function parseMcpList(text: string): AccountConnector[] {
  const found = new Map<string, AccountConnector>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^claude\.ai (.+?): (https?:\/\/\S+)(?: \(\w+\))? - /.exec(line);
    if (!match || found.size >= MAX_CONNECTORS) continue;
    const [, name, url] = match as unknown as [string, string, string];
    if (usable(name) && urlKey(url) && !found.has(name)) found.set(name, { name, url });
  }
  return [...found.values()];
}

/** How old a cached list may be before it is listed again. */
export const ACCOUNT_CONNECTORS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Runs `claude mcp list` in the system's temporary folder: no project's servers start, and as the folder isn't
 * trusted, neither do user-level local servers (Claude Code reports them as not checked), so it takes seconds.
 * In the background, it doesn't keep the process running.
 */
export const runClaudeMcpList = (env: NodeJS.ProcessEnv = process.env, background = false): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile('claude', ['mcp', 'list'], { cwd: tmpdir(), env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
    if (background) {
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?: () => void } | null)?.unref?.();
    }
  });

/** Lists the account's connectors through Claude Code and caches them; undefined when Claude Code can't be run. */
export async function refreshAccountConnectors(env: NodeJS.ProcessEnv = process.env, run: () => Promise<string> = () => runClaudeMcpList(env)): Promise<AccountConnector[] | undefined> {
  let connectors: AccountConnector[];
  try {
    connectors = parseMcpList(await run());
  } catch {
    return undefined;
  }
  // Signed out or no connectors listed: keep the last list rather than forget it.
  if (!connectors.length) return undefined;
  const file = accountConnectorsFile(env);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  // Also those Claude Code had connected by then: one the account no longer has stays in Claude Code's files, and
  // mustn't make every later check list again.
  const connected = await connectedNames(env);
  await writeFile(temp, `${JSON.stringify({ listedAt: new Date().toISOString(), connectors, connected }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
  return connectors;
}

/** When the cached list was made; undefined without one. */
export async function accountConnectorsListedAt(env: NodeJS.ProcessEnv = process.env): Promise<Date | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(accountConnectorsFile(env), 'utf8'));
    const at = typeof value === 'object' && value !== null ? (value as { listedAt?: unknown }).listedAt : undefined;
    const date = typeof at === 'string' ? new Date(at) : undefined;
    return date && !Number.isNaN(date.getTime()) ? date : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lists the connectors again when forced, or when the cache is missing, older than maxAgeMs, from the future, or
 * lacks a connector Claude Code has connected since (a connector added to the account shows up there once a session
 * loads it).
 */
export async function ensureAccountConnectors(
  env: NodeJS.ProcessEnv = process.env,
  opts: { force?: boolean; maxAgeMs?: number; run?: () => Promise<string>; now?: () => number } = {},
): Promise<AccountConnector[] | undefined> {
  const at = await accountConnectorsListedAt(env);
  const age = at ? (opts.now ?? Date.now)() - at.getTime() : Infinity;
  const fresh = age >= 0 && age < (opts.maxAgeMs ?? ACCOUNT_CONNECTORS_MAX_AGE_MS);
  if (!opts.force && fresh && !(await missingConnectors(env)).length) return undefined;
  return refreshAccountConnectors(env, opts.run);
}

const connectedNames = async (env: NodeJS.ProcessEnv): Promise<string[]> =>
  (await connectorCandidates(env)).filter((c) => c.source === 'claude.ai').map((c) => c.name);

/** Connectors Claude Code has connected since the list was made that the list lacks. */
export async function missingConnectors(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  let seen: unknown[] = [];
  try {
    const value: unknown = JSON.parse(await readFile(accountConnectorsFile(env), 'utf8'));
    const list = typeof value === 'object' && value !== null ? (value as { connected?: unknown }).connected : undefined;
    if (Array.isArray(list)) seen = list;
  } catch {
    // No list yet: everything is missing, and the age check lists anyway.
  }
  const known = new Set([...(await cachedAccountConnectors(env)).map((c) => c.name), ...seen.filter((n): n is string => typeof n === 'string')]);
  return (await connectedNames(env)).filter((name) => !known.has(name));
}

/** The cached list; empty before the first refresh. */
export async function cachedAccountConnectors(env: NodeJS.ProcessEnv = process.env): Promise<AccountConnector[]> {
  try {
    const value: unknown = JSON.parse(await readFile(accountConnectorsFile(env), 'utf8'));
    const list = typeof value === 'object' && value !== null && Array.isArray((value as { connectors?: unknown }).connectors) ? (value as { connectors: unknown[] }).connectors : [];
    return list
      .filter((c): c is AccountConnector => typeof c === 'object' && c !== null && typeof (c as AccountConnector).name === 'string' && typeof (c as AccountConnector).url === 'string')
      .filter((c) => usable(c.name) && urlKey(c.url) !== undefined)
      .slice(0, MAX_CONNECTORS);
  } catch {
    return [];
  }
}

/** The account connectors served at one of the integration's own URLs, by name. */
export function detectConnectors(integration: Integration, connectors: readonly AccountConnector[]): string[] {
  const keys = integrationKeys(integration);
  return connectors.filter((c) => keys.has(urlKey(c.url)!)).map((c) => c.name);
}

/**
 * Fills `replacesConnectors` from the cached list for each integration that doesn't set it, marking it detected; an
 * integration that sets it (`[]` for none) keeps its own.
 */
export function withDetectedConnectors(integrations: Iterable<Integration>, connectors: readonly AccountConnector[]): void {
  if (!connectors.length) return;
  for (const integration of integrations) {
    if (integration.replacesConnectors !== undefined) continue;
    const detected = detectConnectors(integration, connectors);
    if (detected.length) {
      integration.replacesConnectors = detected;
      integration.replacesConnectorsDetected = true;
    }
  }
}
