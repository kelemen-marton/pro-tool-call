/**
 * `ptc overview`: every integration Claude Code and Claude Desktop can use on this computer, and how each is reached.
 * One row per variant (a way to reach one service); the variants of one service form a group, joined by the
 * integrations' `replacesConnectors`. The compact view keeps one row per group, naming the variant that is active in
 * each client.
 *
 * Everything is read from local files, which are never changed (except stale `run/` records, see runtime.ts). Only
 * names and categories are shown: never a URL, command line, argument, environment value or header, as those can hold
 * secrets. Several of the files read are undocumented, so what can't be told is shown as `?`.
 */
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { activate, type Activation } from './activation.ts';
import { CONNECTORS_VARIABLE, connectorsRecordFile, isOff, PLUGIN_ID, readRecord } from './claude-connectors.ts';
import { configDir, defaultProfilesFile, setting } from './config.ts';
import { claudeDesktopDir, claudeJsonFile, home, isObject, isSelf, keys, readObject } from './connector-candidates.ts';
import { inlineId } from './environment-plugins.ts';
import { APP_NAME, CLI_NAME } from './meta.ts';
import { loadProfiles, type Integration, type Profiles } from './profiles.ts';
import { cleanName, runningServers, type Installation, type RunRecord } from './runtime.ts';
import { oneLine } from './text.ts';

export type Client = 'code' | 'desktop';
export const CLIENTS: readonly Client[] = ['code', 'desktop'];
/** `n/a`: the variant doesn't exist in that client. */
export type State = 'on' | 'off' | 'standby' | '?' | 'n/a';
export type VariantType = 'A2A agent' | 'A2A agent over MCP' | 'MCP server' | 'skill';
export type Location = 'remote' | 'local';

export interface Variant {
  /** The group (service) it belongs to. */
  group: string;
  name: string;
  type: VariantType;
  location: Location;
  /** `via PTC [default]`, `direct: claude.ai`, `direct: plugin data`, … */
  connection: string;
  via: 'ptc' | 'direct';
  state: Record<Client, State>;
}

export interface CompactRow {
  name: string;
  type: VariantType;
  location: Location;
  cells: Record<Client, { text: string; duplicate: boolean; state: State }>;
}

export interface Overview {
  /** The folder whose project servers the Claude Code column covers. */
  project?: string;
  variants: Variant[];
  notes: string[];
}

