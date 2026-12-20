/**
 * The MCP servers Claude Code's plugins bring, read from the plugins' own manifests and never changed, and which of
 * them are copies of a server an integration relays (see docs/design/keep-connectors-and-plugin-gating.md).
 *
 * Plugins come from two places: Claude Code's registry (`plugins/installed_plugins.json`, each with its
 * `installPath`) and the plugins Claude syncs from the user's account (`plugins/synced/<id>/<id>/`). A plugin
 * declares its servers in `.claude-plugin/plugin.json` (`mcpServers`: an object, or a path to a file inside the
 * plugin) or in `.mcp.json` at its root, as `{ "mcpServers": { "<server>": { "url" | "command", ... } } }`. Claude
 * Code names each one `plugin:<plugin>:<server>`.
 */
import { readdir, realpath } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { claudeConfigDir } from './claude-connectors.ts';
import { isObject, readObject } from './connector-candidates.ts';
import { APP_NAME } from './meta.ts';
import type { Integration } from './profiles.ts';

export interface PluginServer {
  plugin: string;
  server: string;
  /** For a remote server. */
  url?: string;
  /** For a local one. */
  command?: string;
  args?: string[];
}

/** Plugin and server names as Claude Code uses them in a server's name. */
export const PLUGIN_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** `<plugin>:<server>`, as `replacesPluginServers` names a server. */
export const PLUGIN_SERVER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PLUGINS = 200;
const MAX_SERVERS = 500;

/** Claude Code's name for the server, as `deniedMcpServers` matches it. */
export const serverId = (s: Pick<PluginServer, 'plugin' | 'server'>): string => `plugin:${s.plugin}:${s.server}`;

/** The plugin folders: the registry's install paths, then the synced plugins. */
async function pluginRoots(env: NodeJS.ProcessEnv): Promise<string[]> {
  const dir = join(claudeConfigDir(env), 'plugins');
  const roots: string[] = [];
  const registry = await readObject(join(dir, 'installed_plugins.json'));
  const plugins = isObject(registry?.['plugins']) ? registry['plugins'] : {};
  for (const installs of Object.values(plugins)) {
    const first: unknown = Array.isArray(installs) ? installs[0] : undefined;
    if (isObject(first) && typeof first['installPath'] === 'string') roots.push(first['installPath']);
  }
  const synced = join(dir, 'synced');
  for (const outer of await readdir(synced, { withFileTypes: true }).catch(() => [])) {
    if (!outer.isDirectory()) continue;
    for (const inner of await readdir(join(synced, outer.name), { withFileTypes: true }).catch(() => [])) {
      if (inner.isDirectory()) roots.push(join(synced, outer.name, inner.name));
    }
  }
  return roots.slice(0, MAX_PLUGINS);
}

/** A file the manifest names, only if it stays inside the plugin's folder (links resolved). */
async function inside(root: string, path: string): Promise<string | undefined> {
  try {
    const realRoot = await realpath(root);
    const file = await realpath(resolve(root, path));
    return file.startsWith(realRoot + sep) ? file : undefined;
  } catch {
    return undefined;
  }
}

async function declaredServers(root: string): Promise<{ plugin: string; servers: Record<string, unknown> } | undefined> {
  const manifest = await readObject(join(root, '.claude-plugin', 'plugin.json'));
  const plugin = manifest?.['name'];
  if (typeof plugin !== 'string' || !PLUGIN_PART.test(plugin)) return undefined;
  let declared: unknown = manifest?.['mcpServers'];
  if (typeof declared === 'string') {
    const file = await inside(root, declared);
    declared = file ? await readObject(file) : undefined;
  } else if (declared === undefined) declared = await readObject(join(root, '.mcp.json'));
  if (!isObject(declared)) return undefined;
  const servers = isObject(declared['mcpServers']) ? declared['mcpServers'] : declared;
  return { plugin, servers };
}

