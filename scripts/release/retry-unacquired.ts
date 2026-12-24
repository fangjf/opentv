import { isGitHubRepositorySlug } from '../../shared/brand.ts';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const backoff = [60, 120, 240, 480];
const reason = 'The job was not acquired by Runner of type hosted even after multiple attempts';

type Job = {
  id: number; name: string; status: string; conclusion: string; run_attempt: number;
  runner_id: number | null; runner_name: string | null; steps: unknown[];
};

type Client = {
  get: (path: string) => string;
  rerun: (path: string) => void;
  wait: (ms: number) => Promise<void>;
  log: (message: string) => void;
};

// Called only for a newly dispatched child whose watch exited nonzero.
// The parent's 240-minute job timeout covers both children and all sleeps.
export async function recoverRun(id: string, client: Client) {
  if (!/^[1-9]\d*$/.test(id)) throw new Error('Invalid child run ID');
  const path = 'actions/runs/' + id;
  async function read(endpoint: string) {
    for (let i = 0; ; i++) {
      try {
        return JSON.parse(client.get(endpoint));
      } catch (error) {
        if (i >= 3 || error instanceof SyntaxError) throw error;
        client.log(`Run ${id}: retrying GET ${endpoint} (${i + 1}/3)`);
        await client.wait(5000);
      }
    }
  }

  let expected = 1;
  let stale = 0;
  for (;;) {
    const run = await read(path);
    // The rerun API can return before GET reflects the new attempt.
    if (expected > 1 && run.run_attempt === expected - 1 && stale++ < 12) {
      await client.wait(5000);
      continue;
    }
    if (run.run_attempt !== expected) throw new Error(`Unexpected attempt for run ${id}, expected ${expected}`);
    if (run.status !== 'completed') {
      if (!['queued', 'pending', 'waiting', 'requested', 'in_progress'].includes(run.status)) throw new Error('Unknown run status');
      await client.wait(30000);
      continue;
    }
    if (run.conclusion === 'success') return;
    // A user cancellation ends the run as cancelled. A hosted allocation
    // failure ends the run as failure, with a cancelled job and a Check annotation.
    if (run.conclusion !== 'failure') throw new Error(`Run ${id} ended with ${run.conclusion}`);
    const { jobs, total_count }: { jobs: Job[]; total_count: number } =
      await read(`${path}/attempts/${expected}/jobs?per_page=100`);
    if (jobs.length !== total_count) throw new Error('Incomplete job list');
    const failed = jobs.filter(job => !['success', 'skipped'].includes(job.conclusion));
    if (!failed.length) throw new Error('No failed jobs found');
    for (const job of failed) {
      if (job.run_attempt !== expected || job.status !== 'completed' ||
          !['cancelled', 'failure'].includes(job.conclusion) ||
          ![0, null].includes(job.runner_id) || !['', null].includes(job.runner_name) ||
          !Array.isArray(job.steps) || job.steps.length || !Number.isSafeInteger(job.id)) {
        throw new Error(`Run ${id}: refusing to retry job ${job.id}`);
      }
      const annotations = await read(`check-runs/${job.id}/annotations?per_page=100`);
      if (!annotations.some((a: { message: string; annotation_level: string }) => a.annotation_level === 'failure' && a.message === reason)) {
        throw new Error(`Run ${id}: no hosted allocation failure for job ${job.id}`);
      }
    }
    const seconds = backoff[expected - 1];
    const names = failed.map(job => job.name).join(', ');
    if (!seconds) throw new Error(`Run ${id}: retry limit reached for ${names}`);
    client.log(`Run ${id}: retry ${expected}/${backoff.length} in ${seconds}s for ${names}`);
    await client.wait(seconds * 1000);
    const current = await read(path);
    if (current.run_attempt !== expected || current.status !== 'completed' || current.conclusion !== 'failure') {
      throw new Error(`Run ${id} changed during backoff`);
    }
    // Never replay an ambiguous POST. GitHub retains successful matrix legs.
    client.rerun(path + '/rerun-failed-jobs');
    expected++;
    stale = 0;
  }
}

if (import.meta.main) {
  const repository = process.argv[3];
  if (!isGitHubRepositorySlug(repository)) throw new Error('Invalid GitHub repository, expected owner/repo');
  const base = 'repos/' + repository + '/';
  await recoverRun(process.argv[2], {
    get: path => execFileSync('gh', ['api', base + path], { encoding: 'utf8', timeout: 15000 }),
    rerun: path => execFileSync('gh', ['api', '--method', 'POST', base + path], { timeout: 30000 }),
    wait: ms => delay(ms),
    log: console.log,
  });
}
