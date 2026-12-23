# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.18.1] - 2026-12-23

### Changed

- When registering as an OAuth client, Pro-Tool-Call says it is a native application (`application_type`), as the MCP authorization spec requires; `web` with an https callback.
- The background `claude mcp list` no longer gets the `PTC_SECRET_*` variables.
- Tool descriptions say that a long task can be waited for in several `get_agent_task` calls, and that signing out and adding integrations have no tool on purpose. `ptc help` lists `add_site` and `remove_site`.
- `/pro-tool-call:environment apply` works: it shows what would change, then applies it once you agree.
- The plugin's and the extension's *Agent profiles* option is called *Profile file*, as in the README.
- README, SECURITY.md, the help page and the design notes were checked against the code and corrected.

### Fixed

- `environments apply` also switches the plugins synced from your account for Claude Desktop's Code tab. The app loads them as `<name>@inline`, so those an environment leaves out were off only in a terminal. Run it once more in each folder; the start-up message and `environments which` say where it is needed.
- The `connectors` prompt changes Claude Code's settings as `claude-connectors` does. It dropped the record of the connectors and plugin servers a `hide` had denied, so they stayed denied for good, and it ignored `keepConnectors`. If `deniedMcpServers` in Claude Code's `settings.json` still holds such entries after using the prompt, remove them by hand.
- `overview` shows connectors kept by `hide --keep-exceptions` as on, servers denied in Claude Code's settings as off (they are no duplicates), and follows the folder's own plugin settings.

## [0.18.0] - 2026-12-22

### Added

- Pro-Tool-Call has a published OAuth identity (a Client ID Metadata Document at `https://pro-tool-call.frontesa.io/oauth-client.json`) and uses it for new sign-ins where the authorization server supports it, instead of registering a client. The MCP authorization spec now prefers this and deprecates dynamic client registration. If the document can't be fetched or doesn't list the callback URL, Pro-Tool-Call registers dynamically as before. Existing sign-ins are unchanged. `auth.clientRegistration: "dynamic"` always registers; to use your own document, set its URL as `clientId`. Each such sign-in asks for the consent screen, so an approval given for one integration never silently covers another. Versions before 0.18 refuse a profile file that contains `clientRegistration`.

### Fixed

- When a sign-in can't be renewed because the authorization server is down, busy or unreachable, it is kept and the call fails with that reason. Before, a browser sign-in opened and replaced it.

### Security

- An authorization response without its issuer (`iss`) is refused when the server's metadata says it always includes it (RFC 9207), so a code can't be passed off as another server's.

## [0.17.3] - 2026-12-22

### Security

- Errors from a sign-in server no longer quote its answer, only the HTTP status and the OAuth error code. A server that repeated the request in an error, or answered with something other than JSON, could put a refresh token, client secret or access token into the log or an error message.
- Tokens, client secrets and API keys that a server repeats in an error are replaced with `***` in error messages and in the log, for every integration and for local servers' own output.

## [0.17.2] - 2026-12-22

### Fixed

- `claude-connectors hide --keep-exceptions` no longer lets connectors back in that an earlier run denied. Claude Code leaves denied connectors out of `claude mcp list`, so the daily refresh dropped them from the saved list and the next `hide` removed their entries from `deniedMcpServers`. A refresh now keeps denied connectors as last listed, and `hide` denies again those it denied before.

## [0.17.1] - 2026-12-22

### Changed

- Plain-mode tools with an input schema of up to 64 KB are forwarded (32 KB before), and output schemas up to the same size are kept. GitBook's largest tools, such as the one that edits page content, are 33 to 44 KB and were left out.

## [0.17.0] - 2026-12-22

### Added

- An environment's new `defaultSites` (`{ "<integration>": "<site>" }`) replaces a plain-mode integration's `defaultSite` while that environment is loaded, for calls without `bridge_site`. Each site must be one of the integration's sites and selected by the environment; the profile is refused otherwise. It is inherited through `extends`, the environment's own entry winning; with several parents, the first in `extends` order that sets one wins. An inherited entry for a site the environment leaves out is dropped. Changing only the default site keeps the integration's connections. The server instructions and `list_agents` name the default site and the environment that set it (the instructions now name the default for hostname sites too); `ptc integrations`, `ptc environments` and `environments which` list each environment's default sites.

### Fixed

- OAuth discovery for remote MCP servers follows the MCP authorization spec: it reads the `resource_metadata` URL from the endpoint's 401 `WWW-Authenticate` header first (same origin only), then tries the RFC 9728 path-suffixed well-known URL, then the one at the origin root. A redirect from the URL the 401 names is not followed, and a document there or at the root that is for another resource is passed over. The endpoint is asked alongside the path-suffixed URL, so this adds little time. Servers that publish their protected-resource metadata only at the root or at the URL their 401 names, such as GitBook's (`https://mcp.gitbook.com/mcp`), no longer fail with "Could not discover OAuth endpoints".

## [0.16.0] - 2026-12-20

### Added

- An environment's `extends` can list several environments, as in `"extends": ["app-dev", "web"]`. It starts from the union of what each selects and enables (`select` and `plugins`), each integration, site and plugin once: one parent's `!x` doesn't drop what another selects, and the environment's own `!x` applies to the union. Own instances: the parents', a later one replacing an earlier one's, then the environment's own. A shared grandparent (a diamond) is allowed; loops, a parent named twice and chains deeper than 10 are refused. `ptc integrations` and `ptc environments` list every parent.

## [0.15.1] - 2026-12-20

### Fixed

- `${workspaceFolder}` is filled again for local servers that don't set `relay.roots`, from the client's roots. Since 0.13.0 it was always left out ("the client gave no workspace folder") and the client was never asked, so servers such as `@modelcontextprotocol/server-filesystem ${workspaceFolder}` failed to start.
- A local server's start asks the client for its workspace folder only when its command line uses `${workspaceFolder}`, saving the others a round trip of up to 10 seconds.

## [0.15.0] - 2026-12-20

### Added

