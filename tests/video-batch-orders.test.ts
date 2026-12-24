import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { VideoPendingError } from '../server/providers/errors.ts';
import { clientProject, ProjectStore } from '../server/projects/store.ts';
import { originalVideoRequest } from '../server/workflows/video-batch.ts';
import { outstandingVideoOrder } from '../shared/video-order-inputs.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { MediaNodeBusyError } from '../server/workflows/video-reservation.ts';
import { recordVideoOrder } from '../server/workflows/video-output.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import type { ProjectMetadata } from '../shared/types.ts';

async function fixture(t: TestContext, batchCount = 1, mediaBatches = true) {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches, videoQuota: 4 });
  const { store, executor } = studio;
  const { project, canvas } = await store.createProject({ name: 'Orders' });
  const node = createVideoNode('film', 'Clip', 'test prompt', { batchCount });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const args = [project.id, canvas.id, node.id] as const;
  const file = path.join(project.rootDir, 'project.json');
  const read = async () => JSON.parse(await readFile(file, 'utf8')) as ProjectMetadata;
  const orders = async () => (await read()).videoOrders ?? [];
  const run = () => executor.runNode(...args);
  const fresh = () => new WorkflowExecutor(store, createWorkflowProviderAdapter(studio.providers));
  return { state, store, executor, args, read, orders, run, fresh, file, studio };
}

test('disabled video batches preserve the main wire request and project shape', async t => {
  const { state, run, orders } = await fixture(t, 2, false);
  const { job } = await run();
  assert.deepEqual(state.requests, [0, 1].map(i => ({
    method: 'POST', url: '/api/v1/media/videos/tasks', workspace: 'ws_team', contentType: 'application/json',
    key: job.id + ':film-b' + i,
    body: '{"model":"magi-2","prompt":"test prompt","duration":5,"resolution":"1080p","ratio":"9:16"}',
  })));
  assert.equal((await orders()).length, 2);
  for (const order of await orders()) assert.equal('batch' in order, false);
});

test('video reservations are on disk before every paid POST and settle in place', async t => {
  const { state, read, run, orders } = await fixture(t, 2);
  const disk: ProjectMetadata[] = [];
  state.faultHandler = async () => { disk.push(await read()); return undefined; };
  const { node } = await run();
  const saved = await orders();
  assert.equal(saved.length, 2);
  assert.equal(state.requests.length, 2);
  assert.equal(node.data.takeHistory?.length, 2);
  for (const [i, request] of state.requests.entries()) {
    const pending = disk[i].videoOrders!.at(-1)!;
    const batch = pending.batch!;
    assert.equal(pending.status, 'pending');
    assert.equal(pending.taskId, '');
    assert.equal(batch.requestBody, request.body);
    assert.equal(batch.requestFingerprint, createHash('sha256').update(request.body).digest('hex'));
    assert.equal(batch.key, saved[0].batch!.id + '-b' + i + '-r0');
    assert.equal(batch.index, i);
    assert.equal(batch.total, 2);
    assert.equal(batch.key, request.key);
    assert.ok(batch.key.length <= 128);
    assert.equal(pending.workspaceId, request.workspace);
    assert.equal(saved[i].id, pending.id);
    assert.equal(saved[i].status, 'saved');
    assert.equal(saved[i].take.outputAssets?.[0].id, node.data.outputAssets?.[i].id);
    assert.equal(saved[i].batch?.requestBody, undefined);
    assert.equal(saved[i].batch?.awaitingDelivery, undefined);
    assert.equal(JSON.stringify(clientProject(disk[i])).includes('requestBody'), false);
  }
  assert.equal((await read()).totalCostUsd, 0.48);
});

test('failed reservation sends no POST and releases the video node', async t => {
  const { state, store, run, executor, args } = await fixture(t);
  const write = t.mock.method(store, 'addProjectCost', async () => { throw new Error('Disk full'); });
  await assert.rejects(run, /Disk full/);
  assert.equal(state.requests.length, 0);
  assert.equal(executor.isNodeRunning(...args), false);
  write.mock.restore();
  await run();
  assert.equal(state.requests.length, 1);
});

