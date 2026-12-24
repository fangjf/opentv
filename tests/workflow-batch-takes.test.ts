import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { WorkflowJob } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { makeValidPng } from './fixtures/media.ts';

async function batch(t: TestContext, type: 'image' | 'video', stop: number, reason = 'failure') {
  const dir = await mkdtemp(path.join(tmpdir(), 'batch-takes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'batch' });
  const model = 'test-' + type;
  const batchCount = type === 'video' && stop ? 2 : reason === 'cancel' ? 3 : 4;
  const old = { id: 'old', createdAt: '2025-01-01', prompt: 'old', modelId: model };
  const args = [project.id, canvas.id, 'shot'] as const;
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [{ id: 'shot', type, position: { x: 0, y: 0 },
      data: { nodeType: type, batchCount, label: 'shot', prompt: 'test', model, status: 'idle',
        takeHistory: [old], activeTakeIndex: 0 } }],
    edges: [],
  });
  const workflow = reason === 'workflow';
  if (workflow) {
    await store.addNode(project.id, canvas.id, {
      id: 'next', type: 'image', position: { x: 300, y: 0 },
      data: { label: 'next', prompt: 'next', model, mode: 'image-to-image' },
    });
    await store.updateCanvas(project.id, canvas.id, { edges: [{ id: 'link', source: 'shot', target: 'next' }] });
  }
  const read = async () => (await new ProjectStore(dir).getCanvas(project.id, canvas.id)).nodes[0].data;
  const keys: (string | undefined)[] = [];
  const snapshots: number[] = [];
  const downstream: string[][] = [];
  const generate = async ({ idempotencyKey, imagePaths }: { idempotencyKey?: string; imagePaths?: string[] }) => {
    if (imagePaths?.length) downstream.push(imagePaths);
    keys.push(idempotencyKey);
    snapshots.push((await read()).takeHistory!.length);
    if (keys.length === stop) {
      if (reason === 'cancel') executor.cancelJob(executor.listJobs()[0].id);
      if (reason === 'conflict') {
        const latest = await store.getCanvas(project.id, canvas.id);
        latest.nodes[0].data.label = 'edited';
        await store.updateCanvas(project.id, canvas.id, { nodes: latest.nodes });
      } else throw new Error('provider failed');
    }
    return { model, providerId: 'relay', costUsd: 0.25, outputs: [
      type === 'image' ? { buffer: makeValidPng(keys.length), mimeType: 'image/png' }
        : { buffer: Buffer.from('clip'), mimeType: 'video/mp4' },
    ] };
  };
  const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const providers = { generateImage: generate, generateVideo: generate, generateText: unexpected, generateAudio: unexpected };
  const executor = new WorkflowExecutor(store, providers, {}, tracker);
  if (workflow) {
    const { job } = await executor.runWorkflow(project.id, canvas.id, { all: true, stopOnError: false, idempotencyKey: 'batch' });
    assert.equal(job.status, 'error');
    assert.equal(job.totalCostUsd, 0.5);
    assert.deepEqual(downstream, []);
  } else {
    const run = executor.runNode(...args, { idempotencyKey: 'batch', guarded: reason === 'conflict' });
    if (stop) await assert.rejects(run, reason === 'conflict' ? /revision/i : /provider failed/);
    else await run;
  }
  const data = await read();
  const count = stop ? stop - 1 : batchCount;
  assert.deepEqual(keys, Array.from({ length: stop || batchCount }, (_, i) => (workflow ? 'batch:shot-b' : 'batch-b') + i));
  assert.deepEqual(data.takeHistory![0], old);
  assert.equal(data.takeHistory!.length, count + 1);
  assert.equal(data.activeTakeIndex, count);
  assert.equal((await store.getProject(project.id)).totalCostUsd ?? 0, count / 4);
  if (count) {
    assert.equal(data.lastCostUsd, count / 4);
    const job = executor.listJobs().find(item => item.nodeId === 'shot')!;
    assert.equal(job.totalCostUsd, count / 4);
    if (reason === 'cancel') assert.equal(job.status, 'cancelled');
    assert.deepEqual(data.outputAssets, data.takeHistory![count].outputAssets);
    assert.equal(data.outputAssets!.length, stop ? 1 : batchCount);
    assert.deepEqual(data.takeHistory!.slice(1).map(take => take.costUsd), Array(count).fill(0.25));
  }
  const events = capture.mock.calls.filter(call => call.arguments[0].startsWith('generation_'));
  assert.deepEqual(events.map(call => call.arguments[0]), ['generation_started', 'generation_finished']);
  const props = events[1].arguments[1]!;
  assert.partialDeepStrictEqual(props, { requested_count: batchCount, succeeded_count: count, failed_count: batchCount - count });
  assert.match(String(props.node_id), /^[0-9a-f]{64}$/);
  assert.equal(events[0].arguments[1]?.node_id, undefined);
  assert.deepEqual(snapshots, keys.map((_, i) => i + 1));
  if (reason === 'conflict') {
    const reopened = new ProjectStore(dir);
    const recovery = new WorkflowExecutor(reopened, providers);
    const repaired = await recovery.reconcileCanvasExecutionState(await reopened.getCanvas(project.id, canvas.id));
    assert.deepEqual(repaired.nodes[0].data.takeHistory, data.takeHistory);
    assert.deepEqual(repaired.nodes[0].data.outputAssets, data.outputAssets);
  }
  if (workflow) {
    await executor.selectNodeTake(...args, 1);
    await executor.runNode(project.id, canvas.id, 'next');
    const selected = data.takeHistory![1].outputAssets![0];
    assert.deepEqual(downstream, [[await store.resolveAssetAbsolutePath(project.id, selected.relativePath)]]);
  }
  return { data, select: (index: number) => executor.selectNodeTake(...args, index) };
}