- `claude-connectors hide --keep-exceptions` (and `/pro-tool-call:connectors hide --keep-exceptions`) leaves on the claude.ai connectors listed in the profile's new top-level `keepConnectors`, for connectors Pro-Tool-Call can't relay, such as Claude Docs and Claude Data. In a terminal it denies the other connectors by name in Claude Code's `deniedMcpServers` instead of setting `ENABLE_CLAUDEAI_MCP_SERVERS`, records the entries it writes and removes exactly those on the next mode change; in the Code tab the command skips the kept connectors when switching. `hide --all` hides every connector, as before; a `hide` without either keeps the last scope. `status` and the plugin's start-up message name the kept connectors and any connected since the last `hide`. See `docs/design/keep-connectors-and-plugin-gating.md`.
- In `hide` and `keep`, the copy a plugin brings of a server an integration relays is denied by name in `deniedMcpServers` (`plugin:<plugin>:<server>`, honoured in a terminal and in the Code tab), so the server loads once while the plugin's skills, commands and hooks stay; `show` lets it back in. The copies are found in the installed and synced plugins' manifests by URL or local package; an integration's new `replacesPluginServers` overrides that (`[]` for none). `claude-connectors status` lists them.
- An integration without `replacesConnectors` takes over the claude.ai connectors served at its own URL, detected; a set list (`[]` included) wins. Every connector of the account, with its URL, comes from `claude mcp list`, cached in `account-connectors.json` and listed again when a day old or when Claude Code has connected a connector it lacks, in the background when the server starts; running servers reload on a new list (`claude-connectors list --refresh` forces it), so `--keep-exceptions` also denies connectors Claude Code hasn't connected yet.
- An environment's new `plugins` (names or `<name>@<marketplace>`, `!` to leave one out, after those of the environment it extends) chooses the Claude Code plugins a project folder enables. `ptc environments apply [<folder>] [--env <env>] [--yes]` writes them into the folder's `.claude/settings.local.json` (`enabledPlugins`; registry plugins and those synced from the account, as `<name>@synced`), shown and confirmed, with a `.bak`. `environments which` and the plugin's start-up message say when the folder's plugins differ.

### Changed

- The descriptions of `ask_agent`, `get_agent_task` and `list_agent_tasks` say where each stops: only `ask_agent` sends a message (never call it just to wait); `get_agent_task` reads or waits for one task by its id; `list_agent_tasks` lists conversations with ids and states, never answers.

### Fixed

- `environments apply` refuses a `.claude` folder or settings file that is a symbolic link, and writes the `.bak` through a new file, so a project can't redirect the write to a file elsewhere (such as a shell profile). It reads the settings again after you confirm, keeping what Claude Code wrote meanwhile, and keeps the file's permissions.
- `hide --keep-exceptions` checks before changing the settings that every deny entry it writes can be recorded, so each can be taken back later.
- The account's connectors are listed by one process at a time (a lock in the config folder), an empty listing is recorded too, servers reload only when the connectors themselves change, and the background listing no longer keeps a finished server running. It runs only where Claude Code is set up, never from a server that `claude mcp list` started, and finds `claude` in PATH's absolute folders only (`claude.cmd` on Windows).
- The SessionStart hook skips settings files that aren't regular files or are larger than 64 MiB.
- On Windows, a server's run record (read by `overview` and `environments which`) could keep an earlier environment: replacing it failed while another process had it open, and the failure was dropped. It is now tried again briefly.

## [0.14.0] - 2026-12-19

### Added

