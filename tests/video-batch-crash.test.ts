import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { MediaNodeBusyError, reserveMediaNode } from '../server/workflows/video-reservation.ts';

async function setup(t: TestContext, batchCount = 1) {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches: true, videoQuota: 4 });
  const { store, executor } = studio;
  const { project, canvas } = await store.createProject({ name: 'Video' });
  const node = createVideoNode('shot', 'Clip', 'shot', { batchCount });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const args = [project.id, canvas.id, node.id] as const;
  const child = (phase: string, route = 'node') => fork(new URL('./fixtures/video-batch-process.ts', import.meta.url),
    [...args, phase, route], { execArgv: ['--experimental-strip-types'], signal: t.signal });
  const run = async (phase: string, code: number, route?: string) => assert.deepEqual(await once(child(phase, route), 'exit'), [code, null]);
  const orders = async () => (await store.getProject(project.id)).videoOrders ?? [];
  const current = async () => (await store.getCanvas(project.id, canvas.id)).nodes[0];
  const keys = () => state.requests.map(item => item.key);
  state.faultHandler = ({ idempotencyKey }) => {
    const original = state.videoAttempts.find(item => item.idempotencyKey === idempotencyKey);
    if (original) return { status: 200, body: { task_id: original.taskId } };
  };
  return { child, run, state, project, args, store, executor, orders, current, keys };
}

for (const route of ['node', 'workflow', 'mcp']) for (const phase of ['posted', 'accepted', 'succeeded', 'file', 'canvas', 'saved']) {
  test(route + ' video restart after ' + phase + ' preserves exactly one paid take', { timeout: 45_000 }, async t => {
    const { run, state, project, args, orders, current, keys } = await setup(t);
    await run(phase, 42, route);
    const [initial] = await orders();
    const key = initial.batch!.key;
    assert.deepEqual(keys(), [key]);
    const attached = (await current()).data.outputAssets?.[0];
    assert.equal(Boolean(attached), phase === 'canvas' || phase === 'saved');
    const manual = route !== 'node';
    if (manual) {
      await run('check', 0, route);
      assert.deepEqual(keys(), [key]);
    }
    await run('resume', 0, manual ? 'node' : route);
    if (route !== 'node') {
      const files = await readdir(path.join(project.rootDir, '.opentv', 'executions'));
      assert.deepEqual(files.filter(f => f.endsWith('.pending')), []);
      assert.ok(files.includes(initial.completionDigest + '.done'));
    }
    const [order] = await orders();
    assert.deepEqual(keys(), phase === 'posted' ? [key, key] : [key]);
    if (phase === 'posted') assert.deepEqual(state.requests[1], state.requests[0]);
    assert.equal(state.videoAttempts.length, 1 + Number(phase === 'posted'));
    assert.equal(order.status, 'saved');
    assert.equal(order.batch?.awaitingDelivery, undefined);
    assert.equal(order.taskId, 'vwt_1');
    const { data } = await current();
    assert.equal(data.status, 'completed');
    assert.equal(data.takeHistory?.length, 1);
    const output = data.outputAssets![0];
    assert.equal(order.take.outputAssets?.[0].id, output.id);
    if (attached) assert.equal(output.id, attached.id);
    assert.ok((await readFile(path.join(project.rootDir, output.relativePath))).length);
    const release = reserveMediaNode(project.rootDir, args[1], args[2]);
    release();
    release();
    await run('fresh', 0, route);
    assert.notEqual(keys().at(-1), key);
    assert.equal(keys().length, 2 + Number(phase === 'posted'));
    assert.equal((await current()).data.takeHistory?.length, 2);
  });
}

test('saved first video and interruption before second POST do not short-circuit a new run', async t => {
  const { run, store, args, orders, current, keys } = await setup(t, 2);
  await run('before-second', 42);
  assert.equal((await orders())[0].status, 'saved');
  assert.equal(keys().length, 1);
  await store.updateNode(...args, { data: { prompt: 'edited' } });
  await run('all', 0);
  assert.equal(new Set(keys()).size, 3);
  const { data } = await current();
  assert.equal(data.takeHistory?.length, 3);
  assert.equal(data.takeHistory?.at(-1)?.prompt, 'edited');
  assert.equal(data.status, 'completed');
});

