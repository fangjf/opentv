import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { videoOrderInputsChanged } from '../shared/video-order-inputs.ts';
import { eventBus } from '../server/events.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { clientProject } from '../server/projects/store.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { parseUnknownRequestState, VideoSubmissionUnknownError } from '../server/providers/opendesign.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import type { OpenTvTracker } from '../server/tracking.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { MediaNodeBusyError, reserveMediaNode } from '../server/workflows/video-reservation.ts';
import { mediaAction } from './fixtures/media-actions.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';

async function setup(t: TestContext, noIdentity = false) {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches: true, noIdentity });
  const { store, executor } = studio;
  const { project, canvas } = await store.createProject({ name: 'Recovery' });
  const node = createVideoNode('film', 'Video', 'prompt');
  await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const args = [project.id, canvas.id, node.id] as const;
  const run = () => executor.runNode(...args);
  const read = () => store.getProject(project.id);
  const orders = async () => (await read()).videoOrders!;
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, node.id);
  const unknown = async () => {
    state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
    await assert.rejects(run, VideoSubmissionUnknownError);
    return (await orders())[0];
  };
  return { studio, state, store, executor, project, canvas, node, args, run, read, orders, receipt, unknown };
}

for (const status of [409, 503, 401, 429, 422]) {
  test('replay persists a task ID even on HTTP ' + status + ' before polling', async t => {
    const { state, unknown, run, orders } = await setup(t);
    await unknown();
    state.faultHandler = () => ({ status, body: { code: 'idempotency_conflict', task_id: 'vwt_found' } });
    state.pollFailure = { status: 503, body: {} };
    await assert.rejects(run, /poll HTTP 503/);
    assert.equal((await orders())[0].taskId, 'vwt_found');
    state.pollFailure = undefined;
    await run();
    assert.equal(state.requests.length, 2);
    assert.deepEqual(state.requests[1], state.requests[0]);
    assert.equal((await orders())[0].status, 'saved');
  });
}

for (const status of [0, 200, 201, 401, 429, 500, 503, 409]) {
  test('replay keeps ambiguous HTTP ' + status + ' recoverable', async t => {
    const { state, unknown, orders, run } = await setup(t);
    const order = await unknown();
    state.faultHandler = () => ({ status, body: status === 200 ? undefined : status === 201 ? null : { error: 'unknown' } });
    await assert.rejects(run, VideoSubmissionUnknownError);
    assert.deepEqual((await orders())[0], order);
    state.faultHandler = undefined;
    await run();
    assert.equal(state.requests.length, 3);
    assert.deepEqual(state.requests[2], state.requests[0]);
  });
}

for (const status of [400, 402, 422]) {
  test('confirmed replay refusal ' + status + ' closes the reservation without submitting again', async t => {
    const { state, unknown, orders, run } = await setup(t);
    const order = await unknown();
    state.faultHandler = () => ({ status, body: { error: 'rejected' } });
    await assert.rejects(run);
    assert.equal((await orders())[0].status, 'failed');
    assert.equal(state.requests.length, 2);
    state.faultHandler = undefined;
    await run();
    assert.equal(state.requests[2].key, order.batch!.id + '-b0-r1');
  });
}

test('expired unknown video needs an explicit replacement even with unchanged settings', async t => {
  const { state, read, run, args, node, canvas, orders, executor, unknown } = await setup(t);
  const original = await unknown();
  const project = await read();
  project.videoOrders![0].batch!.firstSubmittedAt -= 86_400_000;
  await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify(project));
  await assert.rejects(run, (e: unknown) => e instanceof VideoPendingError && e.inputsChanged &&
    e.orderId === original.id && e.timedOut === 'needs_reconciliation');
  const visible = clientProject(await read()).videoOrders!.at(-1)!;
  assert.equal(videoOrderInputsChanged(visible, project, canvas, node), true);
  await assert.rejects(executor.runNode(...args, { guarded: true, confirmedVideoOrderId: original.id }));
  assert.equal(state.requests.length, 1);
  state.faultHandler = undefined;
  const { job } = await executor.runNode(...args, { confirmedVideoOrderId: original.id });
  assert.equal((await orders())[0].supersededBy, job.id);
  assert.equal(state.requests.length, 2);
  assert.notEqual(state.requests[0].key, state.requests[1].key);
});