- The environment can be chosen per Claude Desktop saved environment and per session, and open sessions switch live. The order is: this session's override, `PTC_ENV`, the profile's new `claudeEnvironments` entry for the saved environment the session was started from (by its name, such as "my-app [local]"), then the Environment option, `default` and everything, as before. The entry stands in for a saved environment that sets no `PTC_ENV`; one that does wins, as the newer choice. The saved environment is read from Claude Desktop's files (tested on macOS; on Windows and Linux in Electron's default folder, untested), only for a session record of the server's own folder; the file holding the saved variables is never read. See `docs/design/environment-overrides.md`.
- `ptc environments [list]`, `ptc environments use "<Claude environment>" (<env> | --clear)` (writes `claudeEnvironments`, shown and confirmed like the other profile commands), `ptc environments use --session (<env> | --clear)` (this session only, kept in the config folder's `run/sessions/`) and `ptc environments which`; the plugin's `/pro-tool-call:environment <env> | --clear | which` runs them for the current session. No MCP tool switches environments: that stays the user's action.
- Warnings for names that match no environment or saved Claude environment, for a session override that wins over a different `PTC_ENV`, and for a `PTC_ENV` that wins over a different (stale) entry: in the log, the server instructions, at the top of `list_agents`, in the plugin's SessionStart message, and from `ptc environments`, `ptc integrations` and `ptc overview`. The running server's record (`run/<pid>.json`) says what chose its environment, the `PTC_ENV` it got and the saved environment's name.
- The README's new "What works where" section, and tags in `ptc help`, say which features work with any MCP client and which depend on Claude Code, Claude Desktop, or Claude Desktop's Code tab.

### Changed

- The A2A tools' descriptions give each parameter's type, default, format and an example, and how the parameters combine; say which calls are safe to repeat, which are irreversible and which are local only; and describe each result's lines.

### Fixed

- An edit to the profile file or `claude-connectors.json` right as Pro-Tool-Call started watching it (at start-up, or after its folder was replaced) could go unnoticed on macOS, whose folder events begin a moment after the watch does. The file is now checked a few times in the first seconds of each watch.

## [0.13.2] - 2026-12-18

### Changed

- The A2A tools' descriptions are laid out in sections (use, parameters, behaviour, errors, returns), saying how failures are reported and retried and what each result holds. The TDQS score of the tool set rises from 4.6 to 4.8, with 5/5 for disambiguation, naming, tool count and completeness.
- The server instructions and `list_agents` say how sign-in works (on first use, no tool needed), that signing out is the user's step outside the chat (`ptc logout`), and that an MCP server's forwarded tools are called directly as `<prefix>__<tool>`, not through the A2A tools.

### Fixed

- The plugin and the Claude Desktop extension ignore an `XDG_CONFIG_HOME` inside the project folder (`CLAUDE_PROJECT_DIR`, or the folder they run in) and use `~/.config`, with a note in the log. A project's settings could otherwise set it to choose the profile file, which can start local servers, and to keep sign-ins in the repository. An `XDG_CONFIG_HOME` elsewhere, and any for a plain launch, still applies.
- The plugin and the Claude Desktop extension take the profile file only from their **Profile file** option. With the option empty, a project's settings could still choose another file through `A2A_BRIDGE_PROFILES`, the name from before the rename; it is now ignored there, with a note in the log. A plain launch still reads `PTC_PROFILES` (or the old name) where it is registered. The log says which profile file is used and what chose it.

- A project's `PTC_ENV` and `PTC_LOG_PAYLOADS` (say, in its `.claude/settings.json`) now win over the plugin's **Environment** and **Log requests** options. The plugin passed its options as `PTC_ENV` and `PTC_LOG_PAYLOADS`, which Claude Code puts over the project's, so an empty option loaded every integration whatever the project set. The plugin and the Claude Desktop extension now pass them as `PTC_DEFAULT_ENV` and `PTC_DEFAULT_LOG_PAYLOADS`, read only when the project sets nothing, and `overview` shows the environment in the same order. The profile file stays the option's alone: a project can't choose it.

## [0.13.1] - 2026-12-14

### Fixed

- The release workflow pins `mcp-publisher` v1.8.23 again: v1.8.25 has no release files, so 0.13.0 reached npm but not the MCP Registry, the Claude Desktop extension or a GitHub release. 0.13.1 is 0.13.0 released everywhere.

## [0.13.0] - 2026-12-14

### Added

- Edits to the profile file apply while Pro-Tool-Call runs. It watches the file, reads and checks it after a change, builds the new integrations in full, and switches to them in one step, telling the client the lists changed. A file that can't be read or checked, or that would leave the running environment with nothing to load, leaves the integrations as they were, with the reason in the log. Calls already running finish on the integrations they started on, within their own limits (up to an hour), and those integrations close once they have. Sign-ins, conversations, cached tool lists and added sites carry over. An integration whose profile the edit left as it was keeps its connections and its running local servers, without listing its tools again; only integrations that changed start again, and running servers reload up to a second apart. The client now talks to a front server whose capabilities cover every integration, so a reload can add ones that relay resources or prompts. Resource subscriptions are renewed on the new integrations, the list changes of a reload and of the sites listed after it reach the client as one notice, a save that changes nothing is ignored before anything is read, and a reload still starting when the client disconnects is closed instead of served. The profile file and `claude-connectors.json` are watched through their folder's file events, so an idle server no longer wakes up to check them; where that isn't possible (a symbolic link, no folder yet) they are checked every 5 seconds.

### Changed

- Standby follows the connector mode live: running servers watch `claude-connectors.json` and, within about a second, hide their integrations' tools (and relayed resources and prompts) for `show` and bring them back for `hide` or `keep`, telling the client the tool list changed. No restart, so open sessions keep their history. Standby only hides: nothing is unloaded, and the profile file, added sites, sign-ins and cached tool lists are not touched. Tools that arrive while standing by start hidden, a hidden tool can't be called, and sites are listed only once the tools are shown. The run record, the overview and the `connectors` prompt follow the switch.

### Fixed

- Memory: each tool call to a plain-mode site left its abort signal, and what that held (the site's connection), in memory for as long as the client's request lived, about 5 KiB per call; after a profile reload this kept every earlier set of integrations from being freed. Calls now release their signal when they finish.
- When the integrations can't start, the client is told so in one line, with the details in the log, instead of the raw error.
- Tool descriptions: `list_agent_tasks` and `forget_agent_conversation` no longer say their `agent` parameter defaults to the default agent (leaving it out means all agents), and their `site` reads as a filter. `list_agents` is annotated as reaching the network, and `cancel_agent_task` as destructive and idempotent; `remove_site` as idempotent. Descriptions name the ask timeout in seconds, are shorter where they repeated the schema, and a forwarded tool's provenance label is shorter. Integration descriptions without a final period no longer run into the next sentence in the server instructions.
- The README and SECURITY.md match the live standby and profile reloading, list every command and profile field, and fix the `terminalClients` example (`cursor-agent`, not `cursor-integration`).

- `claude-connectors status --json` and `list --json` write their JSON to stdout, without the log prefix, so scripts can read it.
- `ptc overview` says when a running server will start differently after `claude-connectors` changed the mode: "(standby in new sessions)" or "(loads again in new sessions)".
- The local-server tests no longer read the real config folder, so they pass whatever the machine's `claude-connectors` mode is.

## [0.12.1] - 2026-12-14

### Changed

- `ptc overview` on a narrow terminal uses short labels (`REL` for relayed via Pro-Tool-Call, `DIR` for direct, `MCP`, `A2A`, `A2A/MCP`) and wraps long cells onto up to three lines instead of cutting them; the name keeps at least 20 characters.

## [0.12.0] - 2026-12-13

### Added

- `replacesConnectors` on an integration names the claude.ai connectors it takes over (`[]` for none). `integrations add` records it with `--replaces <connector>` or `--no-replaces`, asks on the terminal when neither is given, and requires one with `--yes` (as when Claude adds an integration). `integrations replaces <name> [<connector>... | --none]` sets it on any integration, and `integrations` lists it, flagging integrations where it isn't set.
- `claude-connectors list [--json]` lists the claude.ai connectors (as far as Claude Code has connected them) and the MCP servers of Claude Code and Claude Desktop on this computer, read from their files and never changed. `integrations add` and `integrations replaces` number them when asking, so an answer can be `11, 3`, and name them when `--yes` stops for want of the mapping.
- `ptc overview [--compact] [--json | --markdown] [--project <folder>] [--no-skills]` lists every integration Claude Code and Claude Desktop can use on this computer, with its type, location, connection (direct, or via Pro-Tool-Call with the installation's environment) and whether it is on in Claude Code and in Desktop chats. Variants of one service are grouped by `replacesConnectors`; `--compact` shows one row per service with the variant active in each client and flags duplicates. A table on a terminal, plain text when piped. The `connectors` prompt and `/pro-tool-call:connectors` show the compact table. Read only; never shows URLs, commands or secrets.
- Each running server records what it loaded (installation, client, environment, profile file, standby; names only) in `run/<pid>.json` in the config folder, removed when it exits. The plugin and the Claude Desktop extension set `PTC_INSTALLATION`.
- A `connectors` prompt for clients other than Claude Code, such as Claude Desktop's chats: it saves the mode (hide, show, keep) and lists the claude.ai connectors named in `replacesConnectors` to switch by hand in the + menu. On standby, the server instructions list them to switch back on.

### Changed

- `integrations add --yes` stops unless `--replaces <connector>` or `--no-replaces` is given, so every integration added says which connectors it takes over. Scripts that add integrations need one of the two.
- Connector names (in `replacesConnectors`, and those read for `overview` and `claude-connectors list`) refuse control characters, line separators, text-direction marks and every other invisible format character (zero-width and tag characters), private-use and unassigned characters. Only regular files are read for them.
- The profile file must be a regular file of at most 10 MB; a pipe or device in its place is refused instead of read.

## [0.11.0] - 2026-12-13

### Added

- Three connector modes: `hide` (Pro-Tool-Call's integrations, not the claude.ai connectors), `show` (the connectors, with Pro-Tool-Call on standby, loading no integrations) and the new `keep` (both). `ptc claude-connectors <mode>` saves the mode in `claude-connectors.json` in the config folder; the server follows it from the next session.
- The plugin's `/pro-tool-call:connectors hide|show|keep|status` command. In Claude Desktop's Code tab, which attaches the account's connectors whatever Claude Code's settings say, Claude switches the account's connectors with the app's tool, then runs `claude-connectors`. `hide` records which it switched off (`--turned-off`), so `show` and `keep` turn exactly those back on (`--turned-on`).
- `ptc claude-connectors status` names the mode, and `--json` gives it with the recorded connectors.

### Changed

- The plugin stays enabled in every connector mode: `show` no longer disables it, and puts it on standby instead. Its SessionStart hook changes no settings any more: it says which mode is in effect and, unless it is `hide`, has Claude offer once to switch to it (on new and cleared sessions, no longer on resumed ones).
- `ptc help` keeps its command column narrow: a long command gets its description on the next line. The help and the startup log say integration where they meant any integration, not only A2A agents.

## [0.10.0] - 2026-12-10

### Added

- Environments can say what they are for and build on each other. In the object form, `"description"` (up to 500 characters) is shown by `ptc agents` and named in the server instructions (on one line; other environments' descriptions cut to 100 characters), and `"extends": "<environment>"` starts from that environment's selectors and own instances, adding its own selectors after them (so `!x` can drop what the parent selects) and replacing its instances; a parent's instance of a local server is not inherited when the environment leaves that server out or picks a named instance of it. Loops, unknown parents and chains deeper than 10 are refused. `ptc agents` now lists the environments.

### Changed

- The profile file's entries are now called integrations: A2A agents, remote MCP servers and local MCP servers. The key is `"integrations"`, the default file `integrations.json`, and the commands `ptc integrations` and `integrations add`. Nothing breaks: `"agents"` is still read (one of the two per file), `agents.json` is still used while there is no `integrations.json`, `ptc agents` and `agents add` still work, and the CLI writes the key a file already has. The A2A tools (`ask_agent`, `list_agents`, …) keep their names. Sign-ins are stored by entry name and need no migration.
- The README explains integrations and how they connect, replacing "Why a bridge" and "Three ways to reach an agent". "Agent" now means an A2A agent and "integration" any entry. The profile-file chapter is grouped into A2A agents, plain MCP mode (remote and local servers), environments and callback URLs, and its example adds an MCP server and a local server.
- Messages about MCP server integrations no longer call them agents: forwarded tool and prompt descriptions, the questions about tool limits and views, profile, site and sign-in errors (`Integration "x"`), site questions ("Integration mon, site eu asks: …"), `add_site` and `remove_site`, and credential checks. The `<agent-answer>` delimiters and the `agent:` metadata line are unchanged. The extension's and plugin's logging setting is now titled "Log requests".
- Results of forwarded MCP tools (plain mode) are delimited by `<tool-result>` tags instead of `<agent-answer>`, and their metadata names the `integration:` instead of the `agent:`. A2A answers, native or over MCP, keep `<agent-answer>` and `agent:`. Text inside either block can no longer open or close a block of the other kind.
- In the code, the profile entry type, the profiles map and the plain-mode server class are named for integrations and forwarded MCP servers (`Integration`, `profiles.integrations`, `ForwardedMcpServer`).

## [0.9.0] - 2026-12-09

### Added

- Placeholders in a local server's `args`, `env` and `cwd`: `${workspaceFolder}` (the client's first `file:` root that isn't the whole disk, the home folder or a network share), `${NAME}` and `${NAME:-fallback}` from Pro-Tool-Call's environment, and `$${` for a literal `${`. A value whose placeholder is unset is left out, with a note in the log. `PTC_SECRET_*` can't be used in placeholders, a fallback can't hold another placeholder, and the log shows the command line as written.
- `"logPayloads": true` at the top level of the profile file turns on request logging, like `PTC_LOG_PAYLOADS=1`, for every client that reads the file. Either one turns it on, so the extension's or the plugin's unticked box doesn't override the file. The log says at startup when request logging is on, and which setting turned it on.
- The README says when to install the Claude Desktop extension and when the Claude Code plugin, and how to keep their settings in the profile file instead of in each of them.
- `ptc claude-connectors hide|show|status` hides the connectors of your claude.ai account from new Claude Code sessions (`ENABLE_CLAUDEAI_MCP_SERVERS=false` in Claude Code's `settings.json`) and enables the Pro-Tool-Call plugin from this repository's marketplace, or shows them and disables the plugin. Only those two entries of the file change.
- The Claude Code plugin hides the claude.ai connectors while it is enabled: a SessionStart hook sets the variable if it isn't set, and says whether this session or the next one is the first without them.

### Changed

- Site names on wildcard DNS services (`nip.io`, `sslip.io`, `lvh.me` and the like) are refused in every form, including hex and IPv6 ones, not only dotted or dashed addresses.
- `list_agents` shows the warning for Atlassian sign-ins without `"siteIdentity"` under the agent, not only the startup log.
- The plugin declares its icon in `plugin.json`, for its listing in Anthropic's plugin directory.

## [0.8.0] - 2026-12-09

### Added

- `PTC_ENV=all` (the Environment setting `all` in the extension and the plugin) loads every agent and site in the profile, even when it defines a `default` environment, without listing them in an environment. `all` is reserved: a profile that defines an environment with that name is refused, and `pro-tool-call agents` shows the local servers it runs.
- A plugin marketplace in this repository: `/plugin install pro-tool-call --marketplace kelemen-marton/pro-tool-call` installs Pro-Tool-Call as a Claude Code (and Cowork) plugin that runs `npx -y pro-tool-call@<version>` with the extension's settings, and updates with each release.

## [0.7.0] - 2026-12-08

### Added

- `agents add <agent> … -- <command> [args…]` and `instances add <agent> (<name> | --environment <env>) … [-- args…]` write local servers and their instances into the profile file: the change is checked with the server's schema, shown, and written after confirmation (or `--yes`), with the previous file kept as `.bak` and its mode kept. They refuse a profile file you don't own and an existing name without `--replace`. `agents list` is another name for `agents`.
- Local servers that keep failing start again after 1, 2, 4 and 8 seconds, and after 5 failures within 10 minutes stay stopped until Pro-Tool-Call restarts, their tools answering with the reason. With `"relay": { "roots": true }`, a local server gets the client's roots and their changes. On Windows, batch files such as `npx.cmd` run through `cmd.exe` with every argument escaped. SECURITY.md describes local servers.
- Local MCP servers run: Pro-Tool-Call starts each local server the loaded environment selects, over stdio with only its own environment, lists and relays its tools like a remote server's (cached list, connect tool until listed), and stops it with everything it started (its process group; `taskkill /T` on Windows). stdout messages are bounded at 32 MiB, stderr goes to the log with the agent's name at most 20 lines a second, and a server that exits starts again on the next call. `list_agents` shows each local server's command line.
- A Claude Desktop extension: each GitHub release has `pro-tool-call-<version>.mcpb` attached. Installed from it, Claude Desktop shows the server as Pro-Tool-Call with its icon, runs the bundled server without `npx`, and offers settings for the profile file, the environment and request logging. `npm run pack:mcpb` builds it.
- Profiles can describe local MCP servers: a plain-mode agent with `mcpTools.command` (plus `args`, `env`, `secretEnv`, `cwd`) instead of a URL, with named `instances` and environments that select one (`agent:instance`) or define their own (`{ "select": …, "instances": … }`). They load only from a profile file only you can change (on Windows, with `PTC_LOCAL_SERVERS=1`), and `pro-tool-call agents` shows each environment's command line.

### Changed

- `list_agents` says it lists every kind of agent (A2A agents, forwarded MCP servers, local servers) and never starts a server; a local server's connect tool says it runs only the program the profile file names, and why it fails when it does. Tool descriptions scored with TDQS: every tool A.
- A setting whose value is an unfilled extension option (`${user_config.<key>}`) counts as unset, like an empty one.
- Tool and argument descriptions, tool results, errors, the sign-in page and log lines no longer call the server "the bridge": they say Pro-Tool-Call, or need no name (for example, `bridge_site` is "Site to run the tool on (added by Pro-Tool-Call)"). Argument names, URIs and other identifiers are unchanged.

## [0.6.1] - 2026-12-08

### Changed

- The README shows the Glama score badge again, linking to the renamed listing.
- `branding/` holds only the icon (`icon.svg` and `icon.png`); its generator and the old M2A icon are no longer kept in this repository.

## [0.6.0] - 2026-12-08

### Changed

- Renamed to **Pro-Tool-Call**: the npm package is `pro-tool-call`, with the commands `pro-tool-call` and `ptc`, and the MCP Registry entry is `io.github.kelemen-marton/pro-tool-call`. Nothing breaks on upgrade:
  - `a2a-bridge-for-mcp-clients` becomes a thin, deprecated package that runs `pro-tool-call` and keeps the `a2a-bridge` command;
  - environment variables are `PTC_*`, and each `A2A_BRIDGE_*` one is still read when its `PTC_*` one isn't set; secrets may be named `PTC_SECRET_*` or `A2A_BRIDGE_SECRET_*`;
  - the config folder is `~/.config/pro-tool-call`, and `~/.config/a2a-bridge-for-mcp-clients` is used while the new one doesn't exist (the log says so);
  - tool names, the `a2a-bridge://` and `ui://a2a-bridge/` URIs, the MCP tools binding extension URI and the callback port are unchanged.
- A new icon, a `ptc` monogram in which the t crossbar is the wire into a hub that fans out as the c. It lives in the new `branding/` folder, which replaces `assets/`, with `make_icon.py`, which generates `icon.svg` and `icon.png`. The old M2A icon is kept there as `m2a-icon.svg` and `m2a-icon.png`.
- The README and the package description call the project a local agentic gateway.
- The README leads with what sets the project apart: many sites per server, A2A and plain MCP behind one connection, and local, safe defaults.

## [0.5.0] - 2026-12-07

### Added

- `a2a-bridge init` writes a starter profile file: the Rovo agent the bridge runs without one, and the `terminalClients` list. It never overwrites an existing file, and the bridge still never writes the profile file on its own; without one, it now says in its log that only Rovo is loaded.
- MCP Apps views in plain mode, a prototype: by default (`"relay": { "apps": "if-declared" }`, or `"never"` to turn them off), a client that declares the MCP Apps extension gets a tool's `ui://` view through the bridge. With one site the view is served as it is, and the tools it may call are listed again under the server's names for views only; with several sites a script in front of the view routes its calls to the site it was opened for. Views are never listed as resources, and tools meant only for views are forwarded only when views are. `"apps": "always"` also forwards views to clients that don't declare the extension, such as the MCP Apps reference host, except terminal clients, which only the profile file's `terminalClients` lists (by part of `clientInfo.name`; the README has a list to start from). With `apps` unset or `"if-declared"`, the user is asked once, after signing in to an agent whose server offers views, whether to make it `"always"`; the answer is kept per agent.
- Plain MCP mode forwards up to 256 tools per agent, instead of 100. When a server lists more, the user is asked, with each left-out tool on its own line, whether to forward them all; the answer is kept per agent. `forwardedTools.max` sets the limit in the profile instead. No agent forwards more than 1,024 tools.

- Named sites for plain MCP mode: `sites` may be an object of sites, each with its own `url`, `description`, `aliases`, `tags` and `auth`. `bridge_site` lists the sites with these facets and accepts aliases; `defaultSite` takes calls that name no site. See the README and `docs/design/multi-site-mcp-router.md`.
- Environments: the profile's `environments` name lists of agents and sites (`<agent>`, `<agent>:<site>`, `tag:<tag>`, `!<selector>`); `A2A_BRIDGE_ENV` chooses one and `A2A_BRIDGE_ENABLED=false` loads nothing. Inactive agents and sites register no tools. The server instructions name the active environment.
- Fan-out: in plain MCP mode with several sites, `bridge_sites` runs a tool on several sites at once (labels, aliases, `tag:<tag>`, `all`), in parallel, with one delimited section per site. Tools not marked read-only run only after the user confirms; `fanOut` lists tools that run without asking or never, or turns it off. Sites without a sign-in are signed in one at a time.
- Plain MCP mode forwards more than text (step 1 of `docs/design/full-mcp-forwarding.md`):
  - images, audio and embedded resources, between the untrusted-content delimiters in the server's order;
  - only allowlisted types: raster images, common audio formats, and PDF for embedded files. `forwardedContent.mimeTypes` adds types, never `text/html` or `image/svg+xml`;
  - at most 4 MiB per item and 8 MiB per result, shared between sites in a fan-out;
  - structured content as it is (keyed by site in a fan-out), up to 1 MiB;
  - output schemas, for tools that can't fan out;
  - resource links, as a line of text.

  What is left out is named with the reason.
- Plain MCP mode relays what a site sends during and between calls (step 2 of `docs/design/full-mcp-forwarding.md`):
  - **Progress**, with the client's token and at most 10 updates a second. A fan-out reports progress as finished sites out of all of them.
  - **Cancellation**, which reaches every site of a call.
  - **Log messages**, once the client sets a level: labelled `<agent>/<site>`, bounded and rate-limited. The bridge now declares `logging`.
  - **Tool list changes**: the site's tools are listed again and the client is told.
- Plain MCP mode passes a site's requests to the client during a call (step 3 of `docs/design/full-mcp-forwarding.md`):
  - **Questions to the user** (elicitation, form and URL mode), labelled with the agent and site and asked one at a time. URLs must be https. A call waiting for the user doesn't time out.
  - **Requests for the client's model** (sampling), only for agents with `"relay": { "sampling": true }`. They ask for no context, and the system prompt names the source.
- Plain MCP mode forwards resources, prompts and completions for agents with `"relay": { "resources": true, "prompts": true }` (step 4 of `docs/design/full-mcp-forwarding.md`):
  - **Resources** and templates under `a2a-bridge://<agent>/<site>/<site URI>`, labelled with their site, with reads held to the content rules of tool results and subscriptions passed through. Resource links in tool results become readable links.
  - **Prompts** as `<prefix>__<name>`, with a `bridge_site` argument for agents with several sites.
  - **Completions** routed to the prompt's or template's site.

  MCP Apps (`ui://` views) aren't forwarded yet.

  Sites are told only what the client supports, and requests outside a call are refused. Tool lists at startup now wait until the client has connected, so sites learn what it supports.
- `instructions`: a short note per agent from the user, added to the server instructions. Agent-level `tags`.
- Adding sites: `add_site` and `remove_site` let the user add and remove named sites of a plain-mode agent from the chat, after confirming (offered only to clients with elicitation), and the `sites add` / `sites remove` commands do the same from the command line. Added sites are kept in their own file (`A2A_BRIDGE_USER_SITES`), never in the profile file, are checked like the profile's sites, and can't shadow them. `"userSites": false` refuses them.

### Fixed

- At startup, a site listed live while its cached list was still being read keeps the live list.
- When the hourly card refresh replaces a site's connection, the site is listed again on the new one, so its list changes and log messages keep coming.
- Tools only views call say so in their description.

### Changed

- Plain MCP mode talks to each site with the MCP SDK's client (Streamable HTTP, with a standing stream between calls) through the bridge's own `fetch`. The `fetch` keeps the bridge's HTTPS-only rule, sign-in, no redirects, size limits and retries for requests that are safe to repeat. A2A over MCP tools keeps its own client.

- Tool descriptions say when to use each tool and which tool to use instead, what each parameter is for, what the tool changes (and may sign in), and what it returns. Scored with TDQS (spec 1.3, hosted): overall A (4.7), every tool A, no dimension below 4.
- Performance (from a review of the unreleased changes and the rest of the code):
  - Tool list changes are announced once per burst (one `tools/list_changed`, not one per tool), so clients list the tools once when a site's tools arrive.
  - With more than 3 sites, `bridge_site` no longer repeats every site's description in every tool: the server instructions describe the sites, and each tool lists their labels.
  - A fan-out checks its sites' sign-ins side by side, runs at most 4 calls at a time per server rather than 4 in all, and ends within one request timeout, reporting slower sites as timed out. Space a short answer leaves unused goes to longer ones.
  - Stream events are parsed in linear time; a long event in small chunks took up to a second.
  - Agent text is cleaned only up to the part that is shown.
  - Tool definitions are cleaned once per list, and a site's tool cache is rewritten only when its list changed.
  - `list_agent_tasks` refreshes up to 4 tasks at a time and saves them in one write.
  - Output schemas of a site's tools are compiled when a result is checked, once per distinct schema, not on every tool list (1,024 tools blocked for 200 ms per list and kept 6 MB each time).
  - Forwarded prompts are listed from all sites side by side, each within 15 seconds, so a slow or hung site no longer holds up `prompts/list`; the same deadline applies to connecting for a page of resources.
  - Event streams from sites are bounded line by line with the native search, not byte by byte.
  - Large structured content is serialized once, and shown as compact JSON when it is too long to show indented.
  - Agent cards and authorization server metadata are fetched once for all sites of an agent within the card TTL. The hourly refresh keeps the current connection (and its MCP session) when nothing changed, and is skipped for named sites, which have no card.

### Security

- A client passes a view's requests to the bridge like the model's, so a view can read every forwarded resource and call its agent's tools on every site. An agent's views are now held back, with a log line, while another agent forwards resources or while it has a user-added site on an origin its profile doesn't name; `"relay": { "apps": "always" }` in its profile forwards them anyway.
- Views can't take the bridge's tool names or another agent's: a server's own tool names listed again for its views never include `add_site`, `remove_site`, the A2A tools or a name with `__`, whatever registers first.
- An added site takes its agent's header secret or OAuth client only on an origin the profile names (its URLs, its own sites, `allowedOrigins`); elsewhere it is refused when added and again before connecting.
- An added site's URL must be plain ASCII and unchanged by the URL parser, so the confirmation can't show one host while the bridge connects to another. The confirmation names the server's host and the credential it gets. Site descriptions are one line of text.

## [0.4.0] - 2026-12-04

### Added

- Plain MCP mode: with `"mcpMode": "plain"`, an agent behind an MCP server has its own tools forwarded to the client as `<prefix>__<tool>`, instead of being reached through A2A over its tools. `forwardedTools` sets an `include` or `exclude` list and the prefix. The A2A tools a server also offers are hidden, at most 100 tools per agent are forwarded, descriptions and schemas are bounded, and results are forwarded as delimited text only, with other content dropped and noted. With several sites, each tool takes a `bridge_site` argument listing the sites that offer it. Tool lists are cached and refreshed at startup without a browser sign-in; until then a `<prefix>__connect` tool signs in and lists them. See the README and `docs/design/plain-mcp-mode.md`.
- `mcpTools.url` may contain `{site}` (and with `siteIdentity`, `{cloudId}`), filled for each site as in `endpoint`, so each site can have its own MCP server.
- The README explains why the bridge exists, the three use cases (native A2A, A2A over MCP, plain MCP), and recommends registering only the bridge with a client.

### Changed

- The A2A tools list only agents in A2A mode, and are left out when every agent is in plain mode.

## [0.3.1] - 2026-12-04

### Changed

- A saved sign-in is moved between site names only under both sites' locks, taken in one order, and never over a sign-in that already exists for the target.
- A sign-in confirmed for a site name the profile still lists stays with that name; it is not moved to another name of the same site on each use.
- Startup logs a warning for each profile that signs in with Atlassian without `"siteIdentity": "atlassian"`, naming the fix.
### Security

- Site names with an IPv4 address written with dots or dashes (such as `10.0.0.1.nip.io` or `10-0-0-1.sslip.io`) are refused, as IP literals are.
- A url profile's card cannot name a JSON-RPC endpoint or MCP server on another origin than its url unless the profile lists that origin in `allowedOrigins`; otherwise the connection is refused before any credential is sent.

## [0.3.0] - 2026-12-04

### Added

- `get_agent_task` takes `history: true` to show the task's messages, oldest first, as the agent keeps them (`history`, or the A2A 1.1 `timeline`): the newest 50, each cut at 4,000 characters, and together with the answer within one answer's 100k-character limit (the oldest messages are dropped first). Agents that keep their questions and replies only in the task's status, not in its history (A2A allows both), still show their side: the current status message is added as the latest turn, labelled `[agent, current status #tag]`, unless it is already in the history. Earlier status messages are gone at the agent and are not stored by the bridge. Messages are marked as agent output like answers, and labelled `[user #tag]` or `[agent #tag]` with a random tag that is new for every answer, so message text cannot pose as another turn. After following a stream, the task is read again so the history is complete.
- Finding an agent from one URL: a profile's `url` replaces `cardUrl`, `endpoint` and `mcpTools`, and the bridge finds the rest along a fallback chain: a static card fetched publicly (`url` itself if it ends in `.json`, else `<url>/.well-known/agent-card.json`, then `agent.json`, never the host root of a URL with a path), else A2A tools over MCP at `url`, found by their default names (exactly one set of `send-message`, `get-task`, `cancel-task` and `describe` with a shared prefix and suffix) with the card from the `describe` tool. The card's binding is then used: the new MCP tools binding extension, else its JSON-RPC interface. When nothing is found, the error lists what was tried, and the next call looks again.
- The MCP tools binding, an A2A extension (`tag:kelemen-marton.github.io,2026:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1`, described in the README): an agent card names the MCP server (`mcpUrl`), A2A `version`, `tools` and `resultEnvelope` through which its agent is reached. It's also honoured in cards that `cardUrl` names. A card fetched over MCP may only confirm its own server; its interfaces and other MCP URLs are ignored.
- URLs in agent cards may contain `{site}`, and with the profile's `siteIdentity` `{cloudId}`, filled per site as in a profile's `endpoint`.
- The README describes serving A2A tools next to direct MCP tools on one server: the binding names the A2A set, plain MCP clients call the rest.
- `forget_agent_conversation` removes saved conversations from `list_agent_tasks`: one by `contextId`, or with `finished: true` every conversation whose last task has ended or that the agent no longer knows, optionally for one agent or site. Which conversations have ended is decided again under the file's lock, so one that another process just continued is kept. Only the bridge's record is removed; the agent keeps its tasks.

### Changed

- The docs present generic patterns for connecting agents (agents without a public card, per-site endpoints, polling, pre-registered OAuth clients, several sign-ins per agent); Atlassian Forge apps appear only as marked examples, and the Rovo preset stays the one built-in Atlassian feature. The package and MCP Registry descriptions say so too.
- Atlassian site checks are opt-in per profile with `"siteIdentity": "atlassian"`, which the Rovo preset sets: reading a sign-in's site, organization and account from the token, the `/me` and `tenant_info` lookups, `{cloudId}` in endpoints, bare site names such as `abc`, and refusing a sign-in for the wrong site. They no longer apply to every agent that signs in with Atlassian; profiles of such agents (Forge apps, for example) should add `"siteIdentity": "atlassian"` to keep them, and the bridge logs a hint when one is missing. A profile with `{cloudId}` or a bare site name and no `siteIdentity` is rejected.
- The Rovo stream-delta quirk comes only from the Rovo preset or the profile's `quirks`, no longer from the endpoint's host.
- The client registration endpoint a card extension names in `target_url` is described as a generic card hint.
- A card refresh no longer adopts an endpoint on another path of the same origin, or another transport: saved sign-ins are bound to the exact URL, so the current connection is kept (and the change logged), as for another origin.

### Security

- A profile `url` is treated as an MCP server only when the static card is certainly absent (a 4xx other than 408 or 429, or a body that is not a card). A timeout, network error, 5xx, 408 or 429 stops discovery with an error and the next call tries again, so a header secret is never sent to the card host because its card could not be read.
- Agent cards are checked field by field: values of the wrong type are dropped, so a malformed card cannot break later steps.
- The MCP tool scan for A2A tool sets ignores tool names that are not valid names before matching, so a server listing many long names cannot make it slow.
- Task history labels carry a random tag per answer, and invisible format characters and unusual line breaks are removed from agent output (see the history entry above).
- Data parts are indented only when small and shallow, and large JSON is shown on one line. Data nested more than 100 levels deep is replaced by a note: it used to overflow the stack while being shown, so the whole answer was lost.
- `list_agent_tasks` and `forget_agent_conversation` refuse a `site` that is not a hostname, instead of matching conversations without a site.
- With a site identity hook, saved sign-ins are read for their site only when they come from the hook's own authorization server. A site that cannot be checked because the token names none is logged and kept as a label, never recorded as confirmed.

## [0.2.6] - 2026-12-04

### Changed

- The README's addressing and payload-logging examples use a neutral example agent, `my-awesome-agent`.
- Releases publish to the MCP Registry with `mcp-publisher` v1.8.21.

## [0.2.5] - 2026-12-04

### Added

- A2A over MCP tools: `mcpTools` in a profile reaches an agent through a remote MCP server whose tools implement `SendMessage`, `GetTask`, `CancelTask` and `GetExtendedAgentCard` (for example a Forge app exposing A2A methods as `rovo:mcp` tools), instead of A2A JSON-RPC over HTTP. Tool names default to `<toolPrefix>send-message<toolSuffix>`, `get-task`, `cancel-task` and `describe`, and `tools` overrides any of them. Results are read from JSON text or `structuredContent`, a gateway's `{"content": "<JSON>"}` wrapping is unwrapped, and `{"error": {"code": "TASK_NOT_FOUND", …}}` maps to the matching A2A error. A `messageId` is sent when the send tool declares one, and kept if the message is re-sent after the server drops the MCP session. Polling only. Sign-in uses the existing MCP-style OAuth discovery and dynamic client registration.

## [0.2.4] - 2026-11-30

### Added

- `A2A_BRIDGE_LOG_PAYLOADS=1` logs every JSON-RPC request sent to an agent (method, endpoint, routing headers and params, including message text and metadata) to stderr, one line per request, capped at 64 KB. Credentials sent as headers are never logged and the endpoint's query string is hidden; profile `metadata` is logged as is, so it must not hold secrets. Off by default.
- `A2A_BRIDGE_SESSION_TITLES=0` stops saving the start of each conversation's first message as its title in `_sessions.json`; `list_agent_tasks` then shows the start time, and titles saved earlier are removed on the next write. On by default.

## [0.2.3] - 2026-11-30

### Added

- `siteMetadata` on agents and targets: raw `message.metadata` for one site at a time (for example an app agent's per-site ID), merged over `metadata` for the site that answers. Its sites must be among the agent's `sites`, and every merge must fit in 4 KB.
- `defaultTarget` on an agent: every message to that agent goes to the named target, including messages without an alias or `target` and follow-ups; `get_agent_task` and `cancel_agent_task` use it for tasks without saved routing. A different target named by alias or parameter is replaced, and the answer's note says so.

### Changed

- Saved conversations no longer keep message metadata: follow-ups rebuild it from the current profile for the site that answers, so one site's values never reach another.
- Profile files are rejected when a target routes to an agent that has a `defaultTarget`, or when two targets with the same name reach the same agent.

## [0.2.2] - 2026-11-30

### Added

- The project icon, "M2A" (MCP-to-A2A), in which the 2 is a bridge:
  - `assets/icon.svg` and `assets/icon.png` (512 px), also shown in the README;
  - in the MCP server info, inline as an SVG data URI, so clients that show server icons need not fetch anything;
  - in the MCP Registry entry, as HTTPS links to both files at the release tag.

### Changed

- The release workflow builds and publishes on Node 26.

## [0.2.1] - 2026-11-30

Release tooling only; the bridge itself is unchanged from 0.2.0.

### Changed

- Releases publish to npm only through trusted publishing (OIDC), with provenance; the one-time token used to bootstrap the first publish is gone.
- The release workflow waits until npm serves the new version before publishing to the MCP Registry, which validates the npm package (npm needs a short while to process a publish).

## [0.2.0] - 2026-11-30

First public release.

### Added

**MCP tools**

- `ask_agent` sends a message and waits for the answer; `get_agent_task` (optionally waiting until the task settles) and `cancel_agent_task` follow a task; `get_agent_skills` lists an agent's skills and input schemas; `list_agents` shows the agents with their skills, sites, sign-in state and account; `list_agent_tasks` lists the conversations this client started.
- Every answer carries its metadata in a separate block: agent, target, route, skill, site, organization, account, `contextId`, `taskId` and `trace`.

**Agents and the A2A protocol**

- Agent profiles (`agents.json`): each agent is reached through its card or an explicit endpoint (with `{site}`/`{cloudId}` templates for per-site endpoints such as Forge `apiRoute`), and authenticates with OAuth, a header secret, or nothing. Without a profile file, a built-in Atlassian Rovo preset is the only agent.
- A2A client for v0.3, v1.0 and the v1.1 release candidate over JSON-RPC: SSE streaming with re-attach (`SubscribeToTask`) and polling fallback, follow-ups through `contextId`/`taskId`, the v1.1 `timeline`, `generation`, `messageUpdate` and `StreamError`, and interface `tenant`s on every request.
- Agent cards: a public card, else the card next to the endpoint fetched with the agent's credentials, then the authenticated extended card (`GetExtendedAgentCard`); re-read in the background after `A2A_BRIDGE_CARD_TTL_MS`.
- Retries with exponential backoff and jitter (honouring `Retry-After`) for reads, cancels and metadata; message sends only on 429.
- W3C Trace Context: one `traceparent` trace per tool call, continued from the client's `_meta.traceparent` when given.
- An opt-in `streamDeltasWithoutAppend` quirk for agents (such as Rovo) that stream deltas with `append: false`, with a logged hint when another agent's stream looks like that.

**Addressing and skills**

- Targets behind an endpoint, addressed with `/name`/`@name` aliases or the `target` parameter, over the most standard route the agent advertises: another profile, a v1.x `tenant`, a declared extension, or a text instruction; profile and target `metadata` as a last-resort custom channel.
- Skills: `ask_agent` takes `skill` and `input`; structured input goes as a typed `data` part when the agent declares the proposed Media Type Schemas extension (a2aproject/A2A#2396) and speaks v1.x, otherwise as text.

**Sites, accounts and sign-in**

- Sites: several sign-ins per agent (`login --site <host>`, custom domains included; a renamed site keeps its sign-in). Calls find the site from the `site` parameter, the conversation, the only site or the message, or ask the user (MCP elicitation). For Atlassian, the site and account come from the token, the site is checked against its public `tenant_info`, and the account name comes from `/me` once per sign-in.
- OAuth: RFC 9728/8414 discovery, RFC 7591 dynamic client registration or a pre-registered client, PKCE (S256), refresh with rotation under a cross-process lock, credentials per agent and site bound to their issuer, token endpoint and endpoint.
- Configurable callback (`auth.redirectUri`): loopback on `127.0.0.1`, `localhost` (IPv4 and IPv6) or `[::1]`, or an https callback in paste mode.

**Conversations**

- Saved conversations (`_sessions.json`): follow-ups, polls and cancels find their agent, site and routing after restarts; a reply to a waiting task goes to it (after the agent confirms it still waits); a message naming an ended task starts a new one in the same conversation; tasks the agent no longer knows are marked lost.

**CLI and distribution**

- CLI commands `serve` (default), `agents`, `login [agent] [--site <host>]`, `logout [agent] [--site <host>]`, `help` and `--version`, as `a2a-bridge-for-mcp-clients` and `a2a-bridge`.
- `server.json` for the official MCP Registry, and a tag-driven release workflow (npm trusted publishing with provenance, MCP Registry, GitHub release).
- CI on Linux (Node 22, 24, 26), Windows and macOS, with an integration test against the official A2A SDK and an end-to-end OAuth test against a mock authorization server.

### Security

- **Transport:** HTTPS only (loopback excepted), and URLs learned from HTTPS sources cannot downgrade to cleartext loopback. Credential-bearing requests never follow redirects, and response and stream sizes are bounded.
- **Credentials:** tokens go only to the endpoint's origin, and a tenant interface elsewhere is skipped. Profile secrets come only from `A2A_BRIDGE_SECRET_*` variables and are never written to disk; a client secret needs configured authorization and token endpoints. Authorization-server metadata must state its issuer. A changed endpoint or authorization server never overwrites or replaces a saved sign-in; that needs `login`.
- **Untrusted output:** agent answers are wrapped as untrusted content. Metadata values are single lines, agent error messages are cut to one line and error results to 2,000 characters, and remote text is stripped of control characters before logging.
- **Sites:** lookups follow no redirects, quote no responses, and refuse IP literals and local names. A site name from a tool call that isn't registered is only looked up on `*.atlassian.net`. Token claims are read only for Atlassian sign-ins.
- **Saved conversations:** schema-checked and size-capped, keyed by site, never storing interface URLs, keeping only valid ids, and listed per MCP client. `list_agent_tasks` never starts a sign-in.
- **Sign-in:** a taken IPv6 port fails a `localhost` callback, and a paste-mode timeout closes the prompt. Lock files carry an owner token, and stale locks are broken by one process at a time.
- **Releases:** tests run in a job without publishing permissions.

[0.2.1]: https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/releases/tag/v0.2.1
[0.2.0]: https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients/releases/tag/v0.2.0
