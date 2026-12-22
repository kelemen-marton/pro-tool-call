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
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { configDir } from './config.ts';
import { connectorCandidates, deniedConnectors } from './connector-candidates.ts';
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
export const runClaudeMcpList = async (env: NodeJS.ProcessEnv = process.env, background = false): Promise<string> => {
  const claude = await findClaude(env);
  if (!claude) throw new Error('claude is not on PATH');
  // npm installs claude.cmd on Windows, which only cmd.exe can start; the path comes from PATH and the arguments are fixed.
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(claude);
  const [command, args] = viaShell ? [`"${claude}"`, ['mcp', 'list']] : [claude, ['mcp', 'list']];
  // A Pro-Tool-Call server the child starts mustn't list the connectors in turn.
  // The profile's secrets are no business of its either.
  const childEnv = { ...Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_VARIABLE.test(name))), [NO_REFRESH_VAR]: '1' };
  return new Promise((resolve, reject) => {
    // execFile's own timeout keeps the process running until it fires, so the limit is an unref'd timer of ours.
    const child = execFile(command, args, { cwd: tmpdir(), env: childEnv, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: viaShell }, (err, stdout) => {
      clearTimeout(limit);
      if (err) reject(err);
      else resolve(stdout);
    });
    const limit = setTimeout(() => child.kill(), 120_000);
    if (background) {
      limit.unref();
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?: () => void } | null)?.unref?.();
    }
  });
};

/** The variables profiles take their secrets from (see local.ts and profiles.ts). */
const SECRET_VARIABLE = /^(?:PTC_SECRET_|A2A_BRIDGE_SECRET_)/i;

/** Set in the environment of the `claude mcp list` this module runs; a server that sees it doesn't refresh. */
export const NO_REFRESH_VAR = 'PTC_NO_CONNECTOR_REFRESH';

/**
 * `claude` from PATH's absolute folders only: an empty or relative entry would mean the working folder, which is the
 * shared temporary folder here. On Windows, with PATHEXT's extensions.
 */
export async function findClaude(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const windows = platform === 'win32';
  const folders = (env['PATH'] ?? env['Path'] ?? '').split(windows ? ';' : ':').filter((d) => d && (windows ? win32.isAbsolute(d) : posix.isAbsolute(d)));
  const names = windows ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => `claude${e.toLowerCase()}`) : ['claude'];
  for (const folder of folders) {
    for (const name of names) {
      const file = join(folder, name);
      if (await stat(file).then((s) => s.isFile(), () => false)) return file;
    }
  }
  return undefined;
}

/** A refresh another process started this long ago is taken as still running. */
const LOCK_STALE_MS = 3 * 60 * 1000;

/**
 * Runs fn while holding `account-connectors.lock`, so sessions starting together list the connectors once; undefined
 * when another process holds a recent lock.
 */
async function withRefreshLock<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>, now: () => number = Date.now): Promise<T | undefined> {
  const lock = `${accountConnectorsFile(env)}.lock`;
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt) return undefined;
      const age = await stat(lock).then((s) => now() - s.mtimeMs, () => 0);
      // A file's time can be a little ahead of the clock: a new lock may look a few milliseconds old in the future.
      if (age > -60_000 && age < LOCK_STALE_MS) return undefined;
      // Left behind by a process that ended mid-refresh.
      await rm(lock, { force: true });
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true }).catch(() => undefined);
  }
}

/** The cached file as it is: the fields refreshAccountConnectors writes. */
async function readCache(env: NodeJS.ProcessEnv): Promise<{ connectors?: unknown; connected?: unknown; listedAt?: unknown }> {
  try {
    const value: unknown = JSON.parse(await readFile(accountConnectorsFile(env), 'utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * What a reload depends on in the cache: the connectors, not when they were listed. A server fingerprints this, so
 * listing the same connectors again reloads nothing.
 */
export async function accountConnectorsFingerprint(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return JSON.stringify((await cachedAccountConnectors(env)).map((c) => [c.name, c.url]).sort());
}

/** Lists the account's connectors through Claude Code and caches them; undefined when Claude Code can't be run. */
export async function refreshAccountConnectors(env: NodeJS.ProcessEnv = process.env, run: () => Promise<string> = () => runClaudeMcpList(env)): Promise<AccountConnector[] | undefined> {
  let connectors: AccountConnector[];
  try {
    connectors = parseMcpList(await run());
  } catch {
    return undefined;
  }
  // Signed out or no connectors listed: keep the last list rather than forget it, but record the attempt, so the next
  // start doesn't list again (for a user without claude.ai connectors, that would be every start).
  const empty = !connectors.length;
  const cached = await cachedAccountConnectors(env);
  if (empty) connectors = cached;
  else {
    // `claude mcp list` leaves out the connectors the settings deny (as `hide --keep-exceptions` does): that one is
    // missing doesn't mean the account no longer has it, so it stays as last listed.
    const denied = new Set(await deniedConnectors(env));
    const listed = new Set(connectors.map((c) => c.name));
    connectors = [...connectors, ...cached.filter((c) => denied.has(c.name) && !listed.has(c.name))].slice(0, MAX_CONNECTORS);
  }
  const file = accountConnectorsFile(env);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  // Also those Claude Code had connected by then: one the account no longer has stays in Claude Code's files, and
  // mustn't make every later check list again.
  const connected = await connectedNames(env);
  await writeFile(temp, `${JSON.stringify({ listedAt: new Date().toISOString(), connectors, connected }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
  return empty ? undefined : connectors;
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
  const stale = async (): Promise<boolean> => {
    const at = await accountConnectorsListedAt(env);
    const age = at ? (opts.now ?? Date.now)() - at.getTime() : Infinity;
    const fresh = age >= 0 && age < (opts.maxAgeMs ?? ACCOUNT_CONNECTORS_MAX_AGE_MS);
    return !fresh || (await missingConnectors(env)).length > 0;
  };
  if (!opts.force && !(await stale())) return undefined;
  // One process lists at a time; the others use its list. After waiting for nobody, check again: another process may
  // have just listed them.
  return withRefreshLock(env, async () => (opts.force || (await stale()) ? refreshAccountConnectors(env, opts.run) : undefined));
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