test('a failed order committed between preflight and reservation controls the next key', async t => {
  const { state, run, store } = await setup(t);
  state.faultHandler = () => ({ status: 422, body: { error: 'rejected' } });
  await assert.rejects(run);
  const get = store.getProject.bind(store);
  t.mock.method(store, 'getProject', async (id: string) => ({ ...await get(id), videoOrders: [] }), { times: 1 });
  state.faultHandler = undefined;
  await run();
  assert.equal(state.requests[1].key, state.requests[0].key!.replace(/r0$/, 'r1'));
});

test('busy video conflicts are HTTP 409 and retry_later on external MCP', async t => {
  const { studio, store, executor, project, args } = await setup(t);
  const [projectId, canvasId, nodeId] = args;
  const release = reserveMediaNode(project.rootDir, canvasId, nodeId);
  try {
    const response = await studio.app.request('/api/projects/' + projectId + '/canvases/' + canvasId + '/nodes/film/run?wait=1',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { code: string }).code, 'media_node_busy');
    const attempts: unknown[] = [];
    const tracker = {
      trackToolCallFinished: ({ mutation }: Parameters<OpenTvTracker['trackToolCallFinished']>[0]) => attempts.push(mutation),
    } as unknown as OpenTvTracker;
    const result = await callOpenTvMcpTool('opentv_run_node', { projectId, canvasId, nodeId },
      { projectStore: store, executor, providers: studio.providers, tracker, onFailure: () => assert.fail('Unexpected diagnostic') });
    assert.deepEqual(attempts, [{ attempts: 1, keyed: false, action: 'retry_later' }]);
    assert.equal(result.structuredContent?.retryAction, 'retry_later');
    assert.equal(result.structuredContent?.retryable, true);
  } finally { release(); }
});

test('missing account identity rejects before dispatch without a pending execution', async t => {
  const { state, executor, args, receipt } = await setup(t, true);
  await assert.rejects(executor.runNode(...args, { guarded: true }), VideoRecoveryAccessError);
  assert.equal(state.requests.length, 0);
  assert.equal(await receipt.pendingJob(), undefined);
});

test('deletion refuses an active video before removing any project files', async t => {
  const { store, project, args, read } = await setup(t);
  const release = reserveMediaNode(project.rootDir, args[1], args[2]);
  try {
    await assert.rejects(store.deleteProject(project.id), MediaNodeBusyError);
    assert.equal((await read()).id, project.id);
  } finally { release(); }
  await store.deleteProject(project.id);
  await assert.rejects(read);
});

test('a skipped video releases its guard before the next ready sibling runs', async t => {
  const { project, store, node, canvas, executor, state } = await setup(t);
  const failed = { ...node, id: 'failed', data: { ...node.data, prompt: 'fail' } };
  const ready = { ...node, id: 'ready', data: { ...node.data, prompt: 'ready' } };
  const text = { ...node, type: 'text' as const, id: 'text',
    data: { label: 'source', nodeType: 'text' as const, status: 'idle' as const, prompt: 'source' } };
  await store.updateCanvas(project.id, canvas.id, { nodes: [failed, text, node, ready], edges: [
    { id: 'skip', source: 'failed', target: 'film' }, { id: 'run', source: 'text', target: 'ready' },
  ] });
  let released = false;
  state.faultHandler = ({ prompt }) => {
    if (prompt === 'fail') return { status: 422, body: { error: 'rejected' } };
    try { reserveMediaNode(project.rootDir, canvas.id, node.id)(); released = true; }
    catch (error) { assert.ok(error instanceof MediaNodeBusyError); }
  };
  const { job } = await executor.runWorkflow(project.id, canvas.id, { all: true, stopOnError: false });
  assert.ok(job.nodeFailures?.some(n => n.nodeId === node.id && n.reason === 'skipped'));
  assert.equal(released, true);
});

test('node and workflow reservation conflicts do not count as generation failures', async t => {
  const { studio, store, project, args } = await setup(t);
  const events: string[] = [];
  const tracker = {
    trackGenerationFinished: () => events.push('generation'),
    trackWorkflowRunFinished: () => events.push('workflow'),
  } as unknown as OpenTvTracker;
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(studio.providers), {}, tracker, () => events.push('diagnostics'));
  const release = reserveMediaNode(project.rootDir, args[1], args[2]);
  try {
    await assert.rejects(executor.runNode(...args), MediaNodeBusyError);
    await assert.rejects(executor.runWorkflow(args[0], args[1], { all: true }), MediaNodeBusyError);
    assert.deepEqual(events, []);
  } finally { release(); }
});

