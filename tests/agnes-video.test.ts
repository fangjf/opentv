import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { getAllowedResolutions, reconcileNodeParamsForModel } from '../shared/model-capabilities.ts';
import { estimateModelSeconds } from '../shared/model-presentation.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { listCompatibleModels } from '../server/providers/compatible.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';

const providerId = 'custom-studio';
const cn = 'https://api.agnes-ai.cn/v1';
const international = 'https://apihub.agnes-ai.com/v1';
const model = 'agnes-video-2.5';
const flash = 'agnes-video-2.5-flash';
const preview = 'agnes-video-3.0-preview';
const request = { providerId, requiredProviderId: providerId, model, prompt: 'Ocean waves' };
const key = 'fixture-credential';
const file = 'https://media.example/clip.mp4?signature=private';
const queued = () => Response.json({ id: 'task1', task_id: 'task1', video_id: 'video/1', status: 'queued' });
const done = () => Response.json({ status: 'completed', url: file });
const mp4 = execFileSync((await resolveMediaBinaries()).ffmpeg!, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
]);

async function setup(t: TestContext, baseUrl = cn, responses: Response[] = [], apiBase = baseUrl) {
  const root = await mkdtemp(join(tmpdir(), 'opentv-agnes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(join(root, 'config.json'));
  const calls: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit = {}) => {
    if (String(url) === apiBase + '/models') {
      const ids = [model, flash, preview, 'agnes-image-2.5-flash', 'agnes-3.0-flash', 'video-chat', model + '-other'];
      return Response.json({ data: ids.map(id => ({ id })) });
    }
    calls.push({ url: String(url), method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization'),
      body: init.body && JSON.parse(String(init.body)) });
    return responses.shift() ?? Response.json({}, { status: 400 });
  });
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: providerId, kind: 'openai-compatible', name: 'Studio', baseUrl: baseUrl + '/', apiKey: key });
  return { service, calls, root };
}

test('identifies only documented Agnes video IDs on the official catalog', async t => {
  const { service } = await setup(t);
  const rows = await service.listModels({ providerId });
  assert.deepEqual(rows.map(m => m.modality), ['video', 'video', 'video', 'image', 'text', 'text', 'video']);
  assert.equal(rows.at(-1)?.available, false);
  assert.deepEqual(rows[1].capabilities?.resolutions, ['720p']);
  assert.deepEqual(rows[2].capabilities?.resolutions, ['1080p']);
  assert.deepEqual(rows[0].supportedModes, ['text-to-video']);
});

async function checkCanvasRun(t: TestContext, baseUrl: string, apiBase = baseUrl) {
  const { service, root, calls } = await setup(t, baseUrl, [queued(), done(), new Response(mp4)], apiBase);
  const rows = await service.listModels({ providerId, refresh: true });
  assert.equal(rows.find(row => row.id === model)?.compatible?.protocol, 'agnes-video');
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Coast' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model, providerId, prompt: request.prompt, mode: 'text-to-video', aspectRatio: '9:16', durationSec: 5, resolution: '720p',
  } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
  assert.deepEqual(calls.map(c => [c.method, c.url, c.auth]), [
    ['POST', apiBase + '/videos', 'Bearer ' + key],
    ['GET', new URL(baseUrl).origin + '/agnesapi?video_id=video%2F1&model_name=' + model, 'Bearer ' + key],
    ['GET', file, null],
  ]);
  assert.deepEqual(calls[0].body, { model, prompt: request.prompt, mode: 'text', size: '720P', aspect_ratio: '9:16', seconds: '5' });
  const saved = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
  assert.equal(saved.data.status, 'completed');
  const asset = saved.data.outputAssets![0];
  assert.equal(asset.kind, 'video');
  assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(project.id, asset.relativePath)), mp4);
}

for (const endpoint of [cn, international]) {
  const origin = new URL(endpoint).origin;
  test(`sync and generation use the v1 API when configured with ${origin}`, t => checkCanvasRun(t, origin, endpoint));
  test(`canvas polls by video_id at ${endpoint} and saves the MP4 without forwarding the key`, t => checkCanvasRun(t, endpoint));
}

