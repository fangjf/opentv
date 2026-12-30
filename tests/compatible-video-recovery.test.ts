import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { clientProject, ProjectStore } from '../server/projects/store.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';

const generic = { protocol: 'openai-videos', baseUrl: 'https://studio.example/v1', model: 'studio/clip' };
const agnes = { protocol: 'agnes-video', baseUrl: 'https://api.agnes-ai.cn/v1', model: 'agnes-video-2.5' };
const ark = { protocol: 'ark-video', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedance-2-5-flash-261115' };
const providerId = 'custom-studio';
const apiKey = 'mock-studio-credential';
const clip = 'https://media.example/file?signature=private';
const mp4 = execFileSync((await resolveMediaBinaries()).ffmpeg!, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
]);

async function fixture(t: TestContext, channel = generic) {
  const root = await mkdtemp(join(tmpdir(), 'opentv-recover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  const service = new ProviderService(config);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  const { baseUrl, model } = channel;
  await service.upsertProvider({ id: providerId, kind: 'openai-compatible', baseUrl, apiKey });
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Recovery' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model, providerId, mode: 'text-to-video', prompt: 'Sea', aspectRatio: '16:9', durationSec: 5, resolution: '720p',
  } });
  const calls: string[] = [];
  const responses: (Response | Error | (() => Response))[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
    if (url === baseUrl + '/models') return Response.json({ data: [{ id: model, type: 'video' }] });
    calls.push((init.method ?? 'GET') + ' ' + url);
    assert.equal(new Headers(init.headers).get('authorization'), url === clip ? null : 'Bearer ' + apiKey);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    assert.ok(response, 'Unexpected request ' + url);
    return typeof response === 'function' ? response() : response;
  });
  const executor = () => new WorkflowExecutor(new ProjectStore(root), createWorkflowProviderAdapter(new ProviderService(config)));
  const run = (signal?: AbortSignal) => executor().runNode(project.id, canvas.id, node.id, {
    signal, requiredProviderId: providerId, idempotencyKey: 'same-operation',
  });
  const current = () => store.getProject(project.id);
  const order = async () => (await current()).videoOrders![0];
  const recover = async () => executor().recoverVideoOrder(project.id, (await order()).id);
  return { calls, responses, service, run, order, current, recover, store, project, canvas, node, executor };
}

for (const endpoint of [agnes.baseUrl, 'https://apihub.agnes-ai.com/v1']) {
  for (const baseUrl of [endpoint + '?', endpoint + '#']) {
    test(`recovers a pre-upgrade Agnes order at ${baseUrl} without resubmitting`, async t => {
      const { store, project, canvas, node, responses, recover, calls, service, order } = await fixture(t, { ...agnes, baseUrl });
      // The original channel identity includes the empty delimiter.
      const accountHash = createHash('sha256').update(JSON.stringify([providerId, agnes.protocol, baseUrl, apiKey])).digest('hex');
      await store.addProjectCost(project.id, 0, {
        id: 'order', taskId: 'job/1', canvasId: canvas.id, nodeId: node.id, status: 'pending',
        compatible: { providerId, protocol: 'agnes-video' }, accountHash,
        take: { id: 'take', createdAt: '', providerId, modelId: agnes.model, mode: 'text-to-video', prompt: 'Sea' },
      });
      responses.push(Response.json({ status: 'completed', url: clip }), new Response(mp4));
      assert.equal((await recover()).status, 'saved');
      assert.equal((await order()).accountHash, accountHash);
      assert.equal((await service.listProviders()).find(p => p.id === providerId)?.baseUrl, baseUrl);
      assert.deepEqual(calls, [
        'GET ' + new URL(baseUrl).origin + '/agnesapi?video_id=job%2F1&model_name=' + agnes.model,
        'GET ' + clip,
      ]);
    });
  }
}