for (const type of ['image', 'video'] as const) {
  test(type + ' retains saved takes on provider failure', async t => {
    const { data, select } = await batch(t, type, type === 'image' ? 3 : 2);
    assert.equal(data.status, 'error');
    assert.equal(data.errorMessage, 'provider failed');
    const { node } = await select(1);
    assert.equal(node.data.status, 'error');
    assert.deepEqual(node.data.outputAssets, data.takeHistory![1].outputAssets);
  });

  test(type + ' keeps the aggregate final take and individual earlier takes', async t => {
    const { data } = await batch(t, type, 0);
    assert.equal(data.status, 'completed');
    for (const [index, take] of data.takeHistory!.slice(1, -1).entries()) {
      assert.deepEqual(take.outputAssets, [data.outputAssets![index]]);
      assert.equal(take.outputDigest, undefined);
    }
  });
}

test('first failure creates no take', async t => { await batch(t, 'image', 1); });
test('cancel preserves saved takes', async t => {
  const { data } = await batch(t, 'image', 3, 'cancel');
  assert.equal(data.status, 'completed');
});
test('guarded conflict preserves checkpoints and concurrent edits', async t => {
  const { data } = await batch(t, 'image', 4, 'conflict');
  assert.equal(data.label, 'edited');
});

test('a failed batch blocks downstream until a user explicitly runs it with the selected take', async t => {
  await batch(t, 'image', 3, 'workflow');
});

