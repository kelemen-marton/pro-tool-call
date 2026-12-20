/**
 * What each running `ptc serve` loaded, for `ptc overview`: one small record per process in `run/<pid>.json` in
 * Pro-Tool-Call's config folder. A record holds names only (installation, client, environment, profile file, standby),
 * never a secret, URL or command line. The server removes its record when it exits; the overview drops records whose
 * process is gone (or that predate the last boot, as a reused process id would look alive).
 *
 * The installation is told by `PTC_INSTALLATION`, which the plugin (`plugin`) and the Claude Desktop extension
 * (`extension`) set; any other launch is `plain`.
 */
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { CHOSEN_BY, type ChosenBy } from './activation.ts';
import { configDir, setting } from './config.ts';
import { UNSAFE_NAME_CHARS } from './text.ts';

export const INSTALLATIONS = ['plugin', 'extension', 'plain'] as const;
export type Installation = (typeof INSTALLATIONS)[number];

export interface RunRecord {
  pid: number;
  installation: Installation;
  /** The MCP client's name from its initialize request, once it has sent one. */
  client?: string;
  /** The environment loaded: a name, `all`, or unset for everything without environments. */
  environment?: string;
  profilesFile: string;
  /** On standby (`claude-connectors show`): its integrations hidden. */
  standby: boolean;
  /** Why nothing loads, when nothing does for another reason. */
  disabled?: string;
  /** Milliseconds since the epoch. */
  startedAt: number;
  /** The Claude session it serves (`CLAUDE_CODE_HOST_SESSION_ID`), when it says. */
  session?: string;
  /** What chose the environment (activation.ts). */
  chosenBy?: ChosenBy;
  /** `PTC_ENV` as it reached the server: a name only. */
  incomingEnv?: string;
  /** `PTC_DEFAULT_ENV`, the Environment option: a name only. */
  defaultEnv?: string;
  /** The Claude Desktop saved environment the session was started from, by name. */
  claudeEnvironment?: string;
  /** Environment names that match nothing, and a choice that overrides a different `PTC_ENV`. */
  warnings?: string[];
}

/** The fields of a record that follow the environment as it is chosen again. */
export type EnvironmentFields = Pick<RunRecord, 'environment' | 'disabled' | 'chosenBy' | 'incomingEnv' | 'defaultEnv' | 'claudeEnvironment' | 'warnings'>;
const ENVIRONMENT_FIELDS = ['environment', 'disabled', 'chosenBy', 'incomingEnv', 'defaultEnv', 'claudeEnvironment', 'warnings'] as const;
const MAX_WARNINGS = 10;

const MAX_RECORDS = 100;
const MAX_RECORD_BYTES = 16 * 1024;
const RECORD_FILE = /^(\d{1,10})\.json$/;

export const runDir = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'run');

/** `PTC_INSTALLATION`, as the plugin and the extension set it; anything else is a plain launch. */
export function installationOf(env: NodeJS.ProcessEnv = process.env): Installation {
  const value = (setting(env, 'INSTALLATION').value ?? '').trim().toLowerCase();
  return INSTALLATIONS.find((i) => i === value) ?? 'plain';
}

/** A name from a record or a file, kept only as one line of visible text. */
export const cleanName = (value: unknown, max = 100): string | undefined =>
  typeof value === 'string' && value.trim() && value.length <= max && !UNSAFE_NAME_CHARS.test(value) ? value.trim() : undefined;

async function writeRecord(file: string, record: RunRecord): Promise<void> {
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    await renameRetrying(temp, file);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Windows refuses to replace a file another process has open for a moment (EPERM, EACCES, EBUSY): try again. */
export async function renameRetrying(from: string, to: string, attempts = 10, move: typeof rename = rename): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await move(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= attempts || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      await new Promise((r) => setTimeout(r, 10 * i));
    }
  }
}

/**
 * Writes this process's record and returns a function that updates it: the client's name once it is known, and
 * standby as the connector mode switches it. Each update resolves once the record holds it (or a later one). The record
 * is removed when the process exits. Failures are only reported: the server runs without a record.
 */
export async function recordRun(
  record: Omit<RunRecord, 'pid' | 'startedAt'>,
  env: NodeJS.ProcessEnv = process.env,
  onError: (message: string) => void = () => undefined,
): Promise<(update: { client?: string | undefined; standby?: boolean; environment?: EnvironmentFields }) => Promise<void>> {
  const dir = runDir(env);
  const file = join(dir, `${process.pid}.json`);
  let current: RunRecord = { ...record, pid: process.pid, startedAt: Date.now() };
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeRecord(file, current);
    process.once('exit', () => rmSync(file, { force: true }));
  } catch (err) {
    onError(`could not record this server for "overview": ${err instanceof Error ? err.message : String(err)}`);
    return () => Promise.resolve();
  }
  let writing = Promise.resolve();
  return ({ client, standby, environment }) => {
    const name = cleanName(client);
    const next: RunRecord = { ...current, ...(name ? { client: name } : {}), ...(standby !== undefined ? { standby } : {}) };
    if (environment) {
      for (const key of ENVIRONMENT_FIELDS) delete next[key];
      Object.assign(next, environment);
    }
    if (JSON.stringify(next) === JSON.stringify(current)) return writing;
    current = next;
    // One at a time, so the last update is the one that stays.
    writing = writing.then(() => writeRecord(file, next)).catch(() => undefined);
    return writing;
  };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

