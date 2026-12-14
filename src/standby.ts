/**
 * Standby while running: `claude-connectors show` hides the server's integrations, `hide` and `keep` bring them
 * back, without a restart. Standby is a switch on what the client sees, never a change to what was loaded: the
 * tools stay registered (disabled), and the profile file, added sites, sign-ins and cached tool lists are not
 * touched. A disabled tool can't be called (the SDK refuses it), a call already running finishes, and tools
 * registered while standing by (a site's list arriving) start disabled, to appear with the others.
 */
import { unwatchFile, watchFile } from 'node:fs';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { connectorsMode, connectorsRecordFile, type ConnectorsMode } from './claude-connectors.ts';

export class Standby {
  #on: boolean;
  readonly #tools = new Set<RegisteredTool>();
  readonly #listeners = new Set<(on: boolean) => void>();

  constructor(on = false) {
    this.#on = on;
  }

  /** Whether the integrations are hidden. */
  get on(): boolean {
    return this.#on;
  }

  /** Every tool `server` registers from now on follows the switch. Call before registering any. */
  attach(server: McpServer): void {
    const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
    server.registerTool = ((...args: unknown[]) => {
      const tool = register(...args);
      this.#tools.add(tool);
      const remove = tool.remove.bind(tool);
      tool.remove = () => {
        this.#tools.delete(tool);
        remove();
      };
      if (this.#on) tool.disable();
      return tool;
    }) as typeof server.registerTool;
  }

  /** Called with the new state after each switch. */
  onChange(listener: (on: boolean) => void): void {
    this.#listeners.add(listener);
  }

  /** Stops calling `listener`. */
  offChange(listener: (on: boolean) => void): void {
    this.#listeners.delete(listener);
  }

  /** Runs `task` now when active, else once at the next switch to active. */
  whenActive(task: () => void): void {
    if (!this.#on) return task();
    const once = (on: boolean): void => {
      if (on) return;
      this.#listeners.delete(once);
      task();
    };
    this.#listeners.add(once);
  }

  /** Switches; nothing happens when it already is so. */
  set(on: boolean): void {
    if (on === this.#on) return;
    this.#on = on;
    for (const tool of this.#tools) {
      if (on) tool.disable();
      else tool.enable();
    }
    for (const listener of [...this.#listeners]) listener(on);
  }
}

/** A view of `map` that is empty while `hidden()`: what the relayed resources and prompts are listed from. */
export function hiddenWhile<K, V>(map: ReadonlyMap<K, V>, hidden: () => boolean): ReadonlyMap<K, V> {
  const current = (): ReadonlyMap<K, V> => (hidden() ? new Map<K, V>() : map);
  return {
    get size() {
      return current().size;
    },
    get: (key) => current().get(key),
    has: (key) => current().has(key),
    keys: () => current().keys(),
    values: () => current().values(),
    entries: () => current().entries(),
    forEach: (fn, thisArg) => current().forEach(fn, thisArg),
    [Symbol.iterator]: () => current()[Symbol.iterator](),
  };
}

/**
 * Calls `onMode` when the saved connector mode changes (`claude-connectors`, the plugin command, the prompt).
 * Polls the file's status, which also sees it replaced (it is written to a temporary file and renamed).
 * Returns a function that stops watching.
 */
export function watchConnectorsMode(
  onMode: (mode: ConnectorsMode | undefined) => void,
  env: NodeJS.ProcessEnv = process.env,
  intervalMs = 1_000,
): () => void {
  const file = connectorsRecordFile(env);
  let reading = Promise.resolve();
  const listener = (): void => {
    // In order: a later change is read after an earlier one.
    reading = reading.then(() => connectorsMode(env).then(onMode, () => undefined));
  };
  const watcher = watchFile(file, { interval: intervalMs, persistent: false }, listener);
  watcher.unref?.();
  return () => unwatchFile(file, listener);
}
