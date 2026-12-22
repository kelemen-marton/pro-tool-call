/**
 * `ptc claude-connectors hide|show|keep|status`: Pro-Tool-Call's integrations or the connectors of the user's
 * claude.ai account, or both. The mode is saved in `claude-connectors.json` in Pro-Tool-Call's config folder:
 * - `hide`: the integrations, not the connectors;
 * - `show`: the connectors; Pro-Tool-Call stays enabled but on standby, its integrations hidden;
 * - `keep`: both.
 * The Pro-Tool-Call plugin stays enabled in every mode, so its command and start-up reminder keep working. Claude
 * Code in a terminal loads the connectors unless `ENABLE_CLAUDEAI_MCP_SERVERS` is false in its settings: `hide`
 * sets it to false, `keep` to true (which the plugin's SessionStart hook leaves alone), and `show` removes it. Only
 * those entries of the user's Claude Code settings file change, and the file is replaced in one step.
 *
 * Claude Desktop's Code tab attaches the account's connectors itself, whatever the variable says. There the plugin's
 * `/pro-tool-call:connectors` command has Claude switch them (an account-wide switch only the app offers), and it
 * records here, with `--turned-off` and `--turned-on`, which ones it switched off, so `show` and `keep` turn exactly
 * those back on.
 *
 * `hide` has a scope: `all` (the variable, as above) or `keepExceptions`, which leaves on the connectors in the profile's
 * `keepConnectors` and denies the others by name in `deniedMcpServers` instead (terminal Claude Code only: the Code
 * tab ignores both settings, so there the command skips the kept connectors when it switches). The entries it writes
 * are recorded, so every later mode change removes exactly those and leaves the user's own.
 *
 * In `hide` and `keep`, the copies plugins bring of servers an integration relays (`plugin:<plugin>:<server>`, see
 * plugin-servers.ts) are denied the same way, in a terminal and in the Code tab alike, so each server loads once,
 * through Pro-Tool-Call, while the plugin's skills, commands and hooks stay. `show` lets them back in.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configDir } from './config.ts';
import { APP_NAME, CLI_NAME, DISPLAY_NAME } from './meta.ts';
import type { Integration } from './profiles.ts';
import { CLAUDE_AI_PREFIX, connectorCandidates, deniedNames, DENY_KEY, numberedCandidates } from './connector-candidates.ts';
import { UNSAFE_NAME_CHARS } from './text.ts';
import { cachedAccountConnectors } from './account-connectors.ts';

export const CONNECTORS_VARIABLE = 'ENABLE_CLAUDEAI_MCP_SERVERS';
/** The plugin as this repository's marketplace (`.claude-plugin/marketplace.json`) installs it. */
export const PLUGIN_ID = `${APP_NAME}@${APP_NAME}`;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export type ConnectorsMode = 'hide' | 'show' | 'keep';
/** What `hide` switches off: every connector, or all but the profile's `keepConnectors`. */
export type HideScope = 'all' | 'keepExceptions';
const SCOPES: readonly HideScope[] = ['all', 'keepExceptions'];

/** What Claude Code reads as "off" for the variable. */
export const isOff = (value: unknown): boolean =>
  value === false || (typeof value === 'string' && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase()));

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env): string => env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');