for (const status of [401, 429]) {
  test('initial HTTP ' + status + ' alone cannot close a video reservation', async t => {
    const { run, state, orders } = await setup(t);
    state.faultHandler = () => ({ status, body: { error: 'unavailable' } });
    await assert.rejects(run);
    assert.equal((await orders())[0].status, 'pending');
    state.faultHandler = undefined;
    await run();
    assert.deepEqual(state.requests[1], state.requests[0]);
  });
}

for (const status of [401, 429]) {
  test('a guarded HTTP ' + status + ' preserves the original operation until manual recovery', async t => {
    const { executor, args, project, run, state, receipt } = await setup(t);
    const guarded = () => executor.runNode(...args, { guarded: true, idempotencyKey: 'external' });
    state.faultHandler = () => ({ status, body: { error: 'unavailable' } });
    await assert.rejects(guarded);
    state.faultHandler = undefined;
    await run();
    assert.equal(await receipt.pendingJob(), undefined);
    await assert.rejects(new ExecutionReceipt(project.rootDir, args[1], args[2], 'external').check(), /already completed/);
    await assert.rejects(guarded);
    assert.equal(state.requests.length, 2);
  });
}

test('aborting replay leaves the original key and reservation in place', async t => {
  const { state, unknown, orders, args, executor } = await setup(t);
  const order = await unknown();
  const controller = new AbortController();
  state.faultHandler = () => {
    controller.abort(new Error('Stopped replay'));
    return { status: 200, body: { task_id: 'vwt_late' } };
  };
  await assert.rejects(executor.runNode(...args, { signal: controller.signal }), /Stopped replay/);
  assert.deepEqual((await orders())[0], order);
  assert.deepEqual(state.requests[1], state.requests[0]);
});

test('a replacement recovered after a crash settles only the superseded guarded receipt', async t => {
  const { args, project, orders, state, executor, store, receipt, run } = await setup(t);
  state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
  await assert.rejects(executor.runNode(...args, { guarded: true, idempotencyKey: 'old' }));
  const [original] = await orders();
  assert.equal(await receipt.pendingJob(), original.jobId);
  original.batch!.firstSubmittedAt -= 86_400_000;
  await store.addProjectCost(project.id, 0, original);
  state.faultHandler = undefined;
  state.pollFailure = { status: 402, body: {} };
  await assert.rejects(executor.runNode(...args, { confirmedVideoOrderId: original.id }));
  state.pollFailure = undefined;
  await run();
  assert.equal((await orders()).at(-1)?.status, 'saved');
  assert.equal(await receipt.pendingJob(), undefined);
  await assert.rejects(new ExecutionReceipt(project.rootDir, args[1], args[2], 'old').check(), /already completed/);
  assert.equal(state.requests.length, 2);
});

for (const status of ['saved', 'failed'] as const) {
  test('a refused reorder keeps the timed-out ' + status + ' order current for confirmation', async t => {
    const { executor, store, project, args, state, read, run, orders } = await setup(t);
    const [projectId, canvasId, nodeId] = args;
    await store.addProjectCost(projectId, 0, {
      id: 'job-original', taskId: 'vwt_old', accountHash: 'old', canvasId, nodeId, status, waitTimedOut: true,
      take: { id: 'original', modelId: 'opendesign:magi-2', createdAt: project.createdAt, prompt: 'prompt' },
    });
    const confirm = () => executor.runNode(...args, { confirmedVideoOrderId: 'job-original' });
    state.faultHandler = () => ({ status: 422, body: { error: 'rejected' } });
    await assert.rejects(confirm);
    assert.deepEqual(clientProject(await read()).videoOrders!.map(o => o.id), ['job-original']);
    const failed = (await orders())[1];
    assert.equal(failed.status, 'failed');
    assert.equal(failed.taskId, '');
    state.faultHandler = undefined;
    await assert.rejects(run, /Confirm a new order/);
    await assert.rejects(executor.runWorkflow(projectId, canvasId, { guarded: true, nodeIds: [nodeId] }), /Confirm a new order/);
    assert.equal(state.requests.length, 1);
    await confirm();
    assert.deepEqual(state.requests.map(r => r.key), [0, 1].map(i => failed.batch!.id + '-b0-r' + i));
    assert.equal((await orders()).at(-1)?.status, 'saved');
  });
}

