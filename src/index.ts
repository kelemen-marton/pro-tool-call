#!/usr/bin/env node
/**
 * A stdio MCP server that lets MCP clients talk to A2A agents: Atlassian
 * Rovo out of the box, plus any agents defined in the profile file.
 *
 *   <command>                                run the MCP server (default)
 *   <command> init                           write a starter profile file (never overwrites one)
 *   <command> agents [list]                  list the configured agents
 *   <command> agents add <agent> ... -- <command> [args...]  add a local MCP server to the profile file
 *   <command> instances add <agent> ...      add an instance of a local server (named, or an environment's own)
 *   <command> login [integration] [--site <host>]  sign in to an OAuth integration ahead of time
 *   <command> logout [integration] [--site <host>] forget an integration's stored credentials (all its sites without --site)
 *   <command> sites add|remove <agent> <label> ...  add or remove a named site of a plain MCP agent
 *   <command> overview [--compact] ...       every integration Claude can use here, and how each is reached
 *   <command> help | --help | -h             show the help page
 *   <command> --version | -v                 print the version
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { addSavedSites, connect, type Bridge } from './bridge.ts';
import { connectorCandidates, pickConnectors } from './connector-candidates.ts';
import { claudeConnectorsCommand, connectorsMode, describeReplaced } from './claude-connectors.ts';
import { pluginServers, replacedPluginServers } from './plugin-servers.ts';
import { APP_DIR_NAME, configDir, configHome, credentialsFile, LEGACY_APP_DIR_NAME, loadConfig, profileFileNote, setting, withProfileSettings, type Config } from './config.ts';
import { formatError } from './format.ts';
import { signInPrompt } from './oauth.ts';
import { helpText } from './help.ts';
import { initProfiles } from './init.ts';
import { addInstance, addLocalIntegration, editProfileFile, parseLocalOptions, REPLACES_USAGE, replacesQuestion, replacesRequired, settleReplaces, setReplacedConnectors } from './profile-edit.ts';
import { log } from './log.ts';
import { APP_NAME, CLI_NAME, VERSION } from './meta.ts';
import { connectorsPrompt } from './connectors-prompt.ts';
import { collectOverview } from './overview.ts';
import { overviewJson, renderOverview } from './overview-render.ts';
import { environmentFields, installationOf, recordRun, runningServers } from './runtime.ts';
import { Standby, watchConnectorsMode } from './standby.ts';
import { DRAIN_LIMIT_MS, LiveServer, RELOAD_SPREAD_MS, watchProfileFile, type Served } from './live.ts';
import { ConnectionPool } from './pool.ts';
import { activate, checkEnvironments, chooseEnvironment, claudeEnvironmentProblems, describeActivation, describeEnvironments, describeLocalServers, type Activation, type ChoiceInputs } from './activation.ts';
import { ACCOUNT_VAR, claudeAppDir, claudeEnvironmentOf, presetsFile, savedEnvironments, sessionGone } from './claude-app.ts';
import { claudeJsonFile } from './connector-candidates.ts';
import { accountConnectorsFile, accountConnectorsFingerprint, ensureAccountConnectors, NO_REFRESH_VAR, runClaudeMcpList } from './account-connectors.ts';
import { describeClaudeEnvironments, environmentsCommand, sessionOf } from './environments.ts';
import { overrideFile, pruneOverrides, readOverride, sessionsDir } from './session-override.ts';
import { INTEGRATION_NAME, findSite, loadProfiles, newUserSite, readProfileFile, type Integration, type Profiles } from './profiles.ts';
import { deleteUserSite, mergeUserSites, saveUserSite } from './user-sites.ts';
import { createServer, describeIntegrations, serverInstructions } from './server.ts';
import { describeSite, matchSite, missingSiteIdentity, normaliseSite, siteIdentityHook, type SiteIdentity } from './sites.ts';
import { AuthStore } from './store.ts';

/** `sites add <agent> <label> --url <url> [--description d] [--alias a]... [--tag t]...` and `sites remove <agent> <label>`. */
async function sitesCommand(config: Config, profiles: Profiles, args: string[]): Promise<void> {
  const [action, agent, label, ...options] = args;
  if ((action !== 'add' && action !== 'remove') || !agent || !label) {
    throw new Error('Usage: sites add <agent> <label> --url <url> [--description <text>] [--alias <a>]... [--tag <t>]...  |  sites remove <agent> <label>');
  }
  const profile = pickProfile(profiles, agent);
  if (action === 'remove') {
    if (options.length) throw new Error(`Unexpected argument "${options[0]}"`);
    const site = findSite(profile, label);
    const named = site ? profile.namedSites?.get(site) : undefined;
    if (!site || !named) throw new Error(`Integration "${profile.name}" has no site "${label}"`);
    if (!named.userAdded) throw new Error(`Site ${site} comes from the profile file (${config.profilesFile}); remove it there`);
    await deleteUserSite(config, profile.name, site);
    await new AuthStore(credentialsFile(config, profile.name, site)).clear();
    log(`Removed site ${site} of ${profile.name} and its saved sign-in`);
    return;
  }
  const input: { url?: string; description?: string; aliases: string[]; tags: string[] } = { aliases: [], tags: [] };
  for (let i = 0; i < options.length; i++) {
    const option = options[i]!;
    const value = options[++i];
    if (value === undefined) throw new Error(`${option} needs a value`);
    if (option === '--url') input.url = value;
    else if (option === '--description') input.description = value;
    else if (option === '--alias') input.aliases.push(value);
    else if (option === '--tag') input.tags.push(value);
    else throw new Error(`Unknown option ${option}`);
  }
  const site = newUserSite(profile, label, {
    ...(input.url ? { url: input.url } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.aliases.length ? { aliases: input.aliases } : {}),
    ...(input.tags.length ? { tags: input.tags } : {}),
  });
  await saveUserSite(config, profile.name, site);
  log(`Added site ${site.label} (${site.url}) to ${profile.name}, saved in ${config.userSitesFile}. Sign in with: ${CLI_NAME} login ${profile.name} --site ${site.label}`);
}