for (const channel of [generic, agnes, ark]) {
  test(channel.protocol + ' persists acceptance on cancellation and resumes across restarts using GET only', async t => {
    const { calls, responses, run, recover, order, current } = await fixture(t, channel);
    const controller = new AbortController();
    responses.push(() => {
      controller.abort();
      return Response.json({ id: 'job/1', video_id: 'job/1', status: 'queued' });
    });
    await assert.rejects(run(controller.signal));
    const receipt = await order();
    assert.equal(receipt.taskId, 'job/1');
    assert.equal(receipt.status, 'pending');
    assert.equal(receipt.take.providerId, providerId);
    assert.deepEqual(receipt.compatible, { providerId, protocol: channel.protocol });
    assert.doesNotMatch(JSON.stringify(clientProject(await current())), /accountHash|completionDigest|mock-studio-credential/);
    const statusUrl = channel === agnes ? 'https://api.agnes-ai.cn/agnesapi?video_id=job%2F1&model_name=' + channel.model
      : channel.baseUrl + (channel === ark ? '/contents/generations/tasks/' : '/videos/') + 'job%2F1';
    const download = channel === generic ? statusUrl + '/content' : clip;
    const success = () => Response.json(channel === ark ? { status: 'succeeded', content: { video_url: clip } }
      : { status: 'completed', url: clip });
    responses.push(new Error('interrupted'), new Response(null, { status: 503 }), Response.json({ status: 'queued' }), success(), new Response(null, { status: 503 }));
    await assert.rejects(recover(), /interrupted/);
    await assert.rejects(recover(), /503/);
    assert.equal((await recover()).status, 'pending');
    await assert.rejects(run(), /download failed/);
    assert.equal((await order()).status, 'succeeded');
    assert.doesNotMatch(JSON.stringify(await order()), /signature=|mock-studio-credential|same-operation|https:/);
    if (channel !== generic) responses.push(success());
    responses.push(new Response(mp4));
    const result = await run();
    assert.equal(result.job.videoTask?.status, 'saved');
    assert.equal(result.node.data.takeHistory?.length, 1);
    assert.equal(result.node.data.takeHistory?.[0].providerId, providerId);
    assert.equal((await recover()).status, 'saved');
    await assert.rejects(run(), /already completed/);
    assert.equal((await current()).videoOrders?.length, 1);
    assert.deepEqual(calls, [
      'POST ' + channel.baseUrl + (channel === ark ? '/contents/generations/tasks' : '/videos'),
      ...Array(4).fill('GET ' + statusUrl), 'GET ' + download,
      ...(channel === generic ? [] : ['GET ' + statusUrl]), 'GET ' + download,
    ]);
  });
}

test('a changed key, endpoint, or disabled channel cannot redirect recovery to a duplicate model', async t => {
  const { service, calls, run, recover, order, responses } = await fixture(t);
  responses.push(Response.json({ id: 'job', status: 'unknown' }));
  await assert.rejects(run(), /Unknown/);
  await service.upsertProvider({ id: 'other', kind: 'openai-compatible', baseUrl: generic.baseUrl, apiKey });
  for (const patch of [{ apiKey: 'other-key' }, { apiKey, baseUrl: 'https://other.example/v1' },
    { baseUrl: generic.baseUrl, apiKey, enabled: false }]) {
    await service.upsertProvider({ id: providerId, ...patch });
    await assert.rejects(recover(), VideoRecoveryAccessError);
    assert.equal((await order()).status, 'pending');
  }
  assert.equal(calls.length, 1);
  await service.upsertProvider({ id: providerId, enabled: true });
  responses.push(Response.json({ id: 'wrong', status: 'failed' }), Response.json({ id: 'job', status: 'cancelled' }));
  await assert.rejects(recover(), /Mismatched/);
  assert.equal((await order()).status, 'pending');
  assert.equal((await recover()).status, 'failed');
  assert.equal((await recover()).status, 'failed');
  assert.equal(calls.length, 3);
});

test('a provider switch checks the original task and never submits to the selected channel', async t => {
  const { service, calls, run, responses, store, project, canvas, node, executor } = await fixture(t);
  responses.push(Response.json({ id: 'job', status: 'unknown' }));
  await assert.rejects(run(), /Unknown/);
  await service.upsertProvider({ id: 'other', kind: 'openai-compatible', baseUrl: generic.baseUrl, apiKey });
  await store.updateCanvas(project.id, canvas.id, { nodes: [{ ...node, data: { ...node.data, providerId: 'other' } }] });
  responses.push(Response.json({ status: 'queued' }), Response.json({ status: 'failed' }));
  const rerun = () => executor().runNode(project.id, canvas.id, node.id);
  await assert.rejects(rerun(), (e: unknown) => e instanceof VideoPendingError && e.inputsChanged);
  await assert.rejects(rerun(), /No new order/);
  assert.deepEqual(calls, ['POST https://studio.example/v1/videos', ...Array(2).fill('GET https://studio.example/v1/videos/job')]);
});

test('a lost submission response keeps the guarded execution pending after restart', async t => {
  const { calls, responses, run, current } = await fixture(t);
  responses.push(new Error('connection lost'));
  await assert.rejects(run(), /connection lost/);
  await assert.rejects(run(), /result is unknown/);
  assert.equal((await current()).videoOrders?.length ?? 0, 0);
  assert.equal(calls.length, 1);
});

