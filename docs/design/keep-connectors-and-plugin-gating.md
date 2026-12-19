# Design note: keeping some connectors, blocking relayed plugin servers, gating plugins per environment

Status: proposed.

## Problem

Pro-Tool-Call relays the integrations an environment selects and, in `hide` mode, hides the rest. Three kinds of
integration fall outside that:

- **Connectors that can't be relayed.** Some claude.ai connectors are served by the client's vendor and signed in with
  the user's own account, such as Claude Docs and Claude Data on `api.anthropic.com`. Pro-Tool-Call has no way to sign
  in to them, but users still want them in most environments. `hide` turns off every connector, these included.
- **A plugin's copy of a server Pro-Tool-Call relays.** A plugin often bundles an MCP server with skills, commands or
  hooks written for it. Dropping the plugin loses those; keeping it loads the server twice, once directly and once
  through Pro-Tool-Call.
- **Plugins and skills.** Hooks, commands, agents, language servers and skills aren't MCP, so they can't be relayed.
  Only the client loads them, and only per session or per folder.

## What the client offers (tested)

Tested with Claude Code and the Claude desktop app's Code tab, macOS, December 2026:

| Control | Terminal Claude Code | Code tab |
| --- | --- | --- |
| `ENABLE_CLAUDEAI_MCP_SERVERS=false` or `disableClaudeAiConnectors` | Every connector off, vendor-served ones included | Not tested |
| `deniedMcpServers: [{"serverName": "claude.ai <connector>"}]` in a project's `.claude/settings.local.json` | That connector off, the rest on | **Ignored**: the connector stays connected |
| `deniedMcpServers: [{"serverName": "plugin:<plugin>:<server>"}]` | That plugin server off, the plugin's other servers on | The server was absent (see Open questions) |
| `deniedMcpServers: [{"serverUrl": "https://host/*"}]` | Every copy of the server off: connector and plugin alike | Connector not blocked |
| `deniedMcpServers` entry with a short name (`"Gmail"`, `"hex"`) | No match | |
| `allowedMcpServers` in a project file | Blocked every server, even those listed | |
| `enabledPlugins` in a project's `settings.local.json` | Overrides the user level, by the client's documentation; applies on `/reload-plugins` or the next session | Same |
| Per-session connector switch | None | The app's tool switches one connector for one session |

No hook output turns servers or plugins on or off at runtime. Pro-Tool-Call's own relays are not affected by any of
these: the client sees only Pro-Tool-Call's server.

## 1. `hide` with kept connectors

The profile gains a top-level list:

```json
"keepConnectors": ["Claude Docs", "Claude Data"]
```

Names as they appear in the client's **+** menu, with the limits that apply to `replacesConnectors`. Default: none.

`hide` gets a scope:

```
ptc claude-connectors hide [--all | --keep-exceptions]
```

