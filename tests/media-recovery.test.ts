import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import {
  downloadVideoContent, isActiveVideoTaskStatus, isUnconfirmedVideoTask, markPendingVideoOrder, mediaPollDelay, submitImageWithRecovery,
  UNCONFIRMED_VIDEO_TASK_POLLS, videoPollState,
} from '../server/providers/media-recovery.ts';
import { resolveUpstreamPollProgress } from '../server/providers/opendesign.ts';

async function local(handler: RequestListener, run: (url: string) => Promise<void>) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run('http://127.0.0.1:' + address.port + '/content');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test('stalled response body with an active workflow signal recovers only by GET', async () => {
  const calls: string[] = [];
  await local((req, res) => {
    calls.push(req.method + ' ' + req.url);
    if (calls.length === 1) res.write('partial');
    else res.end('whole video');
  }, async url => {
    const signal = new AbortController().signal;
    const result = await downloadVideoContent(url, {}, signal, undefined, 250);
    assert.equal(result.toString(), 'whole video');
    assert.deepEqual(calls, ['GET /content', 'GET /content']);
  });
});

test('stop cancels the pending download without another GET', async () => {
  let calls = 0;
  const ctrl = new AbortController();
  await local((_, res) => {
    calls++;
    res.write('partial');
    ctrl.abort();
  }, async url => {
    await assert.rejects(downloadVideoContent(url, {}, ctrl.signal), { name: 'AbortError' });
    assert.equal(calls, 1);
  });
});

for (const [status, tries] of [[403, 1], [500, 2]]) {
  test('bounded content recovery on HTTP ' + status, async () => {
    let calls = 0;
    await local((_, res) => {
      calls++;
      res.writeHead(status).end();
    }, async url => {
      await assert.rejects(downloadVideoContent(url, {}), new RegExp('HTTP ' + status));
      assert.equal(calls, tries);
    });
  });
}

const refusal = { error: 'service_unavailable', message: '[code=service_unavailable] membership entitlement is temporarily unavailable' };
const headers = { 'Idempotency-Key': 'same-order' };
test('temporary entitlement failure rechecks the account and reuses the same image request once', async () => {
  let checks = 0;
  const seen: unknown[] = [];
  await local(async (req, res) => {
    let payload = '';
    for await (const part of req) payload += part;
    seen.push([req.headers['idempotency-key'], payload]);
    if (seen.length === 1) res.writeHead(503).end(JSON.stringify(refusal));
    else res.end('{"task_id":"one"}');
  }, async url => {
    const response = await submitImageWithRecovery(url, headers, '{}', async () => { checks++; });
    assert.deepEqual(await response.json(), { task_id: 'one' });
    assert.deepEqual(seen, [['same-order', '{}'], ['same-order', '{}']]);
    assert.equal(checks, 2);
  });
});

test('no image replay for billing, ambiguous failures, or responses with task IDs', async () => {
  for (const [status, body] of [[402, refusal], [503, {}], [503, { ...refusal, task_id: 'existing' }]] as const) {
    let calls = 0;
    await local((_, res) => {
      calls++;
      res.writeHead(status).end(JSON.stringify(body));
    }, async url => {
      const response = await submitImageWithRecovery(url, headers, '{}', async () => {});
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), body);
      assert.equal(calls, 1);
    });
  }
});

test('an account change during backoff prevents a second image submission', async () => {
  let calls = 0;
  let checked = false;
  await local((_, res) => {
    calls++;
    res.writeHead(503).end(JSON.stringify(refusal));
  }, async url => {
    await assert.rejects(submitImageWithRecovery(url, headers, '{}', async () => {
      if (checked) throw new Error('account changed');
      checked = true;
    }), /account changed/);
    assert.equal(calls, 1);
  });
});

test('slow video generation keeps polling the same live order at a lower rate with a hard limit', () => {
  const minute = 60_000;
  const timeout = 10 * minute;
  assert.equal(mediaPollDelay(timeout - 1, timeout), 2500);
  assert.equal(mediaPollDelay(timeout, timeout), 0);
  assert.equal(mediaPollDelay(15 * minute, timeout, 15 * minute - 2500), 15_000);
  assert.equal(mediaPollDelay(15 * minute, timeout, 13 * minute), 0);
  assert.equal(mediaPollDelay(30 * minute, timeout, 30 * minute - 1000), 0);
  assert.equal(mediaPollDelay(3 * minute, 3 * minute), 0);
  for (const active of ['running', 'processing', 'downloading', 'uploading', 'PROCESSING']) {
    assert.equal(isActiveVideoTaskStatus(active), true);
  }
  for (const inactive of ['queued', 'pending', 'submitted', 'failed', undefined]) {
    assert.equal(isActiveVideoTaskStatus(inactive), false);
  }
});

