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
  const unknown = [];
  const memo = new Map();
  const chosen = (current) => {
    const done = memo.get(current);
    if (done) return done;
    const list = typeof current === 'string' ? current : current.select;
    const included = new Set(typeof current === 'string' ? [] : current.from.flatMap((from) => [...chosen(from)]));
    const excluded = new Set();
    for (const raw of list.split(',')) {
      const item = raw.trim();
      if (!item) continue;
      const out = item.startsWith('!');
      const want = (out ? item.slice(1) : item).trim().toLowerCase();
      const hits = plugins.filter((p) => (want.includes('@') ? p.id.toLowerCase() === want : p.name.toLowerCase() === want));
      if (!hits.length && !unknown.includes(item)) unknown.push(item);
      for (const p of hits) (out ? excluded : included).add(p.id);
    }
    for (const id of excluded) included.delete(id);
    memo.set(current, included);
    return included;
  };
  const on = chosen(selector);
  const enabled = {};
  for (const p of plugins) {
    enabled[p.id] = p.name === 'pro-tool-call' || on.has(p.id);
    if (p.id.endsWith('@synced')) enabled[`${p.name}@inline`] = enabled[p.id];
  }
  return { enabled, unknown };
}

const joinSelectors = (...parts) => [...new Set(parts.flatMap((p) => (typeof p === 'string' ? p : '').split(',')).map((item) => item.trim()).filter(Boolean))].join(', ');

/**
 * An environment's plugins selector after those it extends, as resolveEnvironment in src/profiles.ts builds it: with
 * several parents, { from: [their selectors], select: its own }; undefined when none it extends says.
 */
export function environmentPlugins(environments, name) {
  const memo = new Map();
  const resolve = (current, depth) => {
    if (memo.has(current)) return memo.get(current);
    const definition = isObject(environments) ? environments[current] : undefined;
    if (!isObject(definition) || depth > 10) return undefined;
    const own = typeof definition.plugins === 'string' ? definition.plugins : undefined;
    const parents = typeof definition.extends === 'string' ? [definition.extends] : Array.isArray(definition.extends) ? definition.extends.filter((p) => typeof p === 'string') : [];
    let result;
    if (parents.length <= 1) {
      const inherited = parents.length ? resolve(parents[0], depth + 1) : undefined;
      if (isObject(inherited)) result = { from: inherited.from, select: joinSelectors(inherited.select, own) };
      else if (inherited !== undefined || own !== undefined) result = joinSelectors(inherited, own);
    } else {
      const from = parents.map((p) => resolve(p, depth + 1)).filter((p) => p !== undefined);
      if (from.length || own !== undefined) result = { from, select: joinSelectors(own) };
    }
    memo.set(current, result);
    return result;
  };
  return resolve(name, 0);
}

/** The plugins whose entry in the folder's settings.local.json differs from the selector's choice. */
export async function pluginDrift(env, folder, selector) {
  const choice = choosePlugins(selector, await installedPlugins(env));
  const settings = (await readObject(join(folder, '.claude', 'settings.local.json'))) ?? {};
  const current = isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
  return Object.entries(choice.enabled).filter(([id, on]) => current[id] !== on).map(([id]) => id);
}
