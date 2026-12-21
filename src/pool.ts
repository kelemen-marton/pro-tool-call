/**
 * The connections to the integrations' sites (sessions, sign-ins in use, local servers), shared by the servers a
 * profile reload builds in turn (live.ts), so a reload starts again only what it changed.
 *
 * A connection is kept under its integration's signature: everything it was made from (the integration's profile
 * and the settings that apply). A server claims the signatures of the integrations it serves when it is made, and
 * releases them when it closes; a connection whose signature no server claims any more is closed. An integration
 * whose profile is unchanged by a reload keeps its connections, and its local servers keep running; one that changed
 * gets new ones, made lazily as before, while calls still running on the old ones finish.
 */
import { createHash } from 'node:crypto';
import type { Bridge } from './bridge.ts';
import type { Config } from './config.ts';
import type { Integration } from './profiles.ts';

/**
 * A connection to one site of an integration, made lazily so the server starts instantly and one unreachable
 * integration doesn't affect others (see createServer's getBridge).
 */
export interface PooledConnection {
  bridge: Promise<Bridge>;
  /** The bridge once connected, for lookups that must not wait or sign in. */
  ready?: Bridge;
  at: number;
  refreshing?: boolean;
}

type WorkspaceFolder = () => Promise<string | undefined>;

export class ConnectionPool {
  /** By `key(signature, integration, site)`. */
  readonly connections = new Map<string, PooledConnection>();
  /** Each server's signatures, oldest server first. */
  readonly #claims = new Map<object, { signatures: Set<string>; workspaceFolder: WorkspaceFolder | undefined }>();

  static key(signature: string, integration: string, site: string | undefined): string {
    return `${signature}\n${integration}@${site ?? ''}`;
  }

  /** Whether `key` is a connection of `integration` under `signature`. */
  static isOf(key: string, signature: string, integration: string): boolean {
    return key.startsWith(`${signature}\n${integration}@`);
  }

  /**
   * `owner` serves integrations with these signatures. Its `workspaceFolder` is asked from now on, also by
   * connections an earlier server made: a local server started again asks the client that is connected now.
   */
  claim(owner: object, signatures: Iterable<string>, workspaceFolder?: WorkspaceFolder): void {
    const claim = this.#claims.get(owner);
    if (claim) {
      for (const s of signatures) claim.signatures.add(s);
      if (workspaceFolder) claim.workspaceFolder = workspaceFolder;
    } else this.#claims.set(owner, { signatures: new Set(signatures), workspaceFolder });
  }

  /** `owner` has closed: the connections no other server claims are closed. */
  release(owner: object): void {
    if (!this.#claims.delete(owner)) return;
    const claimed = new Set([...this.#claims.values()].flatMap((c) => [...c.signatures]));
    for (const [key, connection] of this.connections) {
      if (claimed.has(key.slice(0, key.indexOf('\n')))) continue;
      this.connections.delete(key);
      void connection.bridge.then((b) => b.close()).catch(() => undefined);
    }
  }

  /** The newest server's workspace folder. */
  readonly workspaceFolder: WorkspaceFolder = async () => [...this.#claims.values()].at(-1)?.workspaceFolder?.();
}

/**
 * Identifies what an integration's connections are made from: the same signature, the same connections. The default
 * site is left out: it only picks among connections, so another one (an environment's `defaultSites`) keeps them.
 */
export function integrationSignature(profile: Integration, config: Config): string {
  const { defaultSite: _site, defaultSiteFrom: _from, ...made } = profile;
  const json = JSON.stringify([made, config], (_key, value: unknown) => {
    if (value instanceof Map) return { map: [...value] };
    if (value instanceof Set) return { set: [...value] };
    if (value instanceof RegExp) return { regexp: String(value) };
    if (typeof value === 'function') return { function: String(value) };
    return value;
  });
  return createHash('sha256').update(json).digest('hex').slice(0, 32);
}