test('OPEND-7565: recoverable orders stop waiting on needs_reconciliation after a short confirmation', () => {
  const minute = 60_000;
  const timeout = 10 * minute;
  assert.equal(isUnconfirmedVideoTask({ status: 'running', phase: 'needs_reconciliation' }), true);
  assert.equal(isUnconfirmedVideoTask({ status: 'running', phase: 'NEEDS_RECONCILIATION' }), true);
  assert.equal(isUnconfirmedVideoTask({ status: 'running' }), false);
  assert.equal(isUnconfirmedVideoTask(null), false);
  assert.equal(mediaPollDelay(5000, timeout, 2500, UNCONFIRMED_VIDEO_TASK_POLLS - 1), 2500);
  assert.equal(mediaPollDelay(5000, timeout, undefined, UNCONFIRMED_VIDEO_TASK_POLLS), 0);
  assert.equal(mediaPollDelay(15 * minute, timeout, 15 * minute - 2500, UNCONFIRMED_VIDEO_TASK_POLLS), 0);
  // A running poll after unconfirmed polls resets the confirmation.
  let live = videoPollState({}, { status: 'running', phase: 'needs_reconciliation' }, 2500);
  assert.deepEqual(live, { lastRunningMs: 2500, unconfirmedPolls: 1 });
  live = videoPollState(live, { status: 'running', phase: 'needs_reconciliation' }, 5000);
  assert.deepEqual(live, { lastRunningMs: 5000, unconfirmedPolls: 2 });
  assert.deepEqual(videoPollState(live, { status: 'running' }, 7500), { lastRunningMs: 7500 });
  assert.deepEqual(videoPollState(live, { status: 'queued' }, 7500), {});
  // Without a recoverable order the original running-based wait still applies past 10 minutes.
  const late = videoPollState({}, { status: 'running', phase: 'needs_reconciliation' }, 11 * minute);
  assert.equal(mediaPollDelay(11 * minute, timeout, late.lastRunningMs, 0), 15_000);
});

test('OPEND-7565: poll progress for receipts with progress, without progress, and needs_reconciliation', () => {
  const tenMinutes = 10 * 60_000;
  const withProgress = resolveUpstreamPollProgress({ status: 'running', progress: 0.42 }, tenMinutes, 240);
  assert.equal(withProgress?.progress, 42);
  assert.equal(withProgress?.message, 'progress.cloudGenerate:600');
  const estimated = resolveUpstreamPollProgress({ status: 'running' }, tenMinutes, 240);
  assert.equal(estimated?.progress, 88);
  assert.equal(estimated?.message, 'progress.cloudGenerate:600');
  const unconfirmed = resolveUpstreamPollProgress(
    { status: 'running', phase: 'needs_reconciliation', progress: 0.7 }, tenMinutes, 240);
  assert.equal(unconfirmed, undefined, 'no time-based or stale estimate for an unconfirmed task');
});

test('OPEND-7565: recovery records only a change in the unconfirmed state of a pending order', async () => {
  const writes: string[] = [];
  const update = async (status: 'pending') => { writes.push(status); };
  const order: { waitTimedOut?: boolean | 'needs_reconciliation' } = { waitTimedOut: true };
  await markPendingVideoOrder(order, { status: 'running', phase: 'needs_reconciliation' }, update);
  assert.equal(order.waitTimedOut, 'needs_reconciliation');
  await markPendingVideoOrder(order, { status: 'running', phase: 'needs_reconciliation' }, update);
  assert.deepEqual(writes, ['pending'], 'repeated checks do not rewrite the order');
  await markPendingVideoOrder(order, { status: 'running' }, update);
  assert.equal(order.waitTimedOut, true);
  const live: { waitTimedOut?: boolean | 'needs_reconciliation' } = {};
  await markPendingVideoOrder(live, { status: 'running' }, update);
  assert.equal(live.waitTimedOut, undefined);
  assert.deepEqual(writes, ['pending', 'pending']);
});
