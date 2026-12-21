/**
 * Which agents and sites the bridge loads in this client environment, from two
 * environment variables only (see docs/design/multi-site-mcp-router.md):
 *
 * - `PTC_ENABLED`: `true` (default) or `false`;
 * - `PTC_ENV`: an environment named in the profile file, or `all` for every agent and site; default `default`.
 *
 * (`A2A_BRIDGE_ENABLED` and `A2A_BRIDGE_ENV`, their names before the rename, are read when they aren't set.)
 *
 * An environment is a list of selectors, defined by whoever writes the profile:
 * `<agent>`, `<agent>:<site>`, `tag:<tag>`, and `!<selector>` to exclude.
 * Activation only ever narrows the profiles: it adds no agent, site or URL.
 */
import { DEFAULT_ENV_PREFIX, setting } from './config.ts';
import { describeRun, localRun } from './local.ts';
import { ALL_ENVIRONMENT, findSite, type Integration, type Profiles } from './profiles.ts';
import { oneLine } from './text.ts';
import { DISPLAY_NAME } from './meta.ts';

export const ENABLED_VAR = 'PTC_ENABLED';
export const ENV_VAR = 'PTC_ENV';
export const DEFAULT_ENVIRONMENT = 'default';

export interface Activation {
  /** The profiles to serve: inactive agents removed, inactive sites dropped from the rest. */
  profiles: Profiles;
  /** The environment loaded, when one was. */
  environment?: string;
  /** How it was chosen, for the server instructions. */
  source?: 'variable' | 'default';
  /** The variable that chose it (`PTC_ENV`, or `A2A_BRIDGE_ENV` from before the rename), when one did. */
  variable?: string;
  /** Why nothing loads, when nothing does: told to the model and logged. */
  disabled?: string;
  /** Problems worth logging: selectors that match nothing. */
  warnings: string[];
  /** Which environment was asked for, and what asked. */
  choice?: Choice;
}

/** An agent's active sites; `true` for an agent without sites that is active. */
type Selection = Map<string, Set<string> | true>;

/** The agents and sites one selector matches. */
function match(profiles: Profiles, selector: string): Selection {
  const out: Selection = new Map();
  const all = (p: Integration): void => {
    out.set(p.name, p.sites.length ? new Set(p.sites) : true);
  };
  if (selector.startsWith('tag:')) {
    const tag = selector.slice(4).trim().toLowerCase();
    for (const p of profiles.integrations.values()) {
      if (p.tags.includes(tag)) all(p);
      else if (p.namedSites) {
        const sites = p.sites.filter((s) => p.namedSites!.get(s)?.tags.includes(tag));
        if (sites.length) out.set(p.name, new Set(sites));
      }
    }
    return out;
  }
  const colon = selector.indexOf(':');
  const agent = colon < 0 ? selector : selector.slice(0, colon);
  const profile = profiles.integrations.get(agent);
  if (!profile) return out;
  if (colon < 0) {
    all(profile);
    return out;
  }
  const site = findSite(profile, selector.slice(colon + 1));
  if (site) out.set(profile.name, new Set([site]));
  return out;
}

function merge(into: Selection, from: Selection): void {
  for (const [agent, sites] of from) {
    const current = into.get(agent);
    if (sites === true || current === undefined) into.set(agent, sites === true ? true : new Set(sites));
    else if (current !== true) for (const s of sites) current.add(s);
  }
}

function subtract(from: Selection, removed: Selection, profiles: Profiles): void {
  for (const [agent, sites] of removed) {
    const current = from.get(agent);
    if (current === undefined) continue;
    if (sites === true) {
      from.delete(agent);
      continue;
    }
    const left = new Set(current === true ? profiles.integrations.get(agent)!.sites : current);
    for (const s of sites) left.delete(s);
    if (left.size) from.set(agent, left);
    else from.delete(agent);
  }
}

type Selected = { selection: Selection; warnings: string[]; picks: Map<string, string[]>; errors: string[] };

/**
 * The agents and sites a selector list activates, with a warning for each selector that matches nothing. `bases` are
 * selections it starts from (an environment's parents, when it extends several): its exclusions apply to them too.
 */
