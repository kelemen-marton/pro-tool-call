/**
 * The server the client talks to, with the integrations behind it reloaded when the profile file changes, without a
 * restart.
 *
 * In front stays one server (this file): its identity, instructions and capabilities, which MCP fixes when the client
 * connects. Behind it runs a generation: a complete server (server.ts) built from one reading of the profile file,
 * reached in memory. A reload reads and checks the file first, builds a whole new generation and connects it, and
 * only then switches every new request to it in one step, telling the client the lists changed. A file that can't be
 * read or checked, or a generation that can't be built, leaves the current one serving, and says why in the log.
 * Calls already running finish on the generation they started on, which closes once they have.
 *
 * Nothing is written: the profile file is only read. What outlives a generation is on disk already (sign-ins,
 * conversations, cached tool lists, added sites), so a new one picks it up; connections and local servers are shared
 * through pool.ts, so an integration the edit left as it was keeps them.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  CompleteRequestSchema,
  CompleteResultSchema,
  CreateMessageRequestSchema,
  CreateMessageResultSchema,
  ElicitRequestSchema,
  ElicitResultSchema,
  EmptyResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  ListPromptsRequestSchema,
  ListPromptsResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListRootsRequestSchema,
  ListRootsResultSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  LoggingMessageNotificationSchema,
  McpError,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  RootsListChangedNotificationSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  ToolListChangedNotificationSchema,
  UnsubscribeRequestSchema,
  type LoggingLevel,
  type ServerCapabilities,
} from '@modelcontextprotocol/sdk/types.js';
import type { ZodType } from 'zod';
import { APP_NAME, DESCRIPTION, DISPLAY_NAME, ICONS, REPOSITORY_URL, VERSION } from './meta.ts';
import { log } from './log.ts';
import { Standby } from './standby.ts';
import { errorMessage } from './http.ts';
import { oneLine } from './text.ts';
import { watchForChanges, type WatchOptions } from './watch.ts';

/** One reading of the profile file, checked and ready to serve. */
export interface Served {
  /** Identifies the file's content: a reload of the same content changes nothing. */
  fingerprint: string;
  /** Builds the generation's server; `standby` hides its integrations while standing by. */
  create(standby: Standby): McpServer;
  /** The integrations it serves, for the log. */
  names: string[];
  /** Called once it is the one served. */
  onServe?(): void;
}

export interface LiveOptions {
  /** The instructions, fixed when the client connects (from the first reading). */
  instructions: string;
  first: Served;
  /** Reads and checks the profile file again; throws when it can't be served. */
  read(): Promise<Served>;
  /** The file's fingerprint as it is now, read cheaply: when it is the current one, nothing is read or checked. */
  fingerprint?(): Promise<string>;
  /** Shared with every generation; follows the connector mode. */
  standby: Standby;
  /**
   * How long an earlier generation may finish its calls before it is closed anyway (DRAIN_LIMIT_MS in the server).
   * It closes as soon as its last call has finished; this only bounds a call that never does.
   */
  drainMs: number;
}

/** A generation: a server built from one reading, and the in-memory client that reaches it. */
interface Generation {
  served: Served;
  server: McpServer;
  client: Client;
  standby: Standby;
  follow: (on: boolean) => void;
  running: number;
  drained?: () => void;
  closed?: boolean;
}