for (const route of ['node', 'workflow']) {
  test('guarded ' + route + ' consumes the operation key when the second video is refused', async t => {
    const { args, state, store, project, executor, orders, read } = await setup(t);
    const [projectId, canvasId, nodeId] = args;
    await store.updateNode(...args, { data: { batchCount: 2 } });
    const options = { guarded: true, idempotencyKey: 'op-1' };
    const run = async () => route === 'node' ? executor.runNode(...args, options)
      : executor.runWorkflow(projectId, canvasId, { ...options, nodeIds: [nodeId] });
    state.faultHandler = () => state.requests.length === 2 ? { status: 402, body: { error: 'rejected' } } : undefined;
    await assert.rejects(run);
    const [saved, refused] = await orders();
    assert.equal(saved.status, 'saved');
    assert.equal(refused.status, 'failed');
    assert.equal(refused.taskId, '');
    const receipt = new ExecutionReceipt(project.rootDir, canvasId, nodeId, route === 'node' ? 'op-1' : 'op-1:' + nodeId);
    assert.equal(await receipt.pendingJob(), undefined);
    const retry = await run().catch((error: Error) => error);
    assert.deepEqual(state.requests.map(r => r.key), [saved.batch!.key, refused.batch!.key]);
    assert.match(String(retry), /on the node/);
    await assert.rejects(receipt.check(), /already completed/);
    assert.equal((await read()).totalCostUsd, 0.24);
    assert.deepEqual((await store.getCanvas(projectId, canvasId)).nodes[0].data.takeHistory?.map(t => t.id), [saved.take.id]);
  });
}

test('cancellation between paid video takes consumes the guarded operation key', async t => {
  const { args, executor, project, state, store } = await setup(t);
  await store.updateNode(...args, { data: { batchCount: 2 } });
  const controller = new AbortController();
  const save = store.addProjectCost.bind(store);
  t.mock.method(store, 'addProjectCost', async (...input: Parameters<typeof save>) => {
    const updated = await save(...input);
    if (input[2]?.status === 'saved') controller.abort(new Error('Stopped between takes'));
    return updated;
  });
  const options = { guarded: true, idempotencyKey: 'cancel' };
  await assert.rejects(executor.runNode(...args, { ...options, signal: controller.signal }));
  const receipt = new ExecutionReceipt(project.rootDir, args[1], args[2], options.idempotencyKey);
  assert.equal(await receipt.pendingJob(), undefined);
  await assert.rejects(executor.runNode(...args, options), /on the node/);
  await assert.rejects(receipt.check(), /already completed/);
  assert.equal(state.requests.length, 1);
});

test('a second video with unknown status keeps its receipt until replay confirms refusal', async t => {
  const { args, executor, project, state, store, orders } = await setup(t);
  await store.updateNode(...args, { data: { batchCount: 2 } });
  const options = { guarded: true, idempotencyKey: 'unknown' };
  const receipt = new ExecutionReceipt(project.rootDir, args[1], args[2], options.idempotencyKey);
  state.faultHandler = () => state.requests.length === 2 ? { status: 409, body: { code: 'request_state_unknown' } } : undefined;
  await assert.rejects(executor.runNode(...args, options), VideoSubmissionUnknownError);
  assert.equal(await receipt.pendingJob(), (await orders())[0].jobId);
  state.faultHandler = () => ({ status: 422, body: { error: 'rejected' } });
  await assert.rejects(executor.runNode(...args, await mediaAction(store, args, 'recover')));
  assert.deepEqual(state.requests[2], state.requests[1]);
  assert.equal(await receipt.pendingJob(), undefined);
  await assert.rejects(executor.runNode(...args, options), /on the node/);
  await assert.rejects(receipt.check(), /already completed/);
  assert.equal(state.requests.length, 3);
});

test('a busy delete keeps project file events working after HTTP 409', async t => {
  const { studio, project, args, read } = await setup(t);
  studio.watcher.watchProject(project);
  const release = reserveMediaNode(project.rootDir, args[1], args[2]);
  const remove = () => studio.app.request('/api/projects/' + project.id, { method: 'DELETE' });
  try {
    assert.equal((await remove()).status, 409);
    const events: string[] = [];
    t.after(eventBus.subscribe(event => {
      if (event.type === 'project:updated' && event.projectId === project.id && event.payload?.source === 'fs-watch') {
        events.push(String(event.payload.file));
      }
    }));
    studio.watcher.markInternalWrite(project.id, 0);
    await writeFile(path.join(project.rootDir, 'project.json'), JSON.stringify(await read()));
    await t.waitFor(() => assert.ok(events.includes('project.json')), { timeout: 3000 });
  } finally { release(); }
  assert.equal((await remove()).status, 200);
  await assert.rejects(read);
});

