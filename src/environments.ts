/**
 * `ptc environments`: which environment each Claude environment and session loads (docs/design/environment-overrides.md).
 *
 *   environments [list]                                     the environments, claudeEnvironments and the saved Claude environments
 *   environments use "<Claude environment>" <env> | --clear  the profile's claudeEnvironments entry (shown, confirmed, .bak kept)
 *   environments use --session <env> | --clear              this session's override, in run/sessions/ (not the profile)
 *   environments which                                      the resolution for this session, step by step
 *   environments apply [<folder>] [--env <env>] [--yes]     the environment's plugins, into the folder's settings.local.json
 *
 * `--session-id <id>` names the session from a plain terminal; inside a Claude Code session its
 * `CLAUDE_CODE_HOST_SESSION_ID` does. Switching is the user's action: no MCP tool does it.
 */
import {
  chooseEnvironment,
  claudeEnvironmentProblems,
  DEFAULT_ENVIRONMENT,
  describeChoice,
  describeDefaultSites,
  describeEnvironments,
  type Choice,
  type ChoiceInputs,
} from './activation.ts';
import { ACCOUNT_VAR, APP_ID, claudeAppDir, claudeEnvironmentOf, PROJECT_VAR, savedEnvironments, sessionGone, SESSION_VAR } from './claude-app.ts';
import { editProfileFile, setClaudeEnvironment, type EditDeps } from './profile-edit.ts';
import { ALL_ENVIRONMENT, loadProfiles, type Profiles } from './profiles.ts';
import { runningServers, type RunRecord } from './runtime.ts';
import { clearOverride, pruneOverrides, readOverride, writeOverride } from './session-override.ts';
import { DISPLAY_NAME } from './meta.ts';
import { applyPlugins, choosePlugins, installedPlugins, pluginDrift } from './environment-plugins.ts';
import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';

export const ENVIRONMENTS_USAGE = [
  'Usage: environments [list]',
  '       environments use "<Claude environment>" (<environment> | --clear) [--yes]',
  '       environments use --session (<environment> | --clear) [--session-id <id>]',
  '       environments which [--session-id <id>] [--json]',
  '       environments apply [<folder>] [--env <environment>] [--session-id <id>] [--yes]',
].join('\n');

/** The Claude session in `env`, when it names a valid one. */
export function sessionOf(env: NodeJS.ProcessEnv): string | undefined {
  const id = env[SESSION_VAR];
  return id && APP_ID.test(id) ? id : undefined;
}

export interface EnvironmentsDeps extends EditDeps {
  /** false: there is no terminal to confirm a profile change on, so it needs --yes. */
  interactive?: boolean;
  /** The profile file. */
  file: string;
  env?: NodeJS.ProcessEnv;
  /** Claude Desktop's data folder (claude-app.ts); undefined where there is none. */
  appDir?: string | undefined;
  /** The servers running now (runtime.ts). */
  records?: () => Promise<RunRecord[]>;
  /** The folder the CLI runs in, for the session record's check when `CLAUDE_PROJECT_DIR` is unset. */
  cwd?: string;
}

interface Parsed {
  positional: string[];
  session: boolean;
  sessionId?: string;
  clear: boolean;
  yes: boolean;
  json: boolean;
  environment?: string;
}

function parse(args: string[]): Parsed {
  const out: Parsed = { positional: [], session: false, clear: false, yes: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--session') out.session = true;
    else if (arg === '--session-id') {
      const id = args[++i];
      if (!id) throw new Error(`--session-id needs a session id.\n${ENVIRONMENTS_USAGE}`);
      out.sessionId = id;
    } else if (arg.startsWith('--session-id=')) out.sessionId = arg.slice('--session-id='.length);
    else if (arg === '--clear') out.clear = true;
    else if (arg === '--yes' || arg === '-y') out.yes = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--env') {
      const name = args[++i];
      if (!name) throw new Error(`--env needs an environment.\n${ENVIRONMENTS_USAGE}`);
      out.environment = name;
    }
    else if (arg.startsWith('-') && arg !== '-') throw new Error(`Unknown option ${arg}.\n${ENVIRONMENTS_USAGE}`);
    else out.positional.push(arg);
  }
  if (out.sessionId !== undefined && !APP_ID.test(out.sessionId)) throw new Error(`"${out.sessionId.slice(0, 40)}" is not a Claude session id`);
  return out;
}