- **`all`** (the default, today's behaviour): `ENABLE_CLAUDEAI_MCP_SERVERS=false` in a terminal; every connector
  switched off for the session in the Code tab.
- **`keepExceptions`**: every connector except those in `keepConnectors`.
  - **Terminal:** `ENABLE_CLAUDEAI_MCP_SERVERS` is removed, and `deniedMcpServers` in the user's `settings.json` gets one
    `claude.ai <name>` entry per connector not kept. Entries Pro-Tool-Call writes are recorded in
    `claude-connectors.json`, so `show` and `keep` remove exactly those and leave the user's own entries.
  - **Code tab:** the deny-list is ignored there, so the session switch is used as in `all`, skipping the kept
    connectors. `turnedOff` records what was switched, as today.
  - **New connectors** aren't in the deny-list until `hide` runs again. The SessionStart message flags connectors that
    are neither kept nor denied, and the `connectors` status lists them.

`claude-connectors.json` stores `{"mode": "hide", "scope": "keepExceptions", ...}`. The `connectors` prompt and
`/pro-tool-call:connectors` take the scope as an argument and show the kept connectors.

## 2. Blocking a plugin's copy of a relayed server

When an integration relays a server a plugin also brings, the plugin's copy is blocked and the plugin stays, so its
skills, commands and hooks keep working against the relayed tools. Skills checked so far name the server or service,
not tool ids, so the different tool prefix doesn't matter to them; a plugin whose skills call tools by id should be
kept whole.

**Finding the copies.** A plugin declares its servers in its manifest (`plugin.json` or `.mcp.json`): name and URL or
command. Pro-Tool-Call reads the installed plugins' manifests, as `overview` already reads the client's configuration,
and matches each remote server's URL against its integrations' URLs (scheme, host and path; query ignored). A local
server matches on its command and package. The same matching can suggest `replacesConnectors` from the connectors'
URLs.

**Overrides.** `replacesPluginServers` on an integration, as `"<plugin>:<server>"` names:

- set: used instead of the detected list (`[]` for none, to keep the plugin's copy);
- unset: the detected list.

`overview` shows detected and set values; `integrations` flags a detected match that isn't set, so the user confirms it.

**Applying.** `deniedMcpServers` in the user's `settings.json` gets `plugin:<plugin>:<server>` entries for the
replaced copies, by name, never by URL, since a URL entry would also block a connector the user keeps. Written and
removed with the connector entries, under the same record. Replacement is global, like `replacesConnectors`: whether
the relayed server loads is the environment's choice; the plugin's copy stays blocked either way.

## 3. Gating plugins per environment

An environment gains a `plugins` selector, written like `select`:

```json
"web": { "extends": "base", "select": "...", "plugins": "frontend-design, typescript-lsp, !data" }
```

`plugins` names installed plugins (`<plugin>` or `<plugin>@<marketplace>`), `tag:` and `!` as in `select`. Unset means
"don't manage plugins" for that environment.

Only the client loads plugins, so the choice has to land in its settings. `ptc environments apply [<folder>]` writes
`enabledPlugins` into the folder's `.claude/settings.local.json`: every installed plugin, `true` or `false`, plus
Pro-Tool-Call's own plugin, always `true`. The profile stays the only place the user edits; the entries are generated
output, recorded with a hash so a hand edit is reported, not silently overwritten. Like `environments use`, it shows
the change, keeps a `.bak` and asks before writing; `--yes` skips the question.

Which environment applies is the one `environments which` resolves for that folder. Two Claude environments on one
folder share its settings file, so they share one plugin set: `apply` warns when another Claude environment mapped to
the same folder resolves to an environment with different `plugins`.

The SessionStart hook and `environments which` compare the folder's `enabledPlugins` with the environment and say so
when they differ, for example after a session override or a profile edit, with the command to run and
`/reload-plugins` after it. Plugins never change in the middle of a session.

## 4. Skills: not now

Skills stay with the client. It lists only their descriptions and loads a skill when used, so a handful of plugins
costs little, and plugin skills are gated by section 3. Skills that use integrations degrade on their own: the tools
aren't there, and Pro-Tool-Call's instructions already say another environment may be needed.

A relay (an environment's skills served from a Pro-Tool-Call folder, descriptions in the server instructions, the text
and files through a tool) is worth it once a user has many overlapping standalone skills, where the client's
description budget and wrong picks become the problem. It is left for a later note.

## Order of work

1. `keepConnectors` and `hide --keep-exceptions`, terminal and Code tab.
2. Detecting and blocking plugin copies (`replacesPluginServers`).
3. `plugins` and `environments apply`.

## Open questions

- **Code tab and plugin servers.** In the Code tab probe, the two denied plugin servers were absent and other servers of
  the same plugin were present, which suggests the deny-list works for plugin servers there. Confirm with a positive
  control: the same folder without the entries.
- **Code tab and `disableClaudeAiConnectors`.** Not tested.
- **Windows and Linux.** Not tested.
