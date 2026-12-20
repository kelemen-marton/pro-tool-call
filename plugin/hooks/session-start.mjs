// Pro-Tool-Call plugin's SessionStart hook: says which connector mode is in effect and, unless it is `hide`, has
// Claude offer to switch to it. It changes nothing itself: only `/pro-tool-call:connectors` (or
// `pro-tool-call claude-connectors`) does, so the user decides when.
//
// The mode is saved in claude-connectors.json in Pro-Tool-Call's config folder by the last hide, show or keep:
// - hide: Pro-Tool-Call's integrations instead of the claude.ai connectors;
// - show: the claude.ai connectors, with Pro-Tool-Call on standby (its integrations hidden);
// - keep: both.
// Before the first of them, ENABLE_CLAUDEAI_MCP_SERVERS in Claude Code's settings tells: false is hide, another
// value keep, and none no mode yet. A hide with scope keepExceptions leaves the profile's keepConnectors on and denies
// the others by name; the hook names the kept ones and flags connectors Claude Code has connected since, which are
// neither kept nor denied yet.
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultAppDir, environmentCheck } from './environment.mjs';
import { pluginDrift } from './plugins.mjs';

export const VARIABLE = 'ENABLE_CLAUDEAI_MCP_SERVERS';
const MODES = ['hide', 'show', 'keep'];
const COMMAND = '/pro-tool-call:connectors';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isOff = (value) => value === false || (typeof value === 'string' && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase()));
const isSet = (value) => value !== undefined && value !== null && String(value).trim() !== '';

/** Claude Code's `.claude.json` grows with its project history, so the cap is generous; anything larger is skipped. */
const MAX_READ = 64 * 1024 * 1024;

async function readObject(file) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_READ) return {};
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Pro-Tool-Call's config folder, as the CLI finds it (the folder from before the rename while only that exists). */
function configDir(env) {
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const dir = join(base, 'pro-tool-call');
  const legacy = join(base, 'a2a-bridge-for-mcp-clients');
  return !existsSync(dir) && existsSync(legacy) ? legacy : dir;
}

const claudeDir = (env) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const PREFIX = 'claude.ai ';
const names = (value) => (Array.isArray(value) ? value.filter((n) => typeof n === 'string' && n.length > 0 && n.length <= 100) : []);
/** Connector names for a message: visible characters only, at most 20. */
const shown = (list) => list.slice(0, 20).map((n) => n.replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, '')).join(', ') + (list.length > 20 ? ', …' : '');

/**
 * For a hide that keeps exceptions: the kept connectors, and those Claude Code has connected (`.claude.json`) that
 * are neither kept nor denied in its settings. Undefined for any other mode or scope.
 */
export async function keptConnectors(env = process.env) {
  const record = await readObject(join(configDir(env), 'claude-connectors.json'));
  if (record.mode !== 'hide' || record.scope !== 'keepExceptions') return undefined;
  const kept = names(record.kept);
  // Nothing kept: the variable hides every connector, as with --all.
  if (!kept.length) return undefined;
  const settings = await readObject(join(claudeDir(env), 'settings.json'));
  const denied = (Array.isArray(settings.deniedMcpServers) ? settings.deniedMcpServers : [])
    .map((e) => (isObject(e) && typeof e.serverName === 'string' && e.serverName.startsWith(PREFIX) ? e.serverName.slice(PREFIX.length) : undefined))
    .filter(Boolean);
  const code = await readObject(join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), '.claude.json'));
  const covered = new Set([...kept, ...denied].map((n) => n.toLowerCase()));
  const uncovered = names(code.claudeAiMcpEverConnected)
    .map((n) => (n.startsWith(PREFIX) ? n.slice(PREFIX.length) : n))
    .filter((n) => !covered.has(n.toLowerCase()));
  return { kept, uncovered: [...new Set(uncovered)] };
}

/** The connector mode in effect: the saved one, else what Claude Code's settings say, else undefined. */
export async function currentMode(env = process.env) {
  const record = await readObject(join(configDir(env), 'claude-connectors.json'));
  if (MODES.includes(record.mode)) return record.mode;
  const settings = await readObject(join(claudeDir(env), 'settings.json'));
  const value = isObject(settings.env) ? settings.env[VARIABLE] : undefined;
  return isOff(value) ? 'hide' : isSet(value) ? 'keep' : undefined;
}