export function select(profiles: Profiles, selectors: string, bases: readonly Selected[] = []): Selected {
  const included: Selection = new Map();
  const excluded: Selection = new Map();
  const warnings: string[] = [];
  const errors: string[] = [];
  // A local server's named instances, as `<agent>:<instance>`: one runs, so they are picked, not merged like sites.
  const picks = new Map<string, string[]>();
  for (const raw of selectors.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const negated = item.startsWith('!');
    const selector = (negated ? item.slice(1) : item).trim();
    const colon = selector.indexOf(':');
    const local = colon > 0 && !selector.startsWith('tag:') ? profiles.integrations.get(selector.slice(0, colon)) : undefined;
    if (local?.local) {
      const instance = selector.slice(colon + 1).trim().toLowerCase();
      if (negated) {
        errors.push(`"${item}": a local server runs one instance; leave it out as a whole with "!${local.name}"`);
      } else if (!local.instances?.has(instance)) {
        warnings.push(`"${item}" matches no instance of ${local.name}${local.instances?.size ? ` (it has: ${[...local.instances.keys()].join(', ')})` : ' (it has none)'}`);
      } else {
        picks.set(local.name, [...(picks.get(local.name) ?? []), instance]);
        merge(included, new Map([[local.name, true]]));
      }
      continue;
    }
    const matched = match(profiles, selector);
    if (!matched.size) warnings.push(`"${item}" matches no agent or site`);
    merge(negated ? excluded : included, matched);
  }
  for (const base of bases) {
    merge(included, base.selection);
    for (const [agent, instances] of base.picks) picks.set(agent, [...(picks.get(agent) ?? []), ...instances]);
  }
  subtract(included, excluded, profiles);
  for (const agent of picks.keys()) if (!included.has(agent)) picks.delete(agent);
  const unique = (list: string[]): string[] => [...new Set(list)];
  return {
    selection: included,
    warnings: unique([...bases.flatMap((b) => b.warnings), ...warnings]),
    picks,
    errors: unique([...bases.flatMap((b) => b.errors), ...errors]),
  };
}

/** What an environment activates: the union of its bases' selections (see Profiles.environmentBases), then its own. */
export function selectEnvironment(profiles: Profiles, environment: string, memo = new Map<string, Selected>()): Selected {
  const done = memo.get(environment);
  if (done) return done;
  const bases = (profiles.environmentBases?.[environment] ?? []).map((base) => selectEnvironment(profiles, base, memo));
  const result = select(profiles, profiles.environments![environment]!, bases);
  memo.set(environment, result);
  return result;
}

/**
 * Sets each active local server's command line for the environment: the instance it selects by name, else the
 * environment's own instance, else the agent's own parameters. Problems are errors: a server runs one setup.
 */
function withLocalRuns(profiles: Profiles, picks: Map<string, string[]>, environment: string | undefined): { profiles: Profiles; errors: string[] } {
  const errors: string[] = [];
  const own = environment ? (profiles.environmentInstances?.[environment] ?? {}) : {};
  // Nothing to resolve: the same profiles, unchanged.
  if (![...profiles.integrations.values()].some((p) => p.local) && !Object.keys(own).length) return { profiles, errors };
  for (const agent of Object.keys(own)) {
    if (!profiles.integrations.has(agent)) errors.push(`it sets instances.${agent}, but doesn't select ${agent}`);
  }
  const agents = new Map<string, Integration>();
  for (const [name, profile] of profiles.integrations) {
    if (!profile.local) {
      agents.set(name, profile);
      continue;
    }
    const picked = [...new Set(picks.get(name) ?? [])];
    if (picked.length > 1) errors.push(`it selects ${picked.map((i) => `${name}:${i}`).join(' and ')}; a local server runs one instance`);
    if (picked.length && own[name]) errors.push(`it selects ${name}:${picked[0]} and also sets instances.${name}; use one of them`);
    const run = picked.length
      ? localRun(profile.local, profile.instances!.get(picked[0]!), 'named', picked[0])
      : own[name]
        ? localRun(profile.local, own[name], 'environment')
        : localRun(profile.local, undefined, 'agent');
    agents.set(name, { ...profile, localRun: run });
  }
  return { profiles: { ...profiles, integrations: agents }, errors };
}

