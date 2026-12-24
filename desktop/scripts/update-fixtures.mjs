import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'node:test';
import timers from 'node:timers/promises';

// Node stops running a test's t.after hooks on the first error. Close every
// live fixture in afterEach, before any t.after can fail deleting files on
// Windows. A single test can start several apps or loopback servers.
const closers = new WeakMap();
export function closeBeforeCleanup(t, close) {
  if (!closers.has(t)) closers.set(t, []);
  closers.get(t).push(close);
}

afterEach(async t => {
  const callbacks = closers.get(t);
  if (!callbacks) return;
  const results = await Promise.allSettled(callbacks.map(async close => close()));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Failed to close update fixtures');
});

// Node's recursive rm can cache a mocked setTimeout on first use. Keep the
// same bounded backoff on a real clock captured before any test enables mocks.
const delay = timers.setTimeout;
const retryable = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

export async function updateTempDir(t, prefix) {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    for (let retries = 0; ; retries++) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
        return;
      } catch (error) {
        if (retries >= 5 || !retryable.has(error.code)) throw error;
        await delay(100 * (retries + 1));
      }
    }
  });
  return dir;
}