async function interruptedBatch(t: TestContext, mode: 'cancel' | 'cancel-workflow' | 'failure' | 'order', managed = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'batch-interrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'interrupted' });
  const ids = [project.id, canvas.id] as const;
  const type = mode === 'order' ? 'video' : 'image';
  const workflow = mode === 'cancel-workflow' || mode === 'order';
  const cancelled = mode.startsWith('cancel');
  const model = 'test-' + type;
  await store.updateCanvas(...ids, {
    nodes: [
      { id: 'source', type, position: { x: 0, y: 0 },
        data: { nodeType: type, batchCount: 2, model, label: 'source', prompt: 'test', status: 'idle' } },
      { id: 'next', type: 'image', position: { x: 400, y: 0 },
        data: { nodeType: 'image', label: 'next', status: 'completed', stale: false } },
    ],
    edges: [{ id: 'link', source: 'source', target: 'next' }],
  });
  const keys: (string | undefined)[] = [];
  const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
  const executor = new WorkflowExecutor(store, {
    generateAudio: unexpected, generateText: unexpected,
    generateImage: async input => {
      keys.push(input.idempotencyKey);
      if (keys.length === 2 && !cancelled) throw new Error('second failed');
      return { model, costUsd: 0.25, outputs: [{ buffer: makeValidPng(keys.length), mimeType: 'image/png' }] };
    },
    generateVideo: async input => {
      keys.push(input.idempotencyKey);
      if (keys.length === 2) throw new Error('second failed');
      await input.onReceipt!({ taskId: 'clip', accountHash: 'fixture', modelId: model, status: 'succeeded', actualCostUsd: 0.25 });
      return { model, costUsd: 0.25, outputs: [{ buffer: Buffer.from('clip'), mimeType: 'video/mp4' }] };
    },
  });
  const save = store.saveAssetBuffer.bind(store);
  const cancellations: WorkflowJob[] = [];
  t.mock.method(store, 'saveAssetBuffer', async (...args: Parameters<typeof save>) => {
    const asset = await save(...args);
    if (cancelled && keys.length === 2) {
      assert.ok(executor.cancelJob('run'));
      cancellations.push(executor.getJob('run')!);
    }
    return asset;
  });
  if (managed) executor.submitJob({
    id: 'run', projectId: project.id, canvasId: canvas.id, kind: workflow ? 'workflow' : 'node',
    status: 'queued', progress: 0, startedAt: new Date().toISOString(), cancellable: true,
  }, new AbortController());
  const options = { jobId: 'run', idempotencyKey: 'batch' };
  const run = workflow ? executor.runWorkflow(...ids, { ...options, nodeIds: ['source'] })
    : executor.runNode(...ids, 'source', options);
  await assert.rejects(run, cancelled ? /cancelled/i : /second failed/);
  const prefix = workflow ? 'batch:source' : 'batch';
  assert.deepEqual(keys, [prefix + '-b0', prefix + '-b1']);
  const [source, next] = (await store.getCanvas(...ids)).nodes;
  const updated = await store.getProject(project.id);
  return { source, next, updated, cancellation: cancellations[0], job: executor.settledJob('run')!,
    child: executor.listJobs().find(item => item.nodeId === 'source')! };
}

for (const mode of ['cancel', 'cancel-workflow'] as const) {
  for (const managed of [false, true]) {
    test(mode + ' during the last save updates only the cancelled job cost, managed=' + managed, async t => {
      const { job, cancellation, child, source, updated } = await interruptedBatch(t, mode, managed);
      assert.equal(job.status, 'cancelled');
      assert.equal(job.totalCostUsd, 0.5);
      assert.equal(child.totalCostUsd, 0.5);
      assert.equal(source.data.lastCostUsd, 0.5);
      assert.equal(updated.totalCostUsd, 0.5);
      assert.deepEqual(job, { ...cancellation, totalCostUsd: 0.5, seq: job.seq });
    });
  }
}

for (const mode of ['failure', 'cancel'] as const) {
  test(mode + ' after a saved take invalidates completed dependents', async t => {
    const { source, next } = await interruptedBatch(t, mode);
    assert.equal(source.data.status, mode === 'failure' ? 'error' : 'completed');
    assert.equal(next.data.status, 'completed');
    assert.equal(next.data.stale, true);
    assert.ok(next.data.staleSince);
  });
}

test('a saved platform order contributes once to partial node and workflow totals', async t => {
  const { job, child, source, updated } = await interruptedBatch(t, 'order');
  assert.deepEqual(updated.videoOrders?.map(order => order.status), ['saved']);
  assert.equal(updated.totalCostUsd, 0.25);
  assert.equal(source.data.lastCostUsd, 0.25);
  assert.equal(job.totalCostUsd, 0.25);
  assert.equal(child.totalCostUsd, 0.25);
  assert.equal(job.status, 'error');
});