const validNames = (profiles: Profiles): string[] => [...Object.keys(profiles.environments ?? {}), ALL_ENVIRONMENT];

function checkEnvironment(profiles: Profiles, given: string): string {
  const name = given.trim().toLowerCase();
  if (!validNames(profiles).includes(name)) throw new Error(`The profile has no environment ${given.slice(0, 64)}. Its environments: ${validNames(profiles).join(', ')}`);
  return name;
}

/** Runs one `environments` command; returns what to show (stdout for `--json`, else the log). */
export async function environmentsCommand(args: string[], deps: EnvironmentsDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const appDir = 'appDir' in deps ? deps.appDir : claudeAppDir();
  const records = deps.records ?? (() => runningServers(env));
  const [action = 'list', ...rest] = args;
  const flags = parse(rest);
  const saved = await savedEnvironments(appDir, env[ACCOUNT_VAR]);
  switch (action) {
    case 'list': {
      if (flags.positional.length || flags.session || flags.clear) throw new Error(ENVIRONMENTS_USAGE);
      return listEnvironments(await loadProfiles(deps.file), saved?.map((s) => s.name));
    }
    case 'use':
      if (flags.session || flags.sessionId) return useForSession(flags, deps, env, appDir, records);
      return useForClaudeEnvironment(flags, deps, saved?.map((s) => s.name), records);
    case 'which':
      if (flags.positional.length || flags.clear || flags.yes || flags.environment) throw new Error(ENVIRONMENTS_USAGE);
      return which(flags, deps, env, appDir, records);
    case 'apply':
      if (flags.positional.length > 1 || flags.clear || flags.session || flags.json) throw new Error(ENVIRONMENTS_USAGE);
      return apply(flags, deps, env, appDir, records);
    default:
      throw new Error(ENVIRONMENTS_USAGE);
  }
}

function listEnvironments(profiles: Profiles, saved: string[] | undefined): string {
  return [describeEnvironments(profiles) ?? 'Environments: none in the profile; every integration loads.', describeClaudeEnvironments(profiles, saved, true)].filter(Boolean).join('\n');
}

/**
 * The claudeEnvironments entries and the saved Claude environments, with their problems; for `integrations` only when
 * there is something to say (`always` false).
 */
export function describeClaudeEnvironments(profiles: Profiles, saved: string[] | undefined, always = false): string {
  const entries = profiles.claudeEnvironments ?? {};
  if (!always && !Object.keys(entries).length) return '';
  const lines: string[] = [];
  lines.push('Claude environments (claudeEnvironments applies where no PTC_ENV is set; a PTC_ENV wins over it):');
  const names = [...new Set([...(saved ?? []), ...Object.keys(entries)])];
  if (!names.length) lines.push('- none');
  for (const name of names) {
    const mapped = Object.hasOwn(entries, name) ? entries[name] : undefined;
    lines.push(`- "${name}": ${mapped ?? 'no entry (the PTC_ENV it sets applies)'}`);
  }
  if (!saved && always) lines.push("Claude Desktop's saved environments can't be read here (no Claude Desktop data for this account).");
  for (const problem of claudeEnvironmentProblems(profiles, saved)) lines.push(`Warning: ${problem}.`);
  return lines.join('\n');
}

