// Whether the project folder enables the Claude Code plugins its Pro-Tool-Call environment chooses (the environment's
// "plugins"), for the SessionStart hook. A small copy of src/environment-plugins.ts, as the plugin's hooks can't load
// the server's code; the tests keep the two in step. Read-only and best effort.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readObject(file) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return undefined;
    const value = JSON.parse(await readFile(file, 'utf8'));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** As installedPlugins in src/environment-plugins.ts. */
export async function installedPlugins(env = process.env) {
  const dir = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plugins');
  const ids = new Set();
  const registry = await readObject(join(dir, 'installed_plugins.json'));
  for (const id of Object.keys(isObject(registry?.plugins) ? registry.plugins : {})) if (PLUGIN_ID.test(id)) ids.add(id);
  const synced = join(dir, 'synced');
  for (const outer of await readdir(synced, { withFileTypes: true }).catch(() => [])) {
    if (!outer.isDirectory()) continue;
    for (const inner of await readdir(join(synced, outer.name), { withFileTypes: true }).catch(() => [])) {
      if (!inner.isDirectory()) continue;
      const name = (await readObject(join(synced, outer.name, inner.name, '.claude-plugin', 'plugin.json')))?.name;
      if (typeof name === 'string' && PLUGIN_ID.test(`${name}@synced`)) ids.add(`${name}@synced`);
    }
  }
  return [...ids].slice(0, 300).map((id) => ({ id, name: id.slice(0, id.indexOf('@')) }));
}

/** As choosePlugins in src/environment-plugins.ts. */
export function choosePlugins(selector, plugins) {
  const included = new Set();
  const excluded = new Set();
  const unknown = [];
  for (const raw of selector.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const out = item.startsWith('!');
    const want = (out ? item.slice(1) : item).trim().toLowerCase();
    const hits = plugins.filter((p) => (want.includes('@') ? p.id.toLowerCase() === want : p.name.toLowerCase() === want));
    if (!hits.length) unknown.push(item);
    for (const p of hits) (out ? excluded : included).add(p.id);
  }
  const enabled = {};
  for (const p of plugins) enabled[p.id] = p.name === 'pro-tool-call' || (included.has(p.id) && !excluded.has(p.id));
  return { enabled, unknown };
}

/** An environment's plugins selector after those it extends; undefined when none in the chain says. */
export function environmentPlugins(environments, name) {
  const parts = [];
  let seen = false;
  for (let depth = 0; name !== undefined && depth <= 10; depth++) {
    const definition = isObject(environments) ? environments[name] : undefined;
    if (!isObject(definition)) break;
    if (typeof definition.plugins === 'string') {
      seen = true;
      parts.unshift(definition.plugins);
    }
    name = typeof definition.extends === 'string' ? definition.extends : undefined;
  }
  return seen ? parts.filter((p) => p.trim()).join(', ') : undefined;
}

/** The plugins whose entry in the folder's settings.local.json differs from the selector's choice. */
export async function pluginDrift(env, folder, selector) {
  const choice = choosePlugins(selector, await installedPlugins(env));
  const settings = (await readObject(join(folder, '.claude', 'settings.local.json'))) ?? {};
  const current = isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
  return Object.entries(choice.enabled).filter(([id, on]) => current[id] !== on).map(([id]) => id);
}