const MESSAGES = {
  hide: `Pro-Tool-Call's integrations are on and the claude.ai connectors are switched off (mode hide). ${COMMAND} show or keep turns them back on.`,
  show: `The claude.ai connectors are on and Pro-Tool-Call is on standby, its integrations hidden (mode show). ${COMMAND} hide switches back.`,
  keep: `Pro-Tool-Call's integrations and the claude.ai connectors are both on (mode keep). ${COMMAND} hide keeps only Pro-Tool-Call.`,
  none: `Pro-Tool-Call's integrations and the claude.ai connectors may both be on (no mode chosen yet). ${COMMAND} hide keeps only Pro-Tool-Call; show or keep picks the others.`,
};

const offer = (mode) =>
  `Pro-Tool-Call's connector mode is ${mode ?? 'not chosen yet'} (${MESSAGES[mode ?? 'none']}) ` +
  `Pro-Tool-Call offers mode hide at the start of each session that isn't in it: its integrations instead of the claude.ai connectors. ` +
  `At the start of your first reply, ask the user once, in one question, whether to switch to it now with ${COMMAND} hide. ` +
  `If they agree, run that command (with the Skill tool) before going on with their request. If they decline or don't answer, ` +
  `change nothing and leave the mode as it is; don't ask again in this session.`;

/**
 * Warnings about how this session's environment is chosen, and about the folder's plugins when the environment
 * chooses them, as one line; empty when there are none.
 */
async function environmentWarnings(env, appDir) {
  const check = await environmentCheck(env, configDir(env), appDir).catch(() => undefined);
  const warnings = [...(check?.warnings ?? [])];
  const folder = env.CLAUDE_PROJECT_DIR;
  if (check?.plugins !== undefined && folder) {
    const drift = await pluginDrift(env, folder, check.plugins).catch(() => []);
    if (drift.length) {
      warnings.push(
        `this folder's plugins differ from environment ${check.environment}'s (${drift.slice(0, 10).join(', ')}${drift.length > 10 ? ', …' : ''}): ` +
          `"npx -y pro-tool-call environments apply" writes them into .claude/settings.local.json, then /reload-plugins`,
      );
    }
  }
  if (!warnings.length) return '';
  return (
    `Pro-Tool-Call loads environment ${check.environment} (${check.chosenBy}), with warnings: ${warnings.join('; ')}. ` +
    `/pro-tool-call:environment which shows how it is chosen.`
  );
}

/**
 * The hook's output: the mode for the user and, unless it is hide, context that has Claude offer to switch; and any
 * warning about how the session's environment is chosen, for both.
 */
export async function sessionStartOutput(env = process.env, appDir = defaultAppDir(env)) {
  const mode = await currentMode(env);
  const warnings = await environmentWarnings(env, appDir);
  const keeping = mode === 'hide' ? await keptConnectors(env).catch(() => undefined) : undefined;
  const modeMessage = keeping
    ? `Pro-Tool-Call's integrations are on and the claude.ai connectors are switched off except ${keeping.kept.length ? shown(keeping.kept) : 'none'} (mode hide, keeping exceptions). ${COMMAND} show or keep turns them back on.`
    : MESSAGES[mode ?? 'none'];
  const uncovered = keeping?.uncovered.length
    ? `These claude.ai connectors are new since the last ${COMMAND} hide and still on: ${shown(keeping.uncovered)}. ${COMMAND} hide switches them off too.`
    : '';
  const context = [mode === 'hide' ? '' : offer(mode), warnings ? `${warnings} Mention this to the user once, briefly.` : '', uncovered ? `${uncovered} Mention this to the user once, briefly.` : '']
    .filter(Boolean)
    .join(' ');
  return {
    systemMessage: [modeMessage, uncovered, warnings].filter(Boolean).join(' '),
    suppressOutput: true,
    ...(context ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = await sessionStartOutput().catch((err) => ({ systemMessage: `Pro-Tool-Call could not read its connector mode: ${err.message}`, suppressOutput: true }));
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
