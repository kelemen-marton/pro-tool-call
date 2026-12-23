import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { currentRuns, watch, type Job, type Run, type World } from '../scripts/watch-ci.ts';

type State = Partial<Job> & { name: string };
const NO_RUNNER = 'The job was not acquired by Runner of type hosted even after multiple attempts';

/** A GitHub whose state `script` sets on each poll; the clock moves only when the watcher sleeps. */
function github(script: (at: number, gh: Fake) => void) {
  const gh = new Fake(script);
  return { gh, result: (options?: { localHead?: string; branch?: string }) => watch(gh, options) };
}
class Fake implements World {
  clock = 0;
  sha = 'aaaaaaa1';
  state = 'OPEN';
  status = 'in_progress';
  conclusion: string | null = null;
  attempt = 1;
  attemptStart = 0;
  jobList: State[] = [];
  notes: string[] = [];
  event = 'pull_request';
  branch = 'topic';
  calls: string[] = [];
  lines: string[] = [];
  onCancel = (): void => this.end('cancelled');
  script: (at: number, gh: Fake) => void;
  constructor(script: (at: number, gh: Fake) => void) {
    this.script = script;
  }
  end(conclusion: string): void {
    this.status = 'completed';
    this.conclusion = conclusion;
    this.jobList = this.jobList.map((j) => (j.status === 'completed' ? j : { ...j, status: 'completed', conclusion }));
  }
  #run(): Run {
    return { id: 7, name: 'CI', event: this.event, head_branch: this.branch, workflow_id: 1, status: this.status, conclusion: this.conclusion, run_attempt: this.attempt };
  }
  async head() {
    this.script(this.clock / 1000, this);
    return { state: this.state, headRefOid: this.sha };
  }
  async runs() {
    return this.event ? [this.#run()] : [];
  }
  async run() {
    return this.#run();
  }
  async jobs() {
    const created_at = new Date(this.attemptStart).toISOString();
    return this.jobList.map((j, i) => ({ id: this.attempt * 10 + i, status: 'queued', conclusion: null, created_at, started_at: null, ...j }));
  }
  async annotations() {
    return this.notes;
  }
  async cancel() {
    this.calls.push(`cancel@${this.clock / 1000}`);
    this.onCancel();
  }
  async rerunFailed() {
    assert.equal(this.status, 'completed', 'GitHub refuses to re-run an active run');
    this.calls.push(`rerun@${this.clock / 1000}`);
    this.attempt++;
    this.attemptStart = this.clock;
    this.status = 'in_progress';
    this.conclusion = null;
    this.notes = [];
    this.jobList = this.jobList.map((j) => (j.conclusion === 'success' ? j : { name: j.name }));
  }
  now() {
    return this.clock;
  }
  async sleep(ms: number) {
    this.clock += ms;
  }
  log(line: string) {
    this.lines.push(line);
  }
}
const passed = (name: string): State => ({ name, status: 'completed', conclusion: 'success' });
const running = (name: string): State => ({ name, status: 'in_progress' });