async function readJson(file: string, missing: Json | undefined): Promise<Json> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && missing) return missing;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it, then run this again`);
  }
  if (!isObject(parsed)) throw new Error(`${file} does not hold a JSON object; fix it, then run this again`);
  return parsed;
}

/** The section of the settings file at `key`, which must be an object if present. */
function section(settings: Json, key: string, file: string): Json | undefined {
  const value = settings[key];
  if (value !== undefined && !isObject(value)) throw new Error(`"${key}" in ${file} is not an object; fix it, then run this again`);
  return value;
}

/**
 * The installed Pro-Tool-Call plugin, from Claude Code's plugin registry: only the one from this repository's
 * marketplace (also named pro-tool-call), never a same-named plugin from another marketplace.
 */
async function installedPlugins(dir: string): Promise<string[]> {
  const registry = await readJson(join(dir, 'plugins', 'installed_plugins.json'), {}).catch(() => ({}) as Json);
  const plugins = isObject(registry['plugins']) ? registry['plugins'] : {};
  return Object.keys(plugins).filter((id) => id === PLUGIN_ID);
}

export interface ConnectorsState {
  settingsFile: string;
  hidden: boolean;
  /** The variable is set and not off: `keep`, which the hook leaves alone. */
  keptOn: boolean;
  plugins: Array<{ id: string; enabled: boolean }>;
  mode: ConnectorsMode;
  /** `hide`'s scope; `all` in the other modes. */
  scope: HideScope;
  /** Account connectors that `/pro-tool-call:connectors hide` switched off, by id. */
  turnedOff: string[];
  /** Connectors kept on by the last `hide --keep-exceptions`, by name. */
  kept: string[];
  /** Connectors it denied in Claude Code's settings, by name (without "claude.ai "). */
  denied: string[];
  /** With `keepExceptions`: claude.ai connectors Claude Code knows that are neither kept nor denied (new since). */
  uncovered: string[];
  /** Plugin servers denied as copies of relayed ones (`plugin:<plugin>:<server>`). */
  deniedPlugins: string[];
  recordFile: string;
}

/** The saved mode and the switched-off account connectors, in Pro-Tool-Call's config folder. */
export const connectorsRecordFile = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'claude-connectors.json');
const MAX_RECORDED = 100;
/**
 * Deny entries written, as recorded: as many as can be written, so each one can be taken back. The connectors come
 * from Claude Code's files (up to 200) and `claude mcp list` (up to 200); plugin copies, up to 500.
 */
const MAX_DENIED = 500;
/**
 * A connector's id, as Claude Desktop's `session_connectors_status` gives it. Only ids, never display names: Claude
 * puts them into a shell command, and a name is chosen by whoever adds the connector (`$(…)` or a quote would run as
 * code), while an id is an opaque token of letters, digits and dashes.
 */
const CONNECTOR_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

export function connectorId(raw: string): string {
  if (!CONNECTOR_ID.test(raw)) throw new Error(`"${raw.slice(0, 40).replace(/[^\x20-\x7e]/g, '?')}" is not a connector id (letters, digits, - and _, as session_connectors_status gives it)`);
  return raw;
}

const MODE_NAMES: readonly ConnectorsMode[] = ['hide', 'show', 'keep'];

export interface ConnectorsRecord {
  mode?: ConnectorsMode;
  scope?: HideScope;
  turnedOff: string[];
  kept: string[];
  denied: string[];
  deniedPlugins: string[];
}

const PLUGIN_SERVER_ID = /^plugin:[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const pluginIds = (value: unknown): string[] =>
  [...new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && PLUGIN_SERVER_ID.test(v)) : [])].slice(0, MAX_DENIED);

/** A connector name as the profile takes it: one line of visible text, at most 100 characters. */
export const isConnectorName = (name: unknown): name is string =>
  typeof name === 'string' && name.length > 0 && name.length <= 100 && name.trim() === name && !UNSAFE_NAME_CHARS.test(name);
const names = (value: unknown, max = MAX_RECORDED): string[] => [...new Set(Array.isArray(value) ? value.filter(isConnectorName) : [])].slice(0, max);

export async function readRecord(file: string): Promise<ConnectorsRecord> {
  const record = await readJson(file, {}).catch(() => ({}) as Json);
  const mode = MODE_NAMES.find((m) => m === record['mode']);
  const scope = SCOPES.find((s) => s === record['scope']);
  return { ...(mode ? { mode } : {}), ...(scope ? { scope } : {}), turnedOff: recordedNames(record), kept: names(record['kept']), denied: names(record['denied'], MAX_DENIED), deniedPlugins: pluginIds(record['deniedPlugins']) };
}

/** The mode saved by the last `hide`, `show` or `keep`; unset before the first one. */
export async function connectorsMode(env: NodeJS.ProcessEnv = process.env): Promise<ConnectorsMode | undefined> {
  return (await readRecord(connectorsRecordFile(env))).mode;
}

function recordedNames(record: Json): string[] {
  const names = Array.isArray(record['turnedOff']) ? record['turnedOff'] : [];
  return [...new Set(names.filter((n): n is string => typeof n === 'string').flatMap((n) => {
    try {
      return [connectorId(n)];
    } catch {
      return [];
    }
  }))].slice(0, MAX_RECORDED);
}

export async function connectorsState(env: NodeJS.ProcessEnv = process.env): Promise<ConnectorsState> {
  const dir = claudeConfigDir(env);
  const settingsFile = join(dir, 'settings.json');
  const settings = await readJson(settingsFile, {});
  const enabled = section(settings, 'enabledPlugins', settingsFile) ?? {};
  const value = section(settings, 'env', settingsFile)?.[CONNECTORS_VARIABLE];
  const hidden = isOff(value);
  const keptOn = !hidden && value !== undefined && String(value).trim() !== '';
  const plugins = (await installedPlugins(dir)).map((id) => ({ id, enabled: enabled[id] === true }));
  const recordFile = connectorsRecordFile(env);
  const record = await readRecord(recordFile);
  // Before the first hide, show or keep: what the settings say (an enabled plugin's hook hides the connectors).
  const mode: ConnectorsMode = record.mode ?? (hidden ? 'hide' : keptOn ? 'keep' : plugins.some((p) => p.enabled) ? 'hide' : 'show');
  const scope: HideScope = mode === 'hide' ? (record.scope ?? 'all') : 'all';
  let uncovered: string[] = [];
  if (mode === 'hide' && scope === 'keepExceptions') {
    const covered = new Set([...record.kept, ...record.denied, ...deniedNames(settings)].map((n) => n.toLowerCase()));
    uncovered = (await knownConnectors(env)).filter((n) => !covered.has(n.toLowerCase()));
  }
  return { settingsFile, hidden, keptOn, plugins, mode, scope, turnedOff: record.turnedOff, kept: record.kept, denied: record.denied, uncovered, deniedPlugins: record.deniedPlugins, recordFile };
}

/** The claude.ai connectors Claude Code has connected on this computer, by name (without "claude.ai "). */
export async function knownConnectors(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  // Those Claude Code has connected, and the account's others as `claude mcp list` last listed them.
  const names = (await connectorCandidates(env)).filter((c) => c.source === 'claude.ai').map((c) => c.name);
  return [...new Set([...names, ...(await cachedAccountConnectors(env)).map((c) => c.name)])];
}

/** An entry this module wrote: `{ "serverName": "claude.ai <name>" }` for a recorded name, nothing else in it. */
const isOurs = (entry: unknown, ours: ReadonlySet<string>): boolean =>
  isObject(entry) && Object.keys(entry).length === 1 && typeof entry['serverName'] === 'string' && ours.has(entry['serverName']);

/** Writes through a temporary file next to it, keeping the file's mode. */
async function writeJson(file: string, value: Json): Promise<void> {
  const mode = await stat(file).then(
    (s) => s.mode & 0o777,
    () => 0o600,
  );
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // A new file of its own: never one that is already there.
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: 'wx' });
    await rename(temporary, file);
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
}

/** What `hide --keep-exceptions` kept and denied; empty for every other mode and scope. */
export interface HideRecord {
  scope: HideScope;
  kept: readonly string[];
  denied: readonly string[];
  /** The plugin servers denied as copies, in any mode. */
  deniedPlugins?: readonly string[];
}

/**
 * Saves the mode, the account connectors switched off (`off`) or back on, keeping the others, and what `hide`
 * kept and denied.
 */
/** Throws what recordConnectors would throw for these connectors, before anything is written. */
async function checkRecordable(off: readonly string[], on: readonly string[], env: NodeJS.ProcessEnv, denyAtMost: number): Promise<void> {
  const record = await readRecord(connectorsRecordFile(env));
  const back = new Set(on.map(connectorId));
  const turnedOff = new Set([...record.turnedOff, ...off.map(connectorId)].filter((n) => !back.has(n)));
  if (turnedOff.size > MAX_RECORDED) throw new Error(`at most ${MAX_RECORDED} connectors can be recorded`);
  if (denyAtMost > MAX_DENIED) throw new Error(`at most ${MAX_DENIED} deny entries can be recorded; Claude Code lists ${denyAtMost}`);
}

export async function recordConnectors(
  mode: ConnectorsMode,
  off: readonly string[],
  on: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  hide: HideRecord = { scope: 'all', kept: [], denied: [] },
): Promise<boolean> {
  const file = connectorsRecordFile(env);
  const record = await readRecord(file);
  const back = new Set(on.map(connectorId));
  const turnedOff = [...new Set([...record.turnedOff, ...off.map(connectorId)])].filter((n) => !back.has(n));
  if (turnedOff.length > MAX_RECORDED) throw new Error(`at most ${MAX_RECORDED} connectors can be recorded`);
  if (hide.denied.length > MAX_DENIED || (hide.deniedPlugins?.length ?? 0) > MAX_DENIED) throw new Error(`at most ${MAX_DENIED} deny entries can be recorded`);
  const next: Json = {
    mode,
    ...(mode === 'hide' ? { scope: hide.scope } : {}),
    turnedOff,
    ...(hide.kept.length ? { kept: [...hide.kept] } : {}),
    ...(hide.denied.length ? { denied: [...hide.denied] } : {}),
    ...(hide.deniedPlugins?.length ? { deniedPlugins: [...hide.deniedPlugins] } : {}),
  };
  const previous: Json = {
    mode: record.mode,
    ...(record.mode === 'hide' ? { scope: record.scope ?? 'all' } : {}),
    turnedOff: record.turnedOff,
    ...(record.kept.length ? { kept: record.kept } : {}),
    ...(record.denied.length ? { denied: record.denied } : {}),
    ...(record.deniedPlugins.length ? { deniedPlugins: record.deniedPlugins } : {}),
  };
  if (JSON.stringify(next) === JSON.stringify(previous)) return false;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeJson(file, next);
  return true;
}

/**
 * Saves only the mode, where Claude Code's settings can't follow it: what the last run wrote there stays recorded, so
 * a later one can still take it back.
 */
export async function recordMode(mode: ConnectorsMode, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { scope = 'all', kept, denied, deniedPlugins } = await readRecord(connectorsRecordFile(env));
  await recordConnectors(mode, [], [], env, { scope, kept: mode === 'hide' ? kept : [], denied, deniedPlugins });
}

/** For `hide --keep-exceptions`: the connectors to keep on, and those Claude Code knows (to deny the rest). */
export interface KeepExceptions {
  keep: readonly string[];
  known: readonly string[];
}

/**
 * Sets Claude Code's settings for a mode: the variable (false for `hide`, true for `keep`, removed for `show`), and
 * the Pro-Tool-Call plugin enabled in every mode (on `show`, it stands by).
 */
export interface SetOptions {
  keepExceptions?: KeepExceptions;
  /** Plugin servers to deny in `hide` and `keep`, as copies of relayed ones (`plugin:<plugin>:<server>`). */
  pluginCopies?: readonly string[];
}

export async function setConnectors(
  mode: ConnectorsMode | boolean,
  env: NodeJS.ProcessEnv = process.env,
  { keepExceptions, pluginCopies = [] }: SetOptions = {},
): Promise<{ state: ConnectorsState; changed: boolean; denied: string[]; deniedPlugins: string[] }> {
  if (typeof mode === 'boolean') mode = mode ? 'hide' : 'show';
  const dir = claudeConfigDir(env);
  const settingsFile = join(dir, 'settings.json');
  const exists = await stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!exists) throw new Error(`No Claude Code config folder at ${dir}; is Claude Code installed? (CLAUDE_CONFIG_DIR picks another one.)`);
  const settings = await readJson(settingsFile, {});
  const vars = { ...section(settings, 'env', settingsFile) };
  const enabled = { ...section(settings, 'enabledPlugins', settingsFile) };
  const list = settings[DENY_KEY];
  if (list !== undefined && !Array.isArray(list)) throw new Error(`"${DENY_KEY}" in ${settingsFile} is not a list; fix it, then run this again`);
  const before = JSON.stringify(settings);

  // Every mode first drops the entries an earlier run wrote, and only those.
  const record = await readRecord(connectorsRecordFile(env));
  const ours = new Set([...record.denied.map((n) => CLAUDE_AI_PREFIX + n), ...record.deniedPlugins]);
  const deny: unknown[] = (list ?? []).filter((entry) => !isOurs(entry, ours));
  const denied: string[] = [];
  const deniedPlugins: string[] = [];
  if (mode !== 'show') {
    const present = new Set(deny.flatMap((e) => (isObject(e) && typeof e['serverName'] === 'string' ? [e['serverName']] : [])));
    for (const id of pluginCopies) {
      if (!PLUGIN_SERVER_ID.test(id) || present.has(id)) continue;
      present.add(id);
      deny.push({ serverName: id });
      deniedPlugins.push(id);
    }
  }
  if (mode === 'hide' && keepExceptions) {
    delete vars[CONNECTORS_VARIABLE];
    const skip = new Set([...keepExceptions.keep, ...deniedNames({ [DENY_KEY]: deny })].map((n) => n.toLowerCase()));
    for (const name of keepExceptions.known) {
      if (skip.has(name.toLowerCase())) continue;
      skip.add(name.toLowerCase());
      deny.push({ serverName: CLAUDE_AI_PREFIX + name });
      denied.push(name);
    }
  } else if (mode === 'show') delete vars[CONNECTORS_VARIABLE];
  else vars[CONNECTORS_VARIABLE] = mode === 'hide' ? 'false' : 'true';
  for (const id of await installedPlugins(dir)) enabled[id] = true;

  const next: Json = { ...settings };
  if (Object.keys(vars).length) next['env'] = vars;
  else delete next['env'];
  if (Object.keys(enabled).length) next['enabledPlugins'] = enabled;
  // An empty list the user kept stays; one only this module filled goes.
  if (deny.length || (Array.isArray(list) && !list.length)) next[DENY_KEY] = deny;
  else delete next[DENY_KEY];
  const changed = JSON.stringify(next) !== before;
  if (changed) await writeJson(settingsFile, next);
  return { state: await connectorsState(env), changed, denied, deniedPlugins };
}

const MODES: Record<ConnectorsMode, string> = {
  hide: `${DISPLAY_NAME} instead of the claude.ai connectors`,
  show: `the claude.ai connectors; ${DISPLAY_NAME} on standby, its integrations hidden`,
  keep: `${DISPLAY_NAME} and the claude.ai connectors`,
};

export function describeConnectors(state: ConnectorsState): string {
  const keeping = state.mode === 'hide' && state.scope === 'keepExceptions' && state.kept.length > 0;
  const lines = [
    `Mode: ${state.mode} (${MODES[state.mode]}${keeping ? `, except ${state.kept.join(', ')}` : ''})`,
    keeping
      ? `claude.ai connectors in new Claude Code sessions in a terminal: ${state.denied.length} denied by name in ${DENY_KEY}${state.kept.length ? `; kept on: ${state.kept.join(', ')}` : ''}`
      : `claude.ai connectors in new Claude Code sessions in a terminal: ${state.hidden ? `hidden (${CONNECTORS_VARIABLE}=false)` : state.keptOn ? `shown (${CONNECTORS_VARIABLE}=true)` : 'shown'}`,
    ...(state.deniedPlugins.length ? [`Plugin copies of servers ${DISPLAY_NAME} relays, denied in ${DENY_KEY}: ${state.deniedPlugins.join(', ')}`] : []),
    ...(state.uncovered.length ? [`Not yet denied (new since the last hide): ${state.uncovered.join(', ')}; run hide --keep-exceptions again to cover them.`] : []),
    state.plugins.length
      ? state.plugins.map((p) => `${DISPLAY_NAME} plugin ${p.id}: ${p.enabled ? 'enabled' : 'disabled'}`).join('\n')
      : `${DISPLAY_NAME} plugin: not installed`,
    `Settings: ${state.settingsFile}`,
    state.turnedOff.length
      ? `Account connectors switched off by /${APP_NAME}:connectors hide (ids): ${state.turnedOff.join(', ')}`
      : `Account connectors switched off by /${APP_NAME}:connectors hide: none`,
    `In Claude Desktop's Code tab, the claude.ai connectors follow your account's switches, not ${CONNECTORS_VARIABLE}: /${APP_NAME}:connectors <mode> switches them there.`,
  ];
  return lines.join('\n');
}

const USAGE =
  'Usage: claude-connectors hide [--all | --keep-exceptions] [--turned-off <connector-id>...] [--turned-on <connector-id>...] | show [--turned-on <connector-id>...] | keep [--turned-on <connector-id>...] | status [--json] | list [--json] [--refresh]';

/** Splits `--turned-off a b --turned-on c` (each flag takes the names after it). */
function parseNames(args: string[]): { off: string[]; on: string[]; json: boolean; scope?: HideScope } {
  const out: { off: string[]; on: string[]; json: boolean; scope?: HideScope } = { off: [], on: [], json: false };
  let into: string[] | undefined;
  for (const arg of args) {
    if (arg === '--turned-off') into = out.off;
    else if (arg === '--turned-on') into = out.on;
    else if (arg === '--json' || arg === '--all' || arg === '--keep-exceptions') {
      if (arg === '--json') out.json = true;
      else if (out.scope) throw new Error(USAGE);
      else out.scope = arg === '--all' ? 'all' : 'keepExceptions';
      into = undefined;
    } else if (into) into.push(arg);
    else throw new Error(USAGE);
  }
  return out;
}

/** Where the command reads the profile's `keepConnectors`: only `hide --keep-exceptions` and `status` need it. */
export interface ConnectorsDeps {
  keepConnectors?: () => Promise<string[]>;
  /** The plugin servers the profile's integrations relay (`plugin:<plugin>:<server>`), with the integrations. */
  pluginCopies?: () => Promise<Array<{ id: string; by: string[]; how: string }>>;
  /** Lists the account's connectors through Claude Code and caches them, if the cache is stale or when forced. */
  refreshAccountConnectors?: (force?: boolean) => Promise<unknown[] | undefined>;
}

export async function claudeConnectorsCommand(args: string[], env: NodeJS.ProcessEnv = process.env, deps: ConnectorsDeps = {}): Promise<string> {
  const [action = 'status', ...extra] = args;
  if (action === 'list') {
    if (extra.some((a) => a !== '--json' && a !== '--refresh')) throw new Error(USAGE);
    await deps.refreshAccountConnectors?.(extra.includes('--refresh'));
    const candidates = await connectorCandidates(env);
    // The account's connectors Claude Code hasn't connected yet, as `claude mcp list` listed them.
    const listed = new Set(candidates.filter((c) => c.source === 'claude.ai').map((c) => c.name));
    const more = (await cachedAccountConnectors(env)).filter((c) => !listed.has(c.name)).map((c) => ({ name: c.name, source: 'claude.ai' as const }));
    candidates.splice(listed.size, 0, ...more);
    if (extra.includes('--json')) return JSON.stringify(candidates);
    return candidates.length
      ? `Connectors and MCP servers on this computer, for replacesConnectors (claude.ai ones as Claude Code knows them):\n${numberedCandidates(candidates)}`
      : "No connectors or MCP servers found in Claude Code's or Claude Desktop's files; use the names in Claude's + menu.";
  }
  if (!['hide', 'show', 'keep', 'status'].includes(action)) throw new Error(USAGE);
  const { off, on, json, scope: given } = parseNames(extra);
  if (action === 'status') {
    if (off.length || on.length || given) throw new Error(USAGE);
    const state = await connectorsState(env);
    // The profile's list as it is now, for the Code tab's switches; a broken profile file reports none.
    const keepConnectors = await (deps.keepConnectors?.() ?? Promise.resolve([])).catch(() => [] as string[]);
    return json
      ? JSON.stringify({
          mode: state.mode,
          scope: state.scope,
          keepConnectors,
          turnedOff: state.turnedOff,
          kept: state.kept,
          denied: state.denied,
          uncovered: state.uncovered,
          deniedPlugins: state.deniedPlugins,
          plugins: state.plugins,
          settingsFile: state.settingsFile,
        })
      : [describeConnectors(state), ...(state.scope === 'keepExceptions' && keepConnectors.join('\n') !== state.kept.join('\n') ? [`The profile's keepConnectors (${keepConnectors.join(', ') || 'none'}) changed since the last hide; run hide --keep-exceptions again.`] : [])].join('\n');
  }
  if (json || (action !== 'hide' && (off.length || given))) throw new Error(USAGE);
  const mode = action as ConnectorsMode;
  // hide without a scope keeps the one saved by the last hide; the first one hides every connector.
  const previous = await readRecord(connectorsRecordFile(env));
  const scope: HideScope = mode !== 'hide' ? 'all' : (given ?? (previous.mode === 'hide' ? previous.scope : undefined) ?? 'all');
  let keepExceptions: KeepExceptions | undefined;
  if (scope === 'keepExceptions') {
    if (!deps.keepConnectors) throw new Error('hide --keep-exceptions needs the profile file, for its keepConnectors');
    const keep = await deps.keepConnectors();
    // Nothing to keep: the same as --all (the variable hides every connector, also ones not known here); the scope
    // stays, so adding names later takes effect at the next hide.
    if (keep.length) {
      await deps.refreshAccountConnectors?.();
      // Also those the last hide denied: Claude Code doesn't list a denied connector, so the list may lack them.
      keepExceptions = { keep, known: [...new Set([...(await knownConnectors(env)), ...previous.denied])] };
    }
  }
  // A broken profile file stops none of the modes: the plugin copies are then left as they were denied.
  let copies: Array<{ id: string; by: string[]; how: string }> | undefined;
  let copiesProblem = '';
  try {
    copies = mode === 'show' ? [] : await (deps.pluginCopies?.() ?? Promise.resolve([]));
  } catch (err) {
    copiesProblem = `Plugin copies of relayed servers were left as they were: ${(err as Error).message}`;
  }
  const pluginCopies = copies?.map((c) => c.id) ?? previous.deniedPlugins;
  // Checked before the settings change: an entry written but not recorded would never be taken back.
  await checkRecordable(off, on, env, [...(keepExceptions?.known ?? []), ...pluginCopies].length);
  const { changed, denied, deniedPlugins } = await setConnectors(mode, env, { ...(keepExceptions ? { keepExceptions } : {}), pluginCopies });
  const recorded = await recordConnectors(mode, off, on, env, { scope, kept: keepExceptions ? [...keepExceptions.keep] : [], denied, deniedPlugins });
  const state = await connectorsState(env);
  return [
    describeConnectors(state),
    ...(copiesProblem ? [copiesProblem] : []),
    ...(copies?.length ? [`Relayed by ${DISPLAY_NAME}, so the plugin's own copy is denied: ${copies.map((c) => `${c.id} (by ${c.by.join(', ')}, ${c.how === 'set' ? 'replacesPluginServers' : 'same URL or command'})`).join('; ')}`] : []),
    ...(keepExceptions && !keepExceptions.known.length ? ["Claude Code hasn't connected any claude.ai connector on this computer yet, so there was nothing to deny; run this again after a terminal session has loaded them."] : []),
    changed || recorded
      ? `Running ${APP_NAME} servers switch within a few seconds (versions before 0.13 at their next start); Claude Code's setting applies to sessions started from now on.`
      : 'Nothing to change.',
    ...(action !== 'show' && !state.plugins.length ? [`Without the plugin, register ${APP_NAME} with Claude Code yourself (see the README).`] : []),
  ].join('\n');
}