const MAX_VARIANTS = 500;
const MAX_DIR_ENTRIES = 200;
const CLAUDE_AI_PREFIX = 'claude.ai ';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (isObject(v) ? v : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const codeDir = (env: NodeJS.ProcessEnv): string => env['CLAUDE_CONFIG_DIR'] || join(home(env), '.claude');

async function dirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).slice(0, MAX_DIR_ENTRIES);
}
const exists = (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

/** Remote when the entry names a URL (or an http/sse transport), else local (a command). */
const locationOf = (entry: Json): Location => (typeof entry['url'] === 'string' || ['http', 'sse', 'streamable-http'].includes(String(entry['type'])) ? 'remote' : 'local');

/** An MCP server entry that runs Pro-Tool-Call itself: `ptc`, `pro-tool-call`, `npx pro-tool-call@…`, or its `dist/index.js`. */
export function runsPtc(entry: Json): boolean {
  const words = [entry['command'], ...strings(entry['args'])].filter((w): w is string => typeof w === 'string');
  return words.some((w) => {
    const name = basename(w.replace(/\\/g, '/'));
    return name === 'ptc' || name === APP_NAME || new RegExp(`^${APP_NAME}@`).test(w) || new RegExp(`[\\\\/]${APP_NAME}[\\\\/]dist[\\\\/]index\\.js$`).test(w);
  });
}

/** A Pro-Tool-Call installation: the plugin, the Desktop extension, or a plain MCP server entry. */
interface PtcInstallation {
  installation: Installation;
  client: Client;
  /** Where it is configured, for notes. */
  where: string;
  state: State;
  /** `PTC_ENV`, `PTC_PROFILES`, `PTC_ENABLED` and `PTC_DEFAULT_ENV` as its configuration sets them (unset: not set there). */
  env: Json;
}

const MAX_INSTALLATIONS = 10;
const ENV_KEYS = [...['ENV', 'ENABLED', 'PROFILES'].flatMap((k) => [`PTC_${k}`, `A2A_BRIDGE_${k}`]), 'PTC_DEFAULT_ENV'];

/**
 * The Pro-Tool-Call settings an installation's configuration sets: strings only. A profile file is taken only from the
 * user's own settings, never from a project's (a cloned repository's `.mcp.json` could name any file).
 */
function ptcEnv(raw: unknown, userLevel: boolean): Json {
  const out: Json = {};
  for (const key of ENV_KEYS) {
    const value = obj(raw)[key];
    if (typeof value === 'string' && (userLevel || !key.endsWith('PROFILES'))) out[key] = value;
  }
  return out;
}

const clientOf = (name: string | undefined): Client | undefined =>
  name === undefined ? undefined : /claude-code/i.test(name) ? 'code' : /claude/i.test(name) ? 'desktop' : undefined;

interface Sources {
  env: NodeJS.ProcessEnv;
  project?: string;
  code?: Json;
  settings: Json;
  desktop: string;
}

/** Collects every variant. `records` are the running servers (runtime.ts); `project` the folder for Claude Code. */
export async function collectOverview(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; project?: string; records?: RunRecord[]; skills?: boolean } = {},
): Promise<Overview> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const records = options.records ?? (await runningServers(env));
  const src: Sources = {
    env,
    ...(options.project ? { project: options.project } : {}),
    ...(await readObject(claudeJsonFile(env)).then((code) => (code ? { code } : {}))),
    settings: (await readObject(join(codeDir(env), 'settings.json'))) ?? {},
    desktop: claudeDesktopDir(env, platform),
  };
  const variants: Variant[] = [];
  const notes: string[] = [];
  const installations: PtcInstallation[] = [];
  // The connectors each PTC variant takes over, for grouping.
  const replaces = new Map<Variant, string[]>();
  const add = (v: Omit<Variant, 'group'>): void => {
    if (variants.length < MAX_VARIANTS) variants.push({ ...v, group: v.name });
  };
  const none: Record<Client, State> = { code: 'n/a', desktop: 'n/a' };

  // The folder's settings, which win over the user's, and what any of them denies or the folder has switched off.
  const folderSettings = src.project
    ? await Promise.all(['settings.json', 'settings.local.json'].map(async (f) => (await readObject(join(src.project!, '.claude', f))) ?? {}))
    : [];
  const projectEntry = src.project ? obj(obj(src.code?.['projects'])[src.project]) : {};
  const disabled = new Set(strings(projectEntry['disabledMcpServers']));
  const denied = new Set(
    [src.settings, ...folderSettings].flatMap((s) => (Array.isArray(s['deniedMcpServers']) ? s['deniedMcpServers'] : []).map((e) => obj(e)['serverName'])),
  );
  const isBlocked = (server: string): boolean => disabled.has(server) || denied.has(server);

  // claude.ai connectors, as far as Claude Code has connected them. Their switches are the account's, known here only
  // from the last /pro-tool-call:connectors hide: it switches off every one, or with exceptions all but those it keeps.
  const switches = await readRecord(connectorsRecordFile(env));
  const mode = switches.mode;
  const switchedOff = mode === 'hide' && switches.turnedOff.length > 0;
  const lower = (names: string[]): Set<string> => new Set(names.map((n) => n.toLowerCase()));
  const kept = mode === 'hide' && switches.scope === 'keepExceptions' ? lower(switches.kept) : undefined;
  const recordedOff = lower(switches.denied);
  const hidden = isOff(obj(src.settings['env'])[CONNECTORS_VARIABLE]);
  for (const raw of strings(src.code?.['claudeAiMcpEverConnected'])) {
    const name = cleanName(raw.startsWith(CLAUDE_AI_PREFIX) ? raw.slice(CLAUDE_AI_PREFIX.length) : raw);
    if (!name || isSelf(name)) continue;
    let state: State = switchedOff ? 'off' : '?';
    if (kept?.has(name.toLowerCase())) state = 'on';
    // Neither kept nor switched off then: new since.
    else if (kept && !recordedOff.has(name.toLowerCase())) state = '?';
    const code = isBlocked(CLAUDE_AI_PREFIX + name) ? 'off' : state;
    add({ name, type: 'MCP server', location: 'remote', connection: 'direct: claude.ai', via: 'direct', state: { code, desktop: state } });
  }
  if (kept?.size && variants.some((v) => v.state.desktop === 'on')) {
    notes.push('claude.ai connectors (on): as the last connector switch left them; one you switched in the app since is not known here.');
  }
  if (variants.some((v) => v.state.desktop === '?')) {
    notes.push(
      `claude.ai connectors (?): Claude Desktop (its Code tab too) follows your account's switches, which only the app shows; ${CONNECTORS_VARIABLE} is ${hidden ? 'false, so Claude Code in a terminal loads none' : 'not false, so Claude Code in a terminal loads them'}.`,
    );
  }

  // Claude Code's own servers: the user's, the project's, and the project's .mcp.json.
  const codeServers = (servers: unknown, connection: string, state: (name: string) => State, where: string, userLevel: boolean): void => {
    for (const [raw, entry] of Object.entries(obj(servers))) {
      const name = cleanName(raw);
      if (!name || !isObject(entry)) continue;
      const s = isBlocked(raw) ? 'off' : state(raw);
      if (runsPtc(entry)) installations.push({ installation: 'plain', client: 'code', where: `${where} "${name}"`, state: s, env: ptcEnv(entry['env'], userLevel) });
      else add({ name, type: 'MCP server', location: locationOf(entry), connection, via: 'direct', state: { ...none, code: s } });
    }
  };
  codeServers(src.code?.['mcpServers'], 'direct: Claude Code', () => 'on', 'Claude Code server', true);
  if (src.project) {
    codeServers(projectEntry['mcpServers'], 'direct: project', () => 'on', 'project server', false);
    const enabledJson = new Set(strings(projectEntry['enabledMcpjsonServers']));
    const disabledJson = new Set(strings(projectEntry['disabledMcpjsonServers']));
    const all = projectEntry['enableAllProjectMcpServers'] === true || src.settings['enableAllProjectMcpServers'] === true;
    const mcpJson = await readObject(join(src.project, '.mcp.json'));
    codeServers(mcpJson?.['mcpServers'], 'direct: .mcp.json', (n) => (disabledJson.has(n) ? 'off' : enabledJson.has(n) || all ? 'on' : '?'), '.mcp.json server', false);
  }

  // Plugins: their MCP servers and skills, on while the plugin is enabled.
  const enabledPlugins: Json = Object.assign({}, ...[src.settings, ...folderSettings].map((s) => obj(s['enabledPlugins'])));
  const registry = obj((await readObject(join(codeDir(env), 'plugins', 'installed_plugins.json')))?.['plugins']);
  for (const [id, installs] of Object.entries(registry).slice(0, MAX_DIR_ENTRIES)) {
    const state: State = enabledPlugins[id] === true ? 'on' : 'off';
    if (id === PLUGIN_ID) {
      const options = obj(obj(obj(src.settings['pluginConfigs'])[id])['options']);
      installations.push({
        installation: 'plugin',
        client: 'code',
        where: 'the plugin',
        state,
        env: ptcEnv({ PTC_DEFAULT_ENV: options['environment'], PTC_PROFILES: options['profiles'] }, true),
      });
      continue;
    }
    const path = Array.isArray(installs) ? obj(installs[0])['installPath'] : undefined;
    if (typeof path === 'string') await pluginContents(path, id.split('@')[0] ?? id, { ...none, code: state }, add, isBlocked, options.skills);
  }
  // Plugins synced from the claude.ai organization (undocumented): marked in use while Claude loads them. Claude
  // Desktop's Code sessions get them under another id (see environment-plugins.ts), so each has two switches.
  const halfOff: string[] = [];
  for (const org of await dirs(join(codeDir(env), 'plugins', 'synced'))) {
    for (const dir of await dirs(join(codeDir(env), 'plugins', 'synced', org))) {
      const path = join(codeDir(env), 'plugins', 'synced', org, dir);
      const name = cleanName((await readObject(join(path, '.claude-plugin', 'plugin.json')))?.['name']) ?? dir;
      if (name === APP_NAME) continue;
      const [terminal, app] = [enabledPlugins[`${name}@synced`], enabledPlugins[inlineId(name)]];
      let code: State = terminal === true || (await exists(join(path, '.in_use'))) ? 'on' : '?';
      // Its @inline entry also counts in a terminal while there is no @synced one.
      if ((terminal ?? app) === false) code = app === false ? 'off' : '?';
      if (terminal === false && app !== false) halfOff.push(cleanName(name) ?? '?');
      await pluginContents(path, name, { code, desktop: '?' }, add, isBlocked, options.skills);
    }
  }
  if (halfOff.length) {
    notes.push(`Plugins switched off for terminal sessions only (Claude Desktop's Code tab still loads them): ${halfOff.join(', ')}. "${CLI_NAME} environments apply" switches an environment's plugins for both.`);
  }
  if (options.skills !== false) {
    // The user's own skills; a folder holding a plugin is one (with its own switch in enabledPlugins).
    for (const dir of await dirs(join(codeDir(env), 'skills'))) {
      const path = join(codeDir(env), 'skills', dir);
      if (dir === 'synced') {
        for (const org of await dirs(path)) {
          const listed = (await readObject(join(path, org, 'manifest.json')))?.['skills'];
          for (const skill of (Array.isArray(listed) ? listed : []).slice(0, MAX_DIR_ENTRIES)) {
            const name = cleanName(obj(skill)['name']);
            if (name) add({ name, type: 'skill', location: 'local', connection: 'direct: claude.ai skill', via: 'direct', state: { code: '?', desktop: '?' } });
          }
        }
      } else if (await exists(join(path, '.claude-plugin', 'plugin.json'))) {
        const id = Object.keys(enabledPlugins).find((k) => k.split('@')[0] === dir);
        await pluginContents(path, dir, { ...none, code: id && enabledPlugins[id] === true ? 'on' : 'off' }, add, isBlocked, true);
      } else if (await exists(join(path, 'SKILL.md'))) {
        const name = cleanName(dir);
        if (name) add({ name, type: 'skill', location: 'local', connection: 'direct: skills folder', via: 'direct', state: { ...none, code: 'on' } });
      }
    }
  }

  // Claude Desktop: its config file's servers and its extensions.
  for (const [raw, entry] of Object.entries(obj((await readObject(join(src.desktop, 'claude_desktop_config.json')))?.['mcpServers']))) {
    const name = cleanName(raw);
    if (!name || !isObject(entry)) continue;
    if (runsPtc(entry)) installations.push({ installation: 'plain', client: 'desktop', where: `Claude Desktop server "${name}"`, state: 'on', env: ptcEnv(entry['env'], true) });
    else add({ name, type: 'MCP server', location: locationOf(entry), connection: 'direct: Desktop', via: 'direct', state: { ...none, desktop: 'on' } });
  }
  for (const id of await dirs(join(src.desktop, 'Claude Extensions'))) {
    const manifest = await readObject(join(src.desktop, 'Claude Extensions', id, 'manifest.json'));
    if (!manifest) continue;
    const settings = await readObject(join(src.desktop, 'Claude Extensions Settings', `${id}.json`));
    const state: State = settings?.['isEnabled'] === true ? 'on' : settings?.['isEnabled'] === false ? 'off' : '?';
    if (manifest['name'] === APP_NAME) {
      const config = obj(settings?.['userConfig']);
      installations.push({ installation: 'extension', client: 'desktop', where: 'the Desktop extension', state, env: ptcEnv({ PTC_DEFAULT_ENV: config['environment'], PTC_PROFILES: config['profiles'] }, true) });
      continue;
    }
    const name = cleanName(manifest['display_name']) ?? cleanName(manifest['name']);
    if (name) add({ name, type: 'MCP server', location: 'local', connection: 'direct: extension', via: 'direct', state: { ...none, desktop: state } });
  }

  // Pro-Tool-Call's own integrations, per installation, in the environment each loads.
  const loaded = new Map<string, Promise<Profiles>>();
  const unused = [...records];
  const shellEnv = setting(env, 'ENV');
  const codeEnv = obj(src.settings['env']);
  if (installations.length > MAX_INSTALLATIONS) notes.push(`Only the first ${MAX_INSTALLATIONS} of ${installations.length} ${APP_NAME} installations are shown.`);
  for (const inst of installations.slice(0, MAX_INSTALLATIONS)) {
    const recordAt = unused.findIndex((r) => r.installation === inst.installation && (clientOf(r.client) ?? inst.client) === inst.client);
    const record = recordAt >= 0 ? unused.splice(recordAt, 1)[0] : undefined;
    // A variable in the entry's own env replaces an inherited one; the plugin's and the extension's option is only a default.
    const fromConfig = setting(inst.env as NodeJS.ProcessEnv, 'ENV', { installationDefault: false }).value;
    const configDefault = setting(inst.env as NodeJS.ProcessEnv, 'ENV').value;
    // Claude Code passes its settings' env, and its own environment, to the servers it starts.
    const inherited = inst.client === 'code' ? (setting(codeEnv as NodeJS.ProcessEnv, 'ENV').value ?? shellEnv.value) : undefined;
    if (!record && !fromConfig && inst.client === 'code' && !setting(codeEnv as NodeJS.ProcessEnv, 'ENV').value && shellEnv.value) {
      notes.push(`${inst.where}: environment from this shell's ${shellEnv.variable}, assuming Claude Code starts with the same.`);
    }
    // The plugin and the extension take the profile file from their option only; a plain launch also from the shell.
    const shellFile = inst.installation === 'plain' ? setting(env, 'PROFILES').value : undefined;
    const file = record?.profilesFile ?? setting(inst.env as NodeJS.ProcessEnv, 'PROFILES').value ?? shellFile ?? defaultProfilesFile(configDir(env));
    let profiles: Profiles;
    try {
      if (!loaded.has(file)) loaded.set(file, loadProfiles(file));
      profiles = await loaded.get(file)!;
    } catch {
      // Not the error's text: it can quote the file, which a project's settings may have chosen.
      notes.push(`${inst.where}: its profile file can't be read; "${CLI_NAME} integrations" says why.`);
      continue;
    }
    const environment = record ? record.environment : (fromConfig ?? inherited ?? configDefault);
    const enabled = setting(inst.env as NodeJS.ProcessEnv, 'ENABLED').value;
    const activation: Activation = activate(profiles, {
      ...(environment ? { PTC_ENV: environment } : {}),
      ...(enabled ? { PTC_ENABLED: enabled } : {}),
    });
    const standby = record ? record.standby : mode === 'show';
    // Servers from 0.13 follow the saved mode as it changes; older ones only at their next start.
    const next = record && record.standby !== (mode === 'show') ? (mode === 'show' ? ' (standby in new sessions)' : ' (loads again in new sessions)') : '';
    if (activation.disabled) notes.push(`${inst.where}: loads nothing (${oneLine(activation.disabled, 200)}).`);
    const label = [
      `via PTC [${activation.environment ?? 'all'}`,
      file !== defaultProfilesFile(configDir(env)) ? ` @ ${cleanName(basename(file)) ?? 'profile'}` : '',
      ']',
      inst.installation === 'plain' ? '' : ` ${inst.installation}`,
      record ? next : ' (not running)',
    ].join('');
    const state: State = inst.state !== 'on' ? inst.state : standby ? 'standby' : 'on';
    for (const p of activation.profiles.integrations.values()) {
      if (variants.length >= MAX_VARIANTS) break;
      const variant: Variant = { group: p.name, name: p.name, type: typeOf(p), location: p.local ? 'local' : 'remote', connection: label, via: 'ptc', state: { ...none, [inst.client]: state } };
      variants.push(variant);
      if (p.replacesConnectors?.length) replaces.set(variant, p.replacesConnectors);
    }
  }
  if (variants.length >= MAX_VARIANTS) notes.push(`Only the first ${MAX_VARIANTS} are shown.`);
  // How each running server chose its environment, where something is off (names only; see runtime.ts).
  const warned = new Set<string>();
  for (const r of records) {
    for (const warning of r.warnings ?? []) {
      const note = `Session ${r.session ?? `(process ${r.pid})`}${r.claudeEnvironment ? ` in "${r.claudeEnvironment}"` : ''}: ${oneLine(warning, 300)}.`;
      if (!warned.has(note) && warned.size < 20) notes.push(note);
      warned.add(note);
    }
  }
  group(variants, replaces);
  return { ...(src.project ? { project: src.project } : {}), variants: sortVariants(variants), notes };
}

