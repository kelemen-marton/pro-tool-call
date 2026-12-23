// Watches the CI of the newest commit of a pull request or a branch until it passes, and restarts jobs that no hosted
// runner picks up. Run it after each push: `node scripts/watch-ci.ts [pr-number]` (default: the pull request of the
// current branch), and after each merge: `node scripts/watch-ci.ts --branch main`.
// Needs the GitHub CLI (`gh`), signed in. Exit codes: 0 = everything passed, 1 = a check failed, 2 = stopped otherwise.
//
// GitHub counts a run as active while any of its jobs is queued, and refuses to re-run jobs of an active run. So a
// stuck run is cancelled first; finished jobs keep their results. Release runs, which a tag starts, are never touched.
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const POLL_MS = 10_000;
/** How long a job may stay queued before its run is restarted. */
const QUEUED_MS = 30_000;
/** How long GitHub may take to show the push, to start its runs, or to end a cancelled run. */
const SETTLE_MS = 60_000;
const LIMIT_MS = 30 * 60_000;
/** Failed GitHub requests in a row before giving up. */
const MAX_ERRORS = 5;

export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  started_at: string | null;
}
export interface Run {
  id: number;
  name: string;
  event: string;
  /** The branch, or for a tag's run the tag. */
  head_branch: string | null;
  workflow_id: number;
  status: string;
  conclusion: string | null;
  run_attempt: number;
}
export type Decision = { do: 'done' | 'wait' | 'restart' | 'rerun' } | { do: 'failed' | 'stop'; why: string };

const PASSED = new Set(['success', 'skipped', 'neutral']);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

/** What to do about one run. `noRunner`: the ids of ended jobs that GitHub gave up on because no runner was free. */
export function decide(run: Run, jobs: Job[], noRunner: ReadonlySet<number>, now: number): Decision {
  const failed = jobs.filter((j) => FAILED.has(j.conclusion ?? '') && !noRunner.has(j.id));
  if (failed.length) return { do: 'failed', why: failed.map((j) => `${j.name}: ${j.conclusion}`).join(', ') };
  if (run.status === 'completed') {
    if (PASSED.has(run.conclusion ?? '')) return { do: 'done' };
    const unfinished = jobs.filter((j) => !PASSED.has(j.conclusion ?? ''));
    if (unfinished.length && unfinished.every((j) => noRunner.has(j.id))) return { do: 'rerun' };
    if (run.conclusion === 'cancelled') return { do: 'stop', why: 'the run was cancelled, not by this script' };
    return { do: 'failed', why: `the run ended as ${run.conclusion}` };
  }
  // Cancelling would kill the jobs that are running.
  if (jobs.some((j) => j.status === 'in_progress')) return { do: 'wait' };
  const stuck = jobs.some((j) => j.status === 'queued' && now - Date.parse(j.created_at) > QUEUED_MS);
  return { do: stuck ? 'restart' : 'wait' };
}

/**
 * The newest run of each workflow for a pull request, or for pushes to `branch`; and code scanning's (which GitHub
 * starts itself). A release's run has the same commit as the branch, but a tag in place of the branch.
 */
export function currentRuns(runs: Run[], branch?: string): Run[] {
  const event = branch === undefined ? 'pull_request' : 'push';
  const newest = new Map<number, Run>();
  for (const run of runs) {
    if (run.event !== event && run.event !== 'dynamic') continue;
    if (branch !== undefined && run.head_branch !== branch) continue;
    if (run.id > (newest.get(run.workflow_id)?.id ?? 0)) newest.set(run.workflow_id, run);
  }
  return [...newest.values()];
}