describe('CI watcher', () => {
  it('ends when everything passed, without touching the run', async () => {
    const { gh, result } = github((at, g) => {
      g.jobList = [running('Linux')];
      if (at >= 50) g.end('success');
    });
    assert.equal((await result()).code, 0);
    assert.deepEqual(gh.calls, []);
  });

  it('cancels, waits for the end, then re-runs a job that stays queued, until it gets a runner', async () => {
    const { gh, result } = github((at, g) => {
      if (at === 0) g.jobList = [passed('Linux'), { name: 'macOS' }];
      if (g.attempt === 3 && at - g.attemptStart / 1000 >= 20) g.end('success');
      if (g.status === 'cancelling') g.end('cancelled');
    });
    let polls = 0;
    gh.onCancel = () => {
      gh.status = 'cancelling';
      polls = 2;
    };
    const run = gh.run.bind(gh);
    gh.run = async () => {
      if (gh.status === 'cancelling' && polls-- === 0) gh.end('cancelled');
      return run();
    };
    assert.equal((await result()).code, 0);
    assert.deepEqual(gh.calls.map((c) => c.split('@')[0]), ['cancel', 'rerun', 'cancel', 'rerun']);
    assert.equal(gh.calls[0], 'cancel@40', 'the first poll after more than 30 s');
    assert.equal(gh.calls[1], 'rerun@44');
  });

  it('never cancels while a job is running', async () => {
    const { gh, result } = github((at, g) => {
      g.jobList = [at < 120 ? running('Windows') : passed('Windows'), { name: 'macOS' }];
      if (at >= 125) g.end('success');
    });
    await result();
    assert.deepEqual(gh.calls, ['cancel@120', 'rerun@120']);
  });

  it('does not cancel when the job got a runner just before', async () => {
    const { gh, result } = github((at, g) => {
      if (at === 0) g.jobList = [{ name: 'macOS' }];
      if (at >= 60) g.end('success');
    });
    const run = gh.run.bind(gh);
    gh.run = async () => {
      gh.jobList = [running('macOS')];
      return run();
    };
    assert.equal((await result()).code, 0);
    assert.deepEqual(gh.calls, []);
  });

  it('does not re-run an outdated run when a newer commit arrives meanwhile', async () => {
    const { gh, result } = github((_, g) => {
      if (g.sha === 'aaaaaaa1') g.jobList = [{ name: 'macOS' }];
      else g.end('success');
    });
    gh.onCancel = () => {
      gh.end('cancelled');
      gh.sha = 'bbbbbbb2';
    };
    assert.match((await result()).why, /bbbbbbb passed/);
    assert.deepEqual(gh.calls, ['cancel@40']);
  });

  it('re-runs when GitHub gave up on finding a runner', async () => {
    for (const conclusion of ['cancelled', 'failure']) {
      const { gh, result } = github((at, g) => {
        if (at === 0) {
          g.jobList = [passed('Linux'), running('macOS')];
          g.end(conclusion);
          g.notes = [NO_RUNNER];
        }
        if (g.attempt === 2 && at >= 20) g.end('success');
      });
      assert.equal((await result()).code, 0, conclusion);
      assert.deepEqual(gh.calls, ['rerun@0']);
    }
  });

  it('waits until GitHub shows the new attempt', async () => {
    const { gh, result } = github((at, g) => {
      if (at === 0) g.jobList = [{ name: 'macOS' }];
      if (at === 60) {
        g.attempt = 2;
        g.status = 'in_progress';
        g.jobList = [running('macOS')];
      }
      if (at >= 70) g.end('success');
    });
    gh.rerunFailed = async () => void gh.calls.push('rerun');
    assert.equal((await result()).code, 0);
    assert.deepEqual(gh.calls, ['cancel@40', 'rerun']);
  });

  it('tries again when the re-run request fails after its own cancel', async () => {
    const { gh, result } = github((at, g) => {
      if (at === 0) g.jobList = [{ name: 'macOS' }];
      if (g.attempt === 2 && at >= 70) g.end('success');
    });
    const rerun = gh.rerunFailed.bind(gh);
    gh.rerunFailed = async () => {
      gh.rerunFailed = rerun;
      throw new Error('502');
    };
    assert.equal((await result()).code, 0);
    assert.deepEqual(gh.calls, ['cancel@40', 'rerun@50']);
  });

  it('reports a failed test at once and never re-runs it', async () => {
    const { gh, result } = github((_, g) => {
      g.jobList = [{ name: 'Node 22', status: 'completed', conclusion: 'failure' }, { name: 'macOS' }];
      g.notes = ['Process completed with exit code 1.'];
    });
    const { code, why } = await result();
    assert.equal(code, 1);
    assert.match(why, /Node 22: failure/);
    assert.deepEqual(gh.calls, []);
  });

  it("stops when someone else cancelled the run", async () => {
    const { gh, result } = github((_, g) => {
      g.jobList = [{ name: 'macOS' }];
      g.end('cancelled');
      g.notes = ['The run was canceled by @someone.'];
    });
    assert.deepEqual(await result(), { code: 2, why: 'CI: the run was cancelled, not by this script' });
    assert.deepEqual(gh.calls, []);
  });

  it('stops when no run starts, the pull request closes, or the time is up', async () => {
    assert.match((await github((_, g) => (g.event = '')).result()).why, /no CI run started/);
    assert.match((await github((_, g) => (g.event = 'dynamic', g.end('success'))).result()).why, /no CI run started/);
    assert.match((await github((_, g) => (g.state = 'MERGED')).result()).why, /merged/);
    const slow = github((_, g) => (g.jobList = [running('Linux')]));
    assert.match((await slow.result()).why, /not finished after 30 minutes/);
    assert.deepEqual(slow.gh.calls, []);
  });

  it("does not take the previous commit's result for the one just pushed", async () => {
    const { result } = github((at, g) => {
      g.end('success');
      if (at >= 20) g.sha = 'bbbbbbb2';
    });
    assert.match((await result({ localHead: 'bbbbbbb2' })).why, /bbbbbbb passed/);
    assert.match((await github((_, g) => g.end('success')).result({ localHead: 'unpushed' })).why, /push first/);
  });

  it('survives a few failed requests, not endless ones', async () => {
    const flaky = github((at, g) => {
      if (at === 10 || at === 20) throw new Error('502');
      if (at >= 30) g.end('success');
    });
    assert.equal((await flaky.result()).code, 0);
    assert.match((await github(() => { throw new Error('502'); }).result()).why, /can't be reached: 502/);
  });

  it("restarts a branch's stuck run, and says so when none starts", async () => {
    const { gh, result } = github((at, g) => {
      g.event = 'push';
      g.branch = 'main';
      if (at === 0) g.jobList = [passed('Linux'), { name: 'macOS' }];
      if (g.attempt === 2 && at >= 60) g.end('success');
    });
    assert.equal((await result({ branch: 'main' })).code, 0);
    assert.deepEqual(gh.calls, ['cancel@40', 'rerun@40']);
    // Only the release's run: it is left alone, however long it waits.
    const release = github((_, g) => {
      g.event = 'push';
      g.branch = 'v1.0.0';
      g.jobList = [{ name: 'Publish' }];
    });
    assert.deepEqual(await release.result({ branch: 'main' }), { code: 2, why: 'no CI run started for main' });
    assert.deepEqual(release.gh.calls, []);
  });

  it('never looks at release runs, and only at the newest run of a workflow', () => {
    const run = (id: number, event: string, workflow_id = 1, head_branch = 'topic'): Run => ({ id, name: 'x', event, head_branch, workflow_id, status: 'queued', conclusion: null, run_attempt: 1 });
    assert.deepEqual(currentRuns([run(1, 'pull_request'), run(3, 'pull_request'), run(2, 'pull_request'), run(9, 'push', 2), run(4, 'dynamic', 3)]).map((r) => r.id), [3, 4]);
    const main = [run(5, 'push', 1, 'main'), run(6, 'push', 1, 'main'), run(7, 'push', 2, 'v1.0.0'), run(8, 'dynamic', 3, 'main'), run(9, 'pull_request', 1, 'main')];
    assert.deepEqual(currentRuns(main, 'main').map((r) => r.id), [6, 8]);
  });
});