function pickProfile(profiles: Profiles, name: string | undefined): Integration {
  const agent = name ?? profiles.defaultAgent;
  if (!INTEGRATION_NAME.test(agent)) throw new Error(`Invalid agent name "${agent}"`);
  const profile = profiles.integrations.get(agent);
  if (!profile) throw new Error(`Unknown agent "${agent}". Configured: ${[...profiles.integrations.keys()].join(', ')}`);
  if (profile.local) throw new Error(`Integration "${agent}" is a local server (stdio): it has no sign-in or sites. Its instances are set in the profile file.`);
  return profile;
}

/** Splits `[agent] [--site <host>]` (or `--site=<host>`) arguments. */
function parseArgs(args: string[]): { agent?: string; site?: string } {
  const out: { agent?: string; site?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--site') out.site = args[++i];
    else if (arg.startsWith('--site=')) out.site = arg.slice('--site='.length);
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
    else if (out.agent === undefined) out.agent = arg;
    else throw new Error(`Unexpected argument "${arg}"`);
  }
  if (out.site !== undefined && !out.site) throw new Error('--site needs a hostname');
  return out;
}

/**
 * The site a command targets. `--site` may name a new site (login adds it);
 * without it, an agent with several sites is ambiguous.
 */
function pickSite(profile: Integration, site: string | undefined, { allowNew = false } = {}): string | undefined {
  if (site) {
    const match = findSite(profile, site);
    if (match) return match;
    if (profile.namedSites) throw new Error(`Integration "${profile.name}" has no site "${site}". Its sites: ${profile.sites.join(', ')}`);
    const hook = siteIdentityHook(profile.siteIdentity);
    const host = normaliseSite(site, hook);
    if (!host) throw new Error(`"${site}" is not a site hostname`);
    if (allowNew) return host;
    throw new Error(`Integration "${profile.name}" has no site "${site}"${profile.sites.length ? `. Its sites: ${profile.sites.join(', ')}` : ''}`);
  }
  if (profile.sites.length <= 1) return profile.sites[0];
  throw new Error(`Integration "${profile.name}" has several sites; pass --site with one of: ${profile.sites.join(', ')}`);
}

/**
 * Without a configured site the sign-in only names a cloud id. On a terminal,
 * ask once which site was chosen, check it against the token, and remember it.
 */