test('an identical model name on a relay cannot dispatch to Agnes', async t => {
  const { service, calls } = await setup(t, 'https://relay.example/v1');
  assert.equal((await service.listModels({ providerId }))[0].available, false);
  await assert.rejects(service.generateVideo(request), /does not support|unavailable|不可用/);
  assert.deepEqual(calls, []);
});

test('saved Agnes video entries without categories can open in the model picker', async t => {
  const { service } = await setup(t);
  const saved = JSON.parse('{"id":"agnes-video-2.5","name":"My Video","displayName":"My Video","modality":"video"}');
  await service.upsertProvider({ id: providerId, customModels: [saved] });
  const [row] = await service.listModels({ providerId });
  assert.equal(row.id, model);
  assert.equal(estimateModelSeconds(row), 60);
  assert.deepEqual(row.categories, ['TEXT-TO-VIDEO']);
  assert.deepEqual(row.supportedModes, ['text-to-video']);

  await service.upsertProvider({ id: providerId, customModels: [{ ...saved, categories: ['TEXT-TO-VIDEO', 'FAST'] }] });
  const [custom] = await service.listModels({ providerId });
  assert.deepEqual(custom.categories, ['TEXT-TO-VIDEO', 'FAST']);
});

test('manual model types take priority even if the ID is unchanged after a sync', async t => {
  await setup(t);
  const options = { providerId, apiKey: key, baseUrl: cn };
  const [row] = await listCompatibleModels(options);
  const [text] = await listCompatibleModels({ ...options, customModels: [{ ...row, compatible: undefined, modality: 'text' }] });
  assert.equal(text.modality, 'text');
  const [video] = await listCompatibleModels({ ...options, customModels: [{ ...row, compatible: undefined, modality: 'video' }] });
  assert.equal(video.modality, 'video');
});

test('rejects unsupported controls and cancelled runs before claiming dispatch', async t => {
  const { service, calls } = await setup(t);
  let dispatched = 0;
  const beforeDispatch = async () => { dispatched++; };
  for (const input of [
    { aspectRatio: '16:9', resolution: '1K' }, { duration: 3 }, { duration: 13 }, { resolution: '1280x720' }, { model: flash, resolution: '1080p' },
    { model: preview, resolution: '720p' }, { aspectRatio: '7:3' }, { prompt: '' },
    { extraParams: { seed: 1.5 } }, { extraParams: { negative_prompt: 'fog' } },
  ]) {
    await assert.rejects(service.generateVideo({ ...request, beforeDispatch, ...input }), /Agnes/);
  }
  assert.equal(dispatched, 0);
  await assert.rejects(service.generateVideo({ ...request, beforeDispatch: async () => { throw new Error('stale'); } }), /stale/);
  assert.deepEqual(calls, []);
});

test('polling backs off on rate limits without submitting another job or crossing regions', async t => {
  const { service, calls } = await setup(t, cn, [queued(), new Response(null, { status: 429 }), done(), new Response(mp4)]);
  const result = await service.generateVideo({ ...request, model: flash, duration: 12, extraParams: { seed: 0 } });
  assert.equal(result.predictionId, 'video/1');
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET', 'GET']);
  assert.equal(calls[0].url, cn + '/videos');
  assert.deepEqual(calls[0].body, { model: flash, prompt: request.prompt, mode: 'text', seconds: '12', size: '720P', aspect_ratio: '16:9', seed: 0 });
  assert.equal(calls[1].url, 'https://api.agnes-ai.cn/agnesapi?video_id=video%2F1&model_name=' + flash);
  assert.equal(calls[1].url, calls[2].url);
});

test('an interrupted lookup body retries the same video_id without a second submission', async t => {
  const interrupted = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"status":'));
      controller.error(new TypeError('terminated', { cause: new Error('socket closed') }));
    },
  }));
  const { service, calls } = await setup(t, cn, [queued(), interrupted, done(), new Response(mp4)]);
  const result = await service.generateVideo(request);
  assert.equal(result.predictionId, 'video/1');
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET', 'GET']);
  assert.equal(calls[1].url, calls[2].url);
});

