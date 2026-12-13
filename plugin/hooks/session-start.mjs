// Pro-Tool-Call plugin's SessionStart hook. While the plugin is enabled, the connectors of the user's claude.ai
// account stay hidden in Claude Code: it sets ENABLE_CLAUDEAI_MCP_SERVERS=false in Claude Code's settings.json if
// that isn't set yet, and only ever sets it. `pro-tool-call claude-connectors show` removes it and disables the
// plugin; `keep` sets it to true, which this leaves alone. Claude Code reads the variable before this runs, so a
// change applies from the next session; the session's own environment says whether this one already started with
// the connectors hidden.
//
// Claude Desktop's Code tab attaches the account's connectors whatever the variable says. There, while they are
// to be hidden, this asks Claude to offer /pro-tool-call:connectors hide, which switches them off for the account.
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VARIABLE = 'ENABLE_CLAUDEAI_MCP_SERVERS';
const SHOW = '`npx -y pro-tool-call claude-connectors show` shows them again and disables the plugin; `keep` keeps both.';
const DESKTOP_CONTEXT =
  'Pro-Tool-Call is set to replace the claude.ai connectors (`claude-connectors hide`), but Claude Desktop attaches ' +
  'them whatever Claude Code\'s settings say. If session_connectors_status lists claude.ai connectors (kind "connector") ' +
  'that are not disabled, ask the user once, in your first reply, whether to switch them off for their account with ' +
  '/pro-tool-call:connectors hide (or keep both with /pro-tool-call:connectors keep). Switch nothing without a yes; ' +
  'if none are on, say nothing about it.';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isOff = (value) => value === false || (typeof value === 'string' && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase()));
const isSet = (value) => value !== undefined && value !== null && String(value).trim() !== '';

/** The hook's output: a message for the user and, in Claude Desktop while the connectors are to be hidden, context for Claude. */
export async function sessionStartOutput(env = process.env) {
  const result = await sessionStart(env, true);
  const desktop = env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop';
  return {
    systemMessage: result.message,
    suppressOutput: true,
    ...(desktop && result.hiding ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: DESKTOP_CONTEXT } } : {}),
  };
}

/** The message for the user, after setting the variable in settings.json if needed (with `detail`, also whether it hides them). */
export async function sessionStart(env = process.env, detail = false) {
  const done = (message, hiding = false) => (detail ? { message, hiding } : message);
  const file = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
  const hiddenNow = isOff(env[VARIABLE]);
  let settings = {};
  try {
    settings = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') return done(`Pro-Tool-Call could not read ${file} (${err.message}), so it left the claude.ai connectors as they are.`);
  }
  if (!isObject(settings) || (settings.env !== undefined && !isObject(settings.env))) {
    return done(`Pro-Tool-Call left the claude.ai connectors as they are: ${file} has no "env" object it could add ${VARIABLE} to.`);
  }
  const value = settings.env?.[VARIABLE];
  if (!isOff(value) && isSet(value)) {
    return done('Pro-Tool-Call and your claude.ai connectors are both on (`claude-connectors keep`); `hide` keeps only Pro-Tool-Call.');
  }
  const hiddenInFile = isOff(value);
  if (!hiddenInFile) {
    const mode = await stat(file).then((s) => s.mode & 0o777, () => 0o600);
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ ...settings, env: { ...settings.env, [VARIABLE]: 'false' } }, null, 2)}\n`, { mode, flag: 'wx' });
      await rename(temporary, file);
    } catch (err) {
      await rm(temporary, { force: true });
      throw err;
    }
  }
  if (hiddenNow) return done(`Your claude.ai connectors are hidden while Pro-Tool-Call is on. ${SHOW}`, true);
  return done(`Pro-Tool-Call hides your claude.ai connectors from your next Claude Code session (${VARIABLE}=false in ${file}); this one still has them. ${SHOW}`, true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = await sessionStartOutput().catch((err) => ({ systemMessage: `Pro-Tool-Call could not check the claude.ai connectors: ${err.message}`, suppressOutput: true }));
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
