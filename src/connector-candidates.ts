/**
 * The names an integration's `replacesConnectors` can take: the claude.ai connectors and local MCP servers that Claude
 * Code and Claude Desktop show on this computer, read from their own files and never changed.
 *
 * - claude.ai connectors: `claudeAiMcpEverConnected` in Claude Code's `.claude.json` (each one Claude Code has
 *   connected, as "claude.ai <name>"). Undocumented and possibly incomplete, so these are hints: any name is accepted.
 * - Claude Code's MCP servers: `mcpServers` in `.claude.json`, the user's and each project's.
 * - Claude Desktop's: `mcpServers` in `claude_desktop_config.json`, and the installed extensions' display names.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { APP_NAME, DISPLAY_NAME } from './meta.ts';
import { UNSAFE_NAME_CHARS } from './text.ts';

export type CandidateSource = 'claude.ai' | 'Claude Code' | 'Claude Desktop';
export interface Candidate {
  name: string;
  source: CandidateSource;
}

/** Bigger files are skipped: `.claude.json` holds every project's history and can grow. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_CANDIDATES = 200;
/** How Claude Code names a claude.ai connector among its MCP servers, and so in `deniedMcpServers`. */
export const CLAUDE_AI_PREFIX = 'claude.ai ';
export const DENY_KEY = 'deniedMcpServers';

export const home = (env: NodeJS.ProcessEnv): string => env['HOME'] || env['USERPROFILE'] || homedir();
/** Claude Code keeps `.claude.json` in `CLAUDE_CONFIG_DIR` when that is set, else in the home folder. */
export const claudeJsonFile = (env: NodeJS.ProcessEnv = process.env): string => join(env['CLAUDE_CONFIG_DIR'] || home(env), '.claude.json');
export function claudeDesktopDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return join(home(env), 'Library', 'Application Support', 'Claude');
  if (platform === 'win32') return join(env['APPDATA'] || join(home(env), 'AppData', 'Roaming'), 'Claude');
  return join(env['XDG_CONFIG_HOME'] || join(home(env), '.config'), 'Claude');
}

export async function readObject(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    // Only regular files: a pipe or a device (as a symlink can make one) would never end.
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const keys = (v: unknown): string[] => (isObject(v) ? Object.keys(v) : []);
/** A name as `replacesConnectors` takes it: one line, 1–100 characters. */
const usable = (name: string): boolean => name.length > 0 && name.length <= 100 && !UNSAFE_NAME_CHARS.test(name);
/** Pro-Tool-Call itself is never a candidate. */
export const isSelf = (name: string): boolean => [APP_NAME, DISPLAY_NAME].some((n) => n.toLowerCase() === name.toLowerCase()) || name.startsWith(`plugin:${APP_NAME}:`);

/** The claude.ai connectors named in the settings' `deniedMcpServers`, by anyone. */
export function deniedNames(settings: Record<string, unknown>): string[] {
  const list = settings[DENY_KEY];
  if (!Array.isArray(list)) return [];
  return list.flatMap((e) => (isObject(e) && typeof e['serverName'] === 'string' && e['serverName'].startsWith(CLAUDE_AI_PREFIX) ? [e['serverName'].slice(CLAUDE_AI_PREFIX.length)] : []));
}

/** Those the user's Claude Code settings deny; empty when the file can't be read. */
export const deniedConnectors = async (env: NodeJS.ProcessEnv = process.env): Promise<string[]> =>
  deniedNames((await readObject(join(env['CLAUDE_CONFIG_DIR'] || join(home(env), '.claude'), 'settings.json'))) ?? {});

/** The candidates, claude.ai connectors first, each name once per source. */
export async function connectorCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<Candidate[]> {
  const found: Candidate[] = [];
  const seen = new Set<string>();
  const add = (source: CandidateSource, names: Iterable<string>) => {
    for (const raw of names) {
      if (found.length >= MAX_CANDIDATES) return;
      const name = raw.trim();
      const key = `${source}\0${name}`;
      if (usable(name) && !isSelf(name) && !seen.has(key)) {
        seen.add(key);
        found.push({ name, source });
      }
    }
  };
  const code = await readObject(claudeJsonFile(env));
  if (code) {
    const connected = Array.isArray(code['claudeAiMcpEverConnected']) ? code['claudeAiMcpEverConnected'] : [];
    add('claude.ai', connected.filter((n): n is string => typeof n === 'string').map((n) => (n.startsWith(CLAUDE_AI_PREFIX) ? n.slice(CLAUDE_AI_PREFIX.length) : n)));
    add('Claude Code', keys(code['mcpServers']));
    for (const project of Object.values(isObject(code['projects']) ? code['projects'] : {})) if (isObject(project)) add('Claude Code', keys(project['mcpServers']));
  }
  const desktop = claudeDesktopDir(env, platform);
  add('Claude Desktop', keys((await readObject(join(desktop, 'claude_desktop_config.json')))?.['mcpServers']));
  const extensions = await readdir(join(desktop, 'Claude Extensions'), { withFileTypes: true }).catch(() => []);
  const manifests = await Promise.all(
    extensions
      .filter((e) => e.isDirectory())
      .slice(0, MAX_CANDIDATES)
      .map((e) => readObject(join(desktop, 'Claude Extensions', e.name, 'manifest.json'))),
  );
  for (const manifest of manifests) {
    const name = manifest?.['display_name'] ?? manifest?.['name'];
    if (typeof name === 'string' && manifest?.['name'] !== APP_NAME) add('Claude Desktop', [name]);
  }
  return found;
}

/** `1. Grafana Cloud (claude.ai)` per line. */
export const numberedCandidates = (candidates: readonly Candidate[]): string =>
  candidates.map((c, i) => `${String(i + 1).padStart(3)}. ${c.name} (${c.source})`).join('\n');

/**
 * What the user typed when asked: names or candidate numbers, comma-separated (`11, Dropbox`); blanks dropped,
 * each name once. A number outside the list is refused rather than taken as a name.
 */
export function pickConnectors(answer: string, candidates: readonly Candidate[]): string[] {
  const names: string[] = [];
  for (const part of answer.split(',').map((s) => s.trim()).filter(Boolean)) {
    let name = part;
    if (/^\d+$/.test(part)) {
      const picked = candidates[Number(part) - 1];
      if (!picked) throw new Error(`There is no candidate ${part}; give a number from 1 to ${candidates.length}, or a name`);
      name = picked.name;
    }
    if (!names.includes(name)) names.push(name);
  }
  return names;
}
