/**
 * The Claude Desktop saved environment a session was started from, read from the app's own files (see
 * docs/design/environment-overrides.md). Best effort and read-only: on another platform, without the app's files, or
 * with anything unexpected in them, there is no Claude environment and a note says why. The file that holds the saved
 * environments' variables (`ccd-environment-config.json`) is encrypted by the app and never read.
 */
import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { claudeDesktopDir } from './connector-candidates.ts';
import { UNSAFE_NAME_CHARS } from './text.ts';
import { CLAUDE_ENVIRONMENT_MAX } from './profiles.ts';

/** The app's ids: a session (`local_<uuid>`), an account, a saved environment. Checked before they name a path. */
export const APP_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_PRESETS_BYTES = 1024 * 1024;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const MAX_FOLDERS = 50;

export const SESSION_VAR = 'CLAUDE_CODE_HOST_SESSION_ID';
export const ACCOUNT_VAR = 'CLAUDE_CODE_ACCOUNT_UUID';
export const PROJECT_VAR = 'CLAUDE_PROJECT_DIR';

/**
 * Claude Desktop's data folder: Electron's per-platform default (connector-candidates.ts). Tested on macOS; on Windows
 * (`%APPDATA%\\Claude`) and Linux (`~/.config/Claude`) untested, and a folder that isn't there only skips the lookup.
 */
export function claudeAppDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return claudeDesktopDir(env, platform);
}

export const presetsFile = (appDir: string): string => join(appDir, 'ccd-session-presets.json');

export interface SavedEnvironment {
  id: string;
  name: string;
}

export interface ClaudeEnvironment {
  /** The saved environment's name, as the app shows it, when one was found. */
  name?: string;
  /** Why there is none, for the log; unset when the session simply has none (or there is no app session). */
  note?: string;
  /** The session record's file, when found: it says when the session is gone. */
  record?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readJson(file: string, max: number): Promise<unknown> {
  const info = await stat(file);
  if (!info.isFile()) throw new Error('not a file');
  if (info.size > max) throw new Error('too large');
  return JSON.parse(await readFile(file, 'utf8'));
}

const cleanEnvName = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= CLAUDE_ENVIRONMENT_MAX && !UNSAFE_NAME_CHARS.test(v) ? v.trim() : undefined;

/** The account's saved environments, by id and name; undefined when the app's list can't be read. */
export async function savedEnvironments(appDir: string | undefined, account: string | undefined): Promise<SavedEnvironment[] | undefined> {
  if (!appDir || !account || !APP_ID.test(account)) return undefined;
  try {
    const raw = await readJson(presetsFile(appDir), MAX_PRESETS_BYTES);
    const byAccount = isObject(raw) && isObject(raw['byAccount']) ? raw['byAccount'] : undefined;
    const mine = byAccount && Object.hasOwn(byAccount, account) && isObject(byAccount[account]) ? byAccount[account] : undefined;
    if (!mine) return [];
    const presets = Array.isArray(mine['presets']) ? mine['presets'] : [];
    const out: SavedEnvironment[] = [];
    for (const p of presets.slice(0, 500)) {
      if (!isObject(p)) continue;
      const id = typeof p['id'] === 'string' && APP_ID.test(p['id']) ? p['id'] : undefined;
      const name = cleanEnvName(p['name']);
      if (id && name) out.push({ id, name });
    }
    return out;
  } catch {
    return undefined;
  }
}

/** Whether two paths name the same folder: symlinks resolved; on Windows, case and separators ignored. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === 'win32';
  const real = (p: string): string => {
    try {
      if (windows === (process.platform === 'win32')) return realpathSync(p);
    } catch {
      // Not there (or not readable): compared as written.
    }
    return windows ? win32.resolve(p) : posix.resolve(p);
  };
  const normal = (p: string): string => {
    const r = real(p);
    return windows ? r.replace(/[\\/]+$/, '').toLowerCase() : r.replace(/\/+$/, '') || '/';
  };
  return normal(a) === normal(b);
}

/** The session's record file in the app's folder, or undefined. */
export async function sessionRecordFile(appDir: string, account: string, session: string): Promise<string | undefined> {
  if (!APP_ID.test(account) || !APP_ID.test(session)) return undefined;
  const base = join(appDir, 'claude-code-sessions', account);
  const folders = await readdir(base).catch(() => [] as string[]);
  for (const folder of folders.slice(0, MAX_FOLDERS)) {
    if (!APP_ID.test(folder)) continue;
    const file = join(base, folder, `${session}.json`);
    if (await stat(file).then((s) => s.isFile(), () => false)) return file;
  }
  return undefined;
}

/**
 * The saved environment the session in `env` was started from. The session record must belong to the folder the
 * server runs for (`CLAUDE_PROJECT_DIR`), so a project that sets another session's id can't borrow its entry.
 */
export async function claudeEnvironmentOf(env: NodeJS.ProcessEnv, appDir: string | undefined, platform: NodeJS.Platform = process.platform): Promise<ClaudeEnvironment> {
  const session = env[SESSION_VAR];
  const account = env[ACCOUNT_VAR];
  if (!session) return {};
  if (!appDir) return { note: "Claude Desktop's data folder is unknown" };
  if (!APP_ID.test(session) || !account || !APP_ID.test(account)) return { note: `${SESSION_VAR} or ${ACCOUNT_VAR} is missing or malformed` };
  const project = env[PROJECT_VAR];
  if (!project) return { note: `${PROJECT_VAR} is not set, so the session's folder can't be checked` };
  const record = await sessionRecordFile(appDir, account, session);
  if (!record) return { note: "the session's record wasn't found in Claude Desktop's files" };
  let data: unknown;
  try {
    data = await readJson(record, MAX_SESSION_BYTES);
  } catch {
    return { note: "the session's record can't be read", record };
  }
  if (!isObject(data)) return { note: "the session's record can't be read", record };
  const folders = [data['cwd'], data['worktreePath']].filter((f): f is string => typeof f === 'string' && f.length > 0 && f.length <= 4096);
  if (!folders.some((f) => samePath(f, project, platform))) return { note: `the session's record is for another folder than ${PROJECT_VAR}`, record };
  const id = [data['startedFromEnvironmentId'], data['envScopeId']].find((v): v is string => typeof v === 'string' && APP_ID.test(v));
  if (!id) return { record };
  const saved = await savedEnvironments(appDir, account);
  if (!saved) return { note: "Claude Desktop's list of saved environments can't be read", record };
  const match = saved.find((s) => s.id === id);
  if (!match) return { note: "the session's saved environment is no longer in Claude Desktop's list", record };
  return { name: match.name, record };
}

/** Whether the app's record of the session is gone, as far as can be told: the account's folder is there, the record not. */
export async function sessionGone(appDir: string | undefined, account: string | undefined, session: string): Promise<boolean> {
  if (!appDir || !account || !APP_ID.test(account) || !APP_ID.test(session)) return false;
  const base = join(appDir, 'claude-code-sessions', account);
  if (!(await stat(base).then((s) => s.isDirectory(), () => false))) return false;
  return (await sessionRecordFile(appDir, account, session)) === undefined;
}