/**
 * Sets each active integration's default site to the environment's (`defaultSites`, see profiles.ts), where the
 * environment selects that site. An inherited entry for a site it doesn't select is left out, so the integration's own
 * default applies; its own entry must name a site it selects (an error otherwise).
 */
function withDefaultSites(profiles: Profiles, environment: string): { profiles: Profiles; errors: string[] } {
  const errors: string[] = [];
  const chosen = profiles.environmentDefaultSites?.[environment];
  if (!chosen) return { profiles, errors };
  const own = profiles.environmentOwnDefaultSites?.[environment] ?? {};
  const agents = new Map(profiles.integrations);
  for (const [agent, site] of Object.entries(chosen)) {
    const profile = agents.get(agent);
    if (!profile?.sites.includes(site)) {
      if (Object.hasOwn(own, agent)) errors.push(`its defaultSites.${agent} is ${site}, which it doesn't select`);
      continue;
    }
    agents.set(agent, { ...profile, defaultSite: site, defaultSiteFrom: environment });
  }
  return { profiles: { ...profiles, integrations: agents }, errors };
}

/** Every environment's problems with local servers and default sites, so a profile with them is refused when it is loaded. */
export function checkEnvironments(profiles: Profiles, source = 'profiles'): void {
  const memo = new Map<string, Selected>();
  for (const name of Object.keys(profiles.environments ?? {})) {
    const { selection, picks, errors } = selectEnvironment(profiles, name, memo);
    const resolved = withLocalRuns(narrow(profiles, selection), picks, name);
    const defaults = withDefaultSites(resolved.profiles, name);
    const all = [...errors, ...resolved.errors, ...defaults.errors];
    if (all.length) throw new Error(`Invalid ${source}: environment ${name}: ${all.join('; ')}`);
  }
}

/** Profiles narrowed to a selection; the default agent moves to the first active A2A agent if it is inactive. */
function narrow(profiles: Profiles, selection: Selection): Profiles {
  const agents = new Map<string, Integration>();
  for (const [name, profile] of profiles.integrations) {
    const sites = selection.get(name);
    if (sites === undefined) continue;
    if (sites === true || sites.size === profile.sites.length) {
      agents.set(name, profile);
      continue;
    }
    const kept = profile.sites.filter((s) => sites.has(s));
    agents.set(name, {
      ...profile,
      sites: kept,
      sitesFixed: true,
      ...(profile.defaultSite && !kept.includes(profile.defaultSite) ? { defaultSite: undefined } : {}),
    });
  }
  const a2a = [...agents.values()].filter((p) => p.mcpMode !== 'plain').map((p) => p.name);
  const defaultAgent = agents.has(profiles.defaultAgent) ? profiles.defaultAgent : (a2a[0] ?? profiles.defaultAgent);
  return { ...profiles, defaultAgent, integrations: agents };
}

const none = (profiles: Profiles, disabled: string, warnings: string[] = []): Activation => ({
  profiles: { ...profiles, integrations: new Map() },
  disabled,
  warnings,
});

/** What chose the environment, highest first (docs/design/environment-overrides.md). */
export const CHOSEN_BY = ['session', 'PTC_ENV', 'claudeEnvironment', 'default option', 'default', 'all'] as const;
export type ChosenBy = (typeof CHOSEN_BY)[number];

/** Which environment to load, and why: before the profile's environment is checked or loaded. */
export interface Choice {
  /** The environment asked for: a name, `all`, or unset for the `default` environment or everything. */
  requested?: string;
  chosenBy: ChosenBy;
  /** The variable read at steps 3 and 4. */
  variable?: string;
  /** `PTC_ENV` (or `A2A_BRIDGE_ENV`) as it reached the server, lowercase. */
  incoming?: string;
  /** `PTC_DEFAULT_ENV`, the plugin's or the extension's option, lowercase. */
  defaultOption?: string;
  /** The Claude Desktop saved environment the session was started from, by name. */
  claudeEnvironment?: string;
  /** Names that match no environment, and a choice that overrides a different `PTC_ENV`. */
  warnings: string[];
}