function typeOf(p: Integration): VariantType {
  if (p.local || p.mcpMode === 'plain') return 'MCP server';
  return p.mcpTools ? 'A2A agent over MCP' : 'A2A agent';
}

/** A plugin's MCP servers (`plugin.json` or `.mcp.json`) and skills (`skills/<name>/SKILL.md`). */
async function pluginContents(path: string, plugin: string, state: Record<Client, State>, add: (v: Omit<Variant, 'group'>) => void, isBlocked: (server: string) => boolean, skills = true): Promise<void> {
  const label = `direct: plugin ${cleanName(plugin, 64) ?? '?'}`;
  const manifest = (await readObject(join(path, '.claude-plugin', 'plugin.json'))) ?? {};
  const mcpJson = (await readObject(join(path, '.mcp.json'))) ?? {};
  const servers = { ...obj(isObject(mcpJson['mcpServers']) ? mcpJson['mcpServers'] : mcpJson), ...obj(manifest['mcpServers']) };
  for (const [raw, entry] of Object.entries(servers)) {
    const name = cleanName(raw);
    if (name && isObject(entry) && !runsPtc(entry)) add({ name, type: 'MCP server', location: locationOf(entry), connection: label, via: 'direct', state: isBlocked(`plugin:${plugin}:${raw}`) ? { ...state, code: 'off' } : state });
  }
  if (!skills) return;
  for (const dir of await dirs(join(path, 'skills'))) {
    const name = cleanName(dir);
    if (name && (await exists(join(path, 'skills', dir, 'SKILL.md')))) add({ name, type: 'skill', location: 'local', connection: label, via: 'direct', state });
  }
}

