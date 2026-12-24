import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { findCuratedModel } from '../shared/model-presets.ts';
import type { ImageGenerationRequest, VideoGenerationRequest } from '../server/providers/store.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { entries, setup } from './fixtures/media-retry.ts';

type Fixture = Awaited<ReturnType<typeof setup>>;

async function blocked(f: Fixture) {
  const before = f.keys();
  const canvas = () => f.store.getCanvas(f.args[0], f.args[1]);
  const original = await canvas();
  for (const [name, run] of Object.entries(await entries(f))) {
    const error = await run().then(() => '', (reason: Error) => reason.message);
    assert.deepEqual(f.keys(), before, name);
    assert.match(error, /on the node|在节点上/, name + ' ' + error);
    assert.deepEqual(await canvas(), original, name);
  }
}

for (const kind of ['image', 'video'] as const) {
  for (const status of ['partial', 'changed', 'retry', 'lookup', 'check', 'expired'] as const) {
    test(kind + ' ' + status + ' blocks every implicit entry before queueing', async t => {
      const f = await setup(t, kind, 2);
      const { project, args, state, store } = f;
      if (status === 'lookup') {
        state.pollFailure = { status: 401, body: {} };
        state.imagePollUnauthorized = true;
        assert.ok(!(await f.submit()).ok);
        state.pollFailure = undefined;
        state.imagePollUnauthorized = false;
      } else {
        f.fault(1, !['partial', 'changed'].includes(status));
        assert.ok(!(await f.submit()).ok);
        f.clear();
      }
      if (status === 'changed') await store.updateNode(...args, { data: { prompt: 'edited' } });
      if (status === 'check') await state.switchAccount();
      if (status === 'expired') {
        if (kind === 'image') {
          const db = new DatabaseSync(imageLedger(project.rootDir, args[1], args[2]));
          try { db.exec("UPDATE batches SET data=json_set(data,'$.items[1].firstSubmittedAt',1)"); }
          finally { db.close(); }
        } else {
          const file = path.join(project.rootDir, 'project.json');
          const disk = JSON.parse(await readFile(file, 'utf8'));
          disk.videoOrders[1].batch.firstSubmittedAt = 1;
          await writeFile(file, JSON.stringify(disk));
        }
      }
      assert.equal((await f.view())?.state, status);
      await blocked(f);
    });
  }
}

for (const kind of ['image', 'video'] as const) for (const count of [1, 2]) {
  test('a charged ' + kind + ' failure requires explicit regeneration of all ' + count, async t => {
    const f = await setup(t, kind, count);
    f.state.imageFailureCost = 0.26;
    f.state.imageTerminal = 'failed';
    f.state.pollHandler = () => ({ status: 'failed', actual_cost_usd: 0.26 });
    assert.ok(!(await f.submit()).ok);
    f.state.pollHandler = f.state.imageTerminal = undefined;
    await blocked(f);
    assert.equal((await f.view())?.state, 'charged');
    assert.equal((await f.submit(await f.choose('fill'))).status, 409);
    assert.equal((await f.submit(await f.choose('recover'))).status, 409);
    assert.equal(f.keys().length, 1);
    assert.equal((await f.submit(await f.choose('all'))).status, 200);
    const [first, next] = f.keys().map(key => key!.split('-b0-')[0]);
    assert.notEqual(first, next);
    assert.deepEqual(f.keys(), [first + '-b0-r0', ...Array.from({ length: count }, (_, i) => next + '-b' + i + '-r0')]);
  });
}

test('flag off keeps the existing new key on a second run after a charged video failure', async t => {
  const f = await setup(t, 'video', 1, false);
  f.state.pollHandler = () => ({ status: 'failed', actual_cost_usd: 0.26 });
  assert.ok(!(await f.submit()).ok);
  const first = (await f.store.getProject(f.project.id)).videoOrders!.at(-1)!;
  assert.equal(first.status, 'failed');
  assert.equal(first.actualCostUsd, undefined);
  assert.equal(f.keys().length, 1);
  f.state.pollHandler = undefined;
  assert.equal((await f.submit()).status, 200);
  assert.equal(f.keys().length, 2);
  assert.ok(f.keys().every(key => key && key.endsWith(':shot')));
  assert.notEqual(f.keys()[0], f.keys()[1]);
});

