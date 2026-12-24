import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { recoverRun } from '../scripts/release/retry-unacquired.ts';
import { checkRerunArtifacts, type Run } from '../scripts/release/evidence.ts';

const arm = {
  name: 'release package (macos-15, arm64)', id: 42, status: 'completed',
  conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [],
};
const allocation = {
  annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
};

function mock(options: {
  jobs?: object[]; manual?: boolean; transient?: number; failures?: number; stale?: boolean;
  annotations?: object[]; postError?: boolean;
} = {}) {
  let attempt = 1;
  let transient = options.transient ?? 0;
  let stale = options.stale;
  const posts: string[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const client = {
    get(path: string) {
      if (path === 'actions/runs/123') {
        if (stale && attempt === 2) {
          stale = false;
          return JSON.stringify({ run_attempt: 1, status: 'completed', conclusion: 'failure' });
        }
        return JSON.stringify({
          run_attempt: attempt, status: 'completed',
          conclusion: options.manual ? 'cancelled' : attempt <= (options.failures ?? 1) ? 'failure' : 'success',
        });
      }
      if (path === `actions/runs/123/attempts/${attempt}/jobs?per_page=100`) {
        if (transient-- > 0) throw new Error('HTTP 503');
        const jobs = [...(options.jobs ?? [arm]), { conclusion: 'success' }, { conclusion: 'skipped' }]
          .map(job => ({ ...job, run_attempt: attempt }));
        return JSON.stringify({ jobs, total_count: jobs.length });
      }
      assert.equal(path, 'check-runs/42/annotations?per_page=100');
      return JSON.stringify(options.annotations ?? [allocation]);
    },
    rerun(path: string) {
      posts.push(path);
      if (options.postError) throw new Error('HTTP 502');
      attempt++;
    },
    async wait(ms: number) { sleeps.push(ms); },
    log(message: string) { logs.push(message); },
  };
  return { run: () => recoverRun('123', client), posts, sleeps, logs };
}

test('unacquired hosted job retries only failed jobs and waits for a new attempt', async () => {
  const api = mock({ stale: true });
  await api.run();
  assert.deepEqual(api.posts, ['actions/runs/123/rerun-failed-jobs']);
  assert.deepEqual(api.sleeps, [60000, 5000]);
  assert.match(api.logs[0], /retry 1\/4 in 60s for release package/);
});

test('real or mixed failure, manual cancellation and missing evidence never rerun', async () => {
  for (const options of [
    { jobs: [arm, { ...arm, conclusion: 'failure', runner_id: 456 }] },
    { jobs: [{ ...arm, steps: [{}] }] }, { jobs: [{ ...arm, runner_name: 'host' }] },
    { manual: true }, { annotations: [] }, { annotations: [{ ...allocation, message: 'Cancelled by user' }] },
  ]) {
    const api = mock(options);
    await assert.rejects(api.run(), /refusing|cancelled|no hosted/);
    assert.deepEqual(api.posts, []);
    assert.deepEqual(api.sleeps, []);
  }
});

test('four retries at 60, 120, 240 and 480 seconds stop on the fifth failure', async () => {
  const api = mock({ failures: 5 });
  await assert.rejects(api.run(), /retry limit/);
  assert.equal(api.posts.length, 4);
  assert.deepEqual(api.sleeps, [60000, 120000, 240000, 480000]);
});

test('temporary API failure retries GET, persistent errors stop, ambiguous POST is never replayed', async () => {
  const api = mock({ transient: 1 });
  await api.run();
  assert.deepEqual(api.sleeps, [5000, 60000]);
  assert.equal(api.posts.length, 1);
  const unavailable = mock({ transient: 4 });
  await assert.rejects(unavailable.run(), /503/);
  assert.equal(unavailable.posts.length, 0);
  const ambiguous = mock({ postError: true });
  await assert.rejects(ambiguous.run(), /502/);
  assert.equal(ambiguous.posts.length, 1);
});

test('retained artifacts must identify the same run and commit with unique names', () => {
  const run = { id: 123, run_attempt: 2, head_sha: 'a'.repeat(40) } as Run;
  const file = { name: 'desktop-macos-15-arm64', expired: false, workflow_run: { id: run.id, head_sha: run.head_sha } };
  const win = { ...file, name: 'desktop-windows-2025-x64' };
  const verify = (other: object) => checkRerunArtifacts(run, () => JSON.stringify({ total_count: 2, artifacts: [file, other] }));
  verify(win);
  verify({ ...file, expired: true });
  assert.throws(() => verify(file), /Ambiguous/);
  assert.throws(() => verify({ ...win, workflow_run: { id: 123, head_sha: 'b'.repeat(40) } }), /mismatched/);
  assert.throws(() => verify({ ...win, workflow_run: { id: 456, head_sha: run.head_sha } }), /mismatched/);
});

test('reruns reject an entirely expired artifact list', () => {
  const run = { id: 123, run_attempt: 2, head_sha: 'a'.repeat(40) } as Run;
  const artifacts = [{ name: 'desktop', expired: true, workflow_run: { id: run.id, head_sha: run.head_sha } }];
  assert.throws(() => checkRerunArtifacts(run, () => JSON.stringify({ total_count: 1, artifacts })), /all.*expired/i);
});

for (const args of [[], [''], ['owner'], ['owner/repo/extra'], ['../repo']]) {
  test(`retry CLI rejects repository argument ${JSON.stringify(args)} before calling gh`, () => {
    const script = fileURLToPath(new URL('../scripts/release/retry-unacquired.ts', import.meta.url));
    const result = spawnSync(process.execPath, [script, '123', ...args], {
      env: { PATH: '' }, encoding: 'utf8', timeout: 3000,
    });
    assert.match(result.stderr, /Invalid GitHub repository/);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  });
}
