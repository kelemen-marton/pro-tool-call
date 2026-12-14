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
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configDir } from './config.ts';
import { APP_NAME, CLI_NAME, DISPLAY_NAME } from './meta.ts';
import type { Integration } from './profiles.ts';
import { connectorCandidates, numberedCandidates } from './connector-candidates.ts';

export const CONNECTORS_VARIABLE = 'ENABLE_CLAUDEAI_MCP_SERVERS';
/** The plugin as this repository's marketplace (`.claude-plugin/marketplace.json`) installs it. */
export const PLUGIN_ID = `${APP_NAME}@${APP_NAME}`;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export type ConnectorsMode = 'hide' | 'show' | 'keep';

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
  /** Account connectors that `/pro-tool-call:connectors hide` switched off, by id. */
  turnedOff: string[];
  recordFile: string;
}

/** The saved mode and the switched-off account connectors, in Pro-Tool-Call's config folder. */
export const connectorsRecordFile = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'claude-connectors.json');
const MAX_RECORDED = 100;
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

interface ConnectorsRecord {
  mode?: ConnectorsMode;
  turnedOff: string[];
}

async function readRecord(file: string): Promise<ConnectorsRecord> {
  const record = await readJson(file, {}).catch(() => ({}) as Json);
  const mode = MODE_NAMES.find((m) => m === record['mode']);
  return { ...(mode ? { mode } : {}), turnedOff: recordedNames(record) };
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
  return { settingsFile, hidden, keptOn, plugins, mode, turnedOff: record.turnedOff, recordFile };
}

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

/** Saves the mode, and the account connectors switched off (`off`) or back on, keeping the others. */
export async function recordConnectors(mode: ConnectorsMode, off: readonly string[], on: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const file = connectorsRecordFile(env);
  const record = await readRecord(file);
  const back = new Set(on.map(connectorId));
  const names = [...new Set([...record.turnedOff, ...off.map(connectorId)])].filter((n) => !back.has(n));
  if (names.length > MAX_RECORDED) throw new Error(`at most ${MAX_RECORDED} connectors can be recorded`);
  if (record.mode === mode && JSON.stringify(names) === JSON.stringify(record.turnedOff)) return false;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeJson(file, { mode, turnedOff: names });
  return true;
}

/**
 * Sets Claude Code's settings for a mode: the variable (false for `hide`, true for `keep`, removed for `show`), and
 * the Pro-Tool-Call plugin enabled in every mode (on `show`, it stands by).
 */
export async function setConnectors(mode: ConnectorsMode | boolean, env: NodeJS.ProcessEnv = process.env): Promise<{ state: ConnectorsState; changed: boolean }> {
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
  const before = JSON.stringify(settings);

  if (mode === 'show') delete vars[CONNECTORS_VARIABLE];
  else vars[CONNECTORS_VARIABLE] = mode === 'hide' ? 'false' : 'true';
  for (const id of await installedPlugins(dir)) enabled[id] = true;

  const next: Json = { ...settings };
  if (Object.keys(vars).length) next['env'] = vars;
  else delete next['env'];
  if (Object.keys(enabled).length) next['enabledPlugins'] = enabled;
  const changed = JSON.stringify(next) !== before;
  if (changed) await writeJson(settingsFile, next);
  return { state: await connectorsState(env), changed };
}

const MODES: Record<ConnectorsMode, string> = {
  hide: `${DISPLAY_NAME} instead of the claude.ai connectors`,
  show: `the claude.ai connectors; ${DISPLAY_NAME} on standby, its integrations hidden`,
  keep: `${DISPLAY_NAME} and the claude.ai connectors`,
};

export function describeConnectors(state: ConnectorsState): string {
  const lines = [
    `Mode: ${state.mode} (${MODES[state.mode]})`,
    `claude.ai connectors in new Claude Code sessions in a terminal: ${state.hidden ? `hidden (${CONNECTORS_VARIABLE}=false)` : state.keptOn ? `shown (${CONNECTORS_VARIABLE}=true)` : 'shown'}`,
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

const USAGE = 'Usage: claude-connectors hide [--turned-off <connector-id>...] | show [--turned-on <connector-id>...] | keep [--turned-on <connector-id>...] | status [--json] | list [--json]';

/** Splits `--turned-off a b --turned-on c` (each flag takes the names after it). */
function parseNames(args: string[]): { off: string[]; on: string[]; json: boolean } {
  const out = { off: [] as string[], on: [] as string[], json: false };
  let into: string[] | undefined;
  for (const arg of args) {
    if (arg === '--turned-off') into = out.off;
    else if (arg === '--turned-on') into = out.on;
    else if (arg === '--json') {
      out.json = true;
      into = undefined;
    } else if (into) into.push(arg);
    else throw new Error(USAGE);
  }
  return out;
}

export async function claudeConnectorsCommand(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const [action = 'status', ...extra] = args;
  if (action === 'list') {
    if (extra.some((a) => a !== '--json')) throw new Error(USAGE);
    const candidates = await connectorCandidates(env);
    if (extra.length) return JSON.stringify(candidates);
    return candidates.length
      ? `Connectors and MCP servers on this computer, for replacesConnectors (claude.ai ones as far as Claude Code has connected them):\n${numberedCandidates(candidates)}`
      : "No connectors or MCP servers found in Claude Code's or Claude Desktop's files; use the names in Claude's + menu.";
  }
  if (!['hide', 'show', 'keep', 'status'].includes(action)) throw new Error(USAGE);
  const { off, on, json } = parseNames(extra);
  if (action === 'status') {
    if (off.length || on.length) throw new Error(USAGE);
    const state = await connectorsState(env);
    return json ? JSON.stringify({ mode: state.mode, turnedOff: state.turnedOff, plugins: state.plugins, settingsFile: state.settingsFile }) : describeConnectors(state);
  }
  if (json || (action === 'hide' && on.length) || (action !== 'hide' && off.length)) throw new Error(USAGE);
  const recorded = await recordConnectors(action as ConnectorsMode, off, on, env);
  const { state, changed } = await setConnectors(action as ConnectorsMode, env);
  return [
    describeConnectors(state),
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
    lines.push(`  ${p.name}: ${r === undefined ? `not set; "${CLI_NAME} integrations replaces ${p.name} <connector>..." sets it (no names for none)` : r.length ? r.join(', ') : 'none'}`);
  }
  return lines.join('\n');
}

/** `Grafana Cloud (by grafana-test), Atlassian MCP (by rovo)`. */
export const listReplaced = (replaced: ReturnType<typeof replacedConnectors>): string =>
  replaced.map((r) => `${r.connector} (by ${r.by.join(', ')})`).join(', ');