/** What is watched: a pull request, or a branch (always `OPEN`). */
export interface Head {
  state: string;
  headRefOid: string;
}
/** GitHub, the clock and the log, so that tests can replace them. */
export interface World {
  head(): Promise<Head>;
  runs(sha: string): Promise<Run[]>;
  run(id: number): Promise<Run>;
  jobs(run: Run): Promise<Job[]>;
  annotations(job: Job): Promise<string[]>;
  cancel(run: Run): Promise<void>;
  rerunFailed(run: Run): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/**
 * Watches a pull request, or `branch`, until there is a result; `localHead` is the commit just pushed, which GitHub may
 * not show at once.
 */
export async function watch(world: World, { localHead, branch }: { localHead?: string; branch?: string } = {}): Promise<{ code: 0 | 1 | 2; why: string }> {
  const start = world.now();
  let sha = '';
  let since = start;
  let pushSeen = localHead === undefined;
  let errors = 0;
  /** The attempt each re-run must reach before its state counts: until then GitHub shows the cancelled one. */
  const expected = new Map<number, number>();
  const reported = new Set<number>();
  /** Attempts (`run:attempt`) this script cancelled, in case re-running them needs another try. */
  const cancelled = new Set<string>();

  const look = async (run: Run): Promise<{ decision: Decision; jobs: Job[] }> => {
    const jobs = await world.jobs(run);
    const noRunner = new Set<number>();
    for (const job of jobs) {
      if (job.status !== 'completed' || PASSED.has(job.conclusion ?? '')) continue;
      if ((await world.annotations(job)).some((text) => /not acquired by Runner/i.test(text))) noRunner.add(job.id);
    }
    return { decision: decide(run, jobs, noRunner, world.now()), jobs };
  };
  const rerun = async (run: Run): Promise<void> => {
    // One run per pull request or branch is active: re-running an outdated one would cancel the newest commit's.
    if ((await world.head()).headRefOid !== sha) return;
    await world.rerunFailed(run);
    expected.set(run.id, run.run_attempt + 1);
  };
  const restart = async (seen: Run): Promise<Decision | undefined> => {
    // The job may have found a runner since.
    const run = await world.run(seen.id);
    if (run.run_attempt !== seen.run_attempt || (await look(run)).decision.do !== 'restart') return undefined;
    world.log(`${run.name}: still queued after ${QUEUED_MS / 1000} s; cancelling and re-running (attempt ${run.run_attempt})`);
    cancelled.add(`${run.id}:${run.run_attempt}`);
    await world.cancel(run);
    const deadline = world.now() + SETTLE_MS;
    let ended = await world.run(run.id);
    while (ended.status !== 'completed') {
      if (world.now() > deadline) return { do: 'stop', why: `${run.name} did not end after it was cancelled` };
      await world.sleep(2_000);
      ended = await world.run(run.id);
    }
    if (!PASSED.has(ended.conclusion ?? '')) await rerun(ended);
    return undefined;
  };

  for (;;) {
    try {
      const pr = await world.head();
      if (pr.state !== 'OPEN') return { code: 2, why: `the pull request is ${pr.state.toLowerCase()}` };
      if (pr.headRefOid === localHead) pushSeen = true;
      if (!pushSeen) {
        if (world.now() - start > SETTLE_MS) return { code: 2, why: "the pull request's newest commit isn't the local one; push first" };
      } else {
        if (pr.headRefOid !== sha) {
          sha = pr.headRefOid;
          since = world.now();
          world.log(`Watching ${sha.slice(0, 7)}`);
        }
        const runs = currentRuns(await world.runs(sha), branch);
        let done = 0;
        for (const run of runs) {
          if (run.run_attempt < (expected.get(run.id) ?? 0)) continue;
          const { decision, jobs } = await look(run);
          for (const job of jobs) {
            if (job.status === 'queued' || !job.started_at || reported.has(job.id) || job.conclusion === 'cancelled') continue;
            reported.add(job.id);
            const waited = Math.round((Date.parse(job.started_at) - Date.parse(job.created_at)) / 1000);
            // A re-run lists the jobs that had passed again, with their earlier start.
            if (waited >= 0) world.log(`${job.name}: got a runner after ${waited} s (attempt ${run.run_attempt})`);
          }
          let next: Decision | undefined = decision;
          if (decision.do === 'restart') next = await restart(run);
          else if (decision.do === 'stop' && cancelled.has(`${run.id}:${run.run_attempt}`)) {
            await rerun(run);
            next = undefined;
          }
          else if (decision.do === 'rerun') {
            world.log(`${run.name}: GitHub found no runner; re-running (attempt ${run.run_attempt})`);
            await rerun(run);
          }
          if (next?.do === 'failed') return { code: 1, why: `${run.name}: ${next.why}` };
          if (next?.do === 'stop') return { code: 2, why: `${run.name}: ${next.why}` };
          if (next?.do === 'done') done++;
        }
        if (!runs.some((r) => r.event !== 'dynamic')) {
          if (world.now() - since > SETTLE_MS) return { code: 2, why: `no CI run started${branch === undefined ? '; does the pull request have a merge conflict?' : ` for ${branch}`}` };
        } else if (done === runs.length && (await world.head()).headRefOid === sha) {
          return { code: 0, why: `all checks of ${sha.slice(0, 7)} passed` };
        }
      }
      errors = 0;
    } catch (err) {
      if (++errors >= MAX_ERRORS) return { code: 2, why: `GitHub can't be reached: ${(err as Error).message}` };
    }
    if (world.now() - start > LIMIT_MS) return { code: 2, why: `not finished after ${LIMIT_MS / 60_000} minutes; the run is left as it is` };
    await world.sleep(POLL_MS);
  }
}

async function main(args: string[]): Promise<void> {
  const branch = args[0] === '--branch' ? args[1] : undefined;
  const prNumber = branch === undefined ? args[0] : undefined;
  if (args.length > (branch === undefined ? 1 : 2) || (prNumber !== undefined && !/^\d+$/.test(prNumber)) || branch?.startsWith('-') || branch === '')
    throw new Error('Usage: node scripts/watch-ci.ts [pr-number | --branch <branch>]');
  const exec = promisify(execFile);
  const run = async (file: string, argv: string[]): Promise<string> =>
    (await exec(file, argv, { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  const view = async (pr: string[], fields: string) => JSON.parse(await run('gh', ['pr', 'view', ...pr, '--json', fields]));
  const { url } = (branch === undefined ? await view(prNumber ? [prNumber] : [], 'url') : JSON.parse(await run('gh', ['repo', 'view', '--json', 'url']))) as { url: string };
  const repo = new URL(url).pathname.split('/').slice(1, 3).join('/');
  const api = async (path: string, ...options: string[]) => {
    const out = await run('gh', ['api', `repos/${repo}/${path}`, ...options]);
    return out ? JSON.parse(out) : undefined;
  };
  const localHead = prNumber || branch !== undefined ? undefined : await run('git', ['rev-parse', 'HEAD']);
  const log = (line: string) => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`);
  log(branch === undefined ? url : `${url}, branch ${branch}`);
  const { code, why } = await watch(
    {
      head: async () =>
        branch === undefined
          ? view([url], 'state,headRefOid')
          : { state: 'OPEN', headRefOid: (await api(`branches/${encodeURIComponent(branch)}`)).commit.sha },
      runs: async (sha) => (await api(`actions/runs?head_sha=${sha}&per_page=100`)).workflow_runs,
      run: (id) => api(`actions/runs/${id}`),
      jobs: async (r) => (await api(`actions/runs/${r.id}/attempts/${r.run_attempt}/jobs?per_page=100`)).jobs,
      annotations: async (job) => ((await api(`check-runs/${job.id}/annotations`)) as { message: string }[]).map((a) => a.message),
      cancel: (r) => api(`actions/runs/${r.id}/cancel`, '--method', 'POST'),
      rerunFailed: (r) => api(`actions/runs/${r.id}/rerun-failed-jobs`, '--method', 'POST'),
      now: Date.now,
      sleep: (ms) => sleep(ms),
      log,
    },
    { ...(localHead ? { localHead } : {}), ...(branch !== undefined ? { branch } : {}) },
  );
  log(`${['PASSED', 'FAILED', 'STOPPED'][code]}: ${why}`);
  process.exitCode = code;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  await main(process.argv.slice(2)).catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 2;
  });
}
