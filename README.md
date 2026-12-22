<img src="branding/icon.svg" alt="" width="96" align="right">

# Pro-Tool-Call

[![npm](https://img.shields.io/npm/v/pro-tool-call)](https://www.npmjs.com/package/pro-tool-call) [![CI](https://github.com/kelemen-marton/pro-tool-call/actions/workflows/ci.yml/badge.svg)](https://github.com/kelemen-marton/pro-tool-call/actions/workflows/ci.yml) [![Pro-Tool-Call MCP server](https://glama.ai/mcp/servers/kelemen-marton/pro-tool-call/badges/score.svg)](https://glama.ai/mcp/servers/kelemen-marton/pro-tool-call)

**One MCP connection to every site, agent and protocol.**

Pro-Tool-Call (`pro-tool-call`, command `ptc`) is a local agentic gateway: a stdio [MCP](https://modelcontextprotocol.io) server that you register once with
your MCP client (Claude Code, Claude Desktop, Codex, Cursor, VS Code, Windsurf and others), and that connects the client to:
- **Many sites, one server.** Every tenant of a provider (Atlassian sites, Grafana stacks, workspaces, organisations) behind one
  registration, each with its own sign-in. A tool call runs on the site you name or on several at once, and you can add sites from the chat.
- **Any agent or MCP server, any protocol.** [A2A](https://a2a-protocol.org) agents become MCP tools, including agents only reachable over MCP.
  Remote and local MCP servers are relayed in full: tools, resources, prompts, MCP Apps views, elicitation and sampling.
- **Local and safe by default.** Credentials go only to HTTPS endpoints (or loopback ones, for local testing) and stay bound to the site they were issued for. Sizes are
  bounded, and what agents and servers return is kept apart from instructions.

You add these **integrations** in a profile file. One of them, [Atlassian Rovo](https://a2a.atlassian.com/.well-known/agent.json), works out of the box, without one.

Pro-Tool-Call works alongside hosted MCP gateways: put it in front of a multi-tenant provider or an A2A agent, and your gateway of choice in front of everything else.

> **Renamed:** this project was called `a2a-bridge-for-mcp-clients` up to version 0.5. Existing setups keep working; see [Renamed from a2a-bridge-for-mcp-clients](#renamed-from-a2a-bridge-for-mcp-clients).

### Why Pro-Tool-Call

Agentic tooling has no single shape yet. MCP connects models to tools, A2A connects agents to agents, and clients package MCP servers in their own ways: connectors in a Claude account, plugins in Claude Code, extensions in Claude Desktop, entries in each client's MCP configuration. Each service then needs its own entry, its own sign-in, and usually one entry per tenant.

Pro-Tool-Call is one entry in your client that stands for all of them:
- **Configuration, not code.** You describe each service once in a profile file, with its sites and sign-in (OAuth discovery, pre-registered clients, API keys), and choose how to connect to it. When a provider changes how it exposes a service, you edit the profile, not the client.
- **One consistent surface for the model.** Every integration gets the same sign-in handling, site choice, size limits and marking of untrusted content, whatever protocol is underneath.
- **Only what a task needs.** Environments load a chosen set of integrations and sites per project or client, so the rest costs no context.

### Integrations and how they connect

An **integration** is one entry in the profile file: something Pro-Tool-Call connects your client to. There are two kinds, by what is on the other side:

- an **A2A agent**: a service you send messages to, which answers and keeps tasks (Atlassian Rovo, your own agents);
- an **MCP server**: a set of tools, resources and prompts. It is either **remote** (a URL, such as Grafana Cloud's MCP server) or **local** (a program Pro-Tool-Call starts on your machine, such as the filesystem server).

Each integration connects in one of three modes:

| Mode | The integration offers | The MCP client sees | Profile |
| --- | --- | --- | --- |
| **Native A2A** | An A2A agent: a JSON-RPC endpoint and an agent card | `ask_agent` and the other A2A tools; the agent's skills come from its card | `cardUrl`, `endpoint` or `url` |
| **A2A over MCP** | An A2A agent carried by an MCP server whose tools implement the A2A methods | The same A2A tools: Pro-Tool-Call calls the server's `send-message`, `get-task`, `cancel-task` and `describe` tools | `mcpTools` or `url` (see [Agents reachable as MCP tools](#agents-reachable-as-mcp-tools)) |
| **Plain MCP** | An MCP server with tools of its own, remote or local | The server's own tools, as `<integration>__<tool>`, with Pro-Tool-Call's sign-in, sites and limits | `"mcpMode": "plain"` (see [Plain MCP mode](#plain-mcp-mode)) |

So "agent" in this README means an A2A agent, and the A2A tools (`ask_agent`, `list_agents`, …) are named for them; "integration" means any entry. Each integration can serve several **sites**: tenants of the provider such as Atlassian sites or Grafana stacks, each with its own sign-in.

We recommend registering only Pro-Tool-Call with a client, rather than also adding the same services as connectors, plugins or separate MCP servers. With both, the model sees two tool sets for one service and has to guess between them; with Pro-Tool-Call alone, switching a service between modes or sites is a profile change.

Runtime dependencies: `@modelcontextprotocol/sdk` and `zod`. Everything else is hand-written on Node built-ins:
- the A2A client: v0.3, v1.0 and the v1.1 release candidate, JSON-RPC, SSE streaming;
- OAuth: RFC 9728/8414 discovery, a published client identity (Client ID Metadata Document) or dynamic client registration, PKCE, refresh.

### What works where

Pro-Tool-Call is an MCP server, and most of it works the same in every MCP client. Some features build on how Claude's apps work: their configuration files, their connectors, their sessions. We have no evidence of how other coding agents and MCP clients handle these, so those features are Claude-only, and best effort there. They read Claude's files, never write them, except where a command says so. Without Claude, they do nothing and nothing fails.

| Works in | Features |
| --- | --- |
| **Every MCP client** | The server and all its MCP tools; the profile file and its live reload; environments chosen with `PTC_ENV`, `PTC_DEFAULT_ENV` (a fallback, which the plugin and the extension fill from their Environment option) and `PTC_ENABLED`; sites, sign-ins, local servers; the commands `init`, `integrations`, `instances`, `login`, `logout`, `sites`, `environments [list]`, `help`. Standby also hides the tools in any client, but only Claude's connector modes switch it on. |
| **Claude Code and Claude Desktop** | Connector modes (`claude-connectors`, the `connectors` prompt, `replacesConnectors`, `integrations replaces`); `environments apply` (an environment's plugins for a folder); `overview`, which reads only Claude Code's and Claude Desktop's configuration; the plugin with its SessionStart message and its `/pro-tool-call:connectors` and `/pro-tool-call:environment` commands; the Desktop extension. |
| **Claude Desktop's Code tab** (tested on macOS; Windows and Linux untested) | The environment per saved Claude environment (`claudeEnvironments`, `environments use "<Claude environment>"`), read from the app's internal files, which may change between app versions; the per-session override (`environments use --session`), which needs the session id the Code tab passes (`--session-id` from a terminal); the session's steps in `environments which`. |

`ptc help` marks the commands that depend on Claude.

## Setup

Requires Node.js 22 or later. Sign in once (this opens your browser):

```bash
npx -y pro-tool-call login
```

Without a profile file the only agent is Rovo. Before it works, an Atlassian org admin must enable A2A under **Atlassian Administration → Agent2Agent connections**. Without that, calls fail with 403.

Sign in before you register the server with a client. Otherwise the first tool call waits for the browser sign-in, which can take longer than some clients' tool-call timeouts.

### Registering with a client

Every client needs the same thing: run `npx -y pro-tool-call` over stdio.
GUI apps often don't inherit your shell's `PATH` (nvm, for example). If `npx` isn't found, give its full path (`which npx`).

**Claude Code**

```bash
claude mcp add ptc -- npx -y pro-tool-call
```

Or install it as a plugin, which updates with each release:

```bash
/plugin install pro-tool-call --marketplace kelemen-marton/pro-tool-call
```

The plugin runs `npx -y pro-tool-call@<version>` for its own version, with the same settings as the Claude Desktop extension
(profile file, environment, request logging). Turn on auto-update for the `pro-tool-call` marketplace under **Marketplaces** in
`/plugin`, or run `/plugin marketplace update pro-tool-call`. The plugin also works in Cowork sessions on your computer; for
Claude Desktop chats, use the extension below.

Claude Code also loads the connectors of your claude.ai account (Gmail, Atlassian and so on) next to Pro-Tool-Call.
Pick one of three modes with the plugin's command, `/pro-tool-call:connectors <mode>`, or with the CLI:

| Mode | Pro-Tool-Call | claude.ai connectors |
| --- | --- | --- |
| `hide` | loads your integrations | switched off |
| `show` | on standby: enabled, its integrations hidden | on |
| `keep` | loads your integrations | on |

Until a mode is chosen, Pro-Tool-Call loads its integrations. The mode is per computer, not per client: every running
Pro-Tool-Call server follows it, the Claude Desktop extension and other clients' entries included.

The plugin stays enabled in every mode, so its command and reminder keep working; only what it shows changes. The
mode is saved in `claude-connectors.json` in Pro-Tool-Call's config folder. Running Pro-Tool-Call servers follow it
within a few seconds, in the sessions already open too: standby hides their tools (and relayed resources and prompts)
and tells the client the tool list changed; `hide` or `keep` brings them back. Standby changes only what the client
sees, never what was loaded or configured: the profile file, added sites, sign-ins and cached tool lists stay as they
are, a call already running finishes, and connections and local servers stay up for when the tools come back. A server
that starts on standby doesn't sign in, list tools or start local servers until the mode changes.

- **In Claude Desktop's Code tab**, the connectors follow your account's switches (the **+** menu), so the command has
  Claude switch them with the app's own tool. You approve the switches as the session's permission mode says. `hide`
  records which connectors it switched off, so `show` and `keep` turn exactly those back on, never ones you switched off
  yourself. Account switches apply wherever you use claude.ai, the web and mobile included: run `show` before moving to
  the mobile app, and `hide` when you're back.
- **In a terminal**, Claude Code hides the connectors while `ENABLE_CLAUDEAI_MCP_SERVERS` is false in
  `~/.claude/settings.json` (in `$CLAUDE_CONFIG_DIR` if set): `hide` sets it to false, `keep` to true, and `show` removes
  it. The command changes only that variable, the plugin's entry in `enabledPlugins` and its own entries in
  `deniedMcpServers`: connectors with `--keep-exceptions`, and plugins' copies of relayed servers (both below).

**Keeping some connectors.** Some connectors can't be relayed: those the client's vendor serves and signs in with your
account, such as Claude Docs and Claude Data. List the ones to leave on at the top of the profile file, by the name in
Claude's **+** menu:

```json
"keepConnectors": ["Claude Docs", "Claude Data"]
```

and hide with `--keep-exceptions` (`--all`, the default, hides every connector; a `hide` without either keeps the
scope of the `hide` in effect). With an empty or missing `keepConnectors`, `--keep-exceptions` hides every connector, as `--all` does:

- **In a terminal**, `ENABLE_CLAUDEAI_MCP_SERVERS` is all-or-nothing, so the command removes it and denies the other
  connectors one by one in `deniedMcpServers` (`{ "serverName": "claude.ai Gmail" }`), from those Claude Code has
  connected on this computer and those it lists for your account. It records the entries it writes, and every later mode change removes exactly those,
  never your own. A connector Claude Code connects later isn't denied until you hide again: the plugin's start-up
  message and `status` name it.
- **In the Code tab**, which ignores both settings for connectors, the command leaves the kept connectors on when it
  switches, and switches back on any of them an earlier `hide` switched off.

**Plugins that bring a server Pro-Tool-Call relays.** A plugin often bundles an MCP server with skills, commands or
hooks written for it. When one of your integrations relays the same server, `hide` and `keep` deny the plugin's own
copy in `deniedMcpServers` (`{ "serverName": "plugin:grafana-cloud-mcp:grafana-cloud" }`), so the server loads once,
through Pro-Tool-Call, and the plugin's other parts stay; `show` lets the copy back in. This works in a terminal and in
the Code tab. Pro-Tool-Call finds the copies in the plugins' manifests, by the same URL (scheme, host and path) or the
same local package; an integration's `replacesPluginServers` (`["<plugin>:<server>", ...]`, `[]` for none) replaces what
it finds. `claude-connectors status` lists the copies it denied.

```bash
npx -y pro-tool-call claude-connectors hide     # Pro-Tool-Call's integrations, not the connectors
npx -y pro-tool-call claude-connectors hide --keep-exceptions   # ... except the profile's keepConnectors
npx -y pro-tool-call claude-connectors show     # the connectors; Pro-Tool-Call on standby
npx -y pro-tool-call claude-connectors keep     # both
npx -y pro-tool-call claude-connectors status
```

When a session starts or is cleared, the plugin says which mode is in effect; unless it is `hide`, Claude offers once to
switch to `hide`. If you decline, nothing changes. `ENABLE_CLAUDEAI_MCP_SERVERS` is read only when a terminal session
starts; in the Code tab the account's switches apply to open sessions too.

**Which connectors to switch.** In Claude Code, `hide` turns off every claude.ai connector (or all but `keepConnectors`). Elsewhere, such as in Claude
Desktop's chats, you switch them yourself, and the `connectors` prompt lists the ones each integration takes over: name
them in its `replacesConnectors`, as they appear in Claude's **+** menu. `overview` also uses it to group a connector with
the integration that replaces it:

```json
"grafana": { "mcpMode": "plain", "mcpTools": { "url": "https://mcp.grafana.com/mcp" }, "replacesConnectors": ["Grafana Cloud"] }
```

Where an integration doesn't set `replacesConnectors`, Pro-Tool-Call fills it in from the connectors served at the
integration's own URL (scheme, host and path compared), as `ptc integrations` shows with "detected". Claude Code's files
keep only the names of connectors it has connected, so Pro-Tool-Call asks Claude Code for every connector of the
account with its URL (`claude mcp list`, run in the temporary folder, where it takes a few seconds) and keeps the list
in the config folder (`account-connectors.json`); detection reads that list. The list is made again when it is a day
old, or when Claude Code has connected a connector it lacks (a connector added to the account, once a session has
loaded it): in the background when the server starts, or by `ptc claude-connectors list` and `hide --keep-exceptions`
before they use it; `list --refresh` always makes it again. Running servers pick up a new list, from any of these, as
they pick up an edited profile. A connector
that wraps the same service behind another URL isn't found: name it yourself. A set list wins, `[]` included.

Clients other than Claude Code, such as Claude Desktop's chats, get a **`connectors`** prompt from Pro-Tool-Call (in the
**+** menu, under the extension) with the same modes. A chat can't reach the account's switches, so the prompt saves the
mode (and changes Claude Code's settings as the command does, where Claude Code is installed) and lists the connectors for you to switch in the **+**
menu: off for `hide`, back on for `show`. Pro-Tool-Call follows the new mode in a few seconds, without a restart.

**Claude Desktop**: install the extension, which shows as Pro-Tool-Call with its icon. Download
`pro-tool-call-<version>.mcpb` from the [latest release](https://github.com/kelemen-marton/pro-tool-call/releases/latest) and open it,
or use **Settings → Extensions → Advanced settings → Install Extension…**. It runs the bundled server, so it needs no `npx`
(Node.js 22 or later still is). Its settings can pick a profile file, the environment, and request logging. Secrets for
profiles (`PTC_SECRET_*`) still come from the environment variables Claude Desktop is started with.

**Extension or plugin?** Install one of them, not both:

- **Claude Desktop, including its Code tab:** the extension. Claude Desktop also runs it in Code sessions.
- **Claude Code in a terminal or an IDE:** the plugin, which updates itself.

Both run in Claude Desktop's Code tab, so with both installed every tool shows up twice there.

Each keeps its own copy of the settings, and neither sees the other's. To keep them from drifting apart, leave
the settings empty and make the choices in the profile file, which both read:

- **Profile file:** empty means `~/.config/pro-tool-call/integrations.json`.
- **Environment:** empty means the profile's `default` environment, or every integration without one
  (see [Environments](#environments-which-integrations-load-where)). A project's `PTC_ENV` wins over it.
- **Log requests:** `"logPayloads": true` at the top of the profile file turns it on; an unticked box leaves it on.

A setting filled in on one client is then an override for that client only, such as `all` for the environment.

Connectors added to your claude.ai account (Gmail, Atlassian and so on) show up in local clients too, next to
Pro-Tool-Call. To switch between them and Pro-Tool-Call, see the connector modes under Claude Code above.

To register it by hand instead, add it to `~/Library/Application Support/Claude/claude_desktop_config.json` as below.
**Cursor**: `~/.cursor/mcp.json`. **Windsurf**: `~/.codeium/windsurf/mcp_config.json`.

```json
{
  "mcpServers": {
    "ptc": { "command": "npx", "args": ["-y", "pro-tool-call"] }
  }
}
```

**VS Code**: `.vscode/mcp.json` or the user-level `mcp.json`.

```json
{
  "servers": {
    "ptc": { "type": "stdio", "command": "npx", "args": ["-y", "pro-tool-call"] }
  }
}
```

**Codex**: `~/.codex/config.toml`. Agent answers often take 20–30 s, so raise the tool timeout.

```toml
[mcp_servers.ptc]
command = "npx"
args = ["-y", "pro-tool-call"]
tool_timeout_sec = 300
```

### Installing globally or from source

`npm install -g pro-tool-call` installs two commands, `pro-tool-call` and the shorter `ptc`. Use either one in place of `npx -y pro-tool-call` above.

From a checkout: `npm install && npm run build`, then use `node /absolute/path/to/dist/index.js`.

## Tools

Each tool except `list_agents` takes an optional `agent` parameter. It names one of the configured A2A agents and defaults to the default agent; in `list_agent_tasks` and `forget_agent_conversation` it is a filter, and leaving it out means all agents.

| Tool | Purpose |
| --- | --- |
| `ask_agent(agent?, target?, message, contextId?, taskId?, skill?, input?, site?)` | Sends a message (up to 20,000 characters) and waits until the task finishes, needs input, or `PTC_ASK_TIMEOUT_MS` elapses. Returns the answer plus `agent`/`target`/`route`/`skill`/`site`/`organization`/`account`/`note`/`contextId`/`taskId`/`state`/`trace`, those that apply. |
| `list_agents()` | Lists the configured integrations: A2A agents with their skill names, MCP servers and local servers, each with its sites and sign-in state (the site, and with a site identity provider such as Atlassian, its cloud id, organization and account). Reads saved sign-ins and fetches public agent cards; it never signs in or sends credentials. |
| `list_agent_tasks(agent?, site?, unfinished?, refresh?, limit?)` | Lists the conversations this client started, newest first, kept across restarts: agent, site, title, `contextId`, and the last task's state, refreshed from the agent where a sign-in exists. |
| `get_agent_skills(agent?, target?)` | Lists the agent's skills from its card (including an authenticated extended card), with the input schema of skills that take structured input. |
| `get_agent_task(agent?, target?, site?, taskId, wait?, history?)` | Checks a task that was still running. With `wait: true` it waits until the task finishes or needs input (up to the ask timeout), following the agent's stream where it streams, else polling. With `history: true` it also shows the task's messages, oldest first, as the agent keeps them, plus the agent's current status message when the agent keeps it only there: the newest 50, each cut at 4,000 characters, and together with the answer at most 100k characters. |
| `cancel_agent_task(agent?, target?, site?, taskId)` | Cancels a running task. |
| `forget_agent_conversation(agent?, site?, contextId?, finished?)` | Removes saved conversations from `list_agent_tasks`: one by `contextId`, or with `finished: true` every conversation whose last task has ended, that is lost, or that never had a task. Only Pro-Tool-Call's record goes; the agent keeps its tasks. |

Integrations in [plain MCP mode](#plain-mcp-mode) add their own tools, named `<integration>__<tool>`, and take no A2A messages: the A2A tools list only the A2A agents, and are left out when there are none (`list_agents` stays). Each also has a `<prefix>__connect` tool until the tools of all its sites are listed (it signs in and lists them), and for integrations with named sites, in clients that can ask the user, `add_site` and `remove_site` add and remove sites (see [Adding sites from the chat or the command line](#adding-sites-from-the-chat-or-the-command-line)).

To continue a conversation, pass the same `agent` and `contextId`. To answer a task in the `input-required` state, also pass `taskId`.

### Conversations and task lifecycle

The agent owns its tasks' lifecycle and is asked for their current state; Pro-Tool-Call only keeps its own side, in a private file next to the credentials (`_sessions.json`, shared by all Pro-Tool-Call processes, kept for 30 days, at most 500 conversations):

- **Every conversation it starts is saved**: agent, site, routing (target, tenant, extension), the first 80 characters of the first message as a title (`PTC_SESSION_TITLES=0` turns titles off: conversations are then listed by start time, and titles saved earlier are removed on the next write), and each task's last known state. Follow-ups, `get_agent_task` and `cancel_agent_task` reuse it after a restart too, on the same site only, and `list_agent_tasks` lists them. Each MCP client lists only the conversations it started.
- **An answer goes to the waiting task**: a message with only the `contextId` of a conversation whose task waits for input (`input-required`, `auth-required`) is sent with that task's `taskId`, after the agent confirms (`GetTask`) that it still waits.
- **Listing never signs in**: `list_agent_tasks` refreshes states with saved or refreshable credentials only; a site whose sign-in has lapsed is shown as not refreshed. It shows 20 conversations unless `limit` says otherwise (at most 50) and refreshes up to 10 unfinished tasks among them; with `refresh: false` it shows the saved states.
- **An ended task is never resumed**: a message naming a task that completed, failed, was canceled or rejected starts a new task in the same conversation, as A2A requires.
- **Lost conversations are marked**: when the agent no longer knows a task (A2A `TaskNotFound`, e.g. after an app was reinstalled), the conversation is marked lost instead of being retried.
- **Forgetting is local**: `forget_agent_conversation` removes conversations from the saved list (one by `contextId`, or with `finished: true` all that have ended, are lost or never had a task). A2A has no way to delete a task, so the agent keeps its copy, and a running task keeps running: cancel it first if it should stop. Asking again with a forgotten `contextId` saves the conversation again.

The answer's metadata explains such adjustments in a `note:` line.

### Sites: one integration, several sign-ins

One integration can serve several sites (installations, tenants), each with its own sign-in. List them in the profile's `sites`, or sign in with `login <integration> --site <host>`: a site you've signed in to counts as one of its sites. Answers name their site in the metadata block, and per-site endpoints (`{site}`) and per-site metadata (`siteMetadata`) follow the site that answers. A site is a hostname (or a URL), and for most integrations it is a label for a separate sign-in.

The MCP and A2A specifications have no name for several separate sign-ins behind one endpoint, and each provider has its own: Atlassian has sites, Grafana Cloud stacks, Slack workspaces, GitHub organizations, others tenants. Pro-Tool-Call calls them all **sites**; a site's `description` and `aliases` can use the provider's word (`"Grafana Cloud Prod EU stack"`).

**Site identity.** Where a provider's tokens say which site they belong to, a profile can name that provider in `siteIdentity`, and Pro-Tool-Call then checks which site each sign-in belongs to. The one provider built in is `"atlassian"`, which the Rovo preset sets; set it yourself on other integrations that sign in with Atlassian (Forge apps, for example). It applies only to sign-ins from that provider's own authorization server; with another one the site stays a label. Without `siteIdentity` Pro-Tool-Call never reads a token's claims, and logs a hint when an integration signs in with Atlassian.

#### Atlassian sites (`"siteIdentity": "atlassian"`)

An Atlassian sign-in is bound to the site you pick on the consent screen. Every answer therefore names its site, organization and account, for example:

```
agent: rovo
site: https://abc.atlassian.net
organization: 065fd618-…
account: Ada Lovelace (5eaf95b4…)
```

Pro-Tool-Call reads the site's cloud id, the organization id and the account id (`sub`) from the access token itself, and compares the cloud id with the site's public `https://<site>/_edge/tenant_info`. The account's display name comes from Atlassian's `https://api.atlassian.com/me` (the `read:me` scope Rovo sign-ins include); that is the only call besides the agent that carries the token, and only the id and name are kept. The result is stored next to the tokens, so this happens once per sign-in. Without a configured site, `login` asks which site you chose (in a terminal); otherwise answers show `site: cloud id …` until you add `sites` to the profile. A bare name such as `abc` is short for `abc.atlassian.net`. A profile endpoint can contain `{cloudId}`, filled from the site's `tenant_info`.

**Several sites.** Sign in to each one; each gets its own sign-in, and a site you've signed in to counts as one of the agent's sites (no profile change needed):

```bash
ptc login rovo --site abc.atlassian.net
```

```bash
ptc login rovo --site xyz.atlassian.net
```

Choose that site on Atlassian's consent screen. `login` checks that the site exists before opening the browser, then checks the token against it and drops a sign-in for another site. If a saved sign-in of the agent already belongs to the site (for example one made under a mistyped name), `login` reuses it instead of opening the browser. You can also list sites in the profile (`"sites": ["abc.atlassian.net", "xyz.atlassian.net"]`), for example to have them offered before you sign in; such a site signs in on first use. A sign-in made before sites existed counts as its site once the site is known (configured, or confirmed at `login`). To sign in to a site again, with another account for example, run `ptc logout rovo --site <site>` first.

Sites can be custom domains (`login rovo --site jira.acme.com`); each is checked against its own `tenant_info`. A site is identified by its cloud id, so after a rename (or when switching to its custom domain), `login --site <new name>` moves the existing sign-in to the new name without signing in again, and the old name disappears.

`ask_agent` then picks the site from, in order: the `site` parameter (`abc`, `abc.atlassian.net` or a URL), the conversation's site for follow-ups (`contextId`/`taskId`), the only site, or the one configured site named in the message ("Ask Rovo on abc.atlassian.net …"). Otherwise the user is asked: through an MCP elicitation prompt where the client supports it, else the tool returns the list of sites and the model asks. When the default agent has no sites and the message names no target, a `site` that only one agent lists also picks that agent; otherwise pass `agent` too.

If a sign-in turns out to be for another site than the configured one, Pro-Tool-Call refuses to send the message, drops those tokens, and the next call opens the sign-in page again. An earlier single sign-in is moved to the matching site's credentials on first use, so you don't have to sign in again. Integrations without `siteIdentity` keep separate sign-ins per site in the same way, without these checks.

### Skills and structured input

A2A has no core field for choosing a skill yet ([a2aproject/A2A#1989](https://github.com/a2aproject/A2A/issues/1989)). Pro-Tool-Call follows the proposed standard, the data-only [Media Type Schemas extension](https://github.com/a2aproject/A2A/issues/2396) (`https://a2a-protocol.org/extensions/media-type-schemas/v1`). With it, an agent card publishes a schema for each structured media type and, per skill, a canonical input mode.

- `get_agent_skills` shows each skill and, where the card declares one, its structured input (and output) media type and schema. Inline schemas are shown (for one over 8,000 characters, only its size); referenced ones are listed by URL and digest, not fetched.
- `ask_agent` with `skill` (and, for structured skills, `input`, a JSON object) asks for that skill:
  - **typed**: if the skill has a canonical input mode and the agent speaks v1.0 or later, `input` is sent as a `data` part with that media type, next to the message text. Pro-Tool-Call activates the extension (so the agent can report non-conforming input) and lists the skill's canonical output mode first in `acceptedOutputModes`;
  - **instruction**: otherwise the message starts with `Use your "<name>" skill (id <id>).`, and `input` follows as a JSON block.
- A skill applies to one message only. The answer's metadata says which way was used, for example `skill: quote (typed)`.
- Pro-Tool-Call does not validate `input` against the schema; the extension makes that the agent's job. A skill hint never grants extra permissions.

## Integrations: the profile file

Everything Pro-Tool-Call connects to is an **integration**: an A2A agent (Rovo, your own agents), a remote MCP server whose tools it forwards (plain mode), or a local MCP server it starts. Each is one entry under `"integrations"` in the profile file, with its sites, and environments choose which load. Files and commands from before this name keep working: `"agents"` as the key (not both in one file), `agents.json` as the file while there is no `integrations.json`, and `ptc agents` / `agents add`. Sign-ins are stored by each entry's name, so the new names need no migration.

The profile file is `~/.config/pro-tool-call/integrations.json`. There is one per user: environments, not other files, choose what loads per project. To keep it elsewhere, set the plugin's or the extension's **Profile file** option, or `PTC_PROFILES` where you register Pro-Tool-Call (at user level, never in a project's settings). The plugin and the extension take it from their option only, so a project's settings can't choose another file; for the same reason they ignore an `XDG_CONFIG_HOME` inside the project folder and use `~/.config`. Pro-Tool-Call logs which file it uses and what chose it. Without the file, only the built-in Rovo agent is loaded (Pro-Tool-Call says so in its log). Pro-Tool-Call never writes this file on its own: `ptc init` writes a starter one with the Rovo agent and the `terminalClients` list, and it never overwrites an existing file.
`ptc integrations` lists what's configured.

**Edits apply while it runs.** Pro-Tool-Call watches its profile file. After an edit (by hand, or with
`ptc integrations add`, `integrations replaces` or `instances add`) it reads and checks the file, builds the new set of
integrations in full, and only then switches to it in one step, telling the client its tools, resources and prompts
changed: no restart, and open sessions keep their history. If the file can't be read or checked (the same checks as at
startup), has gone missing, or would leave the running environment with nothing to load (say, the environment `PTC_ENV`
names is gone), the integrations stay as they were and the log says why; the next save is picked up. A file created
while it runs (`ptc init`) is loaded too. Calls already running finish on the integrations they started on, however long
their own limits let them run (a call reporting progress, a question to the user, a sign-in), up to an hour. Sign-ins, conversations, cached tool lists and added sites are on disk, so they carry over.
An integration whose profile the edit left as it was keeps its connections (turning `logPayloads` on or off renews them all), and its local servers keep running and
aren't listed again; one that changed gets new ones, and one that was removed is stopped once its calls have finished.
Running servers reload up to a second apart, so one edit doesn't start every client's servers at the same moment.
Resource subscriptions are renewed. A save that changes nothing (a `touch`,
a sync tool) is noticed and ignored. The file's folder is watched with the system's file events, so an idle server
doesn't wake up to check; where that isn't possible (a symbolic link, no folder yet), the file is checked every 5
seconds. Environment variables (`PTC_ENV`, `PTC_PROFILES` and the rest) and the
server's instructions stay as they were at the start; the instructions tell the model that `list_agents` shows the
current integrations. The file's own settings (`logPayloads`, `terminalClients`) follow it.

```json
{
  "default": "rovo",
  "integrations": {
    "rovo": { "preset": "rovo" },

    "found": {
      "description": "An agent Pro-Tool-Call finds from one URL",
      "url": "https://agents.example.com/report-writer"
    },

    "helper": {
      "description": "Internal helpdesk agent",
      "cardUrl": "https://helper.example.com/.well-known/agent-card.json"
    },

    "keyed": {
      "cardUrl": "https://agent.example.com/.well-known/agent-card.json",
      "auth": { "type": "header", "name": "X-Api-Key", "valueEnv": "PTC_SECRET_KEYED" }
    },

    "forge-app": {
      "description": "Example: an Atlassian Forge app's agent exposed through apiRoute",
      "endpoint": { "url": "https://api.atlassian.com/svc/jira/{cloudId}/apps/<app-id>_<env-id>/a2a", "version": "1.0" },
      "streaming": false,
      "sites": ["abc.atlassian.net"],
      "siteIdentity": "atlassian",
      "auth": {
        "type": "oauth",
        "clientId": "<3LO client id>",
        "clientSecretEnv": "PTC_SECRET_FORGE_APP",
        "authorizationEndpoint": "https://auth.atlassian.com/authorize",
        "tokenEndpoint": "https://auth.atlassian.com/oauth/token",
        "scopes": ["read:agent:custom", "read:forge-app:jira", "offline_access"],
        "authorizeParams": { "audience": "api.atlassian.com", "prompt": "consent" }
      }
    },

    "forge-tools": {
      "description": "Example: an Atlassian Forge app that exposes A2A methods as rovo:mcp tools",
      "mcpTools": {
        "url": "https://mcp.atlassian.com/forge/<app-id>",
        "toolPrefix": "my-app-",
        "toolSuffix": "_development"
      },
      "sites": ["abc.atlassian.net"],
      "siteIdentity": "atlassian"
    },

    "monitoring": {
      "description": "Example: a remote MCP server whose own tools are forwarded, with two sites",
      "mcpMode": "plain",
      "sites": {
        "prod": { "url": "https://prod.monitoring.example.com/mcp", "aliases": ["production"] },
        "stage": { "url": "https://stage.monitoring.example.com/mcp" }
      }
    },

    "filesystem": {
      "description": "Example: a local MCP server, limited to the session's folder",
      "mcpMode": "plain",
      "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "${workspaceFolder}"] }
    }
  }
}
```

`rovo`, `found`, `helper`, `keyed` and `forge-app` are A2A agents, `forge-tools` an agent reached through an MCP server, `monitoring` a remote MCP server and `filesystem` a local one.

| Field | Meaning |
| --- | --- |
| `preset` | `"rovo"` fills in Rovo's card, auth, quirk, site identity and hints. Other fields override it. |
| `url` | Instead of `cardUrl`, `endpoint` and `mcpTools`: the agent's URL. Pro-Tool-Call finds its card and transport (a static card, else A2A tools over MCP); see [Finding an agent from one URL](#finding-an-agent-from-one-url). |
| `allowedOrigins` | With `url`: origins (such as `https://rpc.example.org`) other than the url's own that the card may name, as a JSON-RPC endpoint or an MCP server. Any other origin is refused before credentials are sent. |
| `cardUrl` | The agent card. It supplies the endpoint (a JSON-RPC interface, or the [MCP tools binding](#finding-an-agent-from-one-url)), protocol version, streaming support and OAuth hints. URLs in it may contain `{site}`, and with `siteIdentity` `{cloudId}`. |
| `endpoint` | `{ url, version }` for agents without a public card. Overrides the card. The URL may contain `{site}`, filled per site, and with `siteIdentity` `{cloudId}` (see the `forge-app` example). |
| `mcpTools` | Instead of `cardUrl` and `endpoint`: an MCP server, either remote (`url`) or a program on your machine (`command`; see [Local servers](#local-servers)). Without `mcpMode`, its tools implement the A2A methods of an agent; in plain mode, its own tools are forwarded. `{ url, toolPrefix?, toolSuffix?, tools?, version? }`; the URL may contain `{site}`, filled per site, and with `siteIdentity` `{cloudId}`. See [Agents reachable as MCP tools](#agents-reachable-as-mcp-tools). |
| `mcpMode` | For integrations behind an MCP server: `"a2a"` (the default) runs A2A over its tools; `"plain"` forwards its own tools instead. See [Plain MCP mode](#plain-mcp-mode). |
| `forwardedTools` | With `"mcpMode": "plain"`: `{ include?, exclude?, prefix?, max? }`, which tools are forwarded, under what prefix, and how many at most (default 256, at most 1,024). |
| `relay` | With `"mcpMode": "plain"`: `{ sampling, resources, prompts, apps, roots }`. `roots` passes the client's roots to a local server; `sampling` passes the sites' sampling requests on to the client; `resources` forwards the sites' resources and resource templates; `prompts` forwards their prompts; `apps` says where the tools' MCP Apps views go (a prototype): `"if-declared"` (the default) to clients that declare they render them, `"always"` also to clients that don't say except terminal clients (`terminalClients`), `"never"` nowhere; unset or `"if-declared"`, the user is asked once after signing in whether to make it `"always"`. The others are off by default. |
| `forwardedContent` | With `"mcpMode": "plain"`: `{ mimeTypes }`, image, audio and file types forwarded in results besides the built-in list. Never `text/html` or `image/svg+xml`. |
| `streaming` | Overrides the card's streaming capability. |
| `auth` | Defaults to `{ "type": "oauth" }` (discovery, then the published identity or dynamic client registration). Options: `oauth` with optional `clientId`/`clientSecretEnv` (pre-registered client), `clientRegistration` (see [Client identity](#client-identity)), `authorizationEndpoint` + `tokenEndpoint` (skips discovery; `clientSecretEnv` needs them and `clientId`), `scopes`, `issuer`, `resource`, `authorizeParams`, `redirectUri` (see [Callback URLs](#callback-urls)); `header` (`name` + `valueEnv`); `none`. |
| `quirks.streamDeltasWithoutAppend` | For agents that stream text deltas with `append: false` while the artifact is still open. The A2A spec says such chunks replace the text, so without this flag only the last chunk would remain. The Rovo preset turns it on; it's off for every other profile unless set. When a stream looks like this but the flag is off, Pro-Tool-Call logs a hint and keeps following the spec. |
| `forbiddenHint` | Advice appended to 403 errors. |
| `description` | What the integration is for, shown to the model in the server instructions and tool descriptions. |
| `targets` | Agents or sub-agents behind this endpoint, each with optional `agent`, `tenant`, `extension`, `instruction`, `metadata`, `siteMetadata`, `aliases`, `keepAlias` and `description`. See [Addressing agents behind an endpoint](#addressing-agents-behind-an-endpoint). |
| `defaultTarget` | A target every message to this agent goes to, whatever alias or `target` the message names. See [Enforced default target](#enforced-default-target). |
| `metadata` | Raw `message.metadata` added to every message to this agent (non-standard; see [Raw metadata](#raw-metadata)). |
| `siteMetadata` | Raw metadata for one site only, merged over `metadata`. See [Raw metadata](#raw-metadata). |
| `sites` | Optional, at most 20: sites (hostnames such as `tenant.example.com`) to sign in to separately; sites signed in to with `login --site` are added automatically. See [Sites](#sites-one-integration-several-sign-ins). In plain mode also an object of [named sites](#named-sites-several-instances-of-one-server), each with its own URL. |
| `siteIdentity` | Optional: `"atlassian"` to check which site each sign-in belongs to, allow bare site names and `{cloudId}`. The Rovo preset sets it. See [Site identity](#sites-one-integration-several-sign-ins). |
| `tags` | Tags for the whole integration, for [environments](#environments-which-integrations-load-where) and `bridge_sites`. |
| `defaultSite`, `userSites`, `fanOut` | Plain mode: the site that takes calls naming none; `false` refuses sites the user adds; `false` or `{ include?, exclude? }` for calls to several sites. See [Named sites](#named-sites-several-instances-of-one-server). |
| `instructions` | Your own note (up to 500 characters), added to the server instructions. |
| `replacesConnectors` | The connectors the integration takes over (see [Registering with a client](#registering-with-a-client)). |
| `replacesPluginServers` | The plugin servers it replaces, as `<plugin>:<server>`; unset, those with the same URL or local package are found in the plugins' manifests; `[]` for none (see [Registering with a client](#registering-with-a-client)). |
| `instances` | Local servers: named instances for environments. See [Local servers](#local-servers). |

Top-level keys: `default` (the default A2A agent, not a plain-mode integration; without it, `rovo` if there is one, else the first A2A agent in the file), `integrations`, `environments`, `claudeEnvironments`, `keepConnectors` (the claude.ai connectors `claude-connectors hide --keep-exceptions` leaves on; see [Registering with a client](#registering-with-a-client)), `terminalClients` and `logPayloads`.

Secrets never go in the profile file. `clientSecretEnv` and `valueEnv` name environment variables, and those names must start with `PTC_SECRET_` (or `A2A_BRIDGE_SECRET_`, the prefix from before the rename). That way a hostile profile can't send arbitrary environment secrets to its endpoint.

### A2A agents

An A2A agent connects natively (an agent card and a JSON-RPC endpoint) or through an MCP server whose tools implement the A2A methods. The client reaches every agent through the same A2A tools (`ask_agent` and the rest).

#### Finding an agent from one URL

With `url` instead of `cardUrl`, `endpoint` or `mcpTools`, Pro-Tool-Call works out the rest. It tries, in order:

1. **A static card**, fetched publicly, without credentials or redirects: `url` itself if it ends in `.json`, otherwise `<url>/.well-known/agent-card.json`, then `<url>/.well-known/agent.json`. For a URL with a path, only cards under that path count, never the host's own card: on a shared host (an MCP gateway serving many agents) that would describe someone else's agent. A 4xx status (other than 408 and 429), an HTML page, an SSE stream or anything else that isn't a card means there's no card there. A timeout, a network error, 408, 429 or a 5xx leaves it open: the search stops with an error, without sending credentials anywhere, and the next call tries again. Unless it ends in `.json`, the URL itself is never fetched with a plain GET (an MCP server may answer with an event stream).
2. **A2A tools over MCP at `url`**, with credentials (the same sign-in discovery as `mcpTools`). Pro-Tool-Call lists the server's tools and uses the one set named `<prefix>send-message<suffix>`, `get-task`, `cancel-task` and `describe` with a shared prefix and suffix; no such set, or several, means there is no agent there (name one with `mcpTools` instead). The card comes from the `describe` tool.
3. **The binding the card names.** A card that declares the [MCP tools binding](#the-mcp-tools-binding-in-an-agent-card) is reached through the MCP server and tools it names. Otherwise Pro-Tool-Call uses the card's JSON-RPC interface, as with `cardUrl`. URLs in a card may contain `{site}`, and with the profile's `siteIdentity` `{cloudId}`, filled per site as in `endpoint`.

The chain runs once per connection. A card from step 1 that names no usable binding falls through to step 2; a `.json` URL that isn't a card stops there. When nothing is found, the error lists what was tried, and the next call looks again. `cardUrl`, `endpoint` and `mcpTools` still work as before and never start this search, and the MCP tools binding is also honoured in a card that `cardUrl` names.

What a card may do depends on where it came from:

- A **static card** (step 1) may name a JSON-RPC endpoint or an MCP server on another origin than the profile's `url` only if that origin is listed in the profile's `allowedOrigins`; otherwise the connection is refused. Sign-in is discovered at that URL and bound to it; an `https` card can't name a cleartext URL, but a card on a loopback host may name an `https` one.
- A **card fetched over MCP** (step 2) may only confirm the server it came from (and the A2A version spoken there). JSON-RPC interfaces it lists, and an MCP tools binding for another URL, are ignored and logged.
- When a card refresh (`PTC_CARD_TTL_MS`) finds that the binding changed (another URL, even on the same origin, another transport or authorization server), Pro-Tool-Call keeps the current connection and logs it; the saved sign-in stays bound to the URL it was made for.

#### Agents without a public card

Some agents publish no card that anyone can fetch, for example when every request to them, a GET included, needs a token. Give such an agent an `endpoint` (URL and protocol version); Pro-Tool-Call then resolves its card after sign-in, along a fallback chain, once per connection:

1. the profile's `cardUrl`, fetched publicly, if the agent also publishes a card elsewhere (e.g. on the vendor's site);
2. `<endpoint>/.well-known/agent-card.json`, fetched with the agent's credentials, on the endpoint's origin only and without redirects. A2A's standard location is the domain root, which an agent on a shared host can't own, so this is a convention;
3. the authenticated extended card (A2A `GetExtendedAgentCard`, on the same endpoint), when the card so far advertises it (`capabilities.extendedAgentCard`) or there is no card at all.

Cards from steps 2 and 3 supply skills, capabilities (including streaming) and descriptions; the endpoint and security schemes always come from the profile.

Patterns that often come with such agents:

- **Per-site endpoints.** When each installation (site, tenant) of an agent has its own URL, the endpoint is a template: `{site}` is replaced with the site's hostname, and each site gets its own sign-in (`login <agent> --site <host>`). `{cloudId}` needs `"siteIdentity": "atlassian"`: it is filled from an Atlassian site's public `tenant_info`.
- **Polling.** An agent whose platform returns one response per request can't stream; set `"streaming": false`. It should accept the message, return the task at once, and do the work in the background. Long tasks are followed with `get_agent_task` and `wait: true`, and survive restarts (see [Conversations](#conversations-and-task-lifecycle)).
- **Pre-registered OAuth clients.** When the authorization server supports neither Client ID Metadata Documents nor dynamic client registration, set `auth.clientId`, the `authorizationEndpoint` and `tokenEndpoint`, `scopes`, any `authorizeParams` the provider requires, and `clientSecretEnv` for a confidential client. The secret is only sent to the configured `tokenEndpoint`.

#### Example: a Forge app's REST API

The `forge-app` profile above applies these patterns to an Atlassian Forge app that exposes A2A JSON-RPC through `apiRoute` (a Forge Preview feature). This design hasn't been tested end to end against Forge yet.

- **Per site.** An `apiRoute` URL belongs to one site: `https://api.atlassian.com/svc/jira/{cloudId}/apps/<app-id>_<env-id>/a2a`, or `https://{site}/gateway/api/svc/jira/apps/<app-id>_<env-id>/a2a`. A site admin must enable the app's REST APIs in Connected apps first.
- **No public card.** The app can serve its card with a `GET` `apiRoute` next to `POST /a2a`, and answer `GetExtendedAgentCard` on the same `POST` route.
- **Polling.** Forge functions return a single response.

##### Setting up OAuth 2.0 (3LO) for a Forge app's REST APIs

Forge app REST APIs are called with a pre-registered 3LO client (there is no dynamic client registration), following Atlassian's [Access REST APIs exposed by a Forge app](https://developer.atlassian.com/platform/forge/access-rest-apis-exposed-by-a-forge-app/):

1. **Enable the app's REST APIs** (site or organization admin, once per site): Atlassian Administration → **Apps** → **Sites** → *the site* → **Connected apps** → the Forge app → **View app details** → **App REST APIs**. They are off by default, and turning them off blocks the calls immediately.
2. **Create the 3LO client** (a member of that site) in the [developer console](https://developer.atlassian.com/console/myapps/): **Create** → **OAuth 2.0 integration**, then
   - **Permissions** → **Add Marketplace or custom app** → choose the site, then the Forge app and environment, and select the scopes its documentation maps to the A2A routes (e.g. `read:agent:custom`). Add the Forge product scope too: `read:forge-app:jira` for Jira (`read:forge-app:confluence` for Confluence). Repeat for each site;
   - **Authorization** → callback URL: Pro-Tool-Call's loopback listener `http://127.0.0.1:33418/callback` by default. If the console wants another form, set the same URL in the profile's `auth.redirectUri` (see [Callback URLs](#callback-urls));
   - copy the client ID into `clientId`, and keep the secret for the next step.
3. **Provide the secret** in the environment variable that `clientSecretEnv` names (`PTC_SECRET_FORGE_APP` above): in your shell for `login`, and in the `env` block of Pro-Tool-Call's entry in your MCP client's configuration. It is never written to disk, and it is only sent to the configured `tokenEndpoint`.
4. **Sign in per site:** `ptc login forge-app --site abc.atlassian.net`, choosing that site on the consent screen. `offline_access` gives a refresh token; Pro-Tool-Call refreshes (and rotates) it on its own afterwards.

`audience=api.atlassian.com` and `prompt=consent` in `authorizeParams` are required by Atlassian's 3LO. Not yet verified against a live Forge app: which callback forms the developer console accepts, and whether these tokens name their site the way Rovo's do (if not, the configured site is shown as a label but not checked against the token).

#### Agents reachable as MCP tools

An agent doesn't need an A2A JSON-RPC endpoint of its own. It can sit behind a remote MCP server whose tools implement the A2A methods, for example on a platform that hosts MCP servers but not arbitrary HTTP routes. Pro-Tool-Call then runs its usual A2A flow (send, poll, answer an input-required task, cancel, read the card) by calling those tools. There are two ways to tell it so: a profile's `mcpTools`, or an agent card that declares the [MCP tools binding](#the-mcp-tools-binding-in-an-agent-card).

**The tool contract.**

| A2A method | Default tool name | Arguments | Tool result |
| --- | --- | --- | --- |
| `SendMessage` | `<prefix>send-message<suffix>` | `message` (text), `contextId`, `taskId` (to answer a task that needs input); `messageId` and `metadata` if the tool's input schema declares them | `{ "task": <Task> }` (or `{ "message": <Message> }`) |
| `GetTask` | `<prefix>get-task<suffix>` | `taskId` | the Task |
| `CancelTask` | `<prefix>cancel-task<suffix>` | `taskId` | the Task |
| `GetExtendedAgentCard` | `<prefix>describe<suffix>` | none | the AgentCard |

- **Tool names.** MCP hosts often add a prefix and a suffix (an app name, an environment such as `_development`). In a profile, `toolPrefix` and `toolSuffix` (letters, digits, `_`, `-`, `.`) build the defaults above, and `tools` names any of them explicitly, e.g. `"tools": { "GetExtendedAgentCard": "my-agent-card" }`. Without names (a `url` profile, or a card that gives none), Pro-Tool-Call lists the server's tools and uses the one set with a shared prefix and suffix. When a tool is missing, the error lists the tools the server does offer.
- **Results.** A tool returns its A2A object (v1.0 by default; `"version": "1.1"` for 1.1 objects) as JSON text or as `structuredContent`. A host's wrapping as `{"content": "<the object as a JSON string>"}` is unwrapped. Errors come back as a result, `{ "error": { "code": "TASK_NOT_FOUND", "message": "…" } }`: A2A's error names (`TASK_NOT_FOUND`, `TASK_NOT_CANCELABLE`, `UNSUPPORTED_OPERATION`, …) and JSON-RPC codes are treated like the matching JSON-RPC errors, so a task the agent no longer knows is marked lost in [saved conversations](#conversations-and-task-lifecycle). Other codes (an agent's own, such as `TASK_ENDED`) are shown as they are.
- **Polling only.** A tool call is one request and one response, so there is no streaming (`streaming: true` is rejected with `mcpTools`) and no MCP task to wait on: the send tool should return the task at once and do the work in the background.
- **Only text and ids reach the agent.** Tool arguments carry no `tenant`, `A2A-Extensions` header or data part, so [targets](#addressing-agents-behind-an-endpoint) fall back to their text instruction, typed skill input is sent as text, and `metadata` is sent only when the send tool declares a `metadata` argument (tools usually refuse unknown arguments). Pro-Tool-Call logs each of these once. If the send tool declares `messageId`, each message gets a random one, kept when the message is re-sent after the server drops the MCP session.
- **Sign-in.** `auth` defaults to OAuth with discovery, as MCP authorization specifies: the MCP server answers `401` with `WWW-Authenticate: Bearer resource_metadata=…`, its protected-resource metadata names the authorization server, and Pro-Tool-Call signs in with its [client identity](#client-identity). The scopes requested are `auth.scopes` if set, else those the agent's card names, else those the protected-resource metadata lists.
- **MCP.** Pro-Tool-Call speaks MCP over Streamable HTTP (JSON or SSE responses), keeps one MCP session per connection and starts a new one when the server drops it. Requests never follow redirects, responses are size-limited, and a 401 renews the token once, as for A2A endpoints.

##### The MCP tools binding in an agent card

An agent card says that its agent is reached this way by declaring this extension in `capabilities.extensions`, with `required: false` so that clients that don't know it still work:

```
tag:kelemen-marton.github.io,2026:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1
```

The URI is an identifier ([RFC 4151](https://www.rfc-editor.org/rfc/rfc4151) tag), not a link. Its params:

| Param | Required | Meaning |
| --- | --- | --- |
| `mcpUrl` | yes | The MCP server (Streamable HTTP). `https`, or `http` on loopback hosts for local testing. It may contain `{site}`, and with the profile's `siteIdentity` `{cloudId}`, filled per site as in a profile's `endpoint`. |
| `version` | no | The A2A version of the objects the tools take and return: `"1.0"` (default) or `"1.1"`. |
| `tools` | no | The tool for each of `SendMessage`, `GetTask`, `CancelTask` and `GetExtendedAgentCard`: all four, each a valid MCP tool name. Without it, Pro-Tool-Call finds the one set of default-named tools. |
| `resultEnvelope` | no | `"content-json"`: text results are wrapped as `{"content": "<JSON>"}`. |

Params Pro-Tool-Call doesn't know are ignored, so later versions can add optional ones. A card whose params can't be used (no `mcpUrl`, a cleartext one, an invalid tool name, an unknown envelope) is treated as if it didn't declare the extension, and Pro-Tool-Call logs why. The card can be a static file (see [Finding an agent from one URL](#finding-an-agent-from-one-url)) or the one the `describe` tool returns.

A generic example, a static card naming an MCP server on another host:

```json
{
  "name": "Report writer",
  "description": "Drafts weekly status reports.",
  "version": "1.0.0",
  "capabilities": {
    "extensions": [
      {
        "uri": "tag:kelemen-marton.github.io,2026:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1",
        "required": false,
        "params": {
          "mcpUrl": "https://mcp.example.com/agents/report-writer",
          "version": "1.0",
          "tools": {
            "SendMessage": "report-writer-send-message",
            "GetTask": "report-writer-get-task",
            "CancelTask": "report-writer-cancel-task",
            "GetExtendedAgentCard": "report-writer-describe"
          }
        }
      }
    ]
  },
  "skills": [{ "id": "weekly-report", "name": "Weekly report", "description": "Drafts a status report from the week's notes." }]
}
```

**Example: an Atlassian Forge app.** A Forge app can expose its A2A methods as `rovo:mcp` tools, which Atlassian's MCP gateway serves at `https://mcp.atlassian.com/forge/<app-id>`, with tool names such as `<action-key>_development` and results wrapped as `{"content": …}`. No developer-console app or client secret is needed, only standard MCP authorization. A profile can name it directly:

```json
"forge-tools": {
  "mcpTools": { "url": "https://mcp.atlassian.com/forge/<app-id>", "toolPrefix": "my-app-", "toolSuffix": "_development" },
  "sites": ["abc.atlassian.net"],
  "siteIdentity": "atlassian"
}
```

or just as `"url": "https://mcp.atlassian.com/forge/<app-id>"`. Its `describe` tool can return a card that declares the binding with `"mcpUrl": "https://mcp.atlassian.com/forge/<app-id>"` and `"resultEnvelope": "content-json"`. `ptc login forge-tools --site abc.atlassian.net` signs in; pick the site on the consent screen.

##### A2A tools next to direct tools

One MCP server can serve both kinds of client at once:
- **A2A-aware clients** (such as Pro-Tool-Call) call the four A2A tools;
- **plain MCP clients** let their model call tools shaped for the job.

Both sets share the server, the sign-in and the token. For the report writer in the example card above:

| Set | Tools | Arguments → result |
| --- | --- | --- |
| A2A tools | `report-writer-send-message`, `-get-task`, `-cancel-task`, `-describe` | A2A messages in; a Task or the AgentCard out |
| Direct tools | `report-writer-start-report`, `-get-report`, `-cancel-report`, or a one-shot `report-writer-draft` | Arguments such as `week` and `team`; a run id and a plain state, or readable text |

- **The binding names the A2A set.** Tools it doesn't name are plain MCP tools, and in A2A mode Pro-Tool-Call never calls them. Without `tools` in the binding, Pro-Tool-Call finds the four default-named tools by their shared prefix and suffix, and ignores the rest. A plain MCP client sees every tool; its model picks by name and description.
- **One engine behind both sets.** Make a run started with a direct tool and an A2A task the same object in the agent's storage. Then either set can read or cancel it, and there is one code path to keep correct.
- **Direct tools shaped for a model.** Give them required arguments that fit the job, so the schema asks for what an A2A agent would ask for in an input-required turn. Return readable results, and use a start and poll pair for long work (or MCP tasks, where the server supports them).
- **Mark the A2A tools on the MCP side.** MCP has no standard for grouping tools. Tool definitions allow a `_meta` field, whose keys take a reverse-DNS prefix, so the binding URI goes in the value, e.g. `"_meta": { "com.example/a2a-binding": { "uri": "tag:kelemen-marton.github.io,2026:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1", "method": "SendMessage" } }`. A line in the description, such as "For A2A clients; for direct use call `report-writer-start-report`", steers models toward the right tool. Pro-Tool-Call relies on neither.
- **Every client sees the same tools.** To keep the A2A tools away from plain clients, serve them at a separate MCP URL and name that one in `mcpUrl`.
- **Register the agent once per client.** With both the agent's MCP server and Pro-Tool-Call registered, the model sees two tool sets for the same agent and has to guess between them. To give a client the direct tools, use Pro-Tool-Call's [plain MCP mode](#plain-mcp-mode) instead of registering the server too.

### Plain MCP mode

This is how MCP server integrations connect, remote and local alike: the client gets the server's own tools.

With `"mcpMode": "plain"`, Pro-Tool-Call forwards an MCP server's own tools to the client instead of talking A2A over them. The integration is reached as in A2A over MCP (`mcpTools`, `url`, or a `cardUrl` card naming the [MCP tools binding](#the-mcp-tools-binding-in-an-agent-card)), with the same sign-in, sites, size limits and HTTPS rules; a card that names a JSON-RPC endpoint is refused.

```json
{
  "integrations": {
    "reports": {
      "url": "https://mcp.example.com/apps/report-writer",
      "mcpMode": "plain",
      "forwardedTools": { "include": ["start-report", "get-report"], "prefix": "rw" }
    }
  },
  "terminalClients": ["claude-code", "codex", "gemini-cli", "qwen-code", "opencode", "crush", "aider", "cursor-agent"]
}
```

- **Names.** Each tool is offered as `<prefix>__<tool>` (`rw__start-report`); the prefix defaults to the integration name, must not contain `__`, and must differ between integrations. Names must fit `^[A-Za-z0-9_-]{1,64}$`, which every common client accepts; a tool whose forwarded name would not is left out and logged.
- **Which tools.** `include` keeps only the named tools, `exclude` drops the named ones (not both). The A2A tools a server may also offer (the set the profile or card names, and any complete default-named set) are never forwarded.
- **How many.** At most 256 tools per integration are forwarded by default; the rest are left out and logged. When a server lists more, Pro-Tool-Call asks the user (if the client supports questions), listing each left-out tool on its own line, whether to forward them all. The answer is kept per integration in `_answers.json` in the credentials directory: an approved limit applies from then on, and after a no the user is asked again only when the server lists more tools. `forwardedTools.max` (1–1024) sets the limit in the profile instead, and then the user is never asked. No integration forwards more than 1,024 tools.
- **Definitions.** Descriptions are cut at 2,000 characters and labelled as the server's own words; input schemas over 64 KB are left out; annotations keep only the standard hints. The server's input schema is shown as it is, and the server validates the arguments.
- **Results.** Text is forwarded between `<tool-result>` tags (A2A answers use `<agent-answer>`), with a note to treat it as data, and a metadata block names the `integration`, `tool` and `site`. Images, audio and embedded resources sit between the delimiters in the server's order:
  - images and audio of the types `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `audio/wav`, `audio/mpeg`, `audio/ogg` and `audio/webm`, and embedded files of those types or `application/pdf`; `forwardedContent.mimeTypes` adds types, never `text/html` or `image/svg+xml`, which can carry script;
  - embedded text, cleaned like answer text;
  - at most 4 MiB per item and 8 MiB per result (decoded);
  - resource links, as a line of text, or as links the client can read when the integration forwards resources.

  Structured content is forwarded as it is, up to 1 MiB, and also shown as JSON text when there is no text. A tool's output schema is forwarded only when the tool can't [fan out](#calling-several-sites-at-once). Whatever is left out is named, with the reason, in a separate block. A tool error stays an error.
- **During a call.** These pass through as they would with a direct connection:
  - **Progress.** If the client asks for progress, the site's progress is passed on, at most 10 updates a second. A call to one site times out after one request timeout (`PTC_REQUEST_TIMEOUT_MS`) without progress; each update starts that time again. A call to several sites has one request timeout in all.
  - **Cancellation.** Cancelling a call cancels it on the site, and on every site of a fan-out.
  - **Log messages.** Once the client sets a log level (`logging/setLevel`), sites that support logging get the same level, and their messages are passed on with `logger` set to `<integration>/<site>`: at most 20 a second per site, `data` up to 16 KiB.
  - **Tool list changes.** When a site announces that its tools changed, Pro-Tool-Call lists them again (once per 2 seconds) and tells the client.
  - **Questions to the user (elicitation).** A site's question during a call is passed to the client, prefixed with who asks ("Integration mon, site prod-eu asks: …"); the answer goes back to that site only. Both form and URL mode work, as far as the client supports them, and URLs must be https. While the user answers (for up to 10 minutes), a call to one site doesn't time out; a call to several sites keeps its overall limit.
  - **Requests for the client's model (sampling).** Passed on only when the client supports sampling and the integration opts in with `"relay": { "sampling": true }`, since it lets a remote server put text in front of the user's model. The request asks for no context, and its system prompt says which integration and site it comes from.

  Sites are told Pro-Tool-Call supports only what the client supports, and never roots, except a [local server](#local-servers) that opts in with `relay.roots`. A site's question outside a call is refused. In a fan-out, the sites' questions are asked one at a time.

  A fan-out reports its own progress: how many sites have finished, plus each running site's share where it reports one, out of the number of sites.
- **Resources and prompts.** Only for integrations that opt in with `"relay": { "resources": true, "prompts": true }`; otherwise the client sees neither.
  - **Resources** and resource templates are listed under `a2a-bridge://<integration>/<site>/<site URI>` (`_` for an integration without sites), with each description prefixed with its site. Reading one goes to that site only. Text is cleaned and bounded like answer text, binary contents follow the same types and sizes as tool results, and `text/html` and `image/svg+xml` are never forwarded. Subscriptions go to the site, and its updates come back under Pro-Tool-Call's URI. Resource links and embedded resources in tool results use the same URIs. Listing never opens a browser: a site that isn't signed in is left out until its tools are connected.
  - **Prompts** are named `<prefix>__<name>`. For an integration with several sites, each prompt takes a `bridge_site` argument; when it is left out, the default site is used, or the only site that offers the prompt, or the user is asked. The prompt's messages are passed on as they are: the user chose the prompt.
  - **Completions** of prompt arguments and template variables go to the site the prompt or URI names. `bridge_site` itself completes to the sites that offer the prompt. When the site isn't known yet, nothing is completed.
  - Views (`ui://` resources) are never listed: they are served only as MCP Apps views, below.
- **MCP Apps views (prototype).** By default (`"relay": { "apps": "if-declared" }`), only to clients that declare the MCP Apps extension (`io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`); `"apps": "never"` turns them off for an integration. Where a view isn't forwarded, the tool's view link is dropped, and tools meant only for views are not forwarded.
  - Some hosts render views without declaring the extension (the MCP Apps reference host, for one). `"apps": "always"` forwards views to those too: to every client that doesn't declare extensions, unless its name (`clientInfo.name`) marks it as a terminal client. The profile file's top-level `terminalClients` lists those, as parts of names matched with case ignored, and it is the only list: Pro-Tool-Call keeps none of its own. Start from the one in the example above (Claude Code, Codex, Gemini CLI, Qwen Code, opencode, Crush, Aider, Cursor's CLI agent) and add new terminal clients as they appear. Without `terminalClients`, no client counts as a terminal client, so with `"always"` every client that doesn't declare MCP Apps gets views, and Pro-Tool-Call says so in its log at startup. A client that declares extensions without this one gets no views either way. A client that renders no views but isn't recognised also sees the tools meant only for views.
  - **Asked after signing in.** When the profile leaves `apps` unset or `"if-declared"`, the first tool list after signing in to an integration (its connect tool, or an added site) asks the user, if its server offers views and the client neither declares them nor runs in a terminal, whether to show them in clients that don't say. The question lists the tools with views. Yes makes the integration `"always"`, no keeps it `"if-declared"`, and either answer is kept per integration in `_answers.json`, so it is asked once. A client that can't ask questions isn't asked. `"always"` or `"never"` in the profile is final, and the user is never asked.
  - A tool's view is linked as `ui://a2a-bridge/<integration>/<the server's ui:// URI>`. Reading it fetches the view from a site that offers the tool (the default site first). It is passed on as one MCP Apps HTML document, at most 4 MiB, with the server's `csp`, `permissions` and `prefersBorder`; the server's `domain` is not passed on. The client renders it in its sandbox; Pro-Tool-Call never runs it or shows it to the model.
  - A view calls tools by the server's own names, and the client lets it call only listed tools whose visibility includes `app`.
    - **One site:** the view is served as it is. The tools views may call are listed a second time under the server's own names, visible to views only, and go to the integration's site. Names of Pro-Tool-Call's own tools, names with `__` and names already taken are skipped and logged.
    - **Several sites:** a short script is put in front of the view. It renames the view's tool calls to `<prefix>__<tool>`, adds the `bridge_site` the view was opened for (a convenience, not a boundary: a view can name another site of its integration) (from the tool's input, or the site Pro-Tool-Call puts in the result's `_meta["a2a-bridge/site"]`), and points the view's `ui://` reads at that site. The script replaces `window.parent`, which the page is allowed to do, and makes the client's messages report the replacement as their source, so the view's own checks keep working.
  - A view's own `ui://` files (scripts, styles) are passed on as they are, up to 4 MiB, from `a2a-bridge://<integration>/<site>/ui://…`. A view served as it is asks for them by the server's URI, which works when one integration with one site forwards views.
  - When the client renders views, Pro-Tool-Call's own tools and those of integrations that don't forward views are listed with `visibility: ["model"]`, so no view can call them. Two integrations that both forward views can reach each other's tools.
  - **What a view can reach.** The client passes a view's requests to Pro-Tool-Call like the model's, so Pro-Tool-Call can't tell them apart: a view can call its integration's tools on every site, and read every resource Pro-Tool-Call forwards. So an integration's views are held back, and the log says why, while:
    - another integration forwards resources (`relay.resources`), or
    - a site added from the chat or CLI is on an origin the profile doesn't name (its URLs, its own sites, `allowedOrigins`).

    `"apps": "always"` in the integration's profile forwards them anyway; the user's yes to the question above does not.
  - Results of calls from a view are forwarded like any tool result (text between the untrusted-content delimiters, structured content as it is).
- **Sign-in and startup.** Once the client has connected (and not while standing by), Pro-Tool-Call shows the last tool list it saw (cached under `<credentials dir>/plain-tools/`, names and schemas only) and refreshes it in the background with saved or refreshable credentials only. Until an integration's tools are listed, a `<prefix>__connect` tool signs in (which may open a browser) and lists them. The client is told when the list changes.
- **Sites.** With several `sites`, each site's tools are listed separately (from its own server when the MCP URL contains `{site}`, else from the same server under that site's sign-in), and each tool takes a `bridge_site` argument whose values are the sites that offer it; when it is left out and several sites offer the tool, the user is asked. When sites define a tool differently, the first site's definition (in profile order) is used, and the others are left out of that tool's sites and logged. A server tool with its own `bridge_site` or `bridge_sites` argument is then not forwarded.
- **A2A-only settings** (`streaming`, `targets`, `defaultTarget`, `metadata`, `siteMetadata`) are rejected in plain mode, a target cannot route to a plain agent, and the default agent must be an A2A agent.

#### Named sites: several instances of one server

When the same MCP server runs as several instances (stage and production, or one per region), give each its own name, URL and facets. The model routes by the facets; the user signs in to each instance once.

```json
{
  "integrations": {
    "monitoring": {
      "mcpMode": "plain",
      "forwardedTools": { "prefix": "mon" },
      "tags": ["observability"],
      "sites": {
        "stage": { "url": "https://monitoring-stage.example.com/api/mcp", "description": "Staging, all regions", "aliases": ["staging"], "tags": ["stage"] },
        "prod-us": { "url": "https://monitoring-us.example.com/api/mcp", "description": "Production, US", "aliases": ["us"], "tags": ["prod"] },
        "prod-eu": { "url": "https://monitoring-eu.example.com/api/mcp", "description": "Production, EU data residency", "aliases": ["eu"], "tags": ["prod"] }
      },
      "defaultSite": "prod-eu",
      "instructions": "For monitoring questions, use the mon__ tools; name the region with bridge_site."
    }
  }
}
```

- **Labels** (`stage`, `prod-us`) are 1-32 lowercase letters, digits and `-`. They are what `bridge_site` takes and what the user is asked to choose from, never URLs, so a tool argument can't send credentials anywhere new.
- **`url`** is the site's MCP server (HTTPS, or http on loopback). A site without one uses the integration's own server (`mcpTools.url`, `url` or `cardUrl`), which then must not be per site (`{site}`).
- **Facets:** `description` (up to 200 characters), `aliases` and `tags`, compared case-insensitively. `bridge_site` lists each site with its facets, and accepts an alias as well as a label. An alias may not repeat another site's label or alias.
- **`defaultSite`** (a label or alias) takes calls that name no site, and the result says so. Without it, the user is asked. An environment can choose another one with `defaultSites` (see [Environments](#environments-which-integrations-load-where)).
- **`auth`** per site overrides the integration's, for instances with their own client registration or API key. Each site has its own sign-in, stored as `<integration>@<label>.json`.
- **`instructions`** (up to 500 characters) is your own note, added to Pro-Tool-Call's server instructions.
  **`replacesConnectors`** (up to 20 names; `[]` for none) names the claude.ai connectors, or Claude Code and Claude
  Desktop MCP servers, that the integration takes over, set when the integration is added (see below), or detected by URL when unset (see [Which connectors to switch](#registering-with-a-client)). `ptc integrations` lists it for each integration, and those
  where it isn't set yet. The `connectors` prompt ([Registering with a client](#registering-with-a-client)) lists them to switch, and `overview` groups them with the integration. Integration-level **`tags`** apply to all of the integration's sites, for [environments](#environments-which-integrations-load-where).
- Named sites are for plain MCP mode; A2A agents list sites as hostnames, as before. `siteIdentity` needs hostname sites.

#### Calling several sites at once

With several sites, each tool also takes `bridge_sites`: a list of site labels or aliases, `tag:<tag>` (integration or site tags) or `all`. "Search the production sites" becomes `"bridge_sites": ["tag:prod"]`, which runs on prod-us and prod-eu but not on stage.

- The calls run in parallel, at most 4 at a time per server (sites on separate servers don't wait for each other) and at most 10 sites per call, with the usual limits. The whole fan-out takes at most one request timeout (`PTC_REQUEST_TIMEOUT_MS`); a site still running then is reported as timed out.
- **Any tool can run on several sites; writes are confirmed.** A tool the server marks `readOnlyHint: true` runs at once. Any other tool runs only after the user confirms ("Run create-annotation of mon on 3 sites: stage, prod-us, prod-eu?"); in a client that can't ask (no MCP elicitation) it is refused. `"fanOut": { "include": [...] }` lists tools that run without asking, for servers that don't mark their read-only tools; `"fanOut": { "exclude": [...] }` lists tools that never run on several sites (they get no `bridge_sites`); `"fanOut": false` turns it off for the integration.
- Sites without a usable sign-in are signed in one at a time, so at most one browser window opens at once. If the client can ask, the user first confirms the sign-ins; skipped sites are reported as not run.
- The result has one `<tool-result site="...">` section per site, in profile order, sharing the usual size limit: each gets an equal share, and what short answers leave unused goes to longer ones. A site that fails gets a section with its error; the result is an error only if no site answered. Images, audio and files go in their site's section, sharing the 8 MiB for items equally. Structured content is keyed by site (`{ "prod-us": …, "prod-eu": … }`), sharing the 1 MiB, so tools that can fan out have no output schema.
- `bridge_site` and `bridge_sites` can't be combined, and a selector that matches none of the sites offering the tool is refused before anything is sent. A failed call is never retried on another site.

#### Adding sites from the chat or the command line

Besides the sites in the profile file, the user can add named sites of their own to a plain-mode integration, for example another region of the same server:

- **From the chat:** `add_site` (`agent`, the integration; `label`, `url`, and optionally `description`, `aliases` and `tags`) and `remove_site` (`agent`, and `site`, its label or alias). They are offered only to clients that support MCP elicitation, because the user must confirm each change: the confirmation shows the URL and everything that will be saved. After adding, Pro-Tool-Call signs in to the site (this may open a browser window) and lists its tools; the site can then be passed in `bridge_site` or chosen in `bridge_sites` by its tags.
- **From the command line:** `ptc sites add <integration> <label> --url <url> [--description <text>] [--alias <a>]... [--tag <t>]...` and `sites remove <integration> <label>`. Sign in afterwards with `login <integration> --site <label>`.

Added sites are saved in their own file (`PTC_USER_SITES`, by default `user-sites.json` in Pro-Tool-Call's config folder, mode 0600), never in the profile file, and merged into the profiles at startup and whenever the profile file changes. A running server doesn't see a site added elsewhere (`ptc sites add`, or `add_site` in another session) until then. They are checked like the profile's sites (https URL, label and aliases free among all sites, at most 20 sites) and can't replace or shadow one. The URL must be plain ASCII, written as it is used. If the integration's auth is a header secret or OAuth set up in the profile (a client ID, endpoints or a resource), an added site must be on an origin the profile already names (its URLs, its own sites, or `allowedOrigins`), since it gets that credential; the confirmation names the server and the credential. With OAuth by discovery, any https server can be added. A saved site that no longer fits is skipped with a note in the log. Only added sites can be removed, together with their saved sign-in; a profile's site is left out of an environment instead (`"!mon:stage"`). `"userSites": false` in an integration's profile refuses added sites, for an administrator who ships a fixed list. Environments select added sites by label or tag like any other.

#### Local servers

A plain-mode integration can also be a program on your machine, started over stdio, instead of a URL: `mcpTools` then takes `command`, `args`, `env`, `secretEnv` (each a `PTC_SECRET_*` variable) and `cwd`. Pro-Tool-Call starts it once the client has connected (not while standing by), relays its tools like a remote server's, and stops it, with everything it started, when it exits or a changed profile file replaces it. `list_agents` shows the command line it runs, and `ptc integrations` the one of each environment, with likely credentials hidden (passwords in URLs, the values of flags such as `--token` or `--api-key`); pass secrets with `secretEnv` instead where the server allows it. See `docs/design/local-stdio-servers.md`.

```json
{
  "integrations": {
    "filesystem": {
      "mcpMode": "plain",
      "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Projects"] },
      "instances": { "inbox": { "args": ["~/Downloads"] } }
    }
  },
  "environments": {
    "default": "filesystem",
    "triage": "filesystem:inbox",
    "forge": { "select": "filesystem", "instances": { "filesystem": { "args": ["~/Projects/forge"], "inheritArgs": false } } }
  }
}
```

A local integration runs one instance per environment: its own parameters, a named instance (`integration:instance`), or one the environment defines inline. An instance's `args` are added after the integration's, or replace them with `"inheritArgs": false`; `env` and `secretEnv` are merged; `cwd` is replaced. Local servers load only from a profile file that you own and that only you can change, in folders that only you or root can change, all the way up (sticky folders like `/tmp` are fine); on Windows, set `PTC_LOCAL_SERVERS=1` instead. They can't be added from the chat. A server gets only `HOME`, `PATH` and the few other variables the MCP SDK passes by default, plus its own `env` and `secretEnv`. Its stderr goes to Pro-Tool-Call's log (at most 20 lines a second), never to the client. A server that exits is started again on the next call, after 1, 2, 4 and 8 seconds; after 5 failures within 10 minutes it stays stopped until Pro-Tool-Call restarts or the integration's profile changes, and its tools answer with the reason. With `"relay": { "roots": true }`, a local server gets the client's roots (its open folders) and hears when they change; the filesystem server, for one, can take its allowed folders from them. Clients such as Claude Desktop start Pro-Tool-Call with a short `PATH`: if a command like `npx` isn't found, give its absolute path (`/opt/homebrew/bin/npx`). On Windows, batch files such as `npx.cmd` run through `cmd.exe`.

##### Placeholders

A local server's `args`, `env` values and `cwd` (an integration's or an instance's) can hold placeholders, filled each time the server starts:

| Placeholder | Filled with |
| --- | --- |
| `${workspaceFolder}` | The client's workspace folder: its first `file:` root (MCP roots), skipping the whole disk, your home folder and network shares. Claude Code gives the session's folder; Claude Desktop gives none. Never the folder Pro-Tool-Call was started in, which GUI clients set to their own install or system folders. |
| `${NAME}` | Pro-Tool-Call's environment variable `NAME`, such as `CLAUDE_PROJECT_DIR`, which Claude Code sets. |
| `${NAME:-fallback}` | `fallback` when `NAME` is unset or empty (`${workspaceFolder:-…}` works too). |
| `$${` | A literal `${`. |

An argument, variable or `cwd` with a placeholder that has no value and no fallback is left out, and the log says so. That keeps a folder only some clients have optional:

```json
"filesystem": {
  "mcpMode": "plain",
  "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Documents", "${workspaceFolder}"] }
}
```

In a Claude Code session this also allows the session's folder; in Claude Desktop it allows `~/Documents` only. An instance can add it on top of the integration's own folders instead, since an instance's `args` come after the integration's (unless `"inheritArgs": false`):

```json
"filesystem": {
  "mcpMode": "plain",
  "mcpTools": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Projects", "~/Documents"] },
  "instances": { "here": { "args": ["${workspaceFolder}"] } }
}
```

Put a flag and its value in one argument (`--root=${workspaceFolder}`), so nothing is left dangling. `PTC_SECRET_*` variables can't be placeholders: a command line is visible to other processes, so secrets go in `secretEnv`. `ptc integrations` shows the placeholders as written.

The same entries can be written from the command line. Each command shows the change, writes it only after you confirm (or with `--yes`), keeps the previous file as `<file>.bak`, and refuses a profile file you don't own. Everything after `--` is stored as given:

```bash
ptc integrations add filesystem --description "Local files." --no-replaces -- npx -y @modelcontextprotocol/server-filesystem ~/Projects
```

`integrations add` also records which connectors the integration takes over (`replacesConnectors`): claude.ai
connectors, or MCP servers configured in Claude Code or Claude Desktop. Give `--replaces <connector>` for each, or
`--no-replaces`. Without either it asks on the terminal, listing the candidates numbered so you can answer `11, 3`; with
`--yes` (as when Claude adds the integration for you) it stops until one is given, and names the candidates. For any
integration, remote ones included (without names it asks; `--none` for none):

```bash
ptc integrations replaces grafana "Grafana Cloud"
```

`ptc claude-connectors list` shows the candidates: your account's claude.ai connectors (as `claude mcp list` gave them
within a day; `--refresh` lists them again), Claude Code's MCP servers (yours and each project's), and those in Claude
Desktop's `claude_desktop_config.json` and installed extensions. It changes none of these. The question that
`integrations add` and `integrations replaces` ask lists only the claude.ai connectors Claude Code has already connected:
name others as Claude's **+** menu shows them.

```bash
ptc instances add filesystem inbox -- ~/Downloads
```

```bash
ptc instances add filesystem --environment forge-dev -- ~/Projects/forge
```

`--var NAME=value`, `--secret-var NAME=PTC_SECRET_…` and `--cwd` set the server's environment and folder, `--no-inherit-args` replaces the integration's parameters instead of adding to them, and `--replace` replaces an existing integration or instance. `ptc integrations list` shows the command line each environment runs.

### Environments: which integrations load where

A project or client environment should load only the integrations and sites it uses: the rest then cost no context at all. Name environments in the profile:

```json
{
  "integrations": { "...": {} },
  "environments": {
    "default": "rovo",
    "payments": "tag:prod, rovo",
    "observability": "monitoring, !monitoring:stage"
  }
}
```

`all` is reserved: a profile can't define it. Each is a comma-separated list of selectors: `<integration>`, `<integration>:<site>` (label or alias), `tag:<tag>` (integration or site tags), and `!<selector>` to exclude after the inclusions. Two environment variables choose what loads:

| `PTC_ENABLED` | `PTC_ENV` | What loads |
| --- | --- | --- |
| unset or `true` | unset | The `default` environment; without one, every integration (unless a Claude environment's entry or the **Environment** option names one, see below) |
| unset or `true` | a name | That environment |
| unset or `true` | `all` | Every integration and site, even if there is a `default` environment |
| unset or `true` | an unknown name | Nothing (a typo should not load the wrong tools) |
| `false`, or any other value | ignored | Nothing |

An environment can also be an object with `select`, `plugins` (see [Plugins per environment](#environments-which-integrations-load-where)), a `description` (what it is for, up to 500 characters) and `extends`, which starts from another environment: its selectors come first, the environment's own follow (so `!x` can drop what the parent selects), and its own instances (see [Local servers](#local-servers)) replace the parent's. A change to the parent applies to every environment that extends it.

`extends` can also list several environments (up to 10). The environment then starts from the union of what each of them selects, each integration, site and plugin once: one parent's `!x` doesn't drop what another selects, while the environment's own `!x` applies to the whole union. Its own instances replace those of the parents, and a later parent's replace an earlier one's. An environment that extends one with several parents starts from the same union. Two parents may extend the same environment; loops, a parent named twice and chains deeper than 10 are refused.

```json
"environments": {
  "app-dev": { "description": "App development", "select": "rovo, filesystem" },
  "irt": { "description": "Development plus monitoring and incident response", "extends": "app-dev", "select": "monitoring" },
  "web": { "description": "Web development", "select": "astro-docs, cloudflare" },
  "spikes": { "description": "Experiments: everything of the others", "extends": ["irt", "web"] }
}
```

**Default sites per environment.** An environment's `defaultSites` names, per plain-mode integration, the site that takes calls without `bridge_site` while the environment is loaded, in place of the integration's own `defaultSite`. Each value is one of that integration's sites (a hostname, or a label or alias for named sites), and the environment must select that site; otherwise the profile is refused with an error naming the entry. Environments inherit `defaultSites` through `extends`, and their own entry for an integration wins. When several parents set one for the same integration, the first of them in `extends` order wins, each parent counting with what it inherits itself. An inherited entry for a site the environment leaves out (`"!kb:b.example.com"`) is dropped, and the integration's own `defaultSite` applies. `PTC_ENV=all`, and loading without environments, use the integrations' own default sites.

```json
"integrations": {
  "kb": { "mcpMode": "plain", "mcpTools": { "url": "https://{site}/mcp" }, "sites": ["a.example.com", "b.example.com"], "defaultSite": "a.example.com" }
},
"environments": {
  "app-dev": { "select": "kb" },
  "client-b": { "extends": "app-dev", "defaultSites": { "kb": "b.example.com" } }
}
```

The server instructions and `list_agents` name the default site and the environment that set it; `ptc integrations` and `ptc environments` list each environment's default sites (marking those it inherits), and `ptc environments which` names those of the environment it resolves.

Sign-ins and cached tool lists belong to an integration and site, not to an environment: an integration or site selected by several environments, directly or through `extends`, uses the same sign-in in all of them. So define each service once, as one integration with all its sites, and let environments pick from it.

`ptc integrations` lists each environment with its description and what it selects. Pro-Tool-Call's server instructions name the active environment and the others, with their descriptions, so the model can say when a request may need another environment. Selectors that match nothing are logged at startup. If the default agent is inactive, the first active A2A agent becomes the default. The CLI (`login`, `logout`, `integrations`) always sees every integration.

**Where to set them.** Register Pro-Tool-Call once, at user level, and set the variables per project without touching that registration, where the client passes its environment on to MCP servers. In Claude Code it does: a project's `.claude/settings.json` (or `settings.local.json`) can say `{ "env": { "PTC_ENV": "payments" } }`. This wins over the plugin's **Environment** option, which the plugin passes as `PTC_DEFAULT_ENV`, but not over a `PTC_ENV` in a registration's own `env` block: Claude Code puts that over the variables it passes on. Don't forward them with `${VAR}` in the registration, which only sees the shell Claude Code started from. Claude Desktop passes a server only its registration's `env`, so there the environment is set in `claude_desktop_config.json` and applies to every chat. Load each service either through Pro-Tool-Call or with its own connector, never both: the model would see two tool sets for it.

**Per Claude environment and per session.** In Claude Desktop's Code tab, each saved environment (say "my-app [local]") can set `PTC_ENV`, but the app keeps those values encrypted, and a variable can't change while a session runs. The profile can stand in for it, by the saved environment's name, and the user can choose for one session. The environment is chosen in this order, again whenever the profile file or the session's override changes, and open sessions switch live (calls already running finish first):

1. this session's override: `ptc environments use --session <env>`, or `/pro-tool-call:environment <env>` in the session;
2. `PTC_ENV`, as the saved environment or the project's settings set it;
3. the profile's entry for the saved environment the session was started from;
4. the plugin's or extension's **Environment** option (`PTC_DEFAULT_ENV`);
5. the profile's `default` environment;
6. every integration.

```json
"claudeEnvironments": {
  "my-app [local]": "payments",
  "my-app [cloud]": "observability"
}
```

`ptc environments use "my-app [local]" payments` writes that entry for you (shown first, then written once you confirm or with `--yes`; the old file is kept as `.bak`), and `--clear` removes it. It checks both names against the profile and Claude Desktop's saved environments. A `PTC_ENV` set in the saved environment (or the project's settings) wins over the entry: it is taken as the newer choice, and the entry as a stale copy, with a warning to update or remove it; the command names open sessions it won't reach for that reason. `ptc environments use --session <env>` (or `--clear`) applies to the current session only: it finds the session through `CLAUDE_CODE_HOST_SESSION_ID`, which Claude Desktop's Code tab sets, or `--session-id <id>` from a terminal. The override is kept in the config folder's `run/sessions/`, not in the profile; it survives a reconnect and is removed once the session is gone. `ptc environments which` shows each step for the current session, and `ptc environments` lists the entries and the saved environments. There is no MCP tool for this: a switch can start local servers with access to other folders, so it stays your action.

The saved environment is found, read-only, in Claude Desktop's data folder (`claude-code-sessions/` and `ccd-session-presets.json`; the file with the saved variables is never read): `~/Library/Application Support/Claude` on macOS, where this is tested, and Electron's default elsewhere, untested: `%APPDATA%\Claude` on Windows, `~/.config/Claude` on Linux (if Claude Desktop runs there). On Windows the folder check ignores case and separators. If the folder, the files or the session's variables aren't found, step 3 is skipped with a note in the log. The session record must be for the folder the server runs in (`CLAUDE_PROJECT_DIR`), so a project can't borrow another folder's entry. In Claude Code in a terminal, step 3 is skipped. Names that match no environment, entries that match no saved environment, a session override that wins over a different `PTC_ENV`, and a `PTC_ENV` that wins over a different entry are warned about in the log, the server instructions, at the top of `list_agents`, by the plugin when a session starts, and by `ptc environments`, `ptc integrations` and `ptc overview`. An unknown environment at the winning step still loads nothing.

**Plugins per environment.** Only Claude Code loads plugins (their skills, commands, hooks and language servers), so
an environment can also say which ones a project folder enables, in `plugins`: names or `<name>@<marketplace>`,
comma-separated, `!` to leave one out, after those of the environment it `extends`. With several in `extends`, every
plugin any of them enables is on, then the environment's own list applies, as for `select`:

```json
"web": { "extends": "app-dev", "plugins": "frontend-design, typescript-lsp, cloudflare, !data" }
```

`ptc environments apply [<folder>]` (the current folder by default) writes the choice into the folder's
`.claude/settings.local.json`, under `enabledPlugins`: every installed plugin on or off, those from Claude Code's
registry (`<name>@<marketplace>`) and those synced from your account (`<name>@synced`, and `<name>@inline`, as Claude
Desktop's Code tab loads the same plugins; that entry also covers a plugin of this name given with `--plugin-dir`). Built-in plugins and the skills
folder aren't managed; Pro-Tool-Call's own plugin stays on. It uses the environment `environments which` resolves, or
`--env <env>`, shows the change and writes it once you confirm (or with `--yes`), keeping the folder's other settings and
the old file as `.bak`. Run `/reload-plugins` in open sessions afterwards. An environment without `plugins` leaves
plugins alone. `environments which` and the plugin's start-up message say when the folder's plugins differ from its
environment's. The settings file belongs to the folder, so Claude environments sharing a folder share its plugins, and a
session override doesn't change them.

### Overview: every integration and how it is reached

`ptc overview` lists what Claude Code and Claude Desktop can use on this computer and how each is reached.
It covers claude.ai connectors, MCP servers (Claude Code's, the project's `.mcp.json`, Claude Desktop's, extensions),
plugins and their skills, and Pro-Tool-Call's own integrations, per installation. It only reads files, apart from removing the records of servers that are no longer running.

```bash
ptc overview --compact
```

Each row of the full view is one *variant*, one way to reach a service. Its columns are:

| Column | Values |
| --- | --- |
| Name | the variant's name |
| Type | A2A agent, A2A agent over MCP, MCP server, skill |
| Location | remote, local |
| Connection | `via PTC [<environment>]` (the plugin, the extension or a plain entry; `@ <file>` for another profile file), or `direct:` claude.ai, Claude Code, project, `.mcp.json`, plugin *name*, Desktop, extension, skills folder, claude.ai skill |
| Claude Code | on, off, standby, `?` (not known from the files) or `—` (not available there), for the current folder (`--project <folder>` picks another) |
| Desktop chat | the same, for Claude Desktop's chats |

The variants of one service form a group:
- an integration joins the connectors in its `replacesConnectors`, and itself in other installations;
- direct servers join when they have the same name;
- an integration never joins a connector by name alone.

`--compact` keeps one row per group. In each client column it names the variant that is active there. A `⚠` marks two
active at once: their tools are offered twice.

Each Pro-Tool-Call installation can load another environment. The environment shown comes from:
- the record a running server keeps in `run/<pid>.json` in the config folder, holding names only and removed when the
  server exits;
- otherwise, the installation's settings: its entry's own `PTC_ENV`; for Claude Code, then a `PTC_ENV` in Claude Code's
  settings or in this shell; then the plugin's or the extension's **Environment** option. Marked `(not running)`.

What can't be told from the files shows as `?`:
- **claude.ai connectors:** their switches are your account's, which only the app shows. After `claude-connectors hide`
  they show as it left them: off, or on for those it kept. One you switch in the app later isn't noticed. Those denied in
  Claude Code's settings are off for Claude Code.
- **Plugins synced from your account:** whether Claude loads them is kept in an undocumented form. Those a folder's or
  your settings switch off both for a terminal and for the Code tab (see *Plugins per environment*) show as off.

On a terminal the table fits the window's width (120 columns when it can't be told), with borders and colour (none with
`NO_COLOR`). When the full labels don't fit, it uses short ones: `REL` (relayed via Pro-Tool-Call), `DIR` (direct),
`MCP`, `A2A` and `A2A/MCP`. The name keeps at least 20 characters, and a long cell wraps onto up to three lines. Piped, it is plain aligned
text. `--markdown` writes a Markdown table and `--json` both views as JSON; `--no-skills` leaves out skills.

Elsewhere:
- `/pro-tool-call:connectors` and the `connectors` prompt show the compact table.
- It never shows URLs, commands, arguments, environment values or headers.

### Client identity

An authorization server needs to know which app is asking. Without a `clientId` in the profile, Pro-Tool-Call picks, in the order the MCP authorization spec sets:

1. **Its published identity**, where the server's metadata says `client_id_metadata_document_supported`. The client id is the URL `https://pro-tool-call.frontesa.io/oauth-client.json`, a public [Client ID Metadata Document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/) with the name and callback URLs (its source is [`oauth/oauth-client.json`](oauth/oauth-client.json)). All users share it, and nothing is registered.
2. **Dynamic client registration**, which creates a client at the server for each integration and site. The MCP spec deprecates it in favour of the published identity.

Before opening the browser, Pro-Tool-Call fetches the document to check that it is there and lists the callback URL. If it isn't, or `PTC_CALLBACK_PORT` or `redirectUri` names a callback it doesn't list, it registers dynamically instead. It also does so where the token endpoint lists no support for public clients, or where the sign-in page and the token endpoint are on different origins and the server doesn't promise to name itself in its responses (RFC 9207). A registration made this way is then kept, like any existing one.

- **Existing sign-ins** keep the client they were registered with. To move one over, run `ptc logout <integration>` and sign in again.
- **To always register**, set `"auth": { "type": "oauth", "clientRegistration": "dynamic" }`: for example when a server shows an error page for the published identity. If you are already signed in with that identity, also run `ptc logout <integration>`.
- **To use your own identity**, for example your organization's, publish a document and set its URL as `clientId`. Its `redirect_uris` must include the callback URL.

The published identity helps only where the server supports it. A provider that wants every app registered with it, or approves apps by hand, still needs a pre-registered client.

### Callback URLs

The callback URL registered with the provider and the profile's `auth.redirectUri` must match. Pro-Tool-Call supports:

- **Loopback (default)**: `http://127.0.0.1:<port>/<path>`, `http://localhost:<port>/<path>` or `http://[::1]:<port>/<path>` ([RFC 8252](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)). Pro-Tool-Call listens there itself, on loopback only; for `localhost` on both IPv4 and IPv6, since browsers may resolve it either way. Without `redirectUri` it is `http://127.0.0.1:<PTC_CALLBACK_PORT>/callback`.
- **Paste mode**, for providers that only accept https: set `redirectUri` to an https URL the provider accepts, ideally on a domain you control. After consent the browser lands there (the page may show an error, which is fine); `login` then asks you to paste the address from the address bar, checks its `state` and `iss`, and exchanges the code. The code alone is useless without the PKCE verifier (and the client secret). Paste mode only works in the terminal `login`; in a chat Pro-Tool-Call says to run it.

A tunnel (ngrok and the like) is not needed and not recommended: it would expose the local listener to the internet during sign-in and let the tunnel provider see the authorization code.

## Addressing agents behind an endpoint

One A2A endpoint can front several agents or sub-agents. Declare them as `targets` of a profile, then address one by starting the message with **`/name`** or **`@name`** (the default aliases), as in `/billing why was I charged twice?`, or by passing **`target: "billing"`** to `ask_agent`.

```json
{
  "integrations": {
    "hub": {
      "cardUrl": "https://agents.example/.well-known/agent-card.json",
      "metadata": { "traceSource": "my-laptop" },
      "targets": {
        "billing": { "description": "Billing agent" },
        "memory": {
          "extension": { "uri": "https://agents.example/ext/routing/v1", "data": { "agentId": "memory" } }
        },
        "helpdesk": { "instruction": "Helpdesk, please handle: {message}" },
        "search": { "agent": "search-agent" }
      }
    },
    "search-agent": { "cardUrl": "https://search.example/.well-known/agent-card.json" }
  }
}
```

### How a target is reached

A2A has no standard metadata field for picking an agent. Pro-Tool-Call uses the standard mechanisms the receiving agent advertises and tries them in this order:

1. **Its own agent card or URL.** `"agent": "<profile>"` sends the message to another profile. This is the A2A recommendation: one card per agent.
2. **A v1.0 tenant.** If the card lists a `supportedInterfaces` entry whose `tenant` equals the target's `tenant` (default: the target's name), Pro-Tool-Call uses that interface's URL and sends `tenant` on every request of the task. Profiles with an explicit v1.0 `endpoint` (no card) trust a configured `tenant` as is. v0.3 has no tenants.
3. **A declared extension.** If the card's `capabilities.extensions` lists the target's `extension.uri`, Pro-Tool-Call activates it (the `A2A-Extensions` header, or `X-A2A-Extensions` for v0.3) and sends `extension.data` in `message.metadata` under `<uri>/<key>` keys.
4. **A text instruction.** Otherwise the message is rewritten with the target's `instruction` template (`{target}` and `{message}` placeholders; default `@{target} {message}`). Every agent reads text, so this is the fallback for agents such as Rovo that ignore metadata.

A configured route that the card does not advertise is skipped (the log says why) and the next one is tried. The answer's metadata block names the route used. Follow-ups that pass the returned `contextId` or `taskId` without a target, as well as `get_agent_task` and `cancel_agent_task`, reuse the same routing.

### Raw metadata

`metadata` on a profile or a target is added to `message.metadata` on every addressed or unaddressed message of that agent, whatever route applies. This is a non-standard, last-resort channel for routers that expect fields such as `agentId`; prefer an extension where you control the receiving side.

**Per site.** `siteMetadata` (on a profile or a target) holds metadata for one site at a time, keyed by site hostname (with `"siteIdentity": "atlassian"`, a bare name such as `abc` is short for `abc.atlassian.net`). The keys must be among the agent's `sites` when it lists any. It applies to the site that answers, as confirmed at sign-in, and suits values that differ per installation, such as the ID an agent gets on each site:

```json
"my-awesome-agent": {
  "cardUrl": "https://agents.example/.well-known/agent-card.json",
  "metadata": { "agentKey": "my-awesome-agent-key" },
  "siteMetadata": {
    "abc.atlassian.net": { "agentId": "…" },
    "xyz.atlassian.net": { "agentId": "…" }
  }
}
```

**Merge order**, later values winning: the agent's `metadata`, the agent's `siteMetadata` for the site, the target's `metadata`, the target's `siteMetadata` for the site. A site without an entry gets only the site-independent values. Every merge must fit in 4 KB of JSON; the profile file is rejected otherwise.

Metadata is not saved with conversations: follow-ups rebuild it from the current profile for the site that answers them.

### Enforced default target

`defaultTarget` on a profile names one of its targets. Every message to that agent then goes to that target:
- **Messages without an alias or `target`** go there too, so its `instruction` and metadata apply to everything sent to the agent.
- **Another target named** by alias or by the `target` parameter is replaced. The answer's `note:` says so, and the other alias stays part of the message text.
- **Follow-ups** use it as well. `get_agent_task` and `cancel_agent_task` use it for tasks without saved routing; a task Pro-Tool-Call saved keeps the routing it was created with, since that is where the agent keeps it.

It is per agent: an alias of another agent's target still selects that agent. A target of another agent may not route to an agent with a `defaultTarget` (the profile file is rejected), so the enforcement cannot be bypassed that way. For example, to make every Rovo message go through one Rovo agent:

```json
"rovo": {
  "preset": "rovo",
  "defaultTarget": "my-awesome-agent",
  "targets": {
    "my-awesome-agent": { "instruction": "@{target} Use the {target} agent to accomplish the following task: {message}" }
  }
}
```

An instruction is only a request to the receiving agent's model; whether Rovo hands the work to a named agent is up to Rovo.

### Rules

- **Aliases are case-insensitive**, must start the message, and are removed from the text unless the target sets `"keepAlias": true`.
- **Custom aliases** go in `"aliases": ["/mem", "@memory"]`, which replace the defaults.
- **Unknown `/…` or `@…` prefixes** are sent unchanged, since they may be the receiving agent's own commands.
- **Aliases are unique across all profiles**, so an alias also selects its agent when `agent` is omitted.
- **Target names are unique per receiving agent**: two targets that reach the same agent (one of its own, one routed to it from another profile) can't share a name, since conversations remember the target by name.
- **Metadata is sent as-is** (up to 4 KB of JSON per object and per merge), so don't put secrets in it; secrets belong in `PTC_SECRET_*` variables.

## How it works

For an A2A agent, a call goes through these steps; MCP server integrations share the credentials and retries (steps 5 and 6).

1. **Endpoint.** Reads the agent card, or the profile's `endpoint`, to pick the JSON-RPC endpoint and the protocol version (or, with `mcpTools` or the MCP tools binding, calls an MCP server's tools instead; see [Agents reachable as MCP tools](#agents-reachable-as-mcp-tools); with `url`, finds the card first, see [Finding an agent from one URL](#finding-an-agent-from-one-url)) (v0.3, v1.0 or v1.1; later 1.x minors are spoken as 1.1). For v1.1 it sends `A2A-Version: 1.1`, reads the task `timeline` when there is no `history`, uses `generation` to tell task snapshots apart, records `messageUpdate` events, reports a `StreamError` as a failure, and skips stream payloads it does not know.
2. **OAuth discovery.** For OAuth agents, it reads RFC 9728 protected-resource metadata (from the URL the endpoint's 401 names, on the same origin only, else from the well-known URL for its path, else from the origin's), then the authorization server's metadata (RFC 8414, or OpenID Connect discovery), checking the issuer and resource. If that metadata is missing, it falls back to the card's `securitySchemes`, and to a generic card hint: a client registration endpoint (a URL ending in `/register`) that a card extension names in a `target_url` param, as Atlassian's cards do. A profile can also set the OAuth endpoints directly.
3. **Sign-in.** Picks the client: the profile's pre-registered one, else the published identity or a dynamic registration (see [Client identity](#client-identity)). Then it runs authorization code + PKCE (S256), with a loopback redirect (by default `http://127.0.0.1:33418/callback`; see [Callback URLs](#callback-urls)).
4. **Streaming.** Uses `message/stream` (SSE) when the agent supports it. Streaming keeps each exchange in one request, which avoids per-conversation limits on asynchronous tasks (Rovo has one) and proxy timeouts. If the stream drops before the task settles, Pro-Tool-Call re-attaches with `SubscribeToTask` (`tasks/resubscribe` in v0.3) up to twice, then follows the task with `GetTask`. Otherwise it sends a non-blocking `message/send` and polls.
5. **Credentials.** Keeps credentials per integration and site in `~/.config/pro-tool-call/credentials/<integration>[@<site>].json` (mode 0600). They are bound to the issuer, token endpoint and endpoint (A2A or MCP) they were issued for, refreshed automatically, and retried once after a 401.
6. **Retries.** Reading or cancelling a task and fetching metadata are tried up to 3 times in all on network errors, 429 and 502–504, with exponential backoff and jitter, honouring a `Retry-After` of up to 10 seconds (a longer one ends the retries). Sending a message, like a call to an MCP server's own tool, is retried only on 429 (rate limited, normally not processed) with the same `messageId`, so an agent can recognise a duplicate; other failures could repeat an action and are not retried. Token requests are never retried. No retry outlives the request timeout.
7. **Tracing.** Each tool call runs in one [W3C Trace Context](https://www.w3.org/TR/trace-context/) trace: every A2A request carries a `traceparent` with its trace id and a fresh span id, and the answer's metadata shows `trace: <id>`, as do Pro-Tool-Call's log lines. A `traceparent` the MCP client sends in the request's `_meta` is continued.
8. **Card refresh.** Agent cards are re-read in the background after `PTC_CARD_TTL_MS`, while the current connection keeps serving. A card that now names another endpoint (any other URL, even on the same origin), transport or authorization server is not adopted until Pro-Tool-Call restarts or the integration's profile changes, and a saved sign-in is never replaced without an explicit `login`.

Pro-Tool-Call logs only to stderr; stdout carries the MCP protocol.

## Security

Agents and MCP servers may create, edit and delete content with your permissions, and what they return can quote text written by other people. Don't auto-approve `ask_agent` or forwarded tools that write. Read [SECURITY.md](SECURITY.md) for the threat model, how credentials are protected, and how to report vulnerabilities.

## Configuration (env)

Each variable also works under its name from before the rename (`A2A_BRIDGE_` in place of `PTC_`), which is read when the `PTC_` one isn't set. `PTC_DEFAULT_*` has no older name, and a secret is read only under the name the profile gives it. An empty variable counts as unset. A number must be a positive integer, and a switch `1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`; anything else is an error at startup.

| Variable | Default |
| --- | --- |
| `XDG_CONFIG_HOME` | `~/.config` (base of the config folder). The plugin and the extension ignore one inside the project folder |
| `PTC_PROFILES` | `$XDG_CONFIG_HOME/pro-tool-call/integrations.json`, or `agents.json` there from before the rename (missing file = Rovo only). The plugin and the extension pass their **Profile file** option here and read nothing else, not even `A2A_BRIDGE_PROFILES` |
| `PTC_CREDENTIALS_DIR` | `$XDG_CONFIG_HOME/pro-tool-call/credentials` |
| `PTC_USER_SITES` | `$XDG_CONFIG_HOME/pro-tool-call/user-sites.json` (sites added with `add_site` or `sites add`) |
| `PTC_CALLBACK_PORT` | `33418` (changing it re-registers dynamically registered clients, and the [published identity](#client-identity) is no longer used) |
| `PTC_ASK_TIMEOUT_MS` | `180000` |
| `PTC_REQUEST_TIMEOUT_MS` | `120000` |
| `PTC_LOGIN_TIMEOUT_MS` | `300000` |
| `PTC_CARD_TTL_MS` | `3600000` (how long an agent card, and the endpoint and OAuth settings from it, is reused) |
| `PTC_SESSIONS_FILE` | `<credentials dir>/_sessions.json` (saved conversations) |
| `PTC_SESSION_TITLES` | on. `0` saves no message text in saved conversations (see [Conversations](#conversations-and-task-lifecycle)) |
| `PTC_LOG_PAYLOADS` | off. `1` logs every JSON-RPC request (or MCP tool call) sent to an integration; so does `"logPayloads": true` in the profile file. See [Inspecting what is sent](#inspecting-what-is-sent) |
| `PTC_ENABLED` | `true`. `false` loads no integrations (see [Environments](#environments-which-integrations-load-where)) |
| `PTC_ENV` | The profile's `claudeEnvironments` entry, else `PTC_DEFAULT_ENV`, else `default` if the profile defines it, else every integration loads; `all` loads every integration and site |
| `PTC_DEFAULT_ENV`, `PTC_DEFAULT_LOG_PAYLOADS` | unset. Used when `PTC_ENV` or `PTC_LOG_PAYLOADS` isn't set: the plugin and the Claude Desktop extension pass their **Environment** and **Log requests** options here, so a project's own variables still win |
| `PTC_LOCAL_SERVERS` | off. On Windows, `1` allows local servers (see [Local servers](#local-servers)); elsewhere the profile file's owner decides |
| `PTC_INSTALLATION` | `plain`. The plugin sets `plugin` and the Claude Desktop extension `extension`, so [`overview`](#overview-every-integration-and-how-it-is-reached) can tell which installation a running server is |
| `PTC_SECRET_*` | Secrets referenced by profiles |
| `CLAUDE_CONFIG_DIR` | `~/.claude`. Claude Code's own variable: where Pro-Tool-Call finds its settings and plugins |

### Inspecting what is sent

Set `PTC_LOG_PAYLOADS=1` in the `env` block of Pro-Tool-Call's entry in your MCP client's configuration (or tick **Log requests** in the extension's or the plugin's settings), and restart the client. To turn it on for every client at once, add `"logPayloads": true` at the top level of the profile file instead, which applies without a restart; logging is on when either one turns it on. Pro-Tool-Call then writes one line per JSON-RPC request to stderr, which the MCP client keeps in its log (Claude Desktop: `~/Library/Logs/Claude/mcp-server-<name>.log`):

```text
[ptc 98221d9b] rovo@abc.atlassian.net request: {"method":"message/stream","url":"https://…","headers":{},"params":{"message":{"role":"user","parts":[{"kind":"text","text":"@my-awesome-agent Use the my-awesome-agent agent …"}],"metadata":{"agentKey":"…"},…}}}
```

- **What is logged:** the method, the endpoint URL, routing headers (such as `A2A-Extensions`) and the full params: message text, data parts, `metadata`, `contextId` and `taskId`. The 8-character prefix is the start of the `trace:` id shown with the answer, so a line can be matched to its call. Lines are capped at 64 KB.
- **What is not:** credentials sent as headers (`Authorization` and `auth.valueEnv` header secrets are added separately and never reach the log), the endpoint URL's query string (shown as `?…`), and the agent's answers.
- **Profile `metadata` and `siteMetadata` are logged verbatim**, like the rest of the message. Never put secrets in them; header secrets belong in `auth.valueEnv`.
- **Turn it off afterwards**, in the profile file too if you set it there. The log keeps your messages, which can contain confidential content, in a file the MCP client writes outside Pro-Tool-Call's private credentials folder.

### Commands

In every MCP client: `ptc [serve]`, `init`, `integrations [list]` (or `agents`), `integrations add …`, `instances add …`, `login [integration] [--site <host>]`, `logout [integration] [--site <host>]` (without `--site`, all of the integration's sign-ins), `sites add|remove …`, `environments [list]`, `help` (also `--help`, `-h`: commands, MCP tools, files and environment variables) and `--version` (`-v`).

With Claude Code and Claude Desktop (see [What works where](#what-works-where)): `integrations replaces <name> [<connector>... | --none] [--yes]`, `claude-connectors hide [--all | --keep-exceptions] | show | keep | status [--json] | list [--json] [--refresh]` (the plugin also passes `--turned-off` / `--turned-on` connector ids), `environments apply [<folder>] [--env <env>] [--session-id <id>] [--yes]` and `overview [--compact] [--json | --markdown] [--project <folder>] [--no-skills]`.

With Claude Desktop's Code tab (tested on macOS): `environments use "<Claude environment>" (<env> | --clear) [--yes]`, `environments use --session (<env> | --clear) [--session-id <id>]` and `environments which [--session-id <id>] [--json]` (elsewhere it shows only the generic steps).

Output goes to stderr, since stdout is the MCP channel; `help`, `--version`, `overview` and `--json` output go to stdout.

## Renamed from a2a-bridge-for-mcp-clients

Up to version 0.5 this project was published as `a2a-bridge-for-mcp-clients`, with the command `a2a-bridge`. Nothing breaks on upgrade:

- **The old package keeps working.** `npx -y a2a-bridge-for-mcp-clients` installs a thin package that runs `pro-tool-call`, and still
  installs the `a2a-bridge` command. npm marks it deprecated; switch your client's entry to `npx -y pro-tool-call` when convenient.
- **Environment variables:** `PTC_*` replaces `A2A_BRIDGE_*`, but an `A2A_BRIDGE_*` variable is still read when its `PTC_*` one
  isn't set. Profiles may keep naming secrets `A2A_BRIDGE_SECRET_*`.
- **Config folder:** `~/.config/pro-tool-call`. Until that exists, Pro-Tool-Call keeps using `~/.config/a2a-bridge-for-mcp-clients`
  (and says so in its log), so your profile file, saved sign-ins and added sites stay. Rename the folder to move over.
- **Unchanged on purpose:** the MCP tool names, the `a2a-bridge://` resource URIs and `ui://a2a-bridge/` view URIs (clients may
  have kept them), the `tag:…:a2a-bridge-for-mcp-clients/mcp-tools-binding/v1` extension URI (agents declare it in their cards),
  and the OAuth callback port. Consent screens show the new name, Pro-Tool-Call.
- **The MCP Registry** entry is now `io.github.kelemen-marton/pro-tool-call`; the old entry is marked deprecated.

## Development

```bash
npm test           # tsc --noEmit + node:test (runs the .ts sources directly; needs Node >= 22.18)
npm run pack:mcpb  # build/pro-tool-call-<version>.mcpb, the Claude Desktop extension (needs the zip command)
```

The integration test (`test/integration.test.ts`) starts a local A2A agent built on the official `@a2a-js/sdk` and drives Pro-Tool-Call through a real MCP client. It covers streaming and polling, v1.0 and v0.3, follow-ups, timeouts, the delta quirk and its hint, agent routing, skills with typed input, and API-key auth.

GitHub Actions (`.github/workflows/ci.yml`) runs the typecheck, the unit tests, the build and an MCP stdio smoke test on Node 22, 24 and 26 on Linux, and on Node 24 on Windows and macOS, and packs and smoke-tests the Claude Desktop extension on Linux and macOS; it also audits the production dependencies. It runs on every push to `main` and on every pull request. Renovate (`renovate.json`) keeps dependencies and pinned actions up to date and raises vulnerability fixes immediately.

## Releasing

1. Bump `version` in `package.json`, both versions and the two icon URLs (`…/v<version>/branding/…`) in `server.json`, the version in `package-lock.json` (`npm install` updates it), the `version` in `mcpb/manifest.json` and in `plugin/.claude-plugin/plugin.json` (and the version in its `npx` arguments, and in those of `plugin/commands/connectors.md` and `plugin/commands/environment.md`), and the `version` and `pro-tool-call` dependency in `legacy/package.json` (tests check they match). Date the version's heading in `CHANGELOG.md`.
2. Merge that to `main`, then tag and push right away: `git tag v<version> && git push origin v<version>`. The plugin marketplace reads `main`, so until npm has the new version, a plugin that updates in between can't start.
3. The `Release` workflow checks the tag, versions and CHANGELOG, audits the production dependencies, runs the tests, then:
   - publishes to npm with provenance through trusted publishing (no npm token is stored);
   - publishes `server.json` to the MCP Registry, logging in with GitHub's OIDC token;
   - creates the GitHub release from the CHANGELOG section, with the Claude Desktop extension
     (`pro-tool-call-<version>.mcpb`, built by `npm run pack:mcpb`) attached.

A failed run can be re-run: it skips npm if the version is there, and attaches the extension again to a GitHub release that exists. Only the MCP Registry step has no such check, and the registry takes a version once.

The rename release (0.6.0) also renamed the repository and deprecated `a2a-bridge-for-mcp-clients`; see [legacy/README.md](legacy/README.md).

One-time setup: on npmjs.com, add a trusted publisher for this package (GitHub Actions, repository `kelemen-marton/pro-tool-call`, workflow `release.yml`, environment `release`), and then disallow token-based publishing. If npm only allows that for an existing package, publish the first version from your machine with `npm publish --access public`. The tag run then skips npm and completes the other steps.

## Trademarks

Atlassian and Rovo are trademarks of Atlassian. This project is independent and isn't affiliated with, sponsored by or endorsed by Atlassian.

## License

[MIT](LICENSE)