async function askSiteHost(bridge: Bridge, identity: SiteIdentity): Promise<SiteIdentity> {
  const hook = siteIdentityHook(bridge.profile.siteIdentity);
  if (identity.host || !bridge.oauth || !hook || !process.stdin.isTTY) return identity;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const example = hook.expand('abc');
    const answer = (await rl.question(`Which ${hook.label} did you choose (e.g. ${example})? Press Enter to skip: `)).trim();
    if (!answer) return identity;
    const host = normaliseSite(answer, hook);
    if (!host) throw new Error(`"${answer}" is not a site hostname`);
    return await hook.confirm(bridge.oauth, host);
  } catch (err) {
    log(`Site not recorded: ${err instanceof Error ? err.message : String(err)}`);
    return identity;
  } finally {
    rl.close();
  }
}

/** `agents add` and `instances add`: a change to the profile file, shown and confirmed on the terminal. */
async function addLocalServer(file: string, kind: 'agents' | 'instances', args: string[]): Promise<void> {
  const { positional, options } = parseLocalOptions(args, kind);
  const [agent, name, extra] = positional;
  if (!agent || extra !== undefined || (kind === 'agents' && name !== undefined)) {
    throw new Error(kind === 'agents' ? 'Usage: integrations add <name> [options] -- <command> [args...]' : 'Usage: instances add <agent> (<name> | --environment <environment>) [options] [-- args...]');
  }
  if (!options.yes && !process.stdin.isTTY) throw new Error('Pass --yes to change the profile file without a terminal to confirm on');
  // The mapping is made when the integration is added: asked for unless given (or --yes).
  if (kind === 'agents') await settleReplaces(agent, options, askLine, connectorCandidates);
  await editProfileFile(file, (raw) => (kind === 'agents' ? addLocalIntegration(raw, agent, options) : addInstance(raw, agent, name, options)), editDeps(options.yes));
}

/** `integrations replaces <name> [<connector>...]`. */
async function setReplaces(file: string, args: string[]): Promise<void> {
  const yes = args.includes('--yes') || args.includes('-y');
  const none = args.includes('--none');
  const [agent, ...given] = args.filter((a) => a !== '--yes' && a !== '-y' && a !== '--none');
  if (!agent || agent.startsWith('-') || given.some((c) => c.startsWith('-')) || (none && given.length)) throw new Error(REPLACES_USAGE);
  if (!yes && !process.stdin.isTTY) throw new Error('Pass --yes to change the profile file without a terminal to confirm on');
  let connectors = given;
  if (!given.length && !none) {
    const candidates = await connectorCandidates();
    if (yes) throw new Error(replacesRequired({ some: 'the names after the integration', none: '--none' }, candidates));
    connectors = pickConnectors(await askLine(replacesQuestion(agent, candidates)), candidates);
  }
  await editProfileFile(file, (raw) => setReplacedConnectors(raw, agent, connectors), editDeps(yes));
}

async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export const OVERVIEW_USAGE = 'Usage: overview [--compact] [--json | --markdown] [--project <folder>] [--no-skills]';

/** What the connector modes read from the profile file, each time anew. */
const connectorsDeps = (profilesFile: string) => ({
  keepConnectors: async () => (await loadProfiles(profilesFile)).keepConnectors ?? [],
  pluginCopies: async () => replacedPluginServers((await loadProfiles(profilesFile)).integrations.values(), await pluginServers()),
});

/** `overview`: every integration Claude Code and Claude Desktop can use here, and how each is reached (stdout). */
async function overviewCommand(args: string[]): Promise<string> {
  const flags = { compact: false, json: false, markdown: false, skills: true, project: process.cwd() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--compact') flags.compact = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--markdown') flags.markdown = true;
    else if (arg === '--no-skills') flags.skills = false;
    else if (arg === '--project' && args[i + 1]) flags.project = resolve(args[++i]!);
    else throw new Error(OVERVIEW_USAGE);
  }
  if (flags.json && flags.markdown) throw new Error(OVERVIEW_USAGE);
  const overview = await collectOverview({ project: flags.project, skills: flags.skills });
  if (flags.json) return overviewJson(overview);
  const tty = process.stdout.isTTY === true;
  return renderOverview(overview, {
    compact: flags.compact,
    format: flags.markdown ? 'markdown' : tty ? 'terminal' : 'plain',
    columns: process.stdout.columns ?? 120,
    colour: tty && !process.env['NO_COLOR'],
  });
}