for (const providerId of ['atlascloud', 'imagineart', undefined]) {
  for (const unknown of [true, false]) {
    test('switching to ' + providerId + ' after ' + (unknown ? 'a lost image response' : 'a refusal'), async t => {
      const f = await setup(t, 'image', 2);
      f.fault(1, unknown);
      await f.submit();
      f.clear();
      const { store, args, project, studio: { providers } } = f;
      const read = () => readImageBatches(imageLedger(project.rootDir, args[1], args[2]));
      const ledger = read();
      const model = { ...findCuratedModel('google/nano-banana-3/text-to-image')!, providerId: providerId ?? 'atlascloud' };
      const provider = { id: model.providerId, kind: model.providerId, name: 'Mock', enabled: true, hasApiKey: true };
      const calls: ImageGenerationRequest[] = [];
      t.mock.method(providers, 'listProviders', async () => [provider]);
      t.mock.method(providers, 'resolveModel', async () => ({ model, provider }));
      t.mock.method(providers, 'listModelsWithWarnings', async () => ({ models: [model], warnings: [] }));
      t.mock.method(providers, 'generateImage', async (input: ImageGenerationRequest) => {
        await input.beforeDispatch?.();
        calls.push(input);
        return { modelId: model.id, providerId: model.providerId, outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
      });
      await store.updateNode(...args, { data: { providerId, model: model.id } });
      assert.equal((await f.view())?.state, unknown ? 'check' : 'changed');
      const all = await f.choose('all');
      assert.equal((await f.submit()).status, 409);
      assert.equal((await f.submit(await f.choose('fill'))).status, 409);
      if (unknown) {
        assert.equal((await f.submit(all)).status, 409);
        assert.deepEqual(calls, []);
      } else {
        const result = await f.submit(all);
        assert.equal(result.status, 200, await result.text());
        assert.equal((await f.submit(all)).status, 409);
        const jobId = (await store.getCanvas(args[0], args[1])).nodes[0].data.lastJobId;
        assert.deepEqual(calls.map(r => r.idempotencyKey), [jobId + ':shot-b0', jobId + ':shot-b1']);
        assert.ok(calls.every(r => !r.batchItem && r.model === model.id));
        assert.equal(await f.view(), null);
      }
      assert.deepEqual(read(), ledger);
      assert.equal(f.keys().length, 2);
    });
  }
}

test('a reviewed override runs only the confirmed specification after a draft change', async t => {
  const f = await setup(t, 'video', 2);
  f.fault(1);
  await f.submit();
  f.clear();
  const providerId = 'atlascloud';
  const model = { ...findCuratedModel('minimax/h3-developer/text-to-video')!, capabilities: { durations: [5, 10], resolutions: ['720p'] } };
  const provider = { id: providerId, kind: providerId, name: 'Mock AtlasCloud', enabled: true, hasApiKey: true };
  const providers = f.studio.providers;
  const calls: VideoGenerationRequest[] = [];
  t.mock.method(providers, 'listProviders', async () => [provider]);
  t.mock.method(providers, 'resolveModel', async () => ({ model, provider }));
  t.mock.method(providers, 'listModelsWithWarnings', async () => ({ models: [model], warnings: [] }));
  t.mock.method(providers, 'generateVideo', async (request: VideoGenerationRequest) => {
    await request.beforeDispatch?.();
    calls.push(request);
    return { modelId: model.id, providerId, outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
  });
  await f.store.updateNode(...f.args, { data: { model: model.id, providerId, durationSec: 8 } });
  const mediaChoice = await f.choose('all');
  const expectedRevision = (await f.store.getCanvas(f.args[0], f.args[1])).revision;
  const post = (path: string, body: object) => f.app.request(path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision, ...body }) });
  const review = await post(f.url.split('/nodes/')[0] + '/run-review', { nodeIds: ['shot'] });
  const plan = await review.json() as { signature: string };
  assert.ok(plan.signature);
  assert.ok(!(await post(f.url + '/run-media?wait=1', { mediaChoice, durationSec: 5 })).ok);
  assert.equal(f.keys().length, 2);
  const confirmation = { signature: plan.signature, selections: { shot: 0 } };
  const response = await post(f.url + '/run-media?wait=1', { mediaChoice, confirmation });
  assert.equal(response.status, 200, await response.text());
  assert.equal(f.keys().length, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(r => [r.duration, r.resolution]), [[5, '720p'], [5, '720p']]);
  assert.notEqual(calls[0].idempotencyKey, calls[1].idempotencyKey);
  assert.equal(await f.view(), null);
});