/** What the server knows besides its variables: the session's override and its Claude environment. */
export interface ChoiceInputs {
  /** The session's override (session-override.ts). */
  session?: string;
  /** The session's Claude Desktop saved environment (claude-app.ts). */
  claudeEnvironment?: string;
}

const knownIn = (profiles: Profiles, name: string): boolean => name === ALL_ENVIRONMENT || Object.hasOwn(profiles.environments ?? {}, name);
const knownList = (profiles: Profiles): string => {
  const names = Object.keys(profiles.environments ?? {});
  return names.length ? `it has: ${[...names, ALL_ENVIRONMENT].join(', ')}` : `it defines none; ${ALL_ENVIRONMENT} loads everything`;
};
const normal = (value: string | undefined): string | undefined => value?.trim().toLowerCase() || undefined;

/** The environment to load, from the session's override, its Claude environment, `PTC_ENV` and the defaults. */
export function chooseEnvironment(profiles: Profiles, env: NodeJS.ProcessEnv = process.env, inputs: ChoiceInputs = {}): Choice {
  const fromVariable = setting(env, 'ENV', { installationDefault: false });
  // The installation's default alone, so a PTC_ENV that wins over it doesn't hide its problems.
  const fromOption = setting({ [`${DEFAULT_ENV_PREFIX}ENV`]: env[`${DEFAULT_ENV_PREFIX}ENV`] }, 'ENV');
  const incoming = normal(fromVariable.value);
  const defaultOption = normal(fromOption.value);
  const session = normal(inputs.session);
  const claude = inputs.claudeEnvironment;
  const mapped = claude !== undefined && profiles.claudeEnvironments && Object.hasOwn(profiles.claudeEnvironments, claude) ? profiles.claudeEnvironments[claude] : undefined;
  const warnings: string[] = [];
  const unknown = (what: string, name: string): void => {
    if (!knownIn(profiles, name)) warnings.push(`${what} names environment ${name.slice(0, 64)}, which the profile doesn't define (${knownList(profiles)})`);
  };
  if (session) unknown("this session's override", session);
  if (mapped) unknown(`the profile's claudeEnvironments entry for "${claude}"`, mapped);
  if (incoming) unknown(fromVariable.variable, incoming);
  if (defaultOption) unknown(`${fromOption.variable} (the Environment option)`, defaultOption);
  const base = {
    ...(incoming ? { incoming } : {}),
    ...(defaultOption ? { defaultOption } : {}),
    ...(claude ? { claudeEnvironment: claude } : {}),
    warnings,
  };
  if (session) {
    if (incoming && incoming !== session) warnings.push(`${fromVariable.variable} is ${incoming}; this session's override chooses ${session}`);
    return { requested: session, chosenBy: 'session', ...base };
  }
  // A PTC_ENV set since (in the saved environment or the project's settings) is the newer intent: the entry is stale.
  if (incoming) {
    if (mapped && mapped !== incoming) {
      warnings.push(
        `"${claude}" sets ${fromVariable.variable}=${incoming}, or the project's settings do, which wins; the profile's claudeEnvironments entry for it says ${mapped}: update or remove the entry`,
      );
    }
    return { requested: incoming, chosenBy: 'PTC_ENV', variable: fromVariable.variable, ...base };
  }
  if (mapped) return { requested: mapped, chosenBy: 'claudeEnvironment', ...base };
  if (defaultOption) return { requested: defaultOption, chosenBy: 'default option', variable: fromOption.variable, ...base };
  return { chosenBy: Object.hasOwn(profiles.environments ?? {}, DEFAULT_ENVIRONMENT) ? 'default' : 'all', ...base };
}

/** Problems with the profile's claudeEnvironments entries as a whole: unknown environments, unknown Claude environments. */
export function claudeEnvironmentProblems(profiles: Profiles, saved?: readonly string[]): string[] {
  const problems: string[] = [];
  for (const [claude, environment] of Object.entries(profiles.claudeEnvironments ?? {})) {
    if (!knownIn(profiles, environment)) problems.push(`claudeEnvironments entry "${claude}" names environment ${environment}, which the profile doesn't define (${knownList(profiles)})`);
    if (saved && !saved.includes(claude)) {
      problems.push(`claudeEnvironments entry "${claude}" matches no saved Claude Desktop environment${saved.length ? ` (there are: ${saved.map((n) => `"${n}"`).join(', ')})` : ' (there are none)'}`);
    }
  }
  return problems;
}

