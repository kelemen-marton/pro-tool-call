/**
 * Watching a file for changes without waking the process while nothing happens: its folder is watched with the
 * system's file events, which also see the file created, deleted or replaced by a rename (how editors and this
 * tool save). Where that isn't available (no folder yet, a file system without events, a symbolic link, whose
 * target's folder isn't the one watched), the file's status is polled instead, every FALLBACK_POLL_MS.
 *
 * A folder watch doesn't see changes made while it is still starting: on macOS the events stream starts on
 * another thread after `watch()` returns, and misses what happens before it runs, up to a second or so under load.
 * So the file and its folder are checked a few times after each watch starts (STARTUP_CHECKS_MS).
 *
 * A change is reported only if the file or its folder differs from when it was last reported (or first watched),
 * so a change seen twice, by a startup check and by its own late event, is reported once.
 */
import { lstatSync, statSync, unwatchFile, watch, watchFile, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';

/** How often the file is polled where its folder can't be watched. */
export const FALLBACK_POLL_MS = 5_000;

/** When, after a folder watch starts, the file and its folder are checked for a change the watch may have missed. */
export const STARTUP_CHECKS_MS = [100, 1_000, 5_000];

export interface WatchOptions {
  /** Calls once this long after the last change, so several writes make one call. */
  settleMs?: number;
  pollMs?: number;
  /** false: poll only (for tests). */
  events?: boolean;
  /** What watches the folder (for tests: events that come late, or never). */
  watchFolder?: typeof watch;
}

/** Calls `onChange` a moment after `file` changes. Returns a function that stops watching. */
export function watchForChanges(file: string, onChange: () => void, { settleMs = 300, pollMs = FALLBACK_POLL_MS, events = true, watchFolder = watch }: WatchOptions = {}): () => void {
  const folder = dirname(file);
  const name = basename(file);
  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let watched: string | undefined;
  let polling = false;
  let stopped = false;
  let checks: NodeJS.Timeout[] = [];
  /** The folder and the file when last reported, or when first watched: what a change is told by. */
  let seen: string | undefined;

  const folderId = (): string | undefined => {
    try {
      const { dev, ino } = statSync(folder);
      return `${dev}:${ino}`;
    } catch {
      return undefined;
    }
  };
  const state = (): string => {
    try {
      const { ino, size, mtimeMs, ctimeMs } = statSync(file);
      return `${folderId()}/${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    } catch {
      return `${folderId()}/-`;
    }
  };
  const check = (): void => {
    if (!stopped && !polling && state() !== seen) changed();
  };
  const changed = (): void => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      // The folder replaced or removed since it was watched: watch the one there now, or poll.
      if (!polling && folderId() !== watched) start();
      else {
        const now = state();
        // Already reported: a startup check saw it before its own event came.
        if (now === seen) return;
        seen = now;
      }
      onChange();
    }, settleMs);
    timer.unref();
  };
  const poll = (): void => {
    watcher?.close();
    watcher = undefined;
    if (polling) return;
    polling = true;
    watchFile(file, { interval: pollMs, persistent: false }, changed).unref?.();
  };
  const start = (): void => {
    watcher?.close();
    watcher = undefined;
    for (const t of checks) clearTimeout(t);
    checks = [];
    let link = false;
    try {
      link = lstatSync(file).isSymbolicLink();
    } catch {
      // Not there yet: its folder sees it created.
    }
    watched = folderId();
    // Before the watch starts, so that a change it misses while starting shows as a difference.
    seen = state();
    if (!events || link || !watched) return poll();
    try {
      watcher = watchFolder(folder, { persistent: false }, (_event, changedName) => {
        // Some systems don't say which file changed. The folder's own name comes with any file added to it, and
        // with the folder removed or replaced, which is the case that matters.
        if (changedName === null || changedName === name || (changedName === basename(folder) && folderId() !== watched)) changed();
      });
      watcher.on('error', () => {
        poll();
        changed();
      });
      checks = STARTUP_CHECKS_MS.map((ms) => setTimeout(check, ms).unref());
    } catch {
      poll();
    }
  };

  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const t of checks) clearTimeout(t);
    watcher?.close();
    if (polling) unwatchFile(file, changed);
  };
}
