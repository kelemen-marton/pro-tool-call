/**
 * Pro-Tool-Call's published OAuth identity: a Client ID Metadata Document (draft-ietf-oauth-client-id-metadata-document),
 * which the MCP authorization spec prefers over dynamic client registration. The client id is the document's URL; the
 * authorization server reads the name and callback URLs from there, so every user shares one client and nothing is
 * registered. The document is `oauth/oauth-client.json` in this repository, published at that URL.
 */
import { errorMessage, getJson, type FetchFn } from './http.ts';
import { log } from './log.ts';
import { DEFAULT_RETRY } from './retry.ts';

/** The client id. Servers tie consent to this exact text: changing it makes every user of it sign in again. */
export const CLIENT_METADATA_URL = 'https://pro-tool-call.frontesa.io/oauth-client.json';

/** A person is waiting for the browser; without the document, registering still works. */
const CHECK_TIMEOUT_MS = 5_000;

/**
 * Whether the published document is there, names itself and lists `redirectUri`. Checked before the browser opens: a
 * server that can't use the document shows an error page and never comes back, so the sign-in would only time out.
 */
export async function publishedIdentityCovers(redirectUri: string, fetchFn: FetchFn): Promise<boolean> {
  try {
    const doc = await getJson<{ client_id?: unknown; redirect_uris?: unknown } | null>(CLIENT_METADATA_URL, fetchFn, {
      redirect: 'error',
      retry: { ...DEFAULT_RETRY, attempts: 1 },
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (doc?.client_id !== CLIENT_METADATA_URL) throw new Error('it does not name itself as the client id');
    if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.includes(redirectUri)) {
      throw new Error(`it does not list the callback ${redirectUri}`);
    }
    return true;
  } catch (err) {
    log(`Not using the published client identity ${CLIENT_METADATA_URL}: ${errorMessage(err)}`);
    return false;
  }
}
