/**
 * The credentials this process holds (tokens, client secrets, API keys), so text from a server that repeats one can
 * be logged and shown without it. Each is remembered where it is read: the credentials files and `PTC_SECRET_*`.
 */

/** Shorter values are left alone: hiding them would also change ordinary text. */
const MIN_LENGTH = 8;
/** Renewed tokens add up in a long session; the ones used longest ago are forgotten first. */
const MAX_TOKENS = 500;
/** A server chooses how long its tokens are, so their total size is bounded too. */
const MAX_TOKEN_CHARS = 1024 * 1024;
/** A shorter line of a multi-line secret (a PEM key) is not hidden on its own. */
const MIN_LINE_LENGTH = 16;
/** The shortest start of a credential recognised at the end of cut text. */
const MIN_CUT_LENGTH = 4;
const MASK = '***';

const tokens = new Set<string>();
/** Values of `PTC_SECRET_*` variables: read once and used for the whole session, so never forgotten. */
const configured = new Set<string>();
let ordered: string[] | undefined;

/** Remembers a sign-in's credentials. Values that are not strings, or too short, are ignored. */
export function holdTokens(...values: unknown[]): void {
  const forms = values.flatMap(formsOf);
  for (const form of forms) {
    if (!tokens.delete(form)) ordered = undefined;
    tokens.add(form);
  }
  let chars = 0;
  for (const form of tokens) chars += form.length;
  for (const oldest of tokens) {
    // The ones just given are in use, whatever their size.
    if ((tokens.size <= MAX_TOKENS && chars <= MAX_TOKEN_CHARS) || tokens.size <= forms.length) break;
    tokens.delete(oldest);
    chars -= oldest.length;
    ordered = undefined;
  }
}

/** Remembers a configured secret for the life of the process. */
export function holdSecret(value: string): void {
  for (const form of formsOf(value)) {
    if (!configured.has(form)) ordered = undefined;
    configured.add(form);
  }
}

function formsOf(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const whole = value.trim();
  // A header's value can carry a scheme ("Bearer x"): a server may repeat only the credential.
  const secrets = [whole, whole.replace(/^[A-Za-z][\w-]*\s+/, '')];
  // A PEM key is often printed, and logged, line by line.
  if (whole.includes('\n')) secrets.push(...whole.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= MIN_LINE_LENGTH && !l.startsWith('-----')));
  return [...new Set(secrets.flatMap(encodings))].filter((f) => f.length >= MIN_LENGTH);
}

/** A credential as it is, as sent in a form or a URL (escapes in either case), and as quoted in JSON (with `/` escaped or not). */
function encodings(secret: string): string[] {
  const form = new URLSearchParams({ v: secret }).toString().slice(2);
  // As encodeURIComponent writes it, which itself throws on malformed text.
  const component = form.replaceAll('+', '%20').replace(/%(?:21|27|28|29|7E)/g, (e) => decodeURIComponent(e));
  const url = [form, component];
  const json = JSON.stringify(secret).slice(1, -1);
  return [secret, ...url, ...url.map((u) => u.replace(/%[0-9A-F]{2}/g, (e) => e.toLowerCase())), json, json.replaceAll('/', '\\/')];
}

const longestFirst = (): string[] => (ordered ??= [...new Set([...configured, ...tokens])].sort((a, b) => b.length - a.length));

/** The text with every held credential replaced. Call it before shortening text: a cut credential no longer matches. */
export function hideSecrets(text: string): string {
  let out = text;
  // Longest first, so one that contains another is hidden whole.
  for (const secret of longestFirst()) if (out.includes(secret)) out = out.replaceAll(secret, MASK);
  return out;
}

/** The same for text that was cut at its end already: the start of a credential left there is hidden too. */
export function hideSecretsInCut(text: string): string {
  const out = hideSecrets(text);
  let end = out.length;
  for (const secret of longestFirst()) {
    const start = secret.slice(0, MIN_CUT_LENGTH);
    for (let i = out.indexOf(start, Math.max(0, out.length - secret.length)); i !== -1 && i < end; i = out.indexOf(start, i + 1)) {
      if (secret.startsWith(out.slice(i))) end = i;
    }
  }
  return end < out.length ? out.slice(0, end) + MASK : out;
}

/** The same for the strings in a JSON value, such as an error's `data`. Keys and numbers stay as they are. */
export function hideSecretsIn<T>(value: T): T {
  if (typeof value === 'string') return hideSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => hideSecretsIn(v)) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideSecretsIn(v as unknown)])) as T;
}

/** Hides credentials in the message of an error about a server's answer, in place: the error keeps its class. */
export function hideSecretsInError(err: Error): void {
  // JSON.parse quotes a few characters of the text, which can be the start of a credential.
  const message = err instanceof SyntaxError ? 'The server sent text that is not valid JSON' : hideSecrets(err.message);
  // Defined, not assigned: a DOMException (a timeout, an abort) has a read-only message.
  if (message !== err.message) Object.defineProperty(err, 'message', { value: message, configurable: true, writable: true });
}