/** Longer than any call waits: the client in front decides when to give up, and cancels. */
const CALL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** List changes within this time (a reload, then each site's list arriving) are told to the client once. */
export const LIST_CHANGED_SETTLE_MS = 200;
/**
 * How long calls on an earlier generation may still run. Each call has its own limits (the ask and request timeouts,
 * up to five request timeouts for one that reports progress, ten minutes for each question to the user, a sign-in
 * in the browser), which together can pass several minutes: this is only the backstop for one that never ends.
 */
export const DRAIN_LIMIT_MS = 60 * 60 * 1000;
/** Running servers reload within this time of each other after an edit (a random delay each). */
export const RELOAD_SPREAD_MS = 1_000;
/** Resource subscriptions renewed on a new generation, at most. */
const MAX_SUBSCRIPTIONS = 1_000;

type ListKind = 'tools' | 'resources' | 'prompts';

export class LiveServer {
  /** The server the client talks to. */
  readonly server: Server;
  readonly #options: LiveOptions;
  #current?: Promise<Generation>;
  #reloading = Promise.resolve();
  #logLevel?: LoggingLevel;
  readonly #old = new Set<Generation>();
  /** The resources the client subscribed to, renewed on each new generation. */
  readonly #subscriptions = new Set<string>();
  readonly #listTimers = new Map<ListKind, NodeJS.Timeout>();
  #closed = false;

  constructor(options: LiveOptions) {
    this.#options = options;
    // Every capability a generation may have, so a reload can add integrations that use them.
    const capabilities: ServerCapabilities = {
      tools: { listChanged: true },
      resources: { subscribe: true, listChanged: true },
      prompts: { listChanged: true },
      completions: {},
      logging: {},
    };
    this.server = new Server(
      { name: APP_NAME, title: DISPLAY_NAME, version: VERSION, description: DESCRIPTION, websiteUrl: REPOSITORY_URL, icons: ICONS },
      {
        capabilities,
        instructions:
          `${options.instructions}\nThe integrations follow ${DISPLAY_NAME}'s profile file while it runs: when it is edited, the tools change ` +
          'with it, and list_agents shows the current ones.',
        debouncedNotificationMethods: ['notifications/tools/list_changed', 'notifications/resources/list_changed', 'notifications/prompts/list_changed'],
      },
    );
    this.#handlers();
    // The first generation once the client has said who it is and what it supports, which it is shown as.
    const initialized = this.server.oninitialized;
    this.server.oninitialized = () => {
      initialized?.();
      // Once: a repeated notification must not start a second generation, nor one after closing.
      if (this.#current || this.#closed) return;
      this.#current = this.#build(options.first);
      this.#current.catch((err: unknown) => log(`Could not start the integrations: ${oneLine(errorMessage(err), 500)}`));
    };
    this.server.onclose = () => void this.close();
  }

  /**
   * Reads the profile file again and, when it changed and can be served, switches to it. Returns what happened, for
   * the log and tests. One reload at a time.
   */
  reload(cause = 'The profile file changed'): Promise<'reloaded' | 'unchanged' | 'kept' | 'not connected'> {
    const run = this.#reloading.then(() => this.#reload(cause));
    this.#reloading = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #reload(cause: string): Promise<'reloaded' | 'unchanged' | 'kept' | 'not connected'> {
    if (!this.#current || this.#closed) return 'not connected';
    const current = await this.#current.catch(() => undefined);
    // A save that changed nothing (a touch, a sync tool) reads and checks nothing, and logs nothing.
    if (current && this.#options.fingerprint) {
      const fingerprint = await this.#options.fingerprint().catch(() => undefined);
      if (fingerprint === current.served.fingerprint) return 'unchanged';
    }
    let served: Served;
    try {
      served = await this.#options.read();
    } catch (err) {
      log(`${cause} but the profile can't be used, so the integrations stay as they were: ${oneLine(errorMessage(err), 500)}`);
      return 'kept';
    }
    if (current && served.fingerprint === current.served.fingerprint) return 'unchanged';
    let next: Generation;
    try {
      next = await this.#build(served);
    } catch (err) {
      log(`${cause} but the integrations can't be started, so they stay as they were: ${oneLine(errorMessage(err), 500)}`);
      return 'kept';
    }
    // Closed while it started: it is not served, and nothing else will close it.
    if (this.#closed) {
      await this.#close(next);
      return 'not connected';
    }
    await this.#subscribe(next);
    // The switch: every request from here on goes to the new generation.
    this.#current = Promise.resolve(next);
    const offered = [current, next].map((g) => g?.client.getServerCapabilities() ?? {});
    this.#listChanged('tools');
    if (offered.some((c) => c.resources)) this.#listChanged('resources');
    if (offered.some((c) => c.prompts)) this.#listChanged('prompts');
    log(`${cause}: integrations now ${served.names.join(', ') || 'none'}.`);
    served.onServe?.();
    if (current) this.#retire(current);
    return 'reloaded';
  }

  /** Closes every generation; a reload still starting one closes it instead of serving it. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#listTimers.values()) clearTimeout(timer);
    this.#listTimers.clear();
    const current = await this.#current?.catch(() => undefined);
    this.#current = undefined;
    await Promise.all([...this.#old, ...(current ? [current] : [])].map((g) => this.#close(g)));
  }

  async #build(served: Served): Promise<Generation> {
    const standby = new Standby(this.#options.standby.on);
    const server = served.create(standby);
    const capabilities = this.server.getClientCapabilities() ?? {};
    const client = new Client(this.server.getClientVersion() ?? { name: 'unknown', version: '0' }, { capabilities });
    const generation: Generation = { served, server, client, standby, follow: (on) => standby.set(on), running: 0 };
    // What the generation asks of the client goes to the client in front, while the request lasts.
    const ask = <T extends ZodType>(schema: T) => (request: { method: string; params?: unknown }, extra: { signal: AbortSignal }) =>
      this.server.request({ method: request.method, params: request.params } as never, schema, { signal: extra.signal, timeout: CALL_TIMEOUT_MS });
    if (capabilities.elicitation) client.setRequestHandler(ElicitRequestSchema, ask(ElicitResultSchema) as never);
    if (capabilities.roots) client.setRequestHandler(ListRootsRequestSchema, ask(ListRootsResultSchema) as never);
    if (capabilities.sampling) client.setRequestHandler(CreateMessageRequestSchema, ask(CreateMessageResultSchema) as never);
    // What it tells the client is passed on while it is the current generation.
    const current = async (): Promise<boolean> => (await this.#current?.catch(() => undefined)) === generation;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (await current()) this.#listChanged('tools');
    });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
      if (await current()) this.#listChanged('resources');
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
      if (await current()) this.#listChanged('prompts');
    });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, async (n) => {
      if (await current()) await this.server.sendResourceUpdated(n.params).catch(() => undefined);
    });
    client.setNotificationHandler(LoggingMessageNotificationSchema, async (n) => {
      if (await current()) await this.server.sendLoggingMessage(n.params).catch(() => undefined);
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      if (this.#logLevel && client.getServerCapabilities()?.logging) await client.setLoggingLevel(this.#logLevel);
    } catch (err) {
      await this.#close(generation);
      throw err;
    }
    this.#options.standby.onChange(generation.follow);
    // A switch while it started is caught up with.
    generation.follow(this.#options.standby.on);
    return generation;
  }

  /** Tells the client a list changed, once for the changes that come within LIST_CHANGED_SETTLE_MS. */
  #listChanged(kind: ListKind): void {
    if (this.#closed || this.#listTimers.has(kind)) return;
    const timer = setTimeout(() => {
      this.#listTimers.delete(kind);
      const send = { tools: () => this.server.sendToolListChanged(), resources: () => this.server.sendResourceListChanged(), prompts: () => this.server.sendPromptListChanged() }[kind];
      void send().catch(() => undefined);
    }, LIST_CHANGED_SETTLE_MS);
    timer.unref();
    this.#listTimers.set(kind, timer);
  }

  /** Subscribes `generation` to what the client subscribed to; one it doesn't offer is dropped. */
  async #subscribe(generation: Generation): Promise<void> {
    if (this.#subscriptions.size === 0) return;
    const offers = Boolean(generation.client.getServerCapabilities()?.resources?.subscribe);
    await Promise.all(
      [...this.#subscriptions].map(async (uri) => {
        if (!offers) return this.#subscriptions.delete(uri);
        await generation.client.subscribeResource({ uri }).catch(() => this.#subscriptions.delete(uri));
      }),
    );
  }

  /** Closes `generation` once its running calls have finished, or after drainMs. */
  #retire(generation: Generation): void {
    this.#old.add(generation);
    const done = (): void => {
      clearTimeout(timer);
      void this.#close(generation);
    };
    const timer = setTimeout(() => {
      if (generation.running > 0) {
        log(`Closing the integrations an earlier profile file started, with ${generation.running} call(s) still running after ${Math.round(this.#options.drainMs / 60_000)} minutes.`);
      }
      done();
    }, this.#options.drainMs);
    timer.unref();
    if (generation.running === 0) done();
    else generation.drained = done;
  }

  async #close(generation: Generation): Promise<void> {
    generation.closed = true;
    this.#old.delete(generation);
    this.#options.standby.offChange(generation.follow);
    await generation.client.close().catch(() => undefined);
    await generation.server.close().catch(() => undefined);
  }

  /**
   * The current generation, counted as running a request until `#release`; the request waits while it starts. One
   * retired while the request waited is skipped.
   */
  async #generation(): Promise<Generation> {
    for (;;) {
      if (!this.#current) throw new McpError(ErrorCode.InternalError, `${DISPLAY_NAME} has not started its integrations yet`);
      const pending = this.#current;
      let generation: Generation;
      try {
        generation = await pending;
      } catch {
        // Why is in the log; the client gets no internals.
        if (pending === this.#current) throw new McpError(ErrorCode.InternalError, `${DISPLAY_NAME} could not start its integrations; its log says why`);
        continue;
      }
      // Counted here, in the same step as the check, so the switch can't close it under this request.
      if (!generation.closed && !this.#old.has(generation)) {
        generation.running++;
        return generation;
      }
      if (pending === this.#current) throw new McpError(ErrorCode.InternalError, `${DISPLAY_NAME}'s integrations have closed`);
    }
  }

  /** Passes a request on to the current generation, if it offers `what`; else `empty`. */
  #forward<T extends ZodType>(schema: T, offers: (c: ServerCapabilities) => unknown, empty?: () => unknown) {
    return async (request: { method: string; params?: Record<string, unknown> }, extra: { signal: AbortSignal; sendNotification: (n: never) => Promise<void> }) => {
      const generation = await this.#generation();
      try {
        return await this.#send(generation, schema, offers, empty, request, extra);
      } finally {
        generation.running--;
        if (generation.running === 0) generation.drained?.();
      }
    };
  }

  async #send<T extends ZodType>(
    generation: Generation,
    schema: T,
    offers: (c: ServerCapabilities) => unknown,
    empty: (() => unknown) | undefined,
    request: { method: string; params?: Record<string, unknown> },
    extra: { signal: AbortSignal; sendNotification: (n: never) => Promise<void> },
  ): Promise<unknown> {
    if (!offers(generation.client.getServerCapabilities() ?? {})) {
      if (empty) return empty();
      throw new McpError(ErrorCode.MethodNotFound, `${request.method} is not offered by the current integrations`);
    }
    const { _meta, ...params } = request.params ?? {};
    const token = (_meta as { progressToken?: string | number } | undefined)?.progressToken;
    const options: RequestOptions = {
      signal: extra.signal,
      timeout: CALL_TIMEOUT_MS,
      ...(token !== undefined
        ? {
            onprogress: (progress) => {
              void extra.sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken: token } } as never).catch(() => undefined);
            },
          }
        : {}),
    };
    const meta = _meta && typeof _meta === 'object' ? Object.fromEntries(Object.entries(_meta).filter(([k]) => k !== 'progressToken')) : undefined;
    return generation.client.request({ method: request.method, params: { ...params, ...(meta && Object.keys(meta).length ? { _meta: meta } : {}) } } as never, schema, options);
  }

  #handlers(): void {
    const s = this.server;
    const handle = (schema: Parameters<Server['setRequestHandler']>[0], handler: unknown): void => s.setRequestHandler(schema, handler as never);
    handle(ListToolsRequestSchema, this.#forward(ListToolsResultSchema, (c) => c.tools, () => ({ tools: [] })));
    handle(CallToolRequestSchema, this.#forward(CallToolResultSchema, (c) => c.tools));
    handle(ListResourcesRequestSchema, this.#forward(ListResourcesResultSchema, (c) => c.resources, () => ({ resources: [] })));
    handle(ListResourceTemplatesRequestSchema, this.#forward(ListResourceTemplatesResultSchema, (c) => c.resources, () => ({ resourceTemplates: [] })));
    handle(ReadResourceRequestSchema, this.#forward(ReadResourceResultSchema, (c) => c.resources));
    const subscribe = this.#forward(EmptyResultSchema, (c) => c.resources?.subscribe);
    const unsubscribe = this.#forward(EmptyResultSchema, (c) => c.resources?.subscribe);
    type Forwarded = Parameters<typeof subscribe>;
    handle(SubscribeRequestSchema, async (request: Forwarded[0], extra: Forwarded[1]) => {
      const result = await subscribe(request, extra);
      const uri = request.params?.uri;
      if (typeof uri === 'string' && this.#subscriptions.size < MAX_SUBSCRIPTIONS) this.#subscriptions.add(uri);
      return result;
    });
    handle(UnsubscribeRequestSchema, async (request: Forwarded[0], extra: Forwarded[1]) => {
      const uri = request.params?.uri;
      if (typeof uri === 'string') this.#subscriptions.delete(uri);
      return unsubscribe(request, extra);
    });
    handle(ListPromptsRequestSchema, this.#forward(ListPromptsResultSchema, (c) => c.prompts, () => ({ prompts: [] })));
    handle(GetPromptRequestSchema, this.#forward(GetPromptResultSchema, (c) => c.prompts));
    handle(CompleteRequestSchema, this.#forward(CompleteResultSchema, (c) => c.completions, () => ({ completion: { values: [] } })));
    handle(SetLevelRequestSchema, async (request: { params: { level: LoggingLevel } }) => {
      this.#logLevel = request.params.level;
      const generation = await this.#current?.catch(() => undefined);
      if (generation?.client.getServerCapabilities()?.logging) await generation.client.setLoggingLevel(request.params.level);
      return {};
    });
    s.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      const generation = await this.#current?.catch(() => undefined);
      await generation?.client.sendRootsListChanged().catch(() => undefined);
    });
  }
}

/**
 * Calls `onChange` a moment after `file` changes (also when it is replaced or created), so an editor's several
 * writes make one reload. Returns a function that stops watching.
 */
export function watchProfileFile(file: string, onChange: () => void, options: WatchOptions = {}): () => void {
  return watchForChanges(file, onChange, { settleMs: 300, ...options });
}