/** `use "<Claude environment>" <env> | --clear`: the profile's entry, written like the other profile commands. */
async function useForClaudeEnvironment(flags: Parsed, deps: EnvironmentsDeps, saved: string[] | undefined, records: () => Promise<RunRecord[]>): Promise<string> {
  const [claude, given, extra] = flags.positional;
  if (!claude || extra !== undefined || (flags.clear ? given !== undefined : given === undefined)) throw new Error(ENVIRONMENTS_USAGE);
  if (!flags.yes && deps.interactive === false) throw new Error('Pass --yes to change the profile file without a terminal to confirm on');
  const lines: string[] = [];
  if (saved && !saved.includes(claude) && !flags.clear) {
    throw new Error(`Claude Desktop has no saved environment "${claude}". Its saved environments: ${saved.length ? saved.map((n) => `"${n}"`).join(', ') : 'none'}`);
  }
  if (!saved) lines.push(`Note: Claude Desktop's saved environments can't be read here, so "${claude}" isn't checked.`);
  const profiles = await loadProfiles(deps.file);
  const environment = flags.clear ? undefined : checkEnvironment(profiles, given!);
  const written = await editProfileFile(deps.file, (raw) => setClaudeEnvironment(raw, claude, environment), { ...deps, yes: flags.yes });
  if (!written) return lines.join('\n');
  lines.push(
    environment
      ? `Sessions started from "${claude}" without a PTC_ENV now load environment ${environment}, open ones within a few seconds. A PTC_ENV (from the saved environment or the project's settings) still wins.`
      : `Sessions started from "${claude}" without a PTC_ENV are back to the Environment option or the defaults.`,
  );
  for (const r of (await records()).filter((r) => r.claudeEnvironment === claude)) {
    const now = r.incomingEnv ?? environment ?? r.defaultEnv;
    if (r.chosenBy === 'session') continue;
    if (r.incomingEnv && environment && r.incomingEnv !== environment) {
      lines.push(`Warning: open session ${r.session ?? `(process ${r.pid})`} has PTC_ENV=${r.incomingEnv}, which wins: this entry (${environment}) doesn't apply to it. Change the saved environment's PTC_ENV, or use --session for this session.`);
    } else if (r.environment !== now) {
      lines.push(`Open session ${r.session ?? `(process ${r.pid})`}: loaded ${r.environment ?? 'everything'}, switches to ${now ?? 'the default'}.`);
    }
  }
  return lines.join('\n');
}

function sessionIdOf(flags: Parsed, env: NodeJS.ProcessEnv): string {
  const id = flags.sessionId ?? sessionOf(env);
  if (!id) {
    throw new Error(
      `No Claude session: ${SESSION_VAR} is not set. Run it from a Claude Code session in Claude Desktop (the /pro-tool-call:environment command does), or pass --session-id <id>.`,
    );
  }
  return id;
}

/** `use --session <env> | --clear`: one session's override. */
async function useForSession(flags: Parsed, deps: EnvironmentsDeps, env: NodeJS.ProcessEnv, appDir: string | undefined, records: () => Promise<RunRecord[]>): Promise<string> {
  const [given, extra] = flags.positional;
  if (extra !== undefined || (flags.clear ? given !== undefined : given === undefined)) throw new Error(ENVIRONMENTS_USAGE);
  const session = sessionIdOf(flags, env);
  const running = await records();
  const live = new Set(running.flatMap((r) => (r.session ? [r.session] : [])));
  await pruneOverrides(live, (s) => (s === session ? Promise.resolve(false) : sessionGone(appDir, env[ACCOUNT_VAR], s)), env).catch(() => undefined);
  const mine = running.filter((r) => r.session === session);
  const lines: string[] = [];
  if (flags.clear) {
    const had = await clearOverride(session, env);
    lines.push(had ? `Removed this session's override (${session}): it goes back to the Claude environment's entry, PTC_ENV or the defaults.` : `This session (${session}) had no override.`);
  } else {
    const environment = checkEnvironment(await loadProfiles(deps.file), given!);
    await writeOverride(session, environment, env);
    lines.push(`This session (${session}) now loads environment ${environment}, ahead of everything else (PTC_ENV too).`);
    for (const r of mine) if (r.incomingEnv && r.incomingEnv !== environment) lines.push(`Its PTC_ENV is ${r.incomingEnv}; the override wins.`);
  }
  lines.push(
    mine.length
      ? `Its ${DISPLAY_NAME} server switches within a second; calls already running finish first.`
      : `No running ${DISPLAY_NAME} server belongs to this session yet; it applies when one starts (servers before this version ignore it).`,
  );
  return lines.join('\n');
}