test('two channels with the same endpoint, key, and task ID keep independent orders', async t => {
  const { service, calls, run, responses, store, project, canvas, node, executor, current } = await fixture(t);
  await service.upsertProvider({ id: 'second', kind: 'openai-compatible', baseUrl: generic.baseUrl, apiKey });
  const other = await store.addNode(project.id, canvas.id, { type: 'video', data: { ...node.data, providerId: 'second' } });
  responses.push(Response.json({ id: 'job', status: 'unknown' }), Response.json({ id: 'job', status: 'unknown' }));
  await assert.rejects(run(), /Unknown/);
  await assert.rejects(executor().runNode(project.id, canvas.id, other.node.id), /Unknown/);
  const [one, two] = (await current()).videoOrders!;
  assert.notEqual(one.accountHash, two.accountHash);
  responses.push(Response.json({ id: 'job', status: 'completed' }), new Response(mp4));
  assert.equal((await executor().recoverVideoOrder(project.id, two.id)).status, 'saved');
  assert.deepEqual((await current()).videoOrders!.map(o => [o.take.providerId, o.status]), [[providerId, 'pending'], ['second', 'saved']]);
  assert.equal(calls.length, 4);
});

for (const failedDuringRecovery of [false, true]) {
  test('same service releases a terminal task after ' + (failedDuringRecovery ? 'recovery' : 'initial polling'), async t => {
    const { service, store, project, canvas, node, calls, responses, current, order } = await fixture(t);
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const retry = () => executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId, idempotencyKey: 'retry' });
    responses.push(Response.json({ id: 'old', status: failedDuringRecovery ? 'unknown' : 'queued' }),
      Response.json({ id: 'old', status: 'failed' }));
    if (failedDuringRecovery) {
      await assert.rejects(retry(), /Unknown/);
      assert.equal((await executor.recoverVideoOrder(project.id, (await order()).id)).status, 'failed');
    } else {
      await assert.rejects(retry(), /Compatible video failed/);
    }
    assert.equal((await order()).status, 'failed');
    responses.push(Response.json({ id: 'new', status: 'completed' }), new Response(mp4));
    assert.equal((await retry()).job.status, 'completed');
    await assert.rejects(retry(), /already completed/);
    assert.deepEqual((await current()).videoOrders!.map(o => [o.taskId, o.status]), [['old', 'failed'], ['new', 'saved']]);
    assert.deepEqual(calls.map(c => c.split(' ')[0]), ['POST', 'GET', 'POST', 'GET']);
  });
}

test('a gateway replay of a failed task ID leaves no orphaned guarded claim', async t => {
  const { service, store, project, canvas, node, responses, calls } = await fixture(t);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const run = (idempotencyKey: string) => executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId, idempotencyKey });
  responses.push(Response.json({ id: 'old', status: 'failed' }), Response.json({ id: 'old', status: 'failed' }),
    Response.json({ id: 'new', status: 'completed' }), new Response(mp4));
  await assert.rejects(run('first'), /Compatible video failed/);
  await assert.rejects(run('retry'), /Video order already recorded/);
  assert.equal((await run('retry')).job.status, 'completed');
  assert.deepEqual(calls.map(c => c.split(' ')[0]), ['POST', 'POST', 'POST', 'GET']);
});

for (const locked of [true, false]) {
  test('recovery reports ' + (locked ? 'a locked desktop keychain' : 'an unreadable saved key') + ' before lookup', async t => {
    const { service, run, order, calls, responses } = await fixture(t);
    responses.push(Response.json({ id: 'pending', status: 'unknown' }));
    await assert.rejects(run(), /Unknown/);
    const values = new Map<string, string>();
    let breakKey = false;
    const target = new ProviderService(service.configPath, async (operation, value) => {
      if (breakKey && (locked || value === 'sealed-0')) throw new Error('unreadable');
      if (operation === 'seal') {
        const id = 'sealed-' + values.size;
        values.set(id, value);
        return id;
      }
      return values.get(value)!;
    });
    await target.listProviders();
    breakKey = true;
    await assert.rejects(target.recoverVideo(await order(), async () => assert.fail('unchanged receipt')),
      locked ? { code: 'KEYCHAIN_UNAVAILABLE' } : /Cannot read the saved key for "custom-studio"/);
    assert.equal(calls.length, 1);
    assert.equal((await order()).status, 'pending');
  });
}
