/** Cleaning for text that comes from remote agents or servers before it is shown or logged. */
import { hideSecrets } from './secrets.ts';

/** C0/C1 controls (ANSI escapes start with ESC), line/paragraph separators and bidi overrides. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Removes control characters, keeping newlines and tabs. */
export function cleanText(text: string): string {
  return text.replace(UNSAFE, ' ');
}

/** One line of at most `max` characters: newlines and control characters become spaces, and held credentials are hidden. */
export function oneLine(text: string, max = 300): string {
  const line = cleanText(hideSecrets(text)).replace(/[\r\n\t]+/g, ' ');
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * Characters a name shown to the user or the model must not hold: control characters (C0, DEL, C1), the line and
 * paragraph separators, and every invisible format character (direction marks and overrides, zero-width characters,
 * the byte order mark, and the tag characters that can hide text from the reader), private-use and unassigned ones.
 */
export const UNSAFE_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029]/u;