for (const recovery of ['lookup', 'retry'] as const) {
  test('last video ' + recovery + ' restores all outputs in order', async t => {
    const f = await setup(t, 'video');
    const { state, args, store } = f;
    if (recovery === 'lookup') {
      state.onVideoAccepted = () => { if (state.requests.length === 3) state.pollFailure = { status: 401, body: {} }; };
      assert.ok(!(await f.submit()).ok);
      state.pollFailure = undefined;
      await store.updateNode(...args, { data: { model: 'unavailable', providerId: 'unavailable' } });
    } else {
      f.fault(2, true);
      await f.submit();
      f.clear();
    }
    assert.equal((await f.view())?.state, recovery);
    const before = state.requests.slice();
    const response = await f.submit(await f.choose('recover'));
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(state.requests, recovery === 'lookup' ? before : [...before, before[2]]);
    const data = (await store.getCanvas(args[0], args[1])).nodes[0].data;
    const orders = (await store.getProject(args[0])).videoOrders!;
    assert.equal(orders.length, 3);
    assert.ok(orders.every(o => o.take.outputAssets?.length === 1));
    assert.deepEqual(data.outputAssets?.map(a => a.id), orders.map(o => o.take.outputAssets![0].id));
    assert.deepEqual(data.takeHistory![data.activeTakeIndex!].outputAssets, data.outputAssets);
  });
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' a workflow cannot restart with item zero after a refusal at item one', async t => {
    const f = await setup(t, kind, 2);
    f.fault(1);
    await f.submit();
    f.clear();
    const { all } = await entries(f);
    const before = f.keys();
    const error = await all().then(() => '', (reason: Error) => reason.message);
    assert.deepEqual(f.keys(), before);
    assert.match(error, /on the node/);
  });
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' automated runs leave a single accepted task for manual lookup', async t => {
    const f = await setup(t, kind, 1);
    f.state.imagePollUnauthorized = true;
    f.state.pollFailure = { status: 401, body: {} };
    assert.ok(!(await f.submit()).ok);
    f.state.imagePollUnauthorized = false;
    f.state.pollFailure = undefined;
    const before = f.keys();
    const routes = await entries(f);
    for (const name of ['all', 'stale', 'from', 'mcpNode', 'mcpWorkflow', 'agentNode', 'agentWorkflow'] as const) {
      await assert.rejects(routes[name](), /on the node/);
    }
    assert.deepEqual(f.keys(), before);
    assert.equal((await f.submit()).status, 200);
    assert.deepEqual(f.keys(), before);
  });
}

test('a charged failure found by lookup cannot fall through to a new order or require a second confirmation', async t => {
  const f = await setup(t, 'video', 1);
  f.state.pollFailure = { status: 401, body: {} };
  assert.ok(!(await f.submit()).ok);
  const order = (await f.store.getProject(f.project.id)).videoOrders![0];
  await f.store.addProjectCost(f.project.id, 0, { ...order, waitTimedOut: true });
  f.state.pollFailure = undefined;
  f.state.pollHandler = () => ({ status: 'failed', actual_cost_usd: 0.26 });
  assert.ok(!(await f.submit()).ok);
  assert.deepEqual(f.keys(), [order.batch!.key]);
  assert.equal((await f.view())?.state, 'charged');
  f.state.pollHandler = undefined;
  const res = await f.submit(await f.choose('all'));
  assert.equal(res.status, 200, await res.text());
  assert.equal(f.keys().length, 2);
  assert.notEqual(f.keys()[1], order.batch!.key);
});

test('a charged failure discovered while checking a changed single video never falls through to submission', async t => {
  const f = await setup(t, 'video', 1);
  f.state.pollFailure = { status: 401, body: {} };
  assert.ok(!(await f.submit()).ok);
  const before = f.keys();
  await f.store.updateNode(...f.args, { data: { prompt: 'changed' } });
  f.state.pollFailure = undefined;
  f.state.pollHandler = () => ({ status: 'failed', actual_cost_usd: 0.26 });
  assert.ok(!(await f.submit()).ok);
  assert.equal((await f.view())?.state, 'charged');
  assert.deepEqual(f.keys(), before);
});