test('malformed lookup JSON and unknown statuses fail without another request', async t => {
  const { service, calls } = await setup(t, cn, [queued(), new Response('{'), queued(), Response.json({ status: 'other' })]);
  await assert.rejects(service.generateVideo(request), /Invalid Agnes video response/);
  await assert.rejects(service.generateVideo(request), /Unknown Agnes video status/);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'POST', 'GET']);
});

for (const status of ['pending', 'in_progress']) {
  test(`Preview ${status}: stopping and retrying with the same key reuses the accepted video_id`, async t => {
    const pending = Response.json({ status, progress: 35 });
    const { service, calls } = await setup(t, cn, [queued(), pending, done(), new Response(mp4)]);
    const controller = new AbortController();
    const input = { ...request, idempotencyKey: 'take-1', model: preview };
    const progress: number[] = [];
    await assert.rejects(service.generateVideo({ ...input, signal: controller.signal,
      onProgressUpdate: value => { progress.push(value); controller.abort(); },
    }), { name: 'AbortError' });
    assert.deepEqual(progress, [35]);
    await service.generateVideo(input);
    assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET', 'GET']);
    assert.deepEqual(calls[0].body, { model: preview, prompt: request.prompt, mode: 'text', seconds: '5', size: '1080P', aspect_ratio: '16:9' });
    assert.equal(calls[1].url, calls[2].url);
  });
}

test('only a rejected submission rolls back dispatch, and error messages omit private response data', async t => {
  const denial = () => Response.json({ error: key }, { status: 403 });
  const { service, calls } = await setup(t, cn, [denial(), queued(), denial(), queued(), Response.json({ status: 'failed', error: file })]);
  let rejected = 0, terminal = 0;
  const run = () => service.generateVideo({ ...request, onDispatchRejected: () => rejected++, onTerminalError: () => terminal++ });
  await assert.rejects(run(), { message: 'Agnes video submission failed (HTTP 403).' });
  await assert.rejects(run(), { message: 'Agnes video lookup failed (HTTP 403).' });
  await assert.rejects(run(), { message: 'Agnes video generation failed.' });
  assert.deepEqual([rejected, terminal, calls.length], [1, 1, 5]);
});

test('rejects missing video IDs, mismatched jobs, unsafe URLs and invalid MP4 files', async t => {
  const { service, calls } = await setup(t, cn, [
    Response.json({ id: 'task1', task_id: 'task1' }),
    queued(), Response.json({ video_id: 'other', status: 'completed', url: file }),
    queued(), Response.json({ status: 'completed', url: 'https://user:pass@media.example/video.mp4' }),
    queued(), done(), new Response('not a video'),
  ]);
  await assert.rejects(service.generateVideo(request), /video_id/);
  await assert.rejects(service.generateVideo(request), /Mismatched/);
  await assert.rejects(service.generateVideo(request), /Invalid Agnes video URL/);
  await assert.rejects(service.generateVideo(request), /invalid video/i);
  assert.equal(calls.filter(c => c.url === file).length, 1);
});

test('a missing Agnes submission receipt cannot create a second order with the same key', async t => {
  const { service, calls } = await setup(t, cn, [new Response('{')]);
  const input = { ...request, idempotencyKey: 'uncertain' };
  await assert.rejects(service.generateVideo(input), /Invalid Agnes/);
  await assert.rejects(service.generateVideo(input), /outcome unknown/);
  assert.deepEqual(calls.map(c => c.method), ['POST']);
});

test('Preview resolves omitted canvas resolution to 1080p before submission', async t => {
  const { service, root, calls } = await setup(t, cn, [queued(), done(), new Response(mp4)]);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Preview' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model: preview, providerId, prompt: 'Waves', mode: 'text-to-video', aspectRatio: '16:9', durationSec: 5,
  } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const availability = evaluateCanvasNodeAvailability({
    node, models: await service.listModels({ providerId }), providers: await service.listProviders(),
    accountStatus: null, modelsLoaded: true, modelWarnings: [], forExecution: true, isZh: false,
  });
  assert.ok(availability.ready && availability.videoSpec);
  assert.deepEqual(availability.videoSpec, { durationSec: 5, resolution: '1080p' });
  const loading = evaluateCanvasNodeAvailability({
    node, models: [], providers: await service.listProviders(),
    accountStatus: null, modelsLoaded: false, modelWarnings: [], forExecution: true, isZh: false,
  });
  assert.ok(loading.ready);
  assert.deepEqual(loading.videoSpec, availability.videoSpec);
  await executor.runNode(project.id, canvas.id, node.id, {
    requiredProviderId: providerId, expectedVideoSpecs: { [node.id]: availability.videoSpec },
  });
  assert.equal((calls[0].body as { size: string }).size, '1080P');
  const saved = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
  assert.equal(saved.data.resolution, '1080p');
  assert.equal(saved.data.takeHistory?.at(-1)?.resolution, '1080p');
});

