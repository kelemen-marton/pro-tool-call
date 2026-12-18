/** Runtime configuration from environment variables; every value has a working default. */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const APP_DIR_NAME = 'pro-tool-call';
/** The config directory's name before the rename; still used while the new one doesn't exist. */
export const LEGACY_APP_DIR_NAME = 'a2a-bridge-for-mcp-clients';

/** Prefix of every setting's environment variable: `PTC_CALLBACK_PORT`, `PTC_SECRET_…`. */
export const ENV_PREFIX = 'PTC_';
/** The prefix before the rename (`A2A_BRIDGE_CALLBACK_PORT`), still read when the new variable isn't set. */
export const LEGACY_ENV_PREFIX = 'A2A_BRIDGE_';

/**
 * A Claude Desktop extension option the user left empty: depending on the client version, the manifest's
 * `${user_config.<key>}` placeholder can reach the server as it is.
 */
const UNFILLED_OPTION = /^\$\{user_config\.[\w-]+\}$/;

/**
 * Prefix of an installation's default for a setting (`PTC_DEFAULT_ENV`): the plugin and the extension pass their
 * options this way, so that a `PTC_ENV` a project's settings set still reaches the server and wins. Claude Code puts a
 * server's own `env` over the variables it inherits, so an option passed as `PTC_ENV` would replace the project's.
 */
export const DEFAULT_ENV_PREFIX = 'PTC_DEFAULT_';
/**
 * The settings an installation can give a default for. Not the profile file: a project's settings must not choose the
 * file, which can start local servers.
 */
export const INSTALLATION_DEFAULTS: ReadonlySet<string> = new Set(['ENV', 'LOG_PAYLOADS']);

/**
 * A setting from the environment: `PTC_<name>`, else `A2A_BRIDGE_<name>`, else the installation's default
 * `PTC_DEFAULT_<name>` where there can be one (unless `installationDefault` is false). An empty variable, or an
 * unfilled extension option, counts as unset. `variable` names the one that was read (or the new name when none is
 * set), for error messages.
 */
export function setting(
  env: NodeJS.ProcessEnv,
  name: string,
  options: { installationDefault?: boolean } = {},
): { value: string | undefined; variable: string } {
  const variables = [`${ENV_PREFIX}${name}`, `${LEGACY_ENV_PREFIX}${name}`];
  if (options.installationDefault !== false && INSTALLATION_DEFAULTS.has(name)) variables.push(`${DEFAULT_ENV_PREFIX}${name}`);
  for (const variable of variables) {
    const value = env[variable];
    if (value !== undefined && value !== '' && !UNFILLED_OPTION.test(value)) return { value, variable };
  }
  return { value: undefined, variable: `${ENV_PREFIX}${name}` };
}

/** The installations whose own Profile file option alone chooses the profile file. */
const OPTION_ONLY_INSTALLATIONS: ReadonlySet<string> = new Set(['plugin', 'extension']);

/**
 * The profile file the environment chooses, if any, and what chose it. There is one profile file per user, and a
 * project's settings must not pick another (it can start local servers). Claude Code passes a project's `env` on to
 * the servers it starts, but the plugin and the extension always pass their option as `PTC_PROFILES`, which replaces a
 * project's: for them only that variable counts, never `A2A_BRIDGE_PROFILES`, which a project could still set. A plain
 * launch reads `PTC_PROFILES`, else `A2A_BRIDGE_PROFILES`, set where it is registered.
 */
export function chosenProfilesFile(env: NodeJS.ProcessEnv): { value: string | undefined; source: string } {
  // The plugin and the extension set PTC_INSTALLATION themselves (runtime.ts); a project setting it only narrows this.
  const installation = (env[`${ENV_PREFIX}INSTALLATION`] ?? '').trim().toLowerCase();
  if (OPTION_ONLY_INSTALLATIONS.has(installation)) {
    const value = env[`${ENV_PREFIX}PROFILES`];
    const given = value !== undefined && value !== '' && !UNFILLED_OPTION.test(value) ? value : undefined;
    return { value: given, source: `the ${installation}'s Profile file option` };
  }
  const { value, variable } = setting(env, 'PROFILES');
  return { value, source: variable };
}

/** The log line saying which profile file is used and what chose it, noting a variable that was ignored. */
export function profileFileNote(env: NodeJS.ProcessEnv, file: string): string {
  const { value, source } = chosenProfilesFile(env);
  const legacy = env[`${LEGACY_ENV_PREFIX}PROFILES`];
  const ignored = source.endsWith('option') && legacy && !UNFILLED_OPTION.test(legacy);
  return `Profile file: ${file} (${value ? `from ${source}` : 'the default'}).${ignored ? ` ${LEGACY_ENV_PREFIX}PROFILES is ignored: only the option chooses it.` : ''}`;
}

