import { hideSecrets } from './secrets.ts';
import { cleanText } from './text.ts';
import { currentTrace } from './trace.ts';

/**
 * stdout is the MCP channel, so every diagnostic goes to stderr. Messages can
 * quote remote text, so control characters (terminal escapes) are removed and
 * the credentials this process holds are hidden.
 */
export function log(...args: unknown[]): void {
  const trace = currentTrace();
  const prefix = trace ? `[ptc ${trace.traceId.slice(0, 8)}]` : '[ptc]';
  console.error(prefix, ...args.map((a) => (typeof a === 'string' ? cleanText(hideSecrets(a)) : a)));
}