for (const [locale, expected] of Object.entries({
  'en-US': 'The video request was rejected. No new order was placed.',
  'zh-CN': '视频请求已被拒绝，未重新下单。',
  'ja-JP': '動画のリクエストが拒否されました。新たな注文は行われていません。',
  'ko-KR': '동영상 요청이 거부되었습니다. 새 주문은 접수되지 않았습니다.',
})) {
  test('replay refusal without a task ID uses the same localized job and node message in ' + locale, async t => {
    const { args, executor, state, store, unknown } = await setup(t);
    await unknown();
    state.faultHandler = () => ({ status: 422, body: { error: 'rejected' } });
    await assert.rejects(executor.runNode(...args, { locale }), { message: expected });
    assert.equal((await store.getCanvas(args[0], args[1])).nodes[0].data.errorMessage, expected);
    assert.deepEqual(state.requests, [state.requests[0], state.requests[0]]);
  });
}

for (const phase of ['poll', 'download']) {
  test('cancelling a recovered video aborts the in-flight ' + phase + ' and preserves the original task', async t => {
    const { args, executor, state, orders, unknown, run } = await setup(t);
    await unknown();
    state.faultHandler = undefined;
    const controller = new AbortController();
    const original = globalThis.fetch;
    let aborted = false;
    const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const suffix = '/videos/tasks/vwt_1' + (phase === 'download' ? '/content' : '');
      if (String(url).endsWith(suffix)) {
        controller.abort(new Error('Stop video recovery'));
        aborted = init.signal?.aborted === true;
        init.signal?.throwIfAborted();
      }
      return original(url, init);
    });
    await assert.rejects(executor.runNode(...args, { signal: controller.signal }), /Stop video recovery/);
    fetch.mock.restore();
    assert.equal(aborted, true);
    const [order] = await orders();
    assert.equal(order.taskId, 'vwt_1');
    assert.equal(order.status, phase === 'download' ? 'succeeded' : 'pending');
    await run();
    assert.equal((await orders())[0].status, 'saved');
    assert.equal(state.requests.length, 2);
    assert.deepEqual(state.requests[0], state.requests[1]);
  });
}

for (const id of ['iwt_image', 'awt_sound']) {
  test('video submission ignores ' + id + ' in gateway errors and still accepts video IDs', async t => {
    const { state, run, orders } = await setup(t);
    state.faultHandler = () => ({ status: 422, body: { error: 'Invalid input from ' + id } });
    await assert.rejects(run);
    const [refused] = await orders();
    assert.equal(refused.taskId, '');
    assert.equal(refused.status, 'failed');
    assert.equal(parseUnknownRequestState(JSON.stringify({ task_id: id })).taskId, undefined);
    assert.equal(parseUnknownRequestState('request_state_unknown ' + id, id.startsWith('iwt') ? 'image' : 'audio').taskId, id);
    assert.equal(parseUnknownRequestState('request_state_unknown ' + id + ' vwt_keep').taskId, 'vwt_keep');
    assert.equal(parseUnknownRequestState('{"data":{"taskId":"opaque-123"}}').taskId, 'opaque-123');
    assert.equal(state.requests.length, 1);
  });
}

for (const status of [400, 422]) {
  for (const phase of ['submit', 'replay']) {
    test('a free-text source video ID on HTTP ' + status + ' cannot accept a ' + phase, async t => {
      const { state, unknown, run, orders } = await setup(t);
      if (phase === 'replay') await unknown();
      const polls: string[] = [];
      state.pollHandler = id => { polls.push(id); return undefined; };
      state.faultHandler = () => ({ status, body: { error: 'Source video vwt_old not found' } });
      await assert.rejects(run);
      assert.deepEqual(polls, []);
      const [refused] = await orders();
      assert.equal(refused.taskId, '');
      assert.equal(refused.status, 'failed');
      assert.equal(state.requests.length, phase === 'submit' ? 1 : 2);
    });
  }
}