const editDeps = (yes = false) => ({
  yes,
  show: (text: string) => log(text),
  confirm: async (question: string) => /^y(es)?$/i.test((await askLine(`${question} [y/N] `)).trim()),
});

async function main(argv: string[]): Promise<void> {
  const [first] = argv;
  // Help and version work even with a broken profile file or environment.
  if (first === 'help' || first === '--help' || first === '-h' || argv.includes('--help')) {
    let config;
    try {
      config = loadConfig();
    } catch {
      config = undefined;
    }
    process.stdout.write(`${helpText(config)}\n`);
    return;
  }
  if (first === '--version' || first === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  let config = loadConfig();
  // Before the profiles are read: init writes the file they come from.
  if (first === 'init') {
    await initProfiles(config.profilesFile);
    log(`Wrote ${config.profilesFile}: the Rovo agent and the terminal clients that show no MCP Apps views. Edit it to add integrations; see the README.`);
    return;
  }
  // Claude Code's settings, not the profiles: works with a broken profile file too.
  if (first === 'claude-connectors') {
    const out = await claudeConnectorsCommand(argv.slice(1), process.env, {
      ...connectorsDeps(config.profilesFile),
      refreshAccountConnectors: (force) => ensureAccountConnectors(process.env, { force }),
    });
    // JSON is for scripts: stdout, without the log prefix.
    if (argv.includes('--json')) process.stdout.write(`${out}\n`);
    else log(out);
    return;
  }
  // Reads every installation's profile file itself, so a broken one doesn't stop it.
  if (first === 'overview') {
    process.stdout.write(`${await overviewCommand(argv.slice(1))}\n`);
    return;
  }
  // Before the profiles are read: these change the file they come from.
  if ((first === 'integrations' || first === 'agents' || first === 'instances') && argv[1] === 'add') {
    await addLocalServer(config.profilesFile, first === 'instances' ? 'instances' : 'agents', argv.slice(2));
    return;
  }
  // Reads the profile itself; `use` changes it.
  if (first === 'environments') {
    const out = await environmentsCommand(argv.slice(1), { file: config.profilesFile, interactive: process.stdin.isTTY === true, ...editDeps() });
    if (argv.includes('--json')) process.stdout.write(`${out}\n`);
    else if (out) log(out);
    return;
  }
  if ((first === 'integrations' || first === 'agents') && argv[1] === 'replaces') {
    await setReplaces(config.profilesFile, argv.slice(2));
    return;
  }
  // Without the profile's settings: what a reloaded profile file starts from.
  const envConfig = config;
  const profiles = await loadProfiles(config.profilesFile);
  const loggingFromEnv = config.logPayloads;
  config = withProfileSettings(config, profiles);
  if (config.logPayloads) {
    log(`Request logging is on (${loggingFromEnv ? setting(process.env, 'LOG_PAYLOADS').variable : `"logPayloads" in ${config.profilesFile}`}): every message sent to an agent is written to this log.`);
  }
  checkEnvironments(profiles, config.profilesFile);
  if (profiles.localServersSkipped) log(`Note: ${profiles.localServersSkipped}.`);
  for (const note of await mergeUserSites(config, profiles)) log(note);
  await addSavedSites(config, profiles);
  for (const message of missingSiteIdentity(profiles.integrations.values())) log(message);
  const [given = 'serve', ...rest] = argv;
  // `agents` is the command's name from before the rename.
  const command = given === 'integrations' ? 'agents' : given;
  const { agent: agentArg, site: siteArg } = command === 'serve' || command === 'agents' || command === 'sites' ? {} : parseArgs(rest);

  switch (command) {
    case 'serve': {
      // The session's own choices: its override and its Claude Desktop saved environment (environment-overrides.md).
      const session = sessionOf(process.env);
      const account = process.env[ACCOUNT_VAR];
      const appDir = claudeAppDir();
      if (session) {
        await mkdir(sessionsDir(), { recursive: true, mode: 0o700 }).catch(() => undefined);
        const live = new Set((await runningServers().catch(() => [])).flatMap((r) => (r.session ? [r.session] : [])));
        live.add(session);
        await pruneOverrides(live, (s) => sessionGone(appDir, account, s)).catch(() => undefined);
      }
      let claude = await claudeEnvironmentOf(process.env, appDir);
      const logClaude = (): void => {
        if (claude.note) log(`Claude environment: none used (${claude.note}).`);
        else if (claude.name) log(`Claude environment: "${claude.name}".`);
      };
      logClaude();
      const inputs = async (): Promise<ChoiceInputs> => {
        const override = session ? (await readOverride(session))?.environment : undefined;
        return { ...(override ? { session: override } : {}), ...(claude.name ? { claudeEnvironment: claude.name } : {}) };
      };
      const savedNames = async (): Promise<string[] | undefined> => (await savedEnvironments(appDir, account))?.map((e) => e.name);
      const logProblems = async (read: Profiles): Promise<void> => {
        for (const problem of claudeEnvironmentProblems(read, await savedNames())) log(`Note: ${problem}.`);
      };
      // Only the server is narrowed to this environment; the CLI commands see every agent.
      const firstInputs = await inputs();
      const activation = activate(profiles, process.env, chooseEnvironment(profiles, process.env, firstInputs));
      // Standby (connector mode show) hides the integrations without unloading them, and follows the mode live.
      const standby = new Standby((await connectorsMode()) === 'show');
      for (const warning of activation.warnings) log(`Environment ${activation.environment}: ${warning}`);
      for (const warning of activation.choice?.warnings ?? []) log(`Environment warning: ${warning}.`);
      await logProblems(profiles);
      if (activation.disabled) log(`No integrations are loaded: ${activation.disabled}`);
      const dir = configDir();
      if (dir.endsWith(LEGACY_APP_DIR_NAME)) {
        log(`Using the config folder from before the rename, ${dir}; rename it to ${APP_DIR_NAME} (in the same parent folder) when convenient.`);
      }
      const { ignored } = configHome();
      if (ignored) log(`XDG_CONFIG_HOME (${ignored}) is inside the project folder, so it is ignored: the ${installationOf()} keeps its settings and sign-ins in ~/.config.`);
      log(profileFileNote(process.env, config.profilesFile));
      if (!existsSync(config.profilesFile)) log(`No profile file at ${config.profilesFile}, so only the built-in Rovo agent is loaded; "${CLI_NAME} init" writes a starter file to edit.`);
      const overview = async (): Promise<string> => renderOverview(await collectOverview({ skills: false }), { compact: true, format: 'markdown' });
      // Connections shared across reloads: an integration a reload leaves as it was keeps them (pool.ts).
      const pool = new ConnectionPool();
      // For `overview` and `environments which`: what this server loaded, until it exits.
      let updateRecord: Awaited<ReturnType<typeof recordRun>> = () => Promise.resolve();
      /** The activation served now: a reload that breaks the same choice keeps it. */
      let servedActivation = activation;
      /** One reading of the profile file, served; `fingerprint` identifies its content and the session's choices. */
      const serve = (active: Activation, read: Profiles, cfg: Config, fingerprint: string): Served => {
        const note = describeActivation(active, read);
        return {
          fingerprint,
          names: [...active.profiles.integrations.keys()],
          onServe: () => {
            servedActivation = active;
            updateRecord({ environment: environmentFields(active) });
          },
          create: (gate) =>
            createServer(cfg, active.profiles, {
              ...(note ? { activationNote: note } : {}),
              environmentWarnings: active.choice?.warnings ?? [],
              standby: gate,
              pool,
              // The connectors prompt lists the claude.ai connectors of the integrations this environment loads.
              localPrompts: [connectorsPrompt(active.profiles, process.env, () => gate.on, overview, connectorsDeps(config.profilesFile))],
            }),
        };
      };
      const startedWithFile = existsSync(config.profilesFile);
      const fingerprintOf = async (file: string, given?: ChoiceInputs): Promise<string> =>
        createHash('sha256')
          .update((await readProfileFile(file))?.text ?? '')
          .update('\0')
          // Detected replacesConnectors come from the account's connectors: a new list is a new reading.
          .update(await accountConnectorsFingerprint())
          .update('\0')
          .update(JSON.stringify(given ?? (await inputs())))
          .digest('hex');
      const activationNote = describeActivation(activation, profiles);
      const served = activation.profiles;
      const live = new LiveServer({
        instructions: serverInstructions(served, { ...(activationNote ? { activationNote } : {}), standby: true }),
        first: serve(activation, profiles, config, await fingerprintOf(config.profilesFile, firstInputs)),
        standby,
        drainMs: DRAIN_LIMIT_MS,
        fingerprint: () => fingerprintOf(envConfig.profilesFile),
        // A reading that can't be served throws, and the integrations stay as they are.
        read: async () => {
          const file = envConfig.profilesFile;
          // A file that is briefly gone (an editor saving, a checkout) is not the built-in profile.
          if (startedWithFile && !(await readProfileFile(file))) throw new Error(`${file} is missing`);
          // Read before and after: an edit landing in between is served by the reload it triggers, not under this one's name.
          const given = await inputs();
          const fingerprint = await fingerprintOf(file, given);
          const read = await loadProfiles(file);
          if ((await fingerprintOf(file, given)) !== fingerprint) throw new Error('it changed while it was read; the next change event reads it again');
          // The same checks and notes as at startup: a file that couldn't start the server isn't served either.
          checkEnvironments(read, file);
          const cfg = withProfileSettings(envConfig, read);
          if (cfg.logPayloads && !config.logPayloads) log(`Request logging is now on ("logPayloads" in ${file}): every message sent to an agent is written to this log.`);
          if (read.localServersSkipped) log(`Note: ${read.localServersSkipped}.`);
          for (const note of await mergeUserSites(cfg, read)) log(note);
          await addSavedSites(cfg, read);
          for (const message of missingSiteIdentity(read.integrations.values())) log(message);
          const active = activate(read, process.env, chooseEnvironment(read, process.env, given));
          // A broken edit keeps what the same choice loaded; a new choice of an unknown environment loads nothing.
          if (active.disabled && !servedActivation.disabled && active.choice?.requested === servedActivation.choice?.requested) {
            throw new Error(`it would load nothing: ${active.disabled}`);
          }
          if (active.disabled) log(`No integrations are loaded: ${active.disabled}`);
          for (const warning of active.warnings) log(`Environment ${active.environment}: ${warning}`);
          for (const warning of active.choice?.warnings ?? []) log(`Environment warning: ${warning}.`);
          await logProblems(read);
          return serve(active, read, cfg, fingerprint);
        },
      });
      const server = live.server;
      updateRecord = await recordRun(
        {
          installation: installationOf(),
          profilesFile: config.profilesFile,
          standby: standby.on,
          ...(session ? { session } : {}),
          ...environmentFields(activation),
        },
        process.env,
        (message) => log(`Note: ${message}`),
      );
      const initialized = server.oninitialized;
      server.oninitialized = () => {
        initialized?.();
        updateRecord({ client: server.getClientVersion()?.name });
      };
      standby.onChange((on) => {
        updateRecord({ standby: on });
        log(on ? 'Standing by for the claude.ai connectors (connector mode show): the integrations are hidden.' : 'The connector mode changed: the integrations are back.');
      });
      // Each running server a moment apart, so one edit doesn't start every client's changed servers at once.
      const spread = (cause: string) => () => void setTimeout(() => void live.reload(cause), Math.random() * RELOAD_SPREAD_MS).unref();
      const watchers = [
        watchConnectorsMode((mode) => standby.set(mode === 'show')),
        // Edits to the profile file are served without a restart, once they can be read and checked.
        watchProfileFile(envConfig.profilesFile, spread('The profile file changed')),
        // A new list of the account's connectors (from any process): detected replacesConnectors may change.
        watchProfileFile(accountConnectorsFile(), spread("The account's connectors changed")),
        // Only this session's override: no other session switches.
        ...(session ? [watchProfileFile(overrideFile(session), () => void live.reload("This session's environment override changed"))] : []),
        // A saved environment renamed in Claude Desktop: its entry may now match, or no longer.
        ...(session && appDir
          ? [
              watchProfileFile(presetsFile(appDir), () => {
                void claudeEnvironmentOf(process.env, appDir).then((next) => {
                  if (next.name === claude.name && next.note === claude.note) return;
                  claude = next;
                  logClaude();
                  return live.reload("Claude Desktop's saved environments changed");
                });
              }),
            ]
          : []),
      ];
      await server.connect(new StdioServerTransport());
      // The account's connectors and their URLs, for detecting replacesConnectors and for hide --keep-exceptions:
      // listed again in the background once a day, never holding up the start or the exit.
      // Only where Claude Code is set up for this user: its .claude.json exists (not for a Claude Desktop-only user).
      if (!process.env[NO_REFRESH_VAR] && existsSync(claudeJsonFile())) void ensureAccountConnectors(process.env, { run: () => runClaudeMcpList(process.env, true) }).catch(() => undefined);
      // The SDK's transport doesn't notice the client going away: closing the server ends the agents'
      // connections and stops the local servers, after which nothing keeps the process running.
      process.stdin.once('end', () => {
        for (const stop of watchers) stop();
        void server.close().then(() => live.close()).catch(() => undefined);
      });
      const loaded = [...served.integrations.keys()];
      log(
        `${APP_NAME} ${VERSION} ready on stdio with integrations: ${loaded.join(', ') || 'none'}` +
          (activation.environment ? ` (environment ${activation.environment})` : '') +
          (standby.on ? ', hidden while standing by for the claude.ai connectors' : ''),
      );
      return;
    }
    case 'agents': {
      if (rest.length && rest[0] !== 'list') throw new Error('Usage: agents [list]  |  agents add <agent> ... -- <command> [args...]');
      const local = describeLocalServers(profiles);
      const environments = describeEnvironments(profiles);
      const remote: Profiles = { ...profiles, integrations: new Map([...profiles.integrations].filter(([, p]) => !p.local)) };
      const replaced = describeReplaced(profiles.integrations.values());
      const claude = describeClaudeEnvironments(profiles, (await savedEnvironments(claudeAppDir(), process.env[ACCOUNT_VAR]))?.map((e) => e.name));
      log(`Profiles: ${config.profilesFile}\n${describeIntegrations(remote)}${local ? `\n${local}` : ''}${environments ? `\n${environments}` : ''}${claude ? `\n${claude}` : ''}\n${replaced}`);
      return;
    }
    case 'login': {
      // An https callback (paste mode) asks for the address the browser was sent to.
      if (process.stdin.isTTY) {
        signInPrompt.paste = async (question, signal) => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          try {
            return await rl.question(question, { signal });
          } finally {
            rl.close();
          }
        };
      }
      const profile = pickProfile(profiles, agentArg);
      const site = pickSite(profile, siteArg, { allowNew: true });
      // A new site is added by signing in to it; the token check below keeps it honest.
      if (site && !profile.sites.includes(site)) profile.sites.push(site);
      const bridge = await connect(profile, config, undefined, undefined, site);
      const { oauth } = bridge;
      if (!oauth) throw new Error(`Integration "${profile.name}" does not use OAuth; nothing to sign in to`);
      // With a site identity hook, check the site exists before sending the user to the browser.
      const hook = siteIdentityHook(profile.siteIdentity);
      if (site && hook?.acceptsIssuer(oauth.as.issuer)) await hook.lookup(site);
      if (site && (await oauth.hasTokens())) {
        const existing = await bridge.identify().catch(() => undefined);
        if (existing) {
          log(
            `Already signed in to ${profile.name} on ${describeSite(existing)}. ` +
              `To sign in again, run \`${CLI_NAME} logout ${profile.name} --site ${site}\` first.`,
          );
          return;
        }
      }
      await oauth.login();
      let identity: SiteIdentity | undefined;
      try {
        identity = await bridge.identify();
      } catch (err) {
        // Keep no sign-in that failed the site check: it would count as a site.
        await oauth.forgetTokens();
        throw err;
      }
      log(`Credentials saved to ${credentialsFile(config, profile.name, site)}`);
      if (identity) identity = await askSiteHost(bridge, identity);
      if (identity) {
        log(`Signed in to ${profile.name} on ${describeSite(identity)}${identity.orgId ? ` (organization ${identity.orgId})` : ''}.`);
      }
      return;
    }
    case 'logout': {
      const profile = pickProfile(profiles, agentArg);
      // Without --site, forget every sign-in of the agent.
      const sites = siteArg ? [pickSite(profile, siteArg)] : [undefined, ...profile.sites];
      for (const site of sites) {
        const file = credentialsFile(config, profile.name, site);
        await new AuthStore(file).clear();
        log(`Removed ${file}`);
      }
      return;
    }
    case 'sites': {
      await sitesCommand(config, profiles, rest);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run \`${CLI_NAME} help\` for the commands.`);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  log(formatError(err, { command: CLI_NAME }));
  process.exitCode = 1;
});
