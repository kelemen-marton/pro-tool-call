/**
 * Watching a file for changes without waking the process while nothing happens: its folder is watched with the
 * system's file events, which also see the file created, deleted or replaced by a rename (how editors and this
 * tool save). Where that isn't available (no folder yet, a file system without events, a symbolic link, whose
 * target's folder isn't the one watched), the file's status is polled instead, every FALLBACK_POLL_MS.
 */
import { lstatSync, statSync, unwatchFile, watch, watchFile, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';

/** How often the file is polled where its folder can't be watched. */
export const FALLBACK_POLL_MS = 5_000;

/**
 * When the file is looked at again after its folder starts being watched. The system's file events start a moment
 * after the watch does (on macOS, tens of milliseconds, more under load), and a change in that moment has no event.
 */
export const CATCH_UP_MS = [100, 1_000, 5_000];

export interface WatchOptions {
  /** Calls once this long after the last change, so several writes make one call. */
  settleMs?: number;
  pollMs?: number;
  /** false: poll only (for tests). */
  events?: boolean;
  /** What watches the folder (for tests: events that come late or not at all). */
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
  let catchUps: NodeJS.Timeout[] = [];
  // The file's status when last reported, or when the watch began: what the catch-up looks compare it with.
  const status = (): string => {
    try {
      const { ino, size, mtimeMs, ctimeMs } = statSync(file);
      return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    } catch {
      return 'none';
    }
  };
  let seen = '';

  const folderId = (): string | undefined => {
    try {
      const { dev, ino } = statSync(folder);
      return `${dev}:${ino}`;
    } catch {
      return undefined;
    }
  };
  const changed = (): void => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      // The folder replaced or removed since it was watched: watch the one there now, or poll.
      if (!polling && folderId() !== watched) start();
      seen = status();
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
  const catchUp = (before: string): void => {
    for (const t of catchUps) clearTimeout(t);
    seen = before;
    catchUps = CATCH_UP_MS.map((ms) => {
      const t = setTimeout(() => {
        if (!stopped && !polling && timer === undefined && status() !== seen) changed();
      }, ms);
      t.unref();
      return t;
    });
  };
  const start = (): void => {
    watcher?.close();
    watcher = undefined;
    let link = false;
    try {
      link = lstatSync(file).isSymbolicLink();
    } catch {
      // Not there yet: its folder sees it created.
    }
    watched = folderId();
    if (!events || link || !watched) return poll();
    const before = status();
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
      catchUp(before);
    } catch {
      poll();
    }
  };

  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const t of catchUps) clearTimeout(t);
    watcher?.close();
    if (polling) unwatchFile(file, changed);
  };
}
