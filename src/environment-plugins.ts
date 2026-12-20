/**
 * An environment's `plugins`: which Claude Code plugins a project folder enables (see
 * docs/design/keep-connectors-and-plugin-gating.md). Only the client loads plugins, so `environments apply` writes the
 * choice into the folder's `.claude/settings.local.json` (`enabledPlugins`), which wins over the user's settings.
 *
 * The plugins are the ones in Claude Code's registry (`<name>@<marketplace>`) and those Claude syncs from the account
 * (`<name>@synced`). Claude Code's built-in plugins and the skills folder aren't managed. The selector names plugins
 * by name or full id, comma-separated, with `!` to leave one out; Pro-Tool-Call's own plugin always stays enabled.
 * `plugin/hooks/plugins.mjs` repeats the matching for the start-up check; the tests keep the two in step.
 */
import { copyFile, mkdir, open, readdir, rename, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { claudeConfigDir } from './claude-connectors.ts';
import { isObject, readObject } from './connector-candidates.ts';
import { APP_NAME } from './meta.ts';

export interface InstalledPlugin {
  id: string;
  name: string;
}

const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PLUGINS = 300;

/** The registry's plugins, then the synced ones, each id once. */
export async function installedPlugins(env: NodeJS.ProcessEnv = process.env): Promise<InstalledPlugin[]> {
  const dir = join(claudeConfigDir(env), 'plugins');
  const ids = new Set<string>();
  const registry = await readObject(join(dir, 'installed_plugins.json'));
  for (const id of Object.keys(isObject(registry?.['plugins']) ? registry['plugins'] : {})) if (PLUGIN_ID.test(id)) ids.add(id);
  const synced = join(dir, 'synced');
  for (const outer of await readdir(synced, { withFileTypes: true }).catch(() => [])) {
    if (!outer.isDirectory()) continue;
    for (const inner of await readdir(join(synced, outer.name), { withFileTypes: true }).catch(() => [])) {
      if (!inner.isDirectory()) continue;
      const name = (await readObject(join(synced, outer.name, inner.name, '.claude-plugin', 'plugin.json')))?.['name'];
      if (typeof name === 'string' && PLUGIN_ID.test(`${name}@synced`)) ids.add(`${name}@synced`);
    }
  }
  return [...ids].slice(0, MAX_PLUGINS).map((id) => ({ id, name: id.slice(0, id.indexOf('@')) }));
}

export interface PluginChoice {
  /** Every installed plugin, on or off. */
  enabled: Record<string, boolean>;
  /** Selector items that match no installed plugin. */
  unknown: string[];
}

/** What an environment's `plugins` selector turns on and off among the installed plugins. */
export function choosePlugins(selector: string, plugins: readonly InstalledPlugin[]): PluginChoice {
  const included = new Set<string>();
  const excluded = new Set<string>();
  const unknown: string[] = [];
  for (const raw of selector.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const out = item.startsWith('!');
    const want = (out ? item.slice(1) : item).trim().toLowerCase();
    const hits = plugins.filter((p) => (want.includes('@') ? p.id.toLowerCase() === want : p.name.toLowerCase() === want));
    if (!hits.length) unknown.push(item);
    for (const p of hits) (out ? excluded : included).add(p.id);
  }
  const enabled: Record<string, boolean> = {};
  for (const p of plugins) enabled[p.id] = p.name === APP_NAME || (included.has(p.id) && !excluded.has(p.id));
  return { enabled, unknown };
}

export const settingsLocalFile = (folder: string): string => join(folder, '.claude', 'settings.local.json');

/** The folder's `settings.local.json`, `{}` when there is none; refused when it isn't a JSON object. */
async function readSettings(file: string): Promise<{ settings: Record<string, unknown>; exists: boolean }> {
  const exists = await stat(file).then(
    (s) => s.isFile(),
    () => false,
  );
  if (!exists) return { settings: {}, exists };
  const settings = await readObject(file);
  if (!settings) throw new Error(`${file} is not a JSON object; fix it, then run this again`);
  if (settings['enabledPlugins'] !== undefined && !isObject(settings['enabledPlugins'])) throw new Error(`"enabledPlugins" in ${file} is not an object; fix it, then run this again`);
  return { settings, exists };
}

/** The plugins whose entry in the folder's `settings.local.json` differs from the choice, as `id: now -> wanted`. */
export async function pluginDrift(folder: string, choice: PluginChoice): Promise<string[]> {
  const { settings } = await readSettings(settingsLocalFile(folder));
  const current = (settings['enabledPlugins'] ?? {}) as Record<string, unknown>;
  return Object.entries(choice.enabled)
    .filter(([id, on]) => current[id] !== on)
    .map(([id, on]) => `${id}: ${current[id] === undefined ? 'not set' : String(current[id])} -> ${on}`);
}

export interface ApplyDeps {
  confirm: (question: string) => Promise<boolean>;
  show: (text: string) => void;
  yes?: boolean;
}

/**
 * Writes the choice into the folder's `settings.local.json`, keeping its other settings and the entries of plugins
 * the choice doesn't cover: shown first, written after confirmation, the previous file kept as `.bak`.
 */
export async function applyPlugins(folder: string, choice: PluginChoice, deps: ApplyDeps): Promise<boolean> {
  const file = settingsLocalFile(folder);
  const { settings, exists } = await readSettings(file);
  const changes = await pluginDrift(folder, choice);
  if (!changes.length) {
    deps.show(`${file} already enables the environment's plugins.`);
    return false;
  }
  deps.show([`In ${file}, enabledPlugins:`, ...changes.map((c) => `  ${c}`)].join('\n'));
  if (!deps.yes && !(await deps.confirm(`Write this change to ${file}?`))) {
    deps.show('Nothing was written.');
    return false;
  }
  const next = { ...settings, enabledPlugins: { ...(settings['enabledPlugins'] as Record<string, unknown> | undefined), ...choice.enabled } };
  await mkdir(join(folder, '.claude'), { recursive: true });
  if (exists) await copyFile(file, `${file}.bak`);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(temp, 'wx', 0o644);
  try {
    await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`);
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  deps.show(`Wrote ${file}${exists ? ` (the previous file is ${file}.bak)` : ''}. Run /reload-plugins in open sessions in this folder; new ones load the change.`);
  return true;
}
