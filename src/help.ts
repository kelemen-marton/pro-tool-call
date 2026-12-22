/** The CLI's help page: commands, MCP tools, files and environment variables. */
import type { Config } from './config.ts';
import { CLI_NAME, DESCRIPTION, DISPLAY_NAME, REPOSITORY_URL, VERSION } from './meta.ts';

/** The MCP tools the server registers, in order; a test keeps this in step with server.ts. */
export const TOOLS: ReadonlyArray<{ name: string; params: string; summary: string }> = [
  {
    name: 'ask_agent',
    params: 'message, agent?, target?, site?, skill?, input?, contextId?, taskId?',
    summary: 'Send a message to an agent and wait for the answer.',
  },
  { name: 'list_agents', params: '', summary: 'Integrations (A2A agents with their skill names, MCP servers, local servers) with their sites, sign-in state and account.' },
  {
    name: 'list_agent_tasks',
    params: 'agent?, site?, unfinished?, refresh?, limit?',
    summary: 'Conversations this client started (kept across restarts), with their tasks\' current state.',
  },
  { name: 'get_agent_skills', params: 'agent?, target?', summary: "An agent's skills, with input schemas where published." },
  { name: 'get_agent_task', params: 'taskId, agent?, target?, site?, wait?, history?', summary: 'Check a task, optionally waiting until it settles or with its messages.' },
  { name: 'cancel_agent_task', params: 'taskId, agent?, target?, site?', summary: 'Cancel a running task.' },
  { name: 'forget_agent_conversation', params: 'contextId? | finished?, agent?, site?', summary: 'Remove saved conversations from the list (the agent keeps its tasks).' },
];

/** Registered only with an MCP server integration that can take sites, for clients that can ask the user. */
const SITE_TOOLS: typeof TOOLS = [
  { name: 'add_site', params: 'agent, label, url, description?, aliases?, tags?', summary: 'Add a named site to an MCP server integration, once you confirm (only where one can take sites and the client can ask you).' },
  { name: 'remove_site', params: 'agent, site', summary: 'Remove a site added with add_site, and its sign-in, once you confirm.' },
];

const ENV: ReadonlyArray<[string, string]> = [
  ['PTC_PROFILES', 'profile file (default: <config dir>/integrations.json, or agents.json from before; missing = Rovo only)'],
  ['PTC_CREDENTIALS_DIR', 'saved sign-ins (default: <config dir>/credentials)'],
  ['PTC_USER_SITES', 'sites added by the user (default: <config dir>/user-sites.json)'],
  ['PTC_ENABLED', 'false loads no integrations (default: true)'],
  ['PTC_ENV', "the profile environment to load, or all for every integration (default: default, else every integration); a session's override wins over it, and it wins over the profile's claudeEnvironments entry"],
  ['PTC_CALLBACK_PORT', 'OAuth loopback port (default: 33418)'],
  ['PTC_ASK_TIMEOUT_MS', 'how long ask_agent waits (default: 180000)'],
  ['PTC_REQUEST_TIMEOUT_MS', 'per HTTP request (default: 120000)'],
  ['PTC_LOGIN_TIMEOUT_MS', 'browser sign-in (default: 300000)'],
  ['PTC_CARD_TTL_MS', 'how long an agent card is reused (default: 3600000)'],
  ['PTC_SESSIONS_FILE', 'saved conversations (default: <credentials dir>/_sessions.json)'],
  ['PTC_SESSION_TITLES', 'save the first 80 characters of each conversation as its title; 0 turns it off (default: on)'],
  ['PTC_DEFAULT_ENV', 'environment used when PTC_ENV is not set; the plugin and the extension pass their option here'],
  ['PTC_DEFAULT_LOG_PAYLOADS', 'request logging when PTC_LOG_PAYLOADS is not set; the plugin and the extension pass their option here'],
  ['PTC_LOG_PAYLOADS', 'log every request sent to an agent, without credentials, to stderr (default: off, or on with "logPayloads": true in the profile file)'],
  ['PTC_LOCAL_SERVERS', 'on Windows, 1 allows local servers from the profile file (default: off)'],
  ['PTC_INSTALLATION', 'set by the plugin (plugin) and the Claude Desktop extension (extension), for overview (default: plain)'],
  ['PTC_SECRET_*', 'secrets named by profiles (clientSecretEnv, valueEnv)'],
  ['XDG_CONFIG_HOME', 'base of the config dir (default: ~/.config)'],
  ['A2A_BRIDGE_*', 'the names before the rename, read when the PTC_ one is not set (none for PTC_DEFAULT_*; a secret only under the name the profile gives)'],
];

/** Widest left column; a longer entry gets a line of its own, with its description on the next line. */
const MAX_LEFT = 40;

const table = (rows: ReadonlyArray<[string, string]>, indent = '  '): string => {
  const width = Math.max(...rows.map(([left]) => left.length).filter((length) => length <= MAX_LEFT));
  return rows
    .map(([left, right]) =>
      left.length > width ? `${indent}${left}\n${indent}${' '.repeat(width + 2)}${right}` : `${indent}${left.padEnd(width)}  ${right}`,
    )
    .join('\n');
};