/** Every server the installed and synced plugins declare, each `plugin:<plugin>:<server>` once. */
export async function pluginServers(env: NodeJS.ProcessEnv = process.env): Promise<PluginServer[]> {
  const found: PluginServer[] = [];
  const seen = new Set<string>();
  for (const root of await pluginRoots(env)) {
    const declared = await declaredServers(root);
    if (!declared) continue;
    for (const [server, spec] of Object.entries(declared.servers)) {
      if (found.length >= MAX_SERVERS) return found;
      if (!PLUGIN_PART.test(server) || !isObject(spec)) continue;
      const entry: PluginServer = { plugin: declared.plugin, server };
      if (typeof spec['url'] === 'string') entry.url = spec['url'];
      else if (typeof spec['command'] === 'string') {
        entry.command = spec['command'];
        entry.args = Array.isArray(spec['args']) ? spec['args'].filter((a): a is string => typeof a === 'string') : [];
      } else continue;
      if (seen.has(serverId(entry))) continue;
      seen.add(serverId(entry));
      found.push(entry);
    }
  }
  return found;
}

/** A URL as servers are compared: scheme, host and path, without a trailing slash; undefined if it isn't one. */
export function urlKey(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
}

const RUNNERS = new Set(['npx', 'uvx', 'bunx', 'pnpx']);
/**
 * A local server as servers are compared: for a package runner (`npx -y pkg@1.2`), the runner and the package without
 * its version; otherwise the program's name and its arguments.
 */
export function commandKey(command: string, args: readonly string[]): string {
  const program = basename(command).replace(/\.(cmd|exe)$/i, '');
  if (RUNNERS.has(program)) {
    const pkg = args.find((a) => !a.startsWith('-'));
    if (pkg) return `${program} ${pkg.replace(/(.)@[^@/]*$/, '$1')}`;
  }
  return [program, ...args].join(' ');
}

/** The URLs and commands an integration reaches its server or sites at. */
export function integrationKeys(integration: Integration): Set<string> {
  const keys = new Set<string>();
  const add = (raw: string | undefined) => {
    const key = raw ? urlKey(raw) : undefined;
    if (key) keys.add(key);
  };
  add(integration.mcpTools?.url);
  add(integration.url);
  add(integration.endpoint?.url);
  for (const site of integration.namedSites?.values() ?? []) add(site.url);
  if (integration.local) keys.add(commandKey(integration.local.command, integration.local.args));
  return keys;
}

const serverKey = (s: PluginServer): string | undefined => (s.url ? urlKey(s.url) : s.command ? commandKey(s.command, s.args ?? []) : undefined);

export interface ReplacedPluginServer {
  /** `plugin:<plugin>:<server>`. */
  id: string;
  /** The integrations that relay it. */
  by: string[];
  /** Matched by URL or command, or named in `replacesPluginServers`. */
  how: 'detected' | 'set';
}

/**
 * The plugin servers the integrations relay: per integration, those its `replacesPluginServers` names when set
 * (`[]` for none), else those whose URL or command matches its own.
 */
export function replacedPluginServers(integrations: Iterable<Integration>, servers: readonly PluginServer[]): ReplacedPluginServer[] {
  const out = new Map<string, ReplacedPluginServer>();
  const add = (id: string, by: string, how: ReplacedPluginServer['how']) => {
    const entry = out.get(id);
    if (!entry) out.set(id, { id, by: [by], how });
    else {
      if (!entry.by.includes(by)) entry.by.push(by);
      if (how === 'set') entry.how = 'set';
    }
  };
  for (const integration of integrations) {
    if (integration.replacesPluginServers) {
      for (const name of integration.replacesPluginServers) add(`plugin:${name}`, integration.name, 'set');
      continue;
    }
    const keys = integrationKeys(integration);
    for (const server of servers) {
      // Pro-Tool-Call's own plugin is never a copy.
      if (server.plugin === APP_NAME) continue;
      const key = serverKey(server);
      if (key && keys.has(key)) add(serverId(server), integration.name, 'detected');
    }
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}
