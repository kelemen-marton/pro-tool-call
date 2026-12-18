/**
 * One session's environment override (`ptc environments use --session`), kept in `run/sessions/<session id>.json` in
 * Pro-Tool-Call's config folder: not in the profile, which is the user's configuration, not one session's state. Only
 * that session's server watches the file, so only that session switches (docs/design/environment-overrides.md).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_ID } from './claude-app.ts';
import { ALL_ENVIRONMENT, ENVIRONMENT_NAME } from './profiles.ts';
import { runDir } from './runtime.ts';

export interface SessionOverride {
  environment: string;
  /** Milliseconds since the epoch. */
  setAt: number;
}

/** An override no running server belongs to is removed after this long. */
export const OVERRIDE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 4096;
const MAX_FILES = 500;

export const sessionsDir = (env: NodeJS.ProcessEnv = process.env): string => join(runDir(env), 'sessions');

export function overrideFile(session: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!APP_ID.test(session)) throw new Error(`"${session.slice(0, 40)}" is not a Claude session id`);
  return join(sessionsDir(env), `${session}.json`);
}

const validName = (v: unknown): v is string => typeof v === 'string' && (v === ALL_ENVIRONMENT || ENVIRONMENT_NAME.test(v));

export async function readOverride(session: string, env: NodeJS.ProcessEnv = process.env): Promise<SessionOverride | undefined> {
  try {
    const file = overrideFile(session, env);
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_BYTES) return undefined;
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof raw !== 'object' || raw === null) return undefined;
    const { environment, setAt } = raw as Record<string, unknown>;
    return validName(environment) && typeof setAt === 'number' ? { environment, setAt } : undefined;
  } catch {
    return undefined;
  }
}

export async function writeOverride(session: string, environment: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<string> {
  if (!validName(environment)) throw new Error(`"${String(environment).slice(0, 64)}" is not an environment name`);
  const file = overrideFile(session, env);
  await mkdir(sessionsDir(env), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify({ environment, setAt: now } satisfies SessionOverride)}\n`, { mode: 0o600 });
  await rename(temp, file);
  return file;
}

/** Removes the session's override; returns whether there was one. */
export async function clearOverride(session: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const file = overrideFile(session, env);
  const existed = await stat(file).then(() => true, () => false);
  await rm(file, { force: true });
  return existed;
}

/**
 * Removes the overrides of sessions that are gone: `gone(session)` says the app's record of it is gone; otherwise an
 * override older than OVERRIDE_MAX_AGE_MS goes once no running server (`live`) belongs to its session.
 */
export async function pruneOverrides(
  live: ReadonlySet<string>,
  gone: (session: string) => Promise<boolean>,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): Promise<string[]> {
  const dir = sessionsDir(env);
  const names = await readdir(dir).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const name of names.slice(0, MAX_FILES)) {
    const session = name.endsWith('.json') ? name.slice(0, -'.json'.length) : undefined;
    if (!session || !APP_ID.test(session)) continue;
    const override = await readOverride(session, env);
    const stale = !override || (await gone(session)) || (!live.has(session) && now - override.setAt > OVERRIDE_MAX_AGE_MS);
    if (!stale) continue;
    await rm(join(dir, name), { force: true }).catch(() => undefined);
    removed.push(session);
  }
  return removed;
}