interface Resolution {
  session: string | undefined;
  choice: Choice;
  servers: RunRecord[];
  claudeNote?: string;
}

/** `which`: the resolution for the session, from its running server's record where there is one. */
async function which(flags: Parsed, deps: EnvironmentsDeps, env: NodeJS.ProcessEnv, appDir: string | undefined, records: () => Promise<RunRecord[]>): Promise<string> {
  const session = flags.sessionId ?? sessionOf(env);
  const profiles = await loadProfiles(deps.file);
  const servers = session ? (await records()).filter((r) => r.session === session) : [];
  const record = servers.at(-1);
  // What reached the server, where it said; else this command's own environment.
  const variables: NodeJS.ProcessEnv = record
    ? { ...(record.incomingEnv ? { PTC_ENV: record.incomingEnv } : {}), ...(record.defaultEnv ? { PTC_DEFAULT_ENV: record.defaultEnv } : {}) }
    : env;
  let claudeEnvironment = record?.claudeEnvironment;
  let claudeNote: string | undefined;
  if (!record && session) {
    const found = await claudeEnvironmentOf({ ...env, [SESSION_VAR]: session, [PROJECT_VAR]: env[PROJECT_VAR] ?? deps.cwd ?? process.cwd() }, appDir);
    claudeEnvironment = found.name;
    claudeNote = found.note;
  }
  const override = session ? (await readOverride(session, env))?.environment : undefined;
  const inputs: ChoiceInputs = { ...(override ? { session: override } : {}), ...(claudeEnvironment ? { claudeEnvironment } : {}) };
  const choice = chooseEnvironment(profiles, variables, inputs);
  const result: Resolution = { session, choice, servers, ...(claudeNote ? { claudeNote } : {}) };
  if (flags.json) return JSON.stringify(result, null, 2);
  const folder = env[PROJECT_VAR] ?? deps.cwd ?? process.cwd();
  return [describeResolution(result, profiles), await describePlugins(profiles, loaded(choice, profiles), folder, env)].filter(Boolean).join('\n');
}

/** The environment a choice loads by name; undefined for everything. */
const loaded = (choice: Choice, profiles: Profiles): string | undefined =>
  choice.requested ?? (Object.hasOwn(profiles.environments ?? {}, DEFAULT_ENVIRONMENT) ? DEFAULT_ENVIRONMENT : undefined);

/** For `which`: whether the folder's plugins match the environment's, when it manages them. */
async function describePlugins(profiles: Profiles, environment: string | undefined, folder: string, env: NodeJS.ProcessEnv): Promise<string> {
  const selector = environment ? profiles.environmentPlugins?.[environment] : undefined;
  if (selector === undefined) return `Plugins: not managed by environment ${environment ?? 'all'} (it has no "plugins").`;
  const choice = choosePlugins(selector, await installedPlugins(env));
  const drift = await pluginDrift(folder, choice).catch((err: Error) => [`can't read the folder's settings: ${err.message}`]);
  return [
    drift.length
      ? `Plugins: ${folder} differs from environment ${environment}: ${drift.join('; ')}. "environments apply" writes them, then /reload-plugins.`
      : `Plugins: ${folder} enables environment ${environment}'s plugins.`,
    ...(choice.unknown.length ? [`Warning: environment ${environment}'s plugins names ones that aren't installed: ${choice.unknown.join(', ')}.`] : []),
  ].join('\n');
}