/** The step that chose, in words, for the instructions and the CLI. */
export function describeChoice(choice: Choice): string {
  switch (choice.chosenBy) {
    case 'session':
      return "this session's override";
    case 'claudeEnvironment':
      return `the profile's claudeEnvironments entry for "${choice.claudeEnvironment}"`;
    case 'PTC_ENV':
      return choice.variable ?? ENV_VAR;
    case 'default option':
      return `${choice.variable ?? 'PTC_DEFAULT_ENV'}, the Environment option`;
    case 'default':
      return `the default; set ${ENV_VAR} to choose another`;
    case 'all':
      return 'no environment chosen, and the profile has no default';
  }
}

/** What to load: `PTC_ENABLED`, then the environment `choice` asks for (by default from the variables alone). */
export function activate(profiles: Profiles, env: NodeJS.ProcessEnv = process.env, choice: Choice = chooseEnvironment(profiles, env)): Activation {
  const enabledSetting = setting(env, 'ENABLED');
  const enabled = (enabledSetting.value ?? '').trim().toLowerCase();
  const chosen = { choice };
  if (enabled === 'false') return { ...none(profiles, `${enabledSetting.variable}=false`), ...chosen };
  if (enabled !== '' && enabled !== 'true') {
    return { ...none(profiles, `${enabledSetting.variable} is "${(enabledSetting.value ?? '').slice(0, 40)}", not true or false`), ...chosen };
  }
  const environments = profiles.environments ?? {};
  const requested = choice.requested;
  const variable = choice.variable ? { variable: choice.variable } : {};
  if (!requested) {
    if (!Object.hasOwn(environments, DEFAULT_ENVIRONMENT)) return { profiles: everything(profiles), warnings: [], ...chosen };
    return { ...activateEnvironment(profiles, DEFAULT_ENVIRONMENT, { source: 'default' }), ...chosen };
  }
  if (requested === ALL_ENVIRONMENT) {
    return { profiles: everything(profiles), environment: ALL_ENVIRONMENT, source: 'variable', ...variable, warnings: [], ...chosen };
  }
  if (!Object.hasOwn(environments, requested)) {
    const known = Object.keys(environments);
    const who = choice.chosenBy === 'session' || choice.chosenBy === 'claudeEnvironment' ? `${describeChoice(choice)} (${requested.slice(0, 64)})` : `${choice.variable}=${requested.slice(0, 64)}`;
    return { ...none(profiles, `${who} matches no environment in the profile${known.length ? ` (it has: ${known.join(', ')})` : ' (it defines none)'}`), ...chosen };
  }
  return { ...activateEnvironment(profiles, requested, { source: 'variable', ...variable }), ...chosen };
}

/** Every agent and site, each local server with its own parameters: what loads without environments, or with `all`. */
function everything(profiles: Profiles): Profiles {
  return withLocalRuns(profiles, new Map(), undefined).profiles;
}

function activateEnvironment(profiles: Profiles, environment: string, how: Pick<Activation, 'source' | 'variable'>): Activation {
  const { selection, warnings, picks, errors } = selectEnvironment(profiles, environment);
  const resolved = withLocalRuns(narrow(profiles, selection), picks, environment);
  const problems = [...errors, ...resolved.errors];
  // Fail closed: running some other setup of a local server than the one meant could expose the wrong folders.
  if (problems.length) return none(profiles, `environment ${environment} can't be loaded: ${problems.join('; ')}`, warnings);
  // A default site that doesn't fit is refused with the profile (checkEnvironments); here it is only left out.
  return { profiles: withDefaultSites(resolved.profiles, environment).profiles, environment, ...how, warnings };
}

/** The line for the server instructions: which environment is active, and the others by name. */
export function describeActivation(activation: Activation, all: Profiles): string | undefined {
  const line = activationLine(activation, all);
  const warnings = activation.choice?.warnings ?? [];
  if (!warnings.length) return line;
  return [line, ...warnings.map((w) => `Environment warning: ${w}.`)].filter(Boolean).join('\n');
}