test('Agnes 2.5 accepts 1K only for square clips through the picker, preflight and sender', async t => {
  const { service, root, calls } = await setup(t, cn, [queued(), done(), new Response(mp4)]);
  const [regular, fast, previewModel] = await service.listModels({ providerId });
  assert.ok(getAllowedResolutions('video', regular, '1:1').includes('1K'));
  for (const entry of [fast, previewModel]) assert.ok(!getAllowedResolutions('video', entry, '1:1').includes('1K'));
  const square = { aspectRatio: '1:1' as const, resolution: '1K', durationSec: 5 };
  assert.equal(reconcileNodeParamsForModel('video', square, regular).resolution, undefined);
  assert.equal(reconcileNodeParamsForModel('video', { ...square, aspectRatio: '16:9' }, regular).resolution, '720p');
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Square' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model, providerId, prompt: 'Waves', mode: 'text-to-video', ...square,
  } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
  assert.equal((calls[0].body as { size: string }).size, '1K');
});

test('a failed catalog only permits an exact pinned native model or manually declared video', async t => {
  const { service } = await setup(t);
  const relay = 'relay';
  const generic = { id: 'clip', name: 'Clip', displayName: 'Clip', providerId: relay, providerKind: 'openai-compatible',
    modality: 'video', categories: ['TEXT-TO-VIDEO'], costTier: 'standard' } as const;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    calls.push(String(url));
    return Response.json({}, { status: 503 });
  });
  await service.upsertProvider({ id: providerId, apiKey: 'offline-test' });
  await service.upsertProvider({ id: relay, name: 'Relay', kind: 'openai-compatible', baseUrl: 'https://relay.example/v1',
    apiKey: 'offline-test', customModels: [{ ...generic, categories: [] }] });
  const resolve = (id: string, channel = providerId) => service.resolveModel(id, 'video', channel, undefined, true);
  const native = (await resolve(preview)).model;
  assert.equal(native.compatible?.protocol, 'agnes-video');
  assert.equal(native.capabilities?.defaultResolution, '1080p');
  assert.equal((await resolve('clip', relay)).model.compatible?.protocol, 'openai-videos');
  await assert.rejects(resolve('unknown', relay));
  await assert.rejects(resolve('agnes-video-unknown'));
  await service.upsertProvider({ id: providerId, customModels: [
    { ...generic, providerId, categories: [], id: model, available: false },
    { ...generic, providerId, categories: [], id: preview, modality: 'text' },
  ] });
  await assert.rejects(resolve(model));
  await assert.rejects(resolve(preview));
  assert.ok(calls.length >= 2 && calls.every(url => url.endsWith('/models')));
});

test('a stale audio toggle is omitted from silent Agnes orders', async t => {
  const { service, calls } = await setup(t, cn, [queued(), done(), new Response(mp4)]);
  await service.generateVideo({ ...request, generateAudio: true });
  assert.deepEqual(calls[0].body, { model, prompt: request.prompt, mode: 'text', seconds: '5', size: '720P', aspect_ratio: '16:9' });
});

test('Agnes releases non-success response streams on submit, lookup and download', async t => {
  let cancelled = 0;
  const denial = () => new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 403 });
  const { service } = await setup(t, cn, [denial(), queued(), denial(), queued(), done(), denial()]);
  for (const step of ['submission', 'lookup', 'download']) {
    await assert.rejects(service.generateVideo(request), new RegExp(step + ' failed'));
  }
  assert.equal(cancelled, 3);
});