test('lost task ID write and two edited runs check only the paid video', async t => {
  const { state, store, orders, run, args } = await fixture(t);
  const save = store.addProjectCost.bind(store);
  const write = t.mock.method(store, 'addProjectCost', async (...input: Parameters<typeof save>) => {
    if (input[2]?.taskId) throw new Error('Receipt storage failed');
    return save(...input);
  });
  await assert.rejects(run, /Receipt storage failed/);
  write.mock.restore();
  await store.updateNode(...args, { data: { prompt: 'edited', batchCount: 3 } });
  const polls: string[] = [];
  state.pollHandler = id => {
    polls.push(id);
    return { status: polls.length === 1 ? 'running' : 'succeeded' };
  };
  await assert.rejects(run, VideoPendingError);
  const { node } = await run();
  assert.deepEqual(polls, ['vwt_1', 'vwt_1']);
  assert.equal(state.requests.length, 1);
  assert.equal(node.data.prompt, 'edited');
  assert.equal(node.data.takeHistory?.[0].prompt, 'test prompt');
  assert.equal((await orders())[0].status, 'saved');
});

for (const code of ['request_state_unknown', 'idempotency_conflict', 'with-task']) {
  test('video 409 ' + code + ' keeps the original key and consults task status', async t => {
    const { state, run, orders, fresh, args } = await fixture(t);
    const body = { code: 'request_state_unknown', task_id: 'vwt_existing' };
    const polls: string[] = [];
    state.pollHandler = id => { polls.push(id); return { status: 'succeeded' }; };
    state.faultHandler = () => ({ status: 409, body: code === 'with-task' ? body : { code } });
    if (code === 'with-task') await run();
    else {
      await assert.rejects(run);
      const [order] = await orders();
      const batch = order.batch!;
      assert.equal(originalVideoRequest(batch, batch.firstSubmittedAt + 86_399_999).key, batch.key);
      assert.throws(() => originalVideoRequest(batch, batch.firstSubmittedAt + 86_400_000));
      assert.throws(() => originalVideoRequest({ ...batch, requestBody: batch.requestBody + ' ' }));
      await assert.rejects(fresh().runNode(...args, { guarded: true }));
      assert.equal(state.requests.length, 1);
      state.faultHandler = () => ({ status: 409, body });
      await fresh().runNode(...args);
      assert.deepEqual(state.requests[1], state.requests[0]);
    }
    assert.deepEqual(polls, ['vwt_existing']);
    assert.equal(state.requests.length, code === 'with-task' ? 1 : 2);
    assert.equal((await orders())[0].status, 'saved');
  });
}

for (const change of ['expired', 'account', 'workspace']) {
  test('unknown video blocks replay after ' + change, async t => {
    const { state, file, read, run, fresh, args, studio } = await fixture(t);
    state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
    await assert.rejects(run);
    if (change === 'expired') {
      const project = await read();
      project.videoOrders![0].batch!.firstSubmittedAt -= 86_400_000;
      await writeFile(file, JSON.stringify(project));
    } else {
      if (change === 'account') await state.switchAccount();
      else state.workspace = 'other';
      await studio.providers.getAccountStatus(true);
    }
    await assert.rejects(fresh().runNode(...args));
    assert.equal(state.requests.length, 1);
  });
}