/**
 * Joins variants into groups: a PTC integration with the connectors in its `replacesConnectors` (and with itself in
 * other installations), and direct variants of the same name. A group is named after a direct variant it holds (a
 * connector's name, as the user sees it), else after the integration.
 */
function group(variants: Variant[], replaces: ReadonlyMap<Variant, string[]>): void {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let root = k;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(k, root);
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  // Same-named direct variants are one service (a server configured twice); an integration joins a connector only
  // through its replacesConnectors, never by its name.
  const key = (v: Variant | string): string => (typeof v === 'string' ? `direct:${v.toLowerCase()}` : `${v.via}:${v.name.toLowerCase()}`);
  for (const v of variants) {
    find(key(v));
    for (const c of replaces.get(v) ?? []) union(key(c), key(v));
  }
  const names = new Map<string, { name: string; direct: boolean }>();
  for (const v of variants) {
    const root = find(key(v));
    const current = names.get(root);
    if (!current || (!current.direct && v.via === 'direct')) names.set(root, { name: v.name, direct: v.via === 'direct' });
  }
  for (const v of variants) v.group = names.get(find(key(v)))!.name;
}

/** Services first, skills last; by name within each; in a group, direct variants before PTC's. */
function sortVariants(variants: Variant[]): Variant[] {
  const rank = (v: Variant): number => (v.type === 'skill' ? 1 : 0);
  return variants.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.group.localeCompare(b.group, undefined, { sensitivity: 'base' }) ||
      a.group.localeCompare(b.group) ||
      (a.via === b.via ? 0 : a.via === 'direct' ? -1 : 1) ||
      a.name.localeCompare(b.name) ||
      a.connection.localeCompare(b.connection),
  );
}

