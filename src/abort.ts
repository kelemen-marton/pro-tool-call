/**
 * One signal that aborts when any of several does, released when the work is done.
 *
 * `AbortSignal.any` would do, but Node keeps the signal it returns for as long as its sources live and it has a
 * listener, and the MCP SDK adds one it never removes: every call's signal, with what its listener holds (the
 * client, its server), would stay in memory until the request's own signal goes. Here the sources' listeners are
 * removed by `dispose`, after which nothing holds the linked signal.
 */
export interface LinkedSignal {
  readonly signal: AbortSignal;
  /** Stops following the sources. Call once the work the signal was for has finished. */
  dispose(): void;
}

export function linkSignals(...sources: Array<AbortSignal | undefined>): LinkedSignal {
  const present = sources.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 1) return { signal: present[0]!, dispose: () => undefined };
  const controller = new AbortController();
  const aborted = present.find((s) => s.aborted);
  if (aborted) {
    controller.abort(aborted.reason);
    return { signal: controller.signal, dispose: () => undefined };
  }
  const followed: Array<[AbortSignal, () => void]> = [];
  const dispose = (): void => {
    for (const [source, listener] of followed) source.removeEventListener('abort', listener);
    followed.length = 0;
  };
  for (const source of present) {
    const listener = (): void => {
      dispose();
      controller.abort(source.reason);
    };
    source.addEventListener('abort', listener, { once: true });
    followed.push([source, listener]);
  }
  return { signal: controller.signal, dispose };
}
