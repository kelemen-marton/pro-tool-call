// Which Pro-Tool-Call environment a new session loads, and what is wrong with how it is chosen, for the SessionStart
// hook (docs/design/environment-overrides.md). A small copy of the server's resolution (src/activation.ts,
// src/claude-app.ts), as the plugin's hooks can't load the server's code. Read-only and best effort: anything missing
// or unexpected leaves out what it would have said. Claude Desktop's encrypted variables file is never read.
import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { environmentPlugins } from './plugins.mjs';

const APP_ID = /^[A-Za-z0-9_-]{1,100}$/;
const ENV_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UNFILLED = /^\$\{user_config\.[\w-]+\}$/;
const ALL = 'all';
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const given = (v) => (typeof v === 'string' && v.trim() && !UNFILLED.test(v) ? v.trim() : undefined);

async function readJson(file, max) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > max) return undefined;
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** As samePath in src/claude-app.ts: symlinks resolved; on Windows, case and separators ignored. */
export function samePath(a, b, platform = process.platform) {
  const windows = platform === 'win32';
  const normal = (p) => {
    let r;
    try {
      if (windows === (process.platform === 'win32')) r = realpathSync(p);
    } catch {
      // Compared as written.
    }
    r ??= windows ? win32.resolve(p) : posix.resolve(p);
    return windows ? r.replace(/[\\/]+$/, '').toLowerCase() : r.replace(/\/+$/, '') || '/';
  };
  return normal(a) === normal(b);
}

/** The saved Claude Desktop environment the session was started from, by name, when its record is for this folder. */
export async function claudeEnvironment(env, appDir, platform = process.platform) {
  const session = env.CLAUDE_CODE_HOST_SESSION_ID;
  const account = env.CLAUDE_CODE_ACCOUNT_UUID;
  const project = env.CLAUDE_PROJECT_DIR;
  if (!appDir || !session || !account || !project || !APP_ID.test(session) || !APP_ID.test(account)) return undefined;
  const base = join(appDir, 'claude-code-sessions', account);
  for (const folder of (await readdir(base).catch(() => [])).slice(0, 50)) {
    if (!APP_ID.test(folder)) continue;
    const record = await readJson(join(base, folder, `${session}.json`), 16 * 1024 * 1024);
    if (!isObject(record)) continue;
    const folders = [record.cwd, record.worktreePath].filter((f) => typeof f === 'string' && f);
    if (!folders.some((f) => samePath(f, project, platform))) return undefined;
    const id = [record.startedFromEnvironmentId, record.envScopeId].find((v) => typeof v === 'string' && APP_ID.test(v));
    if (!id) return undefined;
    const presets = await readJson(join(appDir, 'ccd-session-presets.json'), 1024 * 1024);
    const mine = isObject(presets) && isObject(presets.byAccount) && isObject(presets.byAccount[account]) ? presets.byAccount[account] : undefined;
    const match = (Array.isArray(mine?.presets) ? mine.presets : []).find((p) => isObject(p) && p.id === id);
    return typeof match?.name === 'string' && match.name.length <= 200 ? match.name : undefined;
  }
  return undefined;
}

/** The environment this session would load, what chose it, and warnings: undefined when there is no profile to read. */
export async function environmentCheck(env, configDir, appDir) {
  const option = given(env.CLAUDE_PLUGIN_OPTION_PROFILES);
  const files = option ? [option] : [join(configDir, 'integrations.json'), join(configDir, 'agents.json')];
  let profile;
  for (const file of files) if ((profile = await readJson(file, 4 * 1024 * 1024)) !== undefined) break;
  if (!isObject(profile)) return undefined;
  const names = Object.keys(isObject(profile.environments) ? profile.environments : {});
  const known = (n) => n === ALL || names.includes(n);
  const list = `it has: ${[...names, ALL].join(', ')}`;
  const lower = (v) => given(v)?.toLowerCase();
  const session = env.CLAUDE_CODE_HOST_SESSION_ID;
  const overrideFile = session && APP_ID.test(session) ? join(configDir, 'run', 'sessions', `${session}.json`) : undefined;
  const override = overrideFile ? await readJson(overrideFile, 4096) : undefined;
  const fromSession = isObject(override) && typeof override.environment === 'string' && (override.environment === ALL || ENV_NAME.test(override.environment)) ? override.environment : undefined;
  const claude = await claudeEnvironment(env, appDir);
  const entries = isObject(profile.claudeEnvironments) ? profile.claudeEnvironments : {};
  const mapped = claude !== undefined && Object.hasOwn(entries, claude) ? lower(entries[claude]) : undefined;
  const incoming = lower(env.PTC_ENV) ?? lower(env.A2A_BRIDGE_ENV);
  const defaultOption = lower(env.PTC_DEFAULT_ENV) ?? lower(env.CLAUDE_PLUGIN_OPTION_ENVIRONMENT);
  const warnings = [];
  const unknown = (what, name) => {
    if (!known(name)) warnings.push(`${what} names environment ${name.slice(0, 64)}, which the profile doesn't define (${list})`);
  };
  if (fromSession) unknown("this session's override", fromSession);
  if (mapped) unknown(`the profile's claudeEnvironments entry for "${claude}"`, mapped);
  if (incoming) unknown('PTC_ENV', incoming);
  if (defaultOption) unknown('the Environment option', defaultOption);
  let environment;
  let chosenBy;
  if (fromSession) {
    [environment, chosenBy] = [fromSession, "this session's override"];
    if (incoming && incoming !== fromSession) warnings.push(`PTC_ENV is ${incoming}; this session's override chooses ${fromSession}`);
  } else if (incoming) {
    [environment, chosenBy] = [incoming, 'PTC_ENV'];
    if (mapped && mapped !== incoming) {
      warnings.push(`"${claude}" sets PTC_ENV=${incoming}, or the project's settings do, which wins; the profile's claudeEnvironments entry for it says ${mapped}: update or remove the entry`);
    }
  } else if (mapped) [environment, chosenBy] = [mapped, `the claudeEnvironments entry for "${claude}"`];
  else if (defaultOption) [environment, chosenBy] = [defaultOption, 'the Environment option'];
  else if (names.includes('default')) [environment, chosenBy] = ['default', 'the default'];
  else [environment, chosenBy] = [ALL, 'no environment chosen'];
  const plugins = environment === ALL ? undefined : environmentPlugins(profile.environments, environment);
  return { environment, chosenBy, ...(claude ? { claudeEnvironment: claude } : {}), ...(plugins !== undefined ? { plugins } : {}), warnings };
}

/**
 * Claude Desktop's data folder: Electron's default per platform, as connector-candidates.ts finds it. Tested on macOS;
 * on Windows and Linux untested.
 */
export function defaultAppDir(env = process.env, platform = process.platform) {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Claude');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude');
}
