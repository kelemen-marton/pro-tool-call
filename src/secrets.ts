/**
 * The credentials this process holds (tokens, client secrets, API keys), so text from a server that repeats one can
 * be logged and shown without it. Each is remembered where it is read: the credentials files and `PTC_SECRET_*`.
 */

/** Shorter values are left alone: hiding them would also change ordinary text. */
const MIN_LENGTH = 8;
/** Renewed tokens add up in a long session; the ones used longest ago are forgotten first. */
const MAX_HELD = 500;
const MASK = '***';

const held = new Set<string>();
let ordered: string[] | undefined;

/** Remembers credentials to hide. Values that are not strings, or too short, are ignored. */
export function holdSecrets(...values: unknown[]): void {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    // A header's value can carry a scheme ("Bearer x"): a server may repeat only the credential.
    for (const secret of [value.trim(), value.trim().replace(/^[A-Za-z][\w-]*\s+/, '')]) {
      // As sent in a form or a URL, and as quoted in JSON.
      for (const form of [secret, encodeForm(secret), JSON.stringify(secret).slice(1, -1)]) {
        if (form.length < MIN_LENGTH) continue;
        if (!held.delete(form)) ordered = undefined;
        held.add(form);
      }
    }
  }
  for (const oldest of held) {
    if (held.size <= MAX_HELD) break;
    held.delete(oldest);
    ordered = undefined;
  }
}

const encodeForm = (value: string): string => new URLSearchParams({ v: value }).toString().slice(2);

/** The text with every held credential replaced. Call it before shortening text: a cut credential no longer matches. */
export function hideSecrets(text: string): string {
  // Longest first, so one that contains another is hidden whole.
  ordered ??= [...held].sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of ordered) if (out.includes(secret)) out = out.replaceAll(secret, MASK);
  return out;
}

/** The same for a JSON value, such as an error's `data`; anything else is returned as it is. */
export function hideSecretsIn<T>(value: T): T {
  const json = JSON.stringify(value) as string | undefined;
  if (json === undefined) return value;
  const hidden = hideSecrets(json);
  return hidden === json ? value : (JSON.parse(hidden) as T);
}