/** The help page; `config` adds the paths actually in use. */
export function helpText(config?: Config): string {
  const commands: Array<[string, string]> = [
    ['[serve]', 'run the MCP server on stdio (what MCP clients start)'],
    ['init', 'write a starter profile file (the Rovo agent and the terminal clients list); never overwrites one'],
    ['integrations [list]', 'list the configured integrations (A2A agents, MCP servers, local servers), their sites, the environments, and the command line of each local server per environment; agents is the same command'],
    ['integrations add <name> [--description <text>] [--replaces <connector>]... [--var NAME=value]... [--secret-var NAME=PTC_SECRET_...]... [--cwd <folder>] [--replace] [--yes] -- <command> [args...]', 'add a local MCP server to the profile file (shown, then written after you confirm; the old file is kept as .bak). Without --replaces it asks which claude.ai connectors it takes over'],
    ['integrations replaces <name> [<connector>... | --none] [--yes]', "[Claude] set the connectors and MCP servers an integration takes over (asks, listing them, when none are named)"],
    ['instances add <integration> (<name> | --environment <env>) [--var ...] [--secret-var ...] [--cwd <folder>] [--no-inherit-args] [--replace] [--yes] [-- args...]', "add a named instance of a local server, or an environment's own"],
    ['environments [list]', 'the environments, the claudeEnvironments entries and the saved Claude Desktop environments, with any warnings'],
    ['environments use "<Claude environment>" (<env> | --clear) [--yes]', "[Claude Desktop] choose the environment for sessions started from a Claude Desktop saved environment that sets no PTC_ENV (a PTC_ENV wins, with a warning when they differ; the profile's claudeEnvironments; shown, then written after you confirm; the old file is kept as .bak). Open sessions switch live"],
    ['environments use --session (<env> | --clear) [--session-id <id>]', "[Claude Desktop] choose the environment for this Claude session only, over everything else (found through CLAUDE_CODE_HOST_SESSION_ID; --session-id from a terminal). Its server switches live; /pro-tool-call:environment runs it"],
    ['environments which [--session-id <id>] [--json]', '[Claude Desktop] how the environment of this session is chosen, step by step: session override, PTC_ENV, Claude environment, the Environment option, default, everything'],
    ['environments apply [<folder>] [--env <env>] [--session-id <id>] [--yes]', "[Claude] write the environment's plugins (its \"plugins\") into the folder's .claude/settings.local.json (enabledPlugins), for Claude Code to load: the environment `which` resolves, or --env; shown, then written after you confirm; the old file is kept as .bak. Then /reload-plugins"],
    ['login [integration] [--site <host>]', 'sign in ahead of time; --site signs in to one site, and adds it if new (logout --site first to sign in to it again)'],
    ['logout [integration] [--site <host>]', 'forget saved sign-ins (all of the integration\'s sites without --site)'],
    ['sites add <integration> <label> --url <url> [--description <text>] [--alias <a>]... [--tag <t>]...', 'add a named site to a plain MCP integration (saved in the user sites file)'],
    ['sites remove <integration> <label>', 'remove a site added with sites add or add_site, and its sign-in'],
    ['claude-connectors hide [--all | --keep-exceptions] | show | keep | status [--json]', "[Claude] use Pro-Tool-Call's integrations instead of your claude.ai account's connectors (hide), the connectors with Pro-Tool-Call on standby (show), or both (keep); hide --keep-exceptions leaves on the profile's keepConnectors, such as connectors Pro-Tool-Call can't relay (a plain hide keeps the scope of the last one); in Claude Desktop's Code tab, /pro-tool-call:connectors switches the account's connectors too (edits Claude Code's settings.json)"],
    ['claude-connectors list [--json] [--refresh]', "[Claude] the claude.ai connectors and the Claude Code and Claude Desktop MCP servers on this computer, to name in replacesConnectors (the account's connectors as claude mcp list gave them within a day; --refresh lists them again)"],
    ['overview [--compact] [--json | --markdown] [--project <folder>] [--no-skills]', "[Claude] every integration Claude Code and Claude Desktop can use here (claude.ai connectors, MCP servers, plugins, skills, Pro-Tool-Call's integrations per installation and environment), how each is reached and whether it is on; --compact keeps one row per service, naming the variant active in each client (read only)"],
    ['help, --help, -h', 'show this help'],
    ['--version, -v', 'print the version'],
  ];
  const files: Array<[string, string]> = config
    ? [
        ['profiles', config.profilesFile],
        ['credentials', config.credentialsDir],
        ['user sites', config.userSitesFile],
      ]
    : [];
  return [
    `${DISPLAY_NAME} ${VERSION}: ${DESCRIPTION}`,
    '',
    `Usage: ${CLI_NAME} <command> [options]`,
    '',
    'Commands:',
    table(commands.map(([c, d]) => [c, d])),
    '',
    '[Claude]: works with Claude Code and Claude Desktop only. [Claude Desktop]: needs Claude Desktop\'s Code tab; tested on macOS, untested on Windows and Linux (environments which shows the other steps anywhere). Everything else works with any MCP client.',
    '',
    '[integration] defaults to the default integration (Rovo without a profile file). <host> is a site such as abc.atlassian.net.',
    '',
    'MCP tools (used from an MCP client such as Claude):',
    [...TOOLS, ...SITE_TOOLS].map((t) => `  ${t.name}(${t.params})\n      ${t.summary}`).join('\n'),
    ...(files.length ? ['', 'Files:', table(files)] : []),
    '',
    'Environment:',
    table(ENV),
    '',
    `Documentation: ${REPOSITORY_URL}#readme`,
  ].join('\n');
}