/** One row per group: in each client, the variant that is active there (two or more: a duplicate). */
export function compact(variants: readonly Variant[]): CompactRow[] {
  const groups = new Map<string, Variant[]>();
  for (const v of variants) groups.set(v.group, [...(groups.get(v.group) ?? []), v]);
  return [...groups].map(([name, members]) => {
    const cells = {} as CompactRow['cells'];
    for (const client of CLIENTS) {
      const here = members.filter((m) => m.state[client] !== 'n/a');
      const of = (s: State): Variant[] => here.filter((m) => m.state[client] === s);
      const labels = (vs: Variant[]): string => [...new Set(vs.map((v) => v.connection))].join(' + ');
      const on = of('on');
      const unknown = of('?');
      const standby = of('standby');
      const duplicate = new Set(on.map((v) => v.connection)).size > 1;
      let text: string;
      let state: State;
      if (!here.length) [text, state] = ['—', 'n/a'];
      else if (on.length) [text, state] = [`${duplicate ? '⚠ ' : ''}${labels(on)}${unknown.length ? ` + ? ${labels(unknown)}` : ''}`, 'on'];
      else if (unknown.length) [text, state] = [`? ${labels(unknown)}`, '?'];
      else if (standby.length) [text, state] = [`standby (${labels(standby)})`, 'standby'];
      else [text, state] = ['off', 'off'];
      cells[client] = { text, duplicate, state };
    }
    const lead = members.find((m) => CLIENTS.some((c) => m.state[c] === 'on')) ?? members[0]!;
    return { name, type: lead.type, location: lead.location, cells };
  });
}