function activationLine(activation: Activation, all: Profiles): string | undefined {
  const names = Object.keys(all.environments ?? {});
  if (activation.disabled) return `${DISPLAY_NAME} loads no integrations: ${activation.disabled}.`;
  if (!activation.environment) return undefined;
  const others = names.filter((n) => n !== activation.environment);
  const how = activation.choice ? describeChoice(activation.choice) : activation.source === 'variable' ? (activation.variable ?? ENV_VAR) : `the default; set ${ENV_VAR} to choose another`;
  const descriptions = all.environmentDescriptions ?? {};
  // One line each: the active environment's description in full, the others' cut short (`ptc agents` shows them whole).
  const about = (name: string): string => (descriptions[name] ? ` (${oneLine(descriptions[name], 100)})` : '');
  const what = activation.environment === ALL_ENVIRONMENT ? ', every integration and site in the profile' : descriptions[activation.environment] ? `: ${oneLine(descriptions[activation.environment]!, 500)}` : '';
  return (
    `Environment: ${activation.environment}${what} (${how}).` +
    (others.length ? ` Other environments in the profile: ${others.map((n) => `${n}${about(n)}`).join(', ')}.` : '') +
    ' If the user asks for something these tools do not cover, it may need another environment: say so.'
  );
}

/** The profile's environments, with what each is for and what it extends, for `agents` on the command line. */
export function describeEnvironments(profiles: Profiles): string | undefined {
  const names = Object.keys(profiles.environments ?? {});
  if (!names.length) return undefined;
  const lines = ['Environments:'];
  for (const name of names) {
    const description = profiles.environmentDescriptions?.[name];
    const parents = profiles.environmentParents?.[name];
    const bases = profiles.environmentBases?.[name];
    const selectors = profiles.environments![name]!.trim();
    const selects = bases
      ? `what ${bases.join(', ')} select${selectors ? `, then ${selectors}` : ''}`
      : selectors || '(nothing)';
    lines.push(`- ${name}${description ? `: ${description}` : ''}`);
    lines.push(`  ${parents ? `extends ${parents.join(', ')}; ` : ''}selects: ${selects}`);
    const defaults = describeDefaultSites(profiles, name);
    if (defaults) lines.push(`  default sites: ${defaults}`);
  }
  return lines.join('\n');
}

/** An environment's default sites, `integration: site`, marking those it inherits; undefined when it sets none. */
export function describeDefaultSites(profiles: Profiles, environment: string): string | undefined {
  const chosen = Object.entries(profiles.environmentDefaultSites?.[environment] ?? {});
  if (!chosen.length) return undefined;
  const own = profiles.environmentOwnDefaultSites?.[environment] ?? {};
  return chosen.map(([agent, site]) => `${agent}: ${site}${Object.hasOwn(own, agent) ? '' : ' (inherited)'}`).join(', ');
}

/** Each local server's command line in each environment that runs it, for `agents` on the command line. */
export function describeLocalServers(profiles: Profiles): string | undefined {
  const local = [...profiles.integrations.values()].filter((p) => p.local);
  if (!local.length) return undefined;
  const environments = Object.keys(profiles.environments ?? {});
  const runs: [string, Profiles][] = environments.map((env) => [env, activateEnvironment(profiles, env, { source: 'variable' }).profiles]);
  // With PTC_ENV=all, and without PTC_ENV when there is no default environment, every agent loads with its own parameters.
  const all = `${ENV_VAR}=${ALL_ENVIRONMENT}`;
  if (environments.includes(DEFAULT_ENVIRONMENT)) runs.push([all, everything(profiles)]);
  else runs.unshift([`without ${ENV_VAR} or with ${all}`, everything(profiles)]);
  const lines = ['Local servers (stdio):'];
  for (const profile of local) {
    lines.push(`- ${profile.name}: ${profile.description ?? 'local MCP server'}`);
    for (const [where, active] of runs) {
      const run = active.integrations.get(profile.name)?.localRun;
      if (!run) continue;
      const from = run.source === 'named' ? `instance ${run.instance}` : run.source === 'environment' ? "the environment's own instance" : 'its own parameters';
      lines.push(`  ${where}: ${describeRun(run)} (${from})`);
    }
  }
  return lines.join('\n');
}