test('rejected platform edit replacement rotates its key without consuming confirmation', async t => {
  const { state, store, args, executor, orders } = await fixture(t);
  await store.addProjectCost(args[0], 0, {
    id: 'original', taskId: 'edit', status: 'pending', accountHash: 'other', canvasId: args[1], nodeId: args[2],
    compatible: { protocol: 'openai-videos', providerId: 'other' },
    take: { id: 'old', createdAt: '', mode: 'video-to-video', modelId: 'editing', prompt: '' },
  });
  const confirm = () => executor.runNode(...args, { confirmedVideoOrderId: 'original' });
  state.faultHandler = () => ({ status: 422, body: { error: 'rejected' } });
  await assert.rejects(confirm);
  assert.equal((await orders())[0].supersededBy, undefined);
  const visible = clientProject(await store.getProject(args[0])).videoOrders!;
  assert.equal(visible.at(-1)?.id, 'original');
  assert.equal(visible.at(-1)?.status, 'pending');
  state.faultHandler = undefined;
  const { job } = await confirm();
  const [old, failed, accepted] = await orders();
  assert.equal(old.supersededBy, job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(accepted.status, 'saved');
  assert.deepEqual(state.requests.map(r => r.key), [0, 1].map(i => failed.batch!.id + '-b0-r' + i));
});

test('two windows and a workflow cannot overlap a paid video submission', async t => {
  const { state, args, run, fresh } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.faultHandler = async () => {
    entered.resolve();
    await release.promise;
    return undefined;
  };
  const owner = run();
  try {
    await Promise.race([entered.promise, owner.then(() => assert.fail('Missing POST'))]);
    await assert.rejects(fresh().runNode(...args), /busy/);
    await assert.rejects(fresh().runWorkflow(args[0], args[1], { all: true }), /on the node/);
  } finally {
    release.resolve();
    await owner;
  }
  assert.equal(state.requests.length, 1);
});

test('recoverVideoOrder and runNode are exclusive and recovery only releases its own job', async t => {
  const { state, store, args, studio } = await fixture(t);
  await store.addProjectCost(args[0], 0, {
    id: 'order', taskId: 'task', status: 'pending', accountHash: 'member', canvasId: args[1], nodeId: args[2],
    take: { id: 'old', createdAt: '', modelId: 'opendesign:magi-2', prompt: '' },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const executor = new WorkflowExecutor(store, {
    ...createWorkflowProviderAdapter(studio.providers),
    async recoverVideo() { entered.resolve(); await release.promise; return undefined; },
  });
  const recovery = executor.recoverVideoOrder(args[0], 'order');
  await entered.promise;
  const active: Map<string, string> = Reflect.get(executor, 'activeNodeJobs');
  const key = args.join(':');
  try {
    await assert.rejects(executor.runNode(...args), /already running/);
    assert.equal(active.get(key), 'order');
    active.set(key, 'another');
  } finally {
    release.resolve();
    await recovery;
  }
  assert.equal(active.get(key), 'another');
  assert.equal(state.requests.length, 0);
});

for (const patch of [{ durationSec: 10 }, { resolution: '720p' }]) {
  test('timed out video offers and honors confirmation for ' + Object.keys(patch)[0], async t => {
    const { state, store, args, run, executor, orders } = await fixture(t);
    state.pollFailure = { status: 401, body: { error: 'expired' } };
    await assert.rejects(run);
    const [old] = await orders();
    await store.addProjectCost(args[0], 0, { ...old, waitTimedOut: true });
    await store.updateNode(...args, { data: patch });
    state.pollFailure = undefined;
    state.pollHandler = id => id === old.taskId ? { status: 'running' } : undefined;
    await assert.rejects(run, (e: unknown) => e instanceof VideoPendingError && e.inputsChanged && e.orderId === old.id);
    assert.equal(state.requests.length, 1);
    const { job } = await executor.runNode(...args, { confirmedVideoOrderId: old.id });
    assert.equal((await orders())[0].supersededBy, job.id);
    assert.equal(state.requests.length, 2);
  });
}

test('video concurrency refusal rotates a persisted attempt before requeue', async t => {
  const { state, orders, run, studio } = await fixture(t);
  const accepted = Promise.withResolvers<void>();
  state.onVideoAccepted = () => accepted.resolve();
  state.videoQuota = 1;
  const first = studio.providers.generateVideo({ model: 'opendesign:magi-2', prompt: 'other', mode: 'text-to-video' });
  await Promise.race([accepted.promise, first.then(() => assert.fail('Expected another active video'))]);
  await Promise.all([first, run()]);
  const [rejected, saved] = await orders();
  assert.equal(rejected.status, 'failed');
  assert.equal(saved.status, 'saved');
  const requests = state.requests.slice(1);
  assert.equal(requests[0].body, requests[1].body);
  assert.deepEqual(requests.map(r => r.key), [0, 1].map(i => saved.batch!.id + '-b0-r' + i));
});

test('terminal video failure advances the same batch while changed inputs start a new batch', async t => {
  const { state, store, args, orders, run } = await fixture(t);
  state.pollHandler = () => ({ status: 'failed', error: 'failed' });
  await assert.rejects(run);
  await assert.rejects(run);
  await store.updateNode(...args, { data: { prompt: 'changed' } });
  state.pollHandler = undefined;
  await run();
  const [first, second, third] = await orders();
  assert.equal(first.batch!.id, second.batch!.id);
  assert.notEqual(second.batch!.id, third.batch!.id);
  assert.deepEqual(state.requests.map(r => r.key), [first.batch!.id + '-b0-r0', first.batch!.id + '-b0-r1', third.batch!.id + '-b0-r0']);
});

test('transient task receipt failure retries only the project write', async t => {
  const { state, store, run, orders } = await fixture(t);
  const save = store.addProjectCost.bind(store);
  let writes = 0;
  t.mock.method(store, 'addProjectCost', async (...input: Parameters<typeof save>) => {
    const order = input[2];
    if (order?.status === 'pending' && order.taskId && ++writes === 1) {
      throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    }
    return save(...input);
  });
  await run();
  assert.equal(writes, 2);
  assert.equal(state.requests.length, 1);
  assert.equal((await orders())[0].taskId, 'vwt_1');
});

test('chained video replacements retire every ancestor and close the original guarded receipt', async t => {
  const { state, args, store, executor, orders, read } = await fixture(t);
  const [projectId, canvasId, nodeId] = args;
  const receipt = new ExecutionReceipt((await read()).rootDir, canvasId, nodeId, 'original');
  state.pollFailure = { status: 401, body: {} };
  await assert.rejects(executor.runNode(...args, { guarded: true, idempotencyKey: 'original' }));
  const [original] = await orders();
  await store.addProjectCost(projectId, 0, { ...original, waitTimedOut: true });
  await store.updateNode(...args, { data: { durationSec: 10 } });
  state.pollFailure = undefined;
  state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
  await assert.rejects(executor.runNode(...args, { confirmedVideoOrderId: original.id }));
  const [pending, first] = await orders();
  assert.equal(pending.supersededBy, undefined);
  assert.equal(first.batch?.replaces, original.id);
  assert.equal(first.taskId, '');
  assert.equal(await receipt.pendingJob(), original.jobId);
  first.batch!.firstSubmittedAt -= 86_400_000;
  await store.addProjectCost(projectId, 0, first);
  state.faultHandler = undefined;
  const { job, node } = await executor.runNode(...args, { confirmedVideoOrderId: first.id });
  const project = await read();
  assert.equal(outstandingVideoOrder(project, canvasId, nodeId), undefined);
  assert.deepEqual(project.videoOrders?.map(o => o.supersededBy), [job.id, job.id, undefined]);
  assert.equal(await receipt.pendingJob(), undefined);
  await assert.rejects(receipt.check(), /already completed/);
  const save = store.saveAssetBuffer.bind(store);
  t.mock.method(store, 'saveAssetBuffer', async (...input: Parameters<typeof save>) => {
    const file = await save(...input);
    const history = node.data.takeHistory!;
    await store.updateNode(...args, { data: { takeHistory: [...history, { ...history[0], id: 'concurrent' }] } });
    return file;
  }, { times: 1 });
  await executor.recoverVideoOrder(projectId, original.id);
  const data = (await store.getCanvas(projectId, canvasId)).nodes[0].data;
  assert.equal(data.outputAssets?.[0].relativePath, node.data.outputAssets?.[0].relativePath);
  assert.deepEqual(data.takeHistory?.slice(-2).map(take => take.id), ['concurrent', original.take.id]);
  assert.equal(data.durationSec, 10);
  assert.equal(data.takeHistory?.[data.activeTakeIndex!].id, project.videoOrders![2].take.id);
  assert.equal(state.requests.length, 3);
});

test('overlapping recovery of the current video keeps the first committed asset selected', async t => {
  const { args, state, store, run, orders, executor, studio, file } = await fixture(t, 1, false);
  const [projectId, canvasId] = args;
  state.pollFailure = { status: 401, body: {} };
  await assert.rejects(run);
  state.pollFailure = undefined;
  const [order] = await orders();
  const other = new WorkflowExecutor(new ProjectStore(path.dirname(path.dirname(file)), {}, {}),
    createWorkflowProviderAdapter(studio.providers));
  const save = store.saveAssetBuffer.bind(store);
  let first: string | undefined;
  t.mock.method(store, 'saveAssetBuffer', async (...input: Parameters<typeof save>) => {
    const file = await save(...input);
    await other.recoverVideoOrder(projectId, order.id);
    first = (await store.getCanvas(projectId, canvasId)).nodes[0].data.outputAssets?.[0].id;
    assert.ok(first && first !== file.id);
    return file;
  }, { times: 1 });
  await executor.recoverVideoOrder(projectId, order.id);
  const data = (await store.getCanvas(projectId, canvasId)).nodes[0].data;
  assert.ok(first);
  assert.equal(data.takeHistory?.length, 1);
  assert.equal(data.takeHistory?.[data.activeTakeIndex!].outputAssets?.[0].id, first);
  assert.equal(data.outputAssets?.[0].id, first);
  assert.equal(state.requests.length, 1);
});

test('explicit replacement follows a cyclic video chain once', async t => {
  const { state, store, args, run, orders } = await fixture(t);
  state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
  await assert.rejects(run);
  const [first] = await orders();
  first.batch!.replaces = 'middle';
  const middle = { ...first, id: 'middle', batch: { ...first.batch!, replaces: 'last' } };
  const last = { ...first, id: 'last', batch: { ...first.batch!, replaces: first.id } };
  for (const order of [first, middle, last]) await store.addProjectCost(args[0], 0, order);
  await recordVideoOrder(store, args[0], { ...last, supersededBy: 'other-channel' });
  assert.deepEqual((await orders()).map(o => o.supersededBy), Array(3).fill('other-channel'));
});

for (const route of ['draft', 'required', 'before-order']) {
  test('two stores protect an in-flight video when the ' + route + ' provider changes', async t => {
    const { state, args, store, studio, read, orders, run } = await fixture(t);
    const [projectId, canvasId] = args;
    const second = new ProjectStore(path.dirname((await read()).rootDir), {}, { OPENTV_MEDIA_BATCHES: '1' });
    const adapter = createWorkflowProviderAdapter(studio.providers);
    const other = new WorkflowExecutor(second, route === 'before-order' ? {
      ...adapter, validateMediaBindings: undefined, resolveNodeModelBinding: undefined,
      generateVideo: async () => assert.fail('Unexpected custom-provider dispatch'),
    } : adapter);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gate = async () => { entered.resolve(); await release.promise; return undefined; };
    if (route === 'before-order') {
      const record = store.addProjectCost.bind(store);
      t.mock.method(store, 'addProjectCost', async (...input: Parameters<typeof record>) => {
        await gate();
        return record(...input);
      }, { times: 1 });
    } else state.faultHandler = gate;
    const owner = run();
    try {
      await Promise.race([entered.promise, owner.then(() => assert.fail('Missing POST'))]);
      await second.updateNode(...args, { data: { model: 'other-model', providerId: route === 'required' ? 'opendesign-account' : 'fal' } });
      const before = (await second.getCanvas(projectId, canvasId)).nodes[0].data;
      if (route === 'before-order') assert.deepEqual(await orders(), []);
      else assert.equal(before.lastJobId, (await orders())[0].jobId);
      const conflict = await other.runWorkflow(projectId, canvasId, {
        all: true, requiredProviderId: route === 'required' ? 'fal' : undefined,
      }).catch(error => error);
      assert.deepEqual((await second.getCanvas(projectId, canvasId)).nodes[0].data, before);
      assert.ok(conflict instanceof MediaNodeBusyError, String(conflict));
    } finally {
      release.resolve();
      await owner;
    }
    const [paid] = await orders();
    const data = (await store.getCanvas(projectId, canvasId)).nodes[0].data;
    assert.equal(state.requests.length, 1);
    assert.equal(paid.status, 'saved');
    assert.equal(data.status, 'completed');
    assert.equal(data.takeHistory?.[data.activeTakeIndex!].id, paid.take.id);
    assert.ok(data.outputAssets?.length);
    assert.equal(data.outputAssets[0].relativePath, paid.take.outputAssets?.[0].relativePath);
    assert.equal(data.outputAssets[0].id, paid.take.outputAssets?.[0].id);
  });
}

for (const count of [1, 2]) {
  test('a skipped canvas write keeps the paid video recoverable for batch size ' + count, async t => {
    const { args, store, state, orders, run, executor } = await fixture(t, count);
    const save = store.saveAssetBuffer.bind(store);
    t.mock.method(store, 'saveAssetBuffer', async (...input: Parameters<typeof save>) => {
      const file = await save(...input);
      await store.updateNode(...args, { data: { lastJobId: 'other-job' } });
      return file;
    }, { times: 1 });
    await assert.rejects(run, MediaNodeBusyError);
    const [paid] = await orders();
    assert.equal(paid.status, 'succeeded');
    await executor.recoverVideoOrder(args[0], paid.id);
    assert.equal((await orders())[0].status, 'saved');
    const data = (await store.getCanvas(args[0], args[1])).nodes[0].data;
    assert.equal(data.takeHistory?.[0].id, paid.take.id);
    assert.equal(state.requests.length, 1);
  });
}

test('a busy video write never stamps the running node as failed', async t => {
  const { store, args, run, orders, executor, state } = await fixture(t);
  t.mock.method(store, 'saveAssetBuffer', async () => { throw new MediaNodeBusyError(); }, { times: 1 });
  await assert.rejects(run, MediaNodeBusyError);
  const [paid] = await orders();
  assert.equal(paid.status, 'succeeded');
  const data = (await store.getCanvas(args[0], args[1])).nodes[0].data;
  assert.equal(data.status, 'running');
  assert.equal(data.errorMessage, undefined);
  await executor.recoverVideoOrder(args[0], paid.id);
  assert.equal((await orders())[0].status, 'saved');
  assert.equal(state.requests.length, 1);
});