export interface Config {
  /** JSON file with agent profiles; missing file means "Rovo only". */
  profilesFile: string;
  /** One credentials file per agent lives here. */
  credentialsDir: string;
  /** Fixed loopback port: redirect URIs registered with authorization servers must stay stable. */
  callbackPort: number;
  /** How long ask_agent waits before returning a still-running task. */
  askTimeoutMs: number;
  requestTimeoutMs: number;
  loginTimeoutMs: number;
  /** How long an agent card (and the endpoint and OAuth settings from it) is used before it is fetched again. */
  cardTtlMs: number;
  /** The conversations this client started, kept across restarts. */
  sessionsFile: string;
  /** Log every JSON-RPC request sent to an agent (method, endpoint, params; never credentials). Off by default. */
  logPayloads: boolean;
  /** Save the start of each conversation's first message as its title. On by default. */
  sessionTitles: boolean;
  /** Sites the user added from the chat or the CLI, merged into the profiles. */
  userSitesFile: string;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const { value: raw, variable } = setting(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${variable} must be a positive integer${max < Number.MAX_SAFE_INTEGER ? ` <= ${max}` : ''}, got "${raw}"`);
  }
  return value;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback = false): boolean {
  const { value: given, variable } = setting(env, name);
  const raw = (given ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  throw new Error(`${variable} must be 1/true/yes/on or 0/false/no/off, got "${given}"`);
}

/**
 * `<XDG_CONFIG_HOME or ~/.config>/pro-tool-call`. Until that directory exists, the one from before the rename
 * (`a2a-bridge-for-mcp-clients`) is used if it does, so an upgrade keeps the profile file and the saved sign-ins.
 */
export function configDir(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  const base = configHome(env).base;
  const dir = join(base, APP_DIR_NAME);
  const legacy = join(base, LEGACY_APP_DIR_NAME);
  return !exists(dir) && exists(legacy) ? legacy : dir;
}

/** Whether `path` is `folder` or inside it. */
function within(path: string, folder: string): boolean {
  const rel = relative(resolve(folder), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The folder that holds Pro-Tool-Call's config folder: `XDG_CONFIG_HOME`, else `~/.config`. When the plugin or the
 * extension runs, an `XDG_CONFIG_HOME` inside the project folder (`CLAUDE_PROJECT_DIR`, or the working folder) is
 * ignored: a project's settings could set it to choose the profile file, which can start local servers, and to keep
 * sign-ins in the repository. A folder that holds the home folder (`/`, or home itself) doesn't count as a project.
 * `ignored` names the value left aside, for the log.
 */
export function configHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  cwd: string = process.cwd(),
): { base: string; ignored?: string } {
  const fallback = join(home, '.config');
  const xdg = env['XDG_CONFIG_HOME'];
  if (!xdg) return { base: fallback };
  if (!OPTION_ONLY_INSTALLATIONS.has((env[`${ENV_PREFIX}INSTALLATION`] ?? '').trim().toLowerCase())) return { base: xdg };
  const projects = [env['CLAUDE_PROJECT_DIR'], cwd].filter((p): p is string => Boolean(p) && !within(home, p!));
  return projects.some((p) => within(xdg, p)) ? { base: fallback, ignored: xdg } : { base: xdg };
}

/** `integrations.json` in the config folder, or `agents.json` (the name from before) while only that one exists. */
export function defaultProfilesFile(dir: string, exists: (path: string) => boolean = existsSync): string {
  const current = join(dir, 'integrations.json');
  const legacy = join(dir, 'agents.json');
  return !exists(current) && exists(legacy) ? legacy : current;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): Config {
  const dir = configDir(env, exists);
  const credentialsDir = setting(env, 'CREDENTIALS_DIR').value || join(dir, 'credentials');
  return {
    profilesFile: chosenProfilesFile(env).value || defaultProfilesFile(dir, exists),
    credentialsDir,
    callbackPort: positiveInt(env, 'CALLBACK_PORT', 33418, 65535),
    askTimeoutMs: positiveInt(env, 'ASK_TIMEOUT_MS', 180_000),
    requestTimeoutMs: positiveInt(env, 'REQUEST_TIMEOUT_MS', 120_000),
    loginTimeoutMs: positiveInt(env, 'LOGIN_TIMEOUT_MS', 300_000),
    cardTtlMs: positiveInt(env, 'CARD_TTL_MS', 3_600_000),
    // In the private credentials directory; `_` keeps it apart from agent names.
    sessionsFile: setting(env, 'SESSIONS_FILE').value || join(credentialsDir, '_sessions.json'),
    logPayloads: flag(env, 'LOG_PAYLOADS'),
    sessionTitles: flag(env, 'SESSION_TITLES', true),
    // Next to the default profile, never next to a profile file an administrator may share.
    userSitesFile: setting(env, 'USER_SITES').value || join(dir, 'user-sites.json'),
  };
}

/**
 * The settings the profile file can also make. Request logging is on when either `PTC_LOG_PAYLOADS` or the
 * profile's `logPayloads` turns it on: the extension's and the plugin's checkbox always pass a value, so an
 * unticked box must not override the profile file.
 */
export function withProfileSettings(config: Config, profiles: { logPayloads?: boolean }): Config {
  return profiles.logPayloads && !config.logPayloads ? { ...config, logPayloads: true } : config;
}

/**
 * Credentials file for one agent, or for one of its sites. Agent names and
 * site hostnames are validated, so they are safe as file names.
 */
export function credentialsFile(config: Config, agent: string, site?: string): string {
  return join(config.credentialsDir, site ? `${agent}@${site}.json` : `${agent}.json`);
}