/** The claude.ai connectors the integrations take over (`replacesConnectors`), each with the integrations that do. */
export function replacedConnectors(integrations: Iterable<Integration>): Array<{ connector: string; by: string[] }> {
  const by = new Map<string, string[]>();
  for (const integration of integrations) {
    for (const connector of integration.replacesConnectors ?? []) by.set(connector, [...(by.get(connector) ?? []), integration.name]);
  }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([connector, names]) => ({ connector, by: names }));
}

/** Per integration, for `ptc integrations`: the connectors it takes over, none, or not said yet. */
export function describeReplaced(integrations: Iterable<Integration>): string {
  const lines = ['claude.ai connectors each integration takes over (replacesConnectors):'];
  for (const p of integrations) {
    const r = p.replacesConnectors;
    const how = p.replacesConnectorsDetected ? ` (detected: the same URL; "${CLI_NAME} integrations replaces ${p.name} ..." overrides it)` : '';
    lines.push(`  ${p.name}: ${r === undefined ? `not set; "${CLI_NAME} integrations replaces ${p.name} <connector>..." sets it (--none for none)` : r.length ? r.join(', ') + how : 'none'}`);
  }
  return lines.join('\n');
}

/** `Grafana Cloud (by grafana-test), Atlassian MCP (by rovo)`. */
export const listReplaced = (replaced: ReturnType<typeof replacedConnectors>): string =>
  replaced.map((r) => `${r.connector} (by ${r.by.join(', ')})`).join(', ');