function parseRecord(value: unknown, pid: number): RunRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const installation = INSTALLATIONS.find((i) => i === v['installation']);
  const profilesFile = typeof v['profilesFile'] === 'string' && v['profilesFile'].length <= 4096 && !UNSAFE_NAME_CHARS.test(v['profilesFile']) ? v['profilesFile'] : undefined;
  if (v['pid'] !== pid || !installation || !profilesFile || typeof v['startedAt'] !== 'number' || typeof v['standby'] !== 'boolean') return undefined;
  const client = cleanName(v['client']);
  const environment = cleanName(v['environment'], 64);
  const disabled = cleanName(v['disabled'], 300);
  const session = cleanName(v['session']);
  const chosenBy = CHOSEN_BY.find((c) => c === v['chosenBy']);
  const incomingEnv = cleanName(v['incomingEnv'], 64);
  const defaultEnv = cleanName(v['defaultEnv'], 64);
  const claudeEnvironment = cleanName(v['claudeEnvironment'], 200);
  const warnings = Array.isArray(v['warnings']) ? v['warnings'].slice(0, MAX_WARNINGS).map((w) => cleanName(w, 600)).filter((w): w is string => w !== undefined) : [];
  return {
    pid,
    installation,
    profilesFile,
    standby: v['standby'],
    startedAt: v['startedAt'],
    ...(client ? { client } : {}),
    ...(environment ? { environment } : {}),
    ...(disabled ? { disabled } : {}),
    ...(session ? { session } : {}),
    ...(chosenBy ? { chosenBy } : {}),
    ...(incomingEnv ? { incomingEnv } : {}),
    ...(defaultEnv ? { defaultEnv } : {}),
    ...(claudeEnvironment ? { claudeEnvironment } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** A record's environment fields from an activation: names only, bounded. */
export function environmentFields(activation: { environment?: string; disabled?: string; choice?: { chosenBy: ChosenBy; incoming?: string; defaultOption?: string; claudeEnvironment?: string; warnings: string[] } }): EnvironmentFields {
  const c = activation.choice;
  const warnings = (c?.warnings ?? []).slice(0, MAX_WARNINGS).map((w) => w.slice(0, 600));
  return {
    ...(activation.environment ? { environment: activation.environment } : {}),
    ...(activation.disabled ? { disabled: activation.disabled.slice(0, 300) } : {}),
    ...(c ? { chosenBy: c.chosenBy } : {}),
    ...(c?.incoming ? { incomingEnv: c.incoming.slice(0, 64) } : {}),
    ...(c?.defaultOption ? { defaultEnv: c.defaultOption.slice(0, 64) } : {}),
    ...(c?.claudeEnvironment ? { claudeEnvironment: c.claudeEnvironment } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** The records of the servers running now; the others are removed. */
export async function runningServers(
  env: NodeJS.ProcessEnv = process.env,
  deps: { alive?: (pid: number) => boolean; bootedAt?: number } = {},
): Promise<RunRecord[]> {
  const isAlive = deps.alive ?? alive;
  const bootedAt = deps.bootedAt ?? Date.now() - uptime() * 1000;
  const dir = runDir(env);
  const names = await readdir(dir).catch(() => [] as string[]);
  const records: RunRecord[] = [];
  for (const name of names.slice(0, MAX_RECORDS * 4)) {
    const match = RECORD_FILE.exec(name);
    if (!match || records.length >= MAX_RECORDS) continue;
    const pid = Number(match[1]);
    // 0 and 1 are never a server: kill(0) reaches the process group, and init always looks alive.
    if (pid <= 1) {
      await rm(join(dir, name), { force: true }).catch(() => undefined);
      continue;
    }
    const file = join(dir, name);
    let record: RunRecord | undefined;
    try {
      const info = await stat(file);
      if (info.isFile() && info.size <= MAX_RECORD_BYTES) record = parseRecord(JSON.parse(await readFile(file, 'utf8')), pid);
    } catch {
      record = undefined;
    }
    const stale = !isAlive(pid) || (record !== undefined && record.startedAt < bootedAt);
    if (record && !stale) records.push(record);
    // An unreadable record of a live process (another version's, say) is left to it.
    else if (stale) await rm(file, { force: true }).catch(() => undefined);
  }
  return records.sort((a, b) => a.startedAt - b.startedAt);
}