test('two processes cannot submit the same platform video', { timeout: 40_000 }, async t => {
  const { child, run, keys, orders, store, project } = await setup(t);
  const owner = child('hold');
  const finished = once(owner, 'exit');
  await Promise.race([once(owner, 'message'), finished.then(() => assert.fail('Owner exited before submission'))]);
  try {
    await run('contender', 43);
    await assert.rejects(store.deleteProject(project.id), MediaNodeBusyError);
  } finally {
    owner.send('release');
  }
  assert.deepEqual(await finished, [0, null]);
  assert.deepEqual(keys(), [(await orders())[0].batch!.key]);
});

test('restart with an intermediate attached take completes the canvas and invalidates downstream', async t => {
  const { run, store, args, orders, current, keys } = await setup(t, 2);
  const node = await current();
  const next = { ...node, id: 'later', data: { ...node.data, status: 'completed' as const, outputText: 'old' } };
  await store.updateCanvas(args[0], args[1], {
    nodes: [node, next], edges: [{ id: 'edge', source: node.id, target: next.id }],
  });
  await run('canvas', 42);
  await run('recover', 0);
  assert.equal((await orders())[0].status, 'saved');
  assert.equal((await current()).data.status, 'completed');
  assert.equal((await current()).data.takeHistory?.length, 1);
  assert.equal((await store.getCanvas(args[0], args[1])).nodes[1].data.stale, true);
  assert.equal(keys().length, 1);
});

test('Jobs settles the saved delivery marker and its original MCP receipt', async t => {
  const { run, args, orders, executor, project, keys } = await setup(t);
  await run('saved', 42, 'mcp');
  const [original] = await orders();
  await executor.recoverVideoOrder(args[0], original.id);
  assert.equal((await orders())[0].batch?.awaitingDelivery, undefined);
  const files = await readdir(path.join(project.rootDir, '.opentv', 'executions'));
  assert.deepEqual(files, [original.completionDigest + '.done']);
  await run('fresh', 0, 'mcp');
  assert.equal(keys().length, 2);
});

test('MCP interrupted between takes closes the prior operation before a fresh run', async t => {
  const { run, project, orders, keys } = await setup(t, 2);
  await run('before-second', 42, 'mcp');
  const [original] = await orders();
  await run('check', 0, 'mcp');
  assert.equal(keys().length, 1);
  await run('fill', 0);
  assert.deepEqual(keys(), [original.batch!.key, original.batch!.id + '-b1-r0']);
  const files = await readdir(path.join(project.rootDir, '.opentv', 'executions'));
  assert.equal(files.some(file => file.endsWith('.pending')), false);
  assert.ok(files.includes(original.completionDigest + '.done'));
});

test('a guarded workflow closes a superseded legacy receipt after a replacement crash', async t => {
  const { project, args, store, orders, run, keys, current } = await setup(t);
  const [projectId, canvasId, nodeId] = args;
  const old = new ExecutionReceipt(project.rootDir, canvasId, nodeId, 'legacy');
  await old.claim('job-legacy');
  await store.addProjectCost(projectId, 0, {
    id: 'job-legacy', jobId: 'job-legacy', completionDigest: old.completionDigest, taskId: 'vwt_old',
    accountHash: 'old', canvasId, nodeId, status: 'pending', waitTimedOut: true,
    take: { id: 'legacy', modelId: 'opendesign:old', createdAt: project.createdAt, prompt: 'shot' },
  });
  await run('accepted', 42, 'replace');
  const [original, replacement] = await orders();
  assert.equal(original.batch, undefined);
  assert.equal(original.supersededBy, replacement.jobId);
  assert.equal(await old.pendingJob(), original.jobId);
  await run('check', 0, 'workflow');
  await run('resume', 0, 'node');
  assert.equal(await old.pendingJob(), undefined);
  await assert.rejects(old.check(), /already completed/);
  assert.deepEqual(keys(), [replacement.batch!.key]);
  assert.equal((await orders())[1].status, 'saved');
  assert.equal((await current()).data.takeHistory?.[0].id, replacement.take.id);
});