/** `apply [<folder>] [--env <env>]`: the environment's plugins into the folder's settings.local.json. */
async function apply(flags: Parsed, deps: EnvironmentsDeps, env: NodeJS.ProcessEnv, appDir: string | undefined, records: () => Promise<RunRecord[]>): Promise<string> {
  if (!flags.yes && deps.interactive === false) throw new Error("Pass --yes to change the folder's settings without a terminal to confirm on");
  const folder = resolve(flags.positional[0] ?? env[PROJECT_VAR] ?? deps.cwd ?? process.cwd());
  if (!(await stat(folder).then((s) => s.isDirectory(), () => false))) throw new Error(`${folder} is not a folder`);
  const profiles = await loadProfiles(deps.file);
  let environment: string | undefined;
  if (flags.environment) environment = checkEnvironment(profiles, flags.environment);
  else {
    // The environment `which` resolves for this session (or this command's environment variables).
    const resolution = JSON.parse(await which({ ...flags, json: true }, deps, env, appDir, records)) as Resolution;
    environment = loaded(resolution.choice, profiles);
  }
  const selector = environment ? profiles.environmentPlugins?.[environment] : undefined;
  if (selector === undefined) return `Environment ${environment ?? 'all'} doesn't manage plugins (it has no "plugins"): nothing to write.`;
  const choice = choosePlugins(selector, await installedPlugins(env));
  const lines = choice.unknown.length ? [`Warning: environment ${environment}'s plugins names ones that aren't installed: ${choice.unknown.join(', ')}.`] : [];
  await applyPlugins(folder, choice, { confirm: deps.confirm, show: deps.show, yes: flags.yes });
  return lines.join('\n');
}

/** The loaded environment's default sites, where it sets any. */
function defaultSitesLine(profiles: Profiles, environment: string | undefined): string[] {
  const defaults = environment && environment !== ALL_ENVIRONMENT ? describeDefaultSites(profiles, environment) : undefined;
  return defaults ? [`Default sites (over the integrations' own): ${defaults}.`] : [];
}

function describeResolution({ session, choice, servers, claudeNote }: Resolution, profiles: Profiles): string {
  const mark = (step: Choice['chosenBy']): string => (choice.chosenBy === step ? '  <- chosen' : '');
  const entry = choice.claudeEnvironment && profiles.claudeEnvironments ? profiles.claudeEnvironments[choice.claudeEnvironment] : undefined;
  const hasDefault = Object.hasOwn(profiles.environments ?? {}, DEFAULT_ENVIRONMENT);
  const lines = [
    `Session: ${session ?? `none (${SESSION_VAR} is not set; pass --session-id <id>)`}`,
    ...servers.map((r) => `Running server (process ${r.pid}): ${r.disabled ? `loads nothing (${r.disabled})` : `environment ${r.environment ?? 'everything'}`}${r.chosenBy ? `, chosen by ${r.chosenBy}` : ''}.`),
    ...(session && !servers.length ? [`No running ${DISPLAY_NAME} server belongs to this session; showing what one would load, from this command's environment.`] : []),
    'Resolution, highest first:',
    `1. Session override: ${choice.chosenBy === 'session' ? choice.requested : 'none'}${mark('session')}`,
    `2. PTC_ENV: ${choice.incoming ?? 'unset'}${mark('PTC_ENV')}`,
    `3. Claude environment: ${choice.claudeEnvironment ? `"${choice.claudeEnvironment}", claudeEnvironments entry: ${entry ?? 'none'}` : `none${claudeNote ? ` (${claudeNote})` : ''}`}${mark('claudeEnvironment')}`,
    `4. PTC_DEFAULT_ENV (the Environment option): ${choice.defaultOption ?? 'unset'}${mark('default option')}`,
    `5. The profile's default environment: ${hasDefault ? DEFAULT_ENVIRONMENT : 'none'}${mark('default')}`,
    `6. Everything${mark('all')}`,
    `Loads: ${choice.requested ?? (hasDefault ? DEFAULT_ENVIRONMENT : 'every integration')}, from ${describeChoice(choice)}.`,
    ...defaultSitesLine(profiles, loaded(choice, profiles)),
    ...choice.warnings.map((w) => `Warning: ${w}.`),
    ...servers.flatMap((r) => (r.warnings ?? []).filter((w) => !choice.warnings.includes(w)).map((w) => `Warning (running server): ${w}.`)),
  ];
  return lines.join('\n');
}
