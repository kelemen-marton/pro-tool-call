# Design note: choosing the environment per Claude environment and per session

Status: proposed for the release after 0.13.2.

## Problem

A profile's environments say which integrations load. Until now `PTC_ENV` chose one, set where the server is
registered or in a project's settings, and Claude Desktop's saved environments can set it too. Two things are missing:

- **Live changes.** A variable is fixed when the process starts. Changing which environment an open session uses means
  restarting it.
- **One place to see and change the mapping.** Each Claude Desktop saved environment (say "my-app [local]") carries its
  own copy of `PTC_ENV`, stored encrypted by the app. Pro-Tool-Call can't read it, and the user can't see the mapping
  in one place.

A folder → environment table in the profile was considered and dropped: the app already maps folders to saved
environments, and a second mapping would drift from it.

## Resolution order

Re-evaluated whenever the profile file or the session's override changes; highest first:

1. **Session override**: set by the user for one session (`ptc environments use --session`), keyed by the Claude
   session id.
2. **`PTC_ENV`** (or `A2A_BRIDGE_ENV`), as the app's saved environment or the project's settings set it at start.
3. **Claude environment**: the profile's top-level `"claudeEnvironments": { "<Claude environment name>": "<environment>" }`,
   for the saved environment the session was started from.
4. **`PTC_DEFAULT_ENV`**: the plugin's and the extension's Environment option.
5. The profile's **`default`** environment.
6. **Everything**, when the profile has no `default`.

An unknown name at the step that wins still loads nothing (fail closed), as `PTC_ENV` does today.

Why `PTC_ENV` wins over the entry: the entry is a best-effort stand-in for the `PTC_ENV` a saved environment can't
show. When the user later sets or changes `PTC_ENV` in the app, that is the newer, deliberate choice, and the entry is
the stale copy: the app's value applies, with a warning to update or remove the entry. Which of the saved environment
and the project's settings set `PTC_ENV` can't be told apart; both are deliberate, so both win, and the warning names
both. So the entry applies, and switches open sessions live, only where no `PTC_ENV` is set; the session override
switches any session.

## Finding the session's Claude environment

This is a vendor adapter, not part of the generic order: steps 1 and 3 need what only Claude Desktop provides (a
session id it passes, its own files), and without them the order is `PTC_ENV`, the default option, `default`,
everything, as in any MCP client. `chooseEnvironment` takes the session and the Claude environment as optional inputs;
the Claude-specific code is `claude-app.ts`, `environments.ts`'s session commands and the plugin's hook.

Best effort and read-only. Tested on macOS; on Windows (`%APPDATA%\Claude`) and Linux (`~/.config/Claude`), Electron's
default data folders, the same lookup runs untested, with case and separators ignored in the Windows folder check.
Whatever isn't found there skips step 3, as does terminal Claude Code:

- The server gets `CLAUDE_CODE_HOST_SESSION_ID` (`local_<uuid>`), `CLAUDE_CODE_ACCOUNT_UUID` and `CLAUDE_PROJECT_DIR`.
- The session record is `~/Library/Application Support/Claude/claude-code-sessions/<account>/<folder>/<session>.json`.
  Its `startedFromEnvironmentId` (or `envScopeId`) names the saved environment; `cwd` is the session's folder.
- `ccd-session-presets.json` lists `byAccount.<account>.presets[]` with `id` and `name`.
- `ccd-environment-config.json` holds the saved variables encrypted. It is never read.

Overrides are keyed by name (what the user sees) and resolved through the id. The record's `cwd` (or `worktreePath`)
must be `CLAUDE_PROJECT_DIR`: a project that sets a different `CLAUDE_CODE_HOST_SESSION_ID` can't borrow another
folder's entry. Ids are checked against a strict pattern before they become path parts, and the files read are size
bounded. Anything missing, unparseable or not matching skips step 3 with a note in the log; the server never fails
because of it.

The session's saved environment can't change while it runs, so the session record (large, rewritten on every turn) is
read once at start. The presets file is small and watched: renaming a saved environment takes effect live.

## Session overrides

`run/sessions/<session id>.json` in Pro-Tool-Call's config folder (mode 0600, folder 0700) holds
`{ "environment": "<name>", "setAt": <ms> }`. Not in the profile: it is one session's state, not the user's
configuration. Each server watches only its own session's file, so only that session switches. The file outlives a
server reconnect; it is removed when the session's record is gone, or when it is older than a week and no running
server belongs to that session (checked when servers start and when the CLI writes one).

## Live switching

The fingerprint `live.ts` compares now covers the profile's content and the resolved choice (environment and what
chose it). An override change, a profile edit, or a renamed saved environment reloads through 0.13's path: the new
integrations are built, then switched to in one step with list-changed notices; calls already running finish on the
old ones. A reload whose environment can't be loaded keeps the current integrations only when the same environment
was chosen before (a broken edit); a different choice that names an unknown environment loads nothing, as at start.

## Warnings

- **Invalid names**: an override, `PTC_ENV`, `PTC_DEFAULT_ENV` or a `claudeEnvironments` value naming an environment
  the profile lacks; a `claudeEnvironments` key that matches no saved Claude environment (when the app's list can be
  read).
- **Mismatch**: the session override wins over a different `PTC_ENV`, or `PTC_ENV` wins over a different entry, e.g.
  `"my-app [local]" sets PTC_ENV=a, or the project's settings do, which wins; the profile's claudeEnvironments entry
  for it says b: update or remove the entry`.

They are logged, put in the server instructions (at connect) and at the top of `list_agents` (current), shown by the
plugin's SessionStart hook for new sessions, and by `ptc environments which`, `ptc integrations` and `ptc overview`.
The run record (`run/<pid>.json`) gains the session id, what chose the environment, the incoming `PTC_ENV`, the default
option, the Claude environment's name and the warnings: names only, never other variables' values.

## Commands

- `ptc environments [list]`: the environments, the `claudeEnvironments` entries and the saved Claude environments.
- `ptc environments use "<Claude environment>" <env> | --clear [--yes]`: edits `claudeEnvironments` like the other
  profile-writing commands (shows the change, confirms or `--yes`, keeps `.bak`, refuses a file the user doesn't own).
  Both names are checked, listing the valid ones; open sessions whose `PTC_ENV` differs, which the entry won't
  reach, are named with a warning.
- `ptc environments use --session <env> | --clear [--session-id <id>]`: the current session's override, found through
  `CLAUDE_CODE_HOST_SESSION_ID`; `--session-id` works from a plain terminal; neither refuses.
- `ptc environments which [--session-id <id>]`: the resolution for the session, step by step.
- `/pro-tool-call:environment <env> | --clear | which` runs these for the current session.

There is no MCP tool to switch: a switch can start local servers with access to other folders, so it stays the user's
action.
