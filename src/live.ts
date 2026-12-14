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
 * conversations, cached tool lists, added sites), so a new one picks it up; connections and local servers start again.
 */
import { unwatchFile, watchFile } from 'node:fs';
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

/** One reading of the profile file, checked and ready to serve. */
export interface Served {
  /** Identifies the file's content: a reload of the same content changes nothing. */
  fingerprint: string;
  /** Builds the generation's server; `standby` hides its integrations while standing by. */
  create(standby: Standby): McpServer;
  /** The integrations it serves, for the log. */
  names: string[];
}

export interface LiveOptions {
  /** The instructions, fixed when the client connects (from the first reading). */
  instructions: string;
  first: Served;
  /** Reads and checks the profile file again; throws when it can't be served. */
  read(): Promise<Served>;
  /** Shared with every generation; follows the connector mode. */
  standby: Standby;
  /** How long an earlier generation may finish its calls before it is closed anyway. */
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

export class LiveServer {
  /** The server the client talks to. */
  readonly server: Server;
  readonly #options: LiveOptions;
  #current?: Promise<Generation>;
  #reloading = Promise.resolve();
  #logLevel?: LoggingLevel;
  readonly #old = new Set<Generation>();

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
      // Once: a repeated notification must not start a second generation.
      if (this.#current) return;
      this.#current = this.#build(options.first);
      this.#current.catch((err: unknown) => log(`Could not start the integrations: ${oneLine(errorMessage(err), 500)}`));
    };
    this.server.onclose = () => void this.close();
  }

  /**
   * Reads the profile file again and, when it changed and can be served, switches to it. Returns what happened, for
   * the log and tests. One reload at a time.
   */
  reload(): Promise<'reloaded' | 'unchanged' | 'kept' | 'not connected'> {
    const run = this.#reloading.then(() => this.#reload());
    this.#reloading = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #reload(): Promise<'reloaded' | 'unchanged' | 'kept' | 'not connected'> {
    if (!this.#current) return 'not connected';
    const current = await this.#current.catch(() => undefined);
    let served: Served;
    try {
      served = await this.#options.read();
    } catch (err) {
      log(`The profile file changed but can't be used, so the integrations stay as they were: ${oneLine(errorMessage(err), 500)}`);
      return 'kept';
    }
    if (current && served.fingerprint === current.served.fingerprint) return 'unchanged';
    let next: Generation;
    try {
      next = await this.#build(served);
    } catch (err) {
      log(`The profile file changed but its integrations can't be started, so they stay as they were: ${oneLine(errorMessage(err), 500)}`);
      return 'kept';
    }
    // The switch: every request from here on goes to the new generation.
    this.#current = Promise.resolve(next);
    void this.server.sendToolListChanged().catch(() => undefined);
    void this.server.sendResourceListChanged().catch(() => undefined);
    void this.server.sendPromptListChanged().catch(() => undefined);
    log(`The profile file changed: integrations now ${served.names.join(', ') || 'none'}.`);
    if (current) this.#retire(current);
    return 'reloaded';
  }

  /** Closes every generation. */
  async close(): Promise<void> {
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
      if (await current()) await this.server.sendToolListChanged().catch(() => undefined);
    });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
      if (await current()) await this.server.sendResourceListChanged().catch(() => undefined);
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
      if (await current()) await this.server.sendPromptListChanged().catch(() => undefined);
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

  /** Closes `generation` once its running calls have finished, or after drainMs. */
  #retire(generation: Generation): void {
    this.#old.add(generation);
    const done = (): void => {
      clearTimeout(timer);
      void this.#close(generation);
    };
    const timer = setTimeout(done, this.#options.drainMs);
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
      const generation = await pending;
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
    handle(SubscribeRequestSchema, this.#forward(EmptyResultSchema, (c) => c.resources?.subscribe));
    handle(UnsubscribeRequestSchema, this.#forward(EmptyResultSchema, (c) => c.resources?.subscribe));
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
 * Calls `onChange` when `file` changes (polling its status, which also sees it replaced or created), a moment after
 * the last change, so an editor's several writes make one reload. Returns a function that stops watching.
 */
export function watchProfileFile(file: string, onChange: () => void, { intervalMs = 1_000, settleMs = 300 } = {}): () => void {
  let timer: NodeJS.Timeout | undefined;
  const listener = (): void => {
    clearTimeout(timer);
    timer = setTimeout(onChange, settleMs);
    timer.unref();
  };
  watchFile(file, { interval: intervalMs, persistent: false }, listener).unref?.();
  return () => {
    clearTimeout(timer);
    unwatchFile(file, listener);
  };
}
