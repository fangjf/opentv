import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { syncDestination, syncEndpoint } from '../shared/sync-lipsync.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { videoChannelHash } from '../server/providers/video-submission.ts';
import { generateSyncVideo, lookupSyncVideo } from '../server/providers/lipsync.ts';
import { configureCompatibleProxy, listCompatibleModels, testCompatibleConnection } from '../server/providers/compatible.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { lipsyncModel } from '../web/src/components/canvas/nodeModeSelection.ts';
import { makeValidWav } from './fixtures/media.ts';

const providerId = 'studio';
const model = 'sync-3';
const protocol = 'sync-lipsync';
const baseUrl = 'https://studio.invalid/team/v2/';
const apiKey = 'fixture';
const manual = { id: model, providerId, providerKind: 'openai-compatible', modality: 'video', name: model,
  displayName: model, categories: [], costTier: 'standard', compatible: { source: 'manual', protocol, declared: { protocol } } } as const;
const channel = { providerId, baseUrl, customModels: [{ ...manual, categories: [] }] };
const [descriptor] = compatibleCatalog(channel, new Map());
const { ffmpeg } = await resolveMediaBinaries();
assert.ok(ffmpeg);
const video = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=128x128:d=2',
  '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
const output = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=128x128:d=1',
  '-f', 'lavfi', '-i', 'sine=d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
const audio = makeValidWav(1);
const outputUrl = 'https://8.8.8.8/result?signature=private';

test('Sync requires an explicit gateway declaration, exact endpoint and compatible limits', () => {
  assert.deepEqual(descriptor.supportedModes, ['lipsync']);
  assert.equal(syncEndpoint('https://studio.invalid/team'), baseUrl.slice(0, -1));
  for (const url of ['https://user@studio.invalid', 'https://studio.invalid/?', 'http://studio.invalid',
    'https://studio.invalid/v1', 'https://studio.invalid/#', 'https://api.sync.so/proxy']) assert.equal(syncEndpoint(url), undefined);
  const rows = (props: object) => readCompatibleCatalog([{ id: model, modality: 'video', ...props }]);
  const [plain] = compatibleCatalog({ providerId, baseUrl }, rows({ supported_modes: ['lipsync'], capabilities: { audio_output: true } }));
  assert.equal(plain.available, false);
  assert.deepEqual(compatibleCatalog({ providerId, baseUrl }, rows({ protocol }))[0].supportedModes, ['lipsync']);
  for (const claim of [{ enabled: false }, { protocol: 'openai-videos' }, { modality: 'audio' },
    { supported_modes: ['text-to-video'] }, { capabilities: { max_input_videos: 0 } }, { capabilities: { max_input_audios: 0 } }]) {
    assert.equal(compatibleCatalog(channel, rows(claim))[0].available, false);
  }
  const other = { ...descriptor, id: 'second' };
  const provider = { id: providerId, kind: 'openai-compatible', name: 'Studio', enabled: true, hasApiKey: true, baseUrl } as const;
  const data = { label: 'Clip', takeHistory: [{ id: 'take', createdAt: '', modelId: other.id, mode: 'lipsync', providerId, prompt: '' }] };
  assert.equal(lipsyncModel(provider, data, [descriptor, other]), other);
  assert.equal(lipsyncModel(provider, data, [descriptor, { ...other, available: false }]), descriptor);
  assert.equal(lipsyncModel({ ...provider, id: 'another' }, data, [descriptor]), undefined);
});

test('direct discovery and connection probe use only the Sync model list and its dedicated header', async t => {
  const opts = { providerId, baseUrl: 'https://api.sync.so', apiKey };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('x-api-key'), apiKey);
    assert.equal(new Headers(init.headers).has('authorization'), false);
    return Response.json([{ name: model }, { name: 'react-1' }]);
  });
  assert.equal((await testCompatibleConnection(opts)).ok, true);
  const models = await listCompatibleModels(opts);
  assert.deepEqual(models.filter(m => m.available !== false).map(m => m.id), [model]);
  assert.equal(models[0].compatible?.protocol, protocol);
  assert.deepEqual(calls, ['https://api.sync.so/v2/models', 'https://api.sync.so/v2/models']);
  assert.equal((await listCompatibleModels({ ...channel, ...opts, apiKey: undefined }))[0].available, false);
  assert.equal(calls.length, 2);
});

async function setup(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(path.join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  const provider = await service.upsertProvider({ id: providerId, baseUrl, apiKey, customModels: channel.customModels });
  const syncBinding = syncDestination(provider, descriptor)!.binding;
  const file = path.join(dir, 'clip.mp4');
  const voice = path.join(dir, 'voice.wav');
  await writeFile(file, video);
  await writeFile(voice, audio);
  const calls: string[] = [];
  const state = { keys: [] as string[], status: 'COMPLETED', outputUrl, id: 'job_1', http: 200, dispatches: 0, downloads: 0, output };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === outputUrl) {
      state.downloads++;
      assert.equal(init.headers, undefined);
      assert.ok('dispatcher' in init && init.dispatcher);
      assert.equal(init.redirect, 'error');
      init.signal?.throwIfAborted();
      return new Response(new Uint8Array(state.output));
    }
    if (url.endsWith('/models')) return Response.json({ data: [] });
    calls.push(init.method + ' ' + url);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-api-key'), apiKey);
    assert.equal(headers.has('authorization'), false);
    assert.equal(init.redirect, 'error');
    if (init.method === 'POST') {
      const body = init.body as FormData;
      assert.deepEqual([...body.keys()], ['model', 'options', 'video', 'audio']);
      assert.equal(body.get('model'), model);
      assert.deepEqual(JSON.parse(String(body.get('options'))), { sync_mode: 'trim' });
      assert.equal((body.get('audio') as File).size, audio.length);
      assert.equal((body.get('video') as File).name, 'video.mp4');
      state.keys.push(headers.get('Idempotency-Key')!);
      assert.match(headers.get('Idempotency-Key')!, /^[0-9a-f]{64}$/);
      return Response.json({ id: state.id, status: 'PENDING' }, { status: state.http });
    }
    return Response.json({ id: 'job_1', status: state.status, outputUrl: state.outputUrl });
  });
  const req = { model, providerId, mode: 'lipsync', syncBinding, prompt: '', video: file, audio: voice, idempotencyKey: 'one',
    beforeDispatch: async () => { state.dispatches++; } };
  return { dir, service, state, calls, req };
}

test('workflow persists one confirmed order with actual shorter duration and both input roles', async t => {
  const { dir, service, state, calls, req } = await setup(t);
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Clip' });
  const inputAssets = [
    await store.saveAssetBuffer(project.id, { buffer: video, kind: 'video', filename: 'clip.mp4' }),
    await store.saveAssetBuffer(project.id, { buffer: audio, kind: 'audio', filename: 'voice.wav' }),
  ];
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: { model, providerId, mode: 'lipsync', inputAssets } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id), /Confirm/);
  assert.equal(calls.length, 0);
  await executor.runNode(project.id, canvas.id, node.id, {
    expectedVideoSpecs: { [node.id]: { durationSec: 5, resolution: '720p', syncBinding: req.syncBinding } },
  });
  assert.deepEqual(calls, ['POST ' + baseUrl + 'generate', 'GET ' + baseUrl + 'generate/job_1']);
  const order = (await store.getProject(project.id)).videoOrders!.at(-1)!;
  assert.deepEqual(order.compatible, { protocol, providerId });
  assert.equal(order.take.durationSec, 1);
  assert.equal(order.status, 'saved');
  assert.match(order.inputKey!, /audio/);
  assert.match(order.inputKey!, /video/);
  assert.equal(state.downloads, 1);
  for (const status of ['PENDING', 'PROCESSING']) {
    state.status = status;
    assert.equal(await service.recoverVideo({ ...order, status: 'pending' }, async () => {}), undefined);
  }
  assert.equal(calls.filter(c => c.startsWith('POST')).length, 1);
  await service.upsertProvider({ id: providerId, baseUrl: 'https://new.invalid/v2', apiKey: 'other' });
  await assert.rejects(service.recoverVideo(order, async () => {}));
  assert.equal(calls.length, 4);
});

test('no dispatch for invalid input, stale confirmation, missing consent or cancellation', async t => {
  const { service, state, calls, req } = await setup(t);
  for (const patch of [{ syncBinding: undefined }, { syncBinding: 'stale' }, { audio: undefined }, { video: undefined },
    { video: 'https://studio.invalid/video' }, { audio: req.video }, { video: req.audio }, { signal: AbortSignal.abort() }]) {
    await assert.rejects(service.generateVideo({ ...req, ...patch }));
  }
  assert.equal(state.dispatches, 0);
  assert.equal(calls.length, 0);
});

test('accepted orders only poll after failed downloads or invalid output and NO_OP never returns the original', async t => {
  const { service, state, calls, req } = await setup(t);
  state.outputUrl = 'https://127.0.0.1/clip';
  await assert.rejects(service.generateVideo(req), /output unavailable/);
  assert.equal(state.downloads, 0);
  state.outputUrl = outputUrl;
  state.output = video;
  await assert.rejects(service.generateVideo(req), /output unavailable/);
  state.status = 'NO_OP';
  await assert.rejects(service.generateVideo(req), /NO_OP/);
  assert.equal(state.downloads, 1);
  assert.equal(state.dispatches, 1);
  assert.equal(calls.filter(c => c.startsWith('POST')).length, 1);
});

test('a service change during local validation invalidates the confirmation before POST', async t => {
  const { service, state, calls, req } = await setup(t);
  const providers = await service.listProviders();
  t.mock.method(service, 'listProviders', async () => providers.map(p => ({ ...p, updatedAt: 'changed' })));
  await assert.rejects(service.generateVideo(req), /Confirm/);
  assert.equal(state.dispatches, 0);
  assert.equal(calls.length, 0);
});

test('ambiguous submission or malformed ID never replays the paid POST', async t => {
  const { service, state, calls, req } = await setup(t);
  for (const http of [404, 503, 200]) {
    state.http = http;
    state.id = '../other';
    const run = () => service.generateVideo({ ...req, idempotencyKey: 'retry-' + http });
    await assert.rejects(run(), /not confirmed/);
    await assert.rejects(run(), /outcome unknown/);
  }
  assert.equal(calls.length, 3);
  assert.equal(state.dispatches, 3);
});

for (const prefix of ['/team/v1', '/team']) test('manual Sync model preserves gateway discovery at ' + prefix, async t => {
  const baseUrl = 'https://gateway.invalid' + prefix;
  const opts = { ...channel, baseUrl, apiKey, forceRefresh: true };
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    requests.push([url, init.method, headers.get('authorization'), headers.get('x-api-key'), init.redirect]);
    return Response.json({ data: [{ id: 'chat-a', modality: 'text' }] });
  });
  const probe = await testCompatibleConnection(opts);
  const models = await listCompatibleModels(opts);
  const expected = [baseUrl + '/models', 'GET', 'Bearer ' + apiKey, null, 'error'];
  assert.deepEqual(requests, [expected, expected]);
  assert.ok(probe.ok);
  assert.ok(models.some(m => m.id === 'chat-a' && m.available !== false));
});

test('a manual Sync entry cannot suppress an unauthenticated gateway text catalog', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push([url, headers.has('authorization'), headers.has('x-api-key')]);
    return Response.json({ data: [{ id: 'free-chat', modality: 'text' }] });
  });
  const models = await listCompatibleModels({ ...channel, apiKey: undefined });
  assert.equal(models.find(m => m.id === model)?.available, false);
  assert.ok(models.some(m => m.id === 'free-chat' && m.available !== false));
  assert.deepEqual(calls, [[baseUrl + 'models', false, false]]);
});

test('a gateway returning a Sync array cannot enable undeclared video senders', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push([url, headers.get('authorization'), headers.has('x-api-key')]);
    return Response.json([{ name: 'undeclared' }, { name: model }]);
  });
  const models = await listCompatibleModels({ ...channel, apiKey, forceRefresh: true });
  assert.equal(models.some(m => m.compatible?.protocol === 'openai-videos'), false);
  assert.deepEqual(calls, [[baseUrl + 'models', 'Bearer ' + apiKey, false]]);
  assert.equal(models.find(m => m.id === model)?.compatible?.protocol, protocol);
});

for (const status of ['FAILED', 'REJECTED', 'NO_OP']) test('recovery records a node error for Sync ' + status, async t => {
  const { dir, service, state, calls } = await setup(t);
  state.status = status;
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Recovery' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: { model, providerId, mode: 'lipsync' } });
  await store.addProjectCost(project.id, 0, {
    id: 'order', taskId: state.id, canvasId: canvas.id, nodeId: node.id, compatible: { providerId, protocol },
    accountHash: videoChannelHash(providerId, protocol, baseUrl, apiKey), status: 'pending',
    take: { id: 'take', createdAt: '', modelId: model, mode: 'lipsync', providerId, prompt: '' },
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const result = await executor.recoverVideoOrder(project.id, 'order');
  assert.equal(result.status, 'failed');
  assert.equal((await store.getProject(project.id)).videoOrders?.[0].status, 'failed');
  const data = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!.data;
  assert.equal(data.status, 'error');
  assert.match(data.errorMessage!, status === 'NO_OP' ? /NO_OP/ : /failed|rejected/i);
  assert.deepEqual(calls, ['GET ' + baseUrl + 'generate/job_1']);
  assert.equal(state.downloads, 0);
});

test('Sync downloads use the configured proxy with no credentials and block private targets', async t => {
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.invalid' });
  t.after(() => configureCompatibleProxy({}));
  const publicUrl = 'https://cdn.invalid/result?signature=private';
  let target = publicUrl;
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit & { dispatcher?: unknown }) => {
    if (url === baseUrl + 'generate/job') return Response.json({ id: 'job', status: 'COMPLETED', outputUrl: target });
    downloads++;
    assert.equal(String(url), target);
    assert.ok(init.dispatcher);
    assert.equal(init.redirect, 'error');
    assert.deepEqual([...new Headers(init.headers).keys()], []);
    return new Response(new Uint8Array(output));
  });
  const run = () => lookupSyncVideo({ baseUrl, apiKey, model, signal: new AbortController().signal,
    once: true, update: async () => {} }, 'job', ffmpeg!, 1);
  assert.deepEqual(await run(), output);
  for (target of ['http://8.8.8.8/clip', 'https://localhost/', 'https://10.0.0.1/', 'https://[::1]/',
    'https://[fc00::1]/', 'https://user@8.8.8.8/', 'https://127.1/']) await assert.rejects(run(), /output unavailable/);
  assert.equal(downloads, 1);
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.invalid', NO_PROXY: '8.8.8.8:443' });
  target = outputUrl;
  assert.deepEqual(await run(), output);
  assert.equal(downloads, 2);
});

test('Sync validates extensions before file access and hides missing input paths', async t => {
  const { req, dir, calls } = await setup(t);
  for (const ext of ['.txt', '.mp4']) {
    await assert.rejects(generateSyncVideo({ ...req, baseUrl, descriptor, apiKey, video: path.join(dir, 'private' + ext) },
      new Map()), (error: Error) => {
      assert.doesNotMatch(error.message, /private|ENOENT/);
      assert.ok(!error.message.includes(dir));
      if (ext === '.txt') assert.match(error.message, /MP4/);
      return true;
    });
  }
  assert.equal(calls.length, 0);
});

test('Sync reports definite HTTP rejections without exposing response bodies', async t => {
  const { service, state, req } = await setup(t);
  let rejected = 0;
  for (const http of [400, 401, 402, 403, 413, 415, 422, 429]) {
    state.http = http;
    state.id = 'private-response';
    await assert.rejects(service.generateVideo({ ...req, onDispatchRejected: () => rejected++ }), (error: Error) => {
      assert.match(error.message, new RegExp('HTTP ' + http));
      assert.doesNotMatch(error.message, /private-response|not confirmed/);
      return true;
    });
  }
  assert.equal(rejected, 8);
});

for (const ext of ['mp3', 'm4a']) test('Sync accepts attached cover art in ' + ext, async t => {
  const { dir, req } = await setup(t);
  const file = path.join(dir, 'voice.' + ext);
  execFileSync(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1', '-f', 'lavfi', '-i', 'color=s=32x32:d=0.04',
    '-map', '0:a', '-map', '1:v', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic', file]);
  let sent = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (_url === outputUrl) return new Response(new Uint8Array(output));
    sent = init.method === 'POST';
    return Response.json({ id: 'job', status: 'COMPLETED', outputUrl });
  });
  await generateSyncVideo({ ...req, baseUrl, descriptor, apiKey, audio: file }, new Map());
  assert.equal(sent, true);
});

test('transport errors do not expose details or release the submission for retry', async t => {
  const { req } = await setup(t);
  let posts = 0;
  let rejected = 0;
  const tasks = new Map();
  t.mock.method(globalThis, 'fetch', async () => {
    posts++;
    throw new DOMException('private transport details', posts === 1 ? 'TimeoutError' : 'NetworkError');
  });
  for (const idempotencyKey of ['timeout', 'network']) {
    const send = () => generateSyncVideo({ ...req, baseUrl, apiKey, descriptor, idempotencyKey,
      onDispatchRejected: () => rejected++ }, tasks);
    await assert.rejects(send(), (error: Error) => {
      assert.match(error.message, /not confirmed/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    await assert.rejects(send(), /outcome unknown/);
  }
  assert.equal(rejected, 0);
  assert.equal(posts, 2);
});

for (const mode of ['lipsync', undefined]) test('a confirmed legacy node without a provider executes with mode ' + mode, async t => {
  const { dir, service, req, calls } = await setup(t);
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Imported' });
  const other = await service.upsertProvider({ id: 'second', baseUrl: 'https://other.invalid', apiKey,
    customModels: [{ ...channel.customModels[0], providerId: 'second' }] });
  const otherBinding = syncDestination(other, { ...descriptor, providerId: other.id })!.binding;
  const inputAssets = [
    await store.saveAssetBuffer(project.id, { buffer: video, kind: 'video', filename: 'clip.mp4' }),
    await store.saveAssetBuffer(project.id, { buffer: audio, kind: 'audio', filename: 'voice.wav' }),
  ];
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: { model, mode, inputAssets } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const run = (syncBinding: string) => executor.runNode(project.id, canvas.id, node.id, {
    expectedVideoSpecs: { [node.id]: { durationSec: 5, resolution: '720p', syncBinding } },
  });
  await assert.rejects(run('stale'), /Confirm the current Sync destination/);
  await assert.rejects(run(otherBinding.replace('other.invalid', 'changed.invalid')), /Confirm the current Sync destination/);
  assert.equal(calls.length, 0);
  const selected = mode ? baseUrl : 'https://other.invalid/v2/';
  await run(mode ? req.syncBinding : otherBinding);
  assert.deepEqual(calls, ['POST ' + selected + 'generate', 'GET ' + selected + 'generate/job_1']);
  const order = (await store.getProject(project.id)).videoOrders!.at(-1)!;
  assert.equal(order.status, 'saved');
  assert.equal(order.take.providerId, mode ? providerId : other.id);
});

test('a Sync download deadline offers recovery while an external cancellation keeps its reason', async t => {
  const { state } = await setup(t);
  const timeout = AbortSignal.timeout;
  const parent = new AbortController();
  const initial = { status: 'COMPLETED', outputUrl, id: state.id };
  const run = () => lookupSyncVideo({ baseUrl, model, apiKey, signal: parent.signal, once: true,
    update: async () => {} }, state.id, ffmpeg!, 1, initial);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 120_000) return timeout(ms);
    return AbortSignal.abort(new DOMException('internal timer', 'TimeoutError'));
  });
  await assert.rejects(run(), { message: 'Sync output unavailable or invalid. Check the existing task again.' });
  const cancelled = new Error('cancelled by user');
  parent.abort(cancelled);
  await assert.rejects(run(), reason => reason === cancelled);
});

test('first delivery and recovery retain a decodable Sync result with duration drift', async t => {
  const { service, req, state, calls } = await setup(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  state.output = execFileSync(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=2',
    '-f', 'lavfi', '-i', 'sine=d=2', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
  const result = await service.generateVideo(req);
  assert.deepEqual(result.outputs[0].buffer, state.output);
  const recovered = await service.recoverVideo({
    id: 'order', taskId: state.id, canvasId: 'canvas', nodeId: 'node', compatible: { providerId, protocol },
    accountHash: videoChannelHash(providerId, protocol, baseUrl, apiKey), status: 'succeeded',
    take: { id: 'take', createdAt: '', modelId: model, mode: 'lipsync', providerId, durationSec: 1, prompt: '' },
  }, async () => {});
  assert.deepEqual(recovered, state.output);
  assert.equal(calls.filter(call => call.startsWith('POST')).length, 1);
  assert.equal(state.downloads, 2);
  assert.ok(warnings.mock.callCount() >= 1);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(c => c.arguments)), /signature|studio.invalid|private/);
});

test('a long completed Sync result is not rejected by the input duration cap', async t => {
  const { state, req, service } = await setup(t);
  // A single sparse video frame models the final timestamp without a large fixture.
  state.output = execFileSync(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=1/3601:d=0.1',
    '-f', 'lavfi', '-i', 'sine=d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
  assert.deepEqual((await service.generateVideo(req)).outputs[0].buffer, state.output);
});

test('small Sync timing offsets are accepted without warnings', async t => {
  const { state, req, service } = await setup(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  state.output = execFileSync(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1.32',
    '-f', 'lavfi', '-i', 'sine=d=1.32', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
  assert.deepEqual((await service.generateVideo(req)).outputs[0].buffer, state.output);
  assert.equal(warnings.mock.callCount(), 0);
});

test('a trailing root dot still uses the direct Sync catalog, dedicated header and restrictions', async t => {
  const dotted = 'https://API.Sync.so./v2';
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    urls.push(url);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-api-key'), apiKey);
    assert.equal(headers.has('authorization'), false);
    assert.equal(init.redirect, 'error');
    return Response.json([{ name: model }, { name: 'other-video' }]);
  });
  const models = await listCompatibleModels({ providerId: 'dotted', baseUrl: dotted, apiKey });
  assert.deepEqual(urls, ['https://api.sync.so/v2/models']);
  assert.deepEqual(models.filter(m => m.available !== false).map(m => m.id), [model]);
  assert.equal(models[0].compatible?.protocol, protocol);
  assert.equal(syncEndpoint(dotted), 'https://api.sync.so/v2');
  assert.equal(syncEndpoint('https://api.sync.so.:8443'), undefined);
  assert.equal(syncEndpoint('https://api.sync.so./other'), undefined);
});

function failCleanup(t: TestContext, code: string) {
  const original = fs.rm;
  const options: Array<Parameters<typeof fs.rm>[1]> = [];
  const cleanup = t.mock.method(fs, 'rm', async (dir: string, opts: Parameters<typeof fs.rm>[1]) => {
    await original(dir, opts);
    if (path.basename(dir).startsWith('sync-media-')) {
      options.push(opts);
      throw Object.assign(new Error(code + ' C:\\Users\\private-user\\AppData\\Local\\Temp\\' + dir), { code });
    }
  });
  syncBuiltinESMExports();
  t.after(() => { cleanup.mock.restore(); syncBuiltinESMExports(); });
  return options;
}

for (const code of ['EBUSY', 'EPERM']) {
  test(code + ' on cleanup preserves the verified paid Sync video', async t => {
    const { state } = await setup(t);
    const options = failCleanup(t, code);
    const result = await lookupSyncVideo({ baseUrl, model, apiKey, signal: new AbortController().signal,
      once: true, update: async () => {} }, state.id, ffmpeg!, 1, { status: 'COMPLETED', outputUrl, id: state.id });
    assert.deepEqual(result, output);
    assert.equal(state.downloads, 1);
    assert.deepEqual(options, [{ recursive: true, force: true, maxRetries: 3 }]);
  });

  test(code + ' cannot mask a bad Sync input or expose the Windows user directory', async t => {
    const { req, calls } = await setup(t);
    const options = failCleanup(t, code);
    await writeFile(req.video, 'invalid');
    await assert.rejects(generateSyncVideo({ ...req, baseUrl, descriptor, apiKey }, new Map()), (error: Error) => {
      assert.doesNotMatch(error.message, /private-user|Users|sync-media-|EBUSY|EPERM/);
      assert.ok(!error.message.includes(tmpdir()));
      assert.match(error.message, /Invalid Sync video/);
      return true;
    });
    assert.equal(options.length, 1);
    assert.deepEqual(calls, []);
  });
}

test('Sync hides a path from temporary directory creation before inspecting inputs', async t => {
  const { req, calls } = await setup(t);
  const failure = t.mock.method(fs, 'mkdtemp', async () => { throw new Error('EPERM C:\\Users\\private-user\\Temp'); });
  syncBuiltinESMExports();
  t.after(() => { failure.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(generateSyncVideo({ ...req, baseUrl, descriptor, apiKey }, new Map()), (error: Error) => {
    assert.doesNotMatch(error.message, /private-user|Users|EPERM/);
    assert.match(error.message, /Sync video/);
    return true;
  });
  assert.deepEqual(calls, []);
});

for (const scenario of ['missing', 'stale', 'batch', 'continue on error', 'confirmed']) {
  test('workflow checks Sync consent before a paid video upstream: ' + scenario, async t => {
    const { dir, service, req, calls } = await setup(t);
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'Sync sequence' });
    const ids = [project.id, canvas.id] as const;
    const generate = { ...manual, id: 'generate', providerId: 'source', categories: [],
      compatible: { source: 'manual', protocol: 'openai-videos', declared: { protocol: 'openai-videos' } } } as const;
    await service.upsertProvider({ id: 'source', baseUrl: 'https://source.invalid/v1', apiKey,
      customModels: [{ ...generate, categories: [] }] });
    const { node: upstream } = await store.addNode(...ids, { type: 'video', data: {
      mode: 'text-to-video', model: generate.id, providerId: generate.providerId, prompt: 'Test',
    } });
    const voice = await store.saveAssetBuffer(project.id, { kind: 'audio', buffer: audio, filename: 'voice.wav' });
    const { node: lip } = await store.addNode(...ids, { type: 'video', data: {
      mode: 'lipsync', model, providerId, batchCount: scenario === 'batch' ? 2 : 1, inputAssets: [voice],
    } });
    await store.connectNodes(...ids, { source: upstream.id, target: lip.id });
    const adapter = createWorkflowProviderAdapter(service);
    const paid = t.mock.fn(async () => { throw new Error('Paid upstream invoked'); });
    const executor = new WorkflowExecutor(store, { ...adapter, generateVideo: paid });
    const syncBinding = scenario === 'missing' || scenario === 'continue on error' ? undefined :
      scenario === 'stale' ? req.syncBinding.replace('studio.invalid', 'old.invalid') : req.syncBinding;
    const run = (stopOnError: boolean) => executor.runWorkflow(...ids, { all: true, concurrency: 1, stopOnError,
      expectedVideoSpecs: { [lip.id]: { durationSec: 5, resolution: '720p', syncBinding } } });
    if (scenario === 'confirmed') {
      await assert.rejects(run(true), /Paid upstream invoked/);
      assert.equal(paid.mock.callCount(), 1);
    } else {
      await assert.rejects(run(scenario !== 'continue on error'), /Confirm the current Sync destination/);
      if (scenario === 'batch' || scenario === 'stale') await assert.rejects(run(false), /Confirm the current Sync destination/);
      assert.equal(paid.mock.callCount(), 0);
    }
    assert.deepEqual(calls, []);
  });
}

test('an unconfirmed Sync node blocks a paid voice track even before the audio exists', async t => {
  const { dir, service, calls } = await setup(t);
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Planned audio' });
  const ids = [project.id, canvas.id] as const;
  await service.upsertProvider({ id: 'speech', baseUrl: 'https://speech.invalid/v1', apiKey,
    customModels: [{ ...manual, id: 'tts-1', modality: 'audio', providerId: 'speech', categories: ['TEXT-TO-SPEECH'],
      compatible: { source: 'manual', protocol: 'openai-speech', declared: { protocol: 'openai-speech' } } }] });
  const { node: upstream } = await store.addNode(...ids, { type: 'audio', data: {
    mode: 'text-to-speech', model: 'tts-1', providerId: 'speech', prompt: 'Test', voiceId: 'alloy',
  } });
  const clip = await store.saveAssetBuffer(project.id, { kind: 'video', buffer: video, filename: 'clip.mp4' });
  const { node: lip } = await store.addNode(...ids, { type: 'video', data: { model, providerId, inputAssets: [clip] } });
  await store.connectNodes(...ids, { source: upstream.id, target: lip.id });
  const paid = t.mock.fn(async () => { throw new Error('Paid voice invoked'); });
  const executor = new WorkflowExecutor(store, { ...createWorkflowProviderAdapter(service), generateAudio: paid });
  await assert.rejects(executor.runWorkflow(...ids, { all: true }), /Confirm the current Sync destination/);
  assert.equal(paid.mock.callCount(), 0);
  assert.deepEqual(calls, []);
});

for (const scenario of ['missing Atlas input', 'bad Atlas video', 'missing Atlas key', 'missing confirmed Sync input']) {
  test('continue-on-error completes a healthy sibling with ' + scenario, async t => {
    const { dir, service, calls, req } = await setup(t);
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'Independent nodes' });
    const ids = [project.id, canvas.id] as const;
    const sync = scenario === 'missing confirmed Sync input';
    if (scenario !== 'missing Atlas key') await service.upsertProvider({ id: 'atlascloud', enabled: true, apiKey });
    const inputAssets = scenario.includes('input') ? [] : [
      await store.saveAssetBuffer(project.id, { kind: 'video', filename: 'clip.mp4',
        buffer: scenario === 'bad Atlas video' ? Buffer.from('bad') : video }),
      await store.saveAssetBuffer(project.id, { kind: 'audio', filename: 'voice.wav', buffer: audio }),
    ];
    const { node: broken } = await store.addNode(...ids, { type: 'video', data: {
      model: sync ? model : 'veed/lipsync', providerId: sync ? providerId : 'atlascloud', mode: 'lipsync', inputAssets,
    } });
    const { node: good } = await store.addNode(...ids, { type: 'text', data: { prompt: 'Healthy sibling' } });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const result = await executor.runWorkflow(...ids, { all: true, stopOnError: false, concurrency: 1,
      expectedVideoSpecs: sync ? { [broken.id]: { durationSec: 5, resolution: '720p', syncBinding: req.syncBinding } } : undefined });
    const healthy = result.canvas.nodes.find(n => n.id === good.id)!.data;
    assert.equal(healthy.status, 'completed');
    assert.equal(healthy.outputText, 'Healthy sibling');
    assert.notEqual(result.canvas.nodes.find(n => n.id === broken.id)!.data.status, 'completed');
    assert.deepEqual(calls, []);
  });
}

for (const stopOnError of [true, false]) for (const mode of ['text-to-video', undefined]) {
  test('Sync mode conflict blocks paid upstream with ' + (mode ?? 'unrecognized alias') + ', stopOnError=' + stopOnError, async t => {
    const { dir, service, calls } = await setup(t);
    const selected = mode ? model : 'studio-dub';
    if (!mode) await service.upsertProvider({ id: providerId, customModels: [{ ...manual, id: selected, categories: [] }] });
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'Wrong mode' });
    const ids = [project.id, canvas.id] as const;
    await service.upsertProvider({ id: 'writer', baseUrl: 'https://writer.invalid/v1', apiKey,
      customModels: [{ id: 'writer-model', providerId: 'writer', name: 'Writer', displayName: 'Writer',
        modality: 'text', providerKind: 'openai-compatible', categories: [], costTier: 'standard' }] });
    const { node: upstream } = await store.addNode(...ids, { type: 'text', data: {
      mode: 'llm', model: 'writer-model', providerId: 'writer', prompt: 'Test',
    } });
    const { node: target } = await store.addNode(...ids, { type: 'video', data: { model: selected, providerId, mode, prompt: 'Test' } });
    await store.connectNodes(...ids, { source: upstream.id, target: target.id });
    const paid = t.mock.fn(async () => { throw new Error('Paid upstream invoked'); });
    const executor = new WorkflowExecutor(store, { ...createWorkflowProviderAdapter(service), generateText: paid });
    await assert.rejects(executor.runWorkflow(...ids, { all: true, stopOnError }),
      { name: 'NodeValidationError', code: 'video_lipsync_model_conflict' });
    assert.equal(paid.mock.callCount(), 0);
    assert.deepEqual(calls, []);
  });
}

async function editToSync(t: TestContext) {
  const { dir, service, state, req } = await setup(t);
  const store = new ProjectStore(dir, {}, { OPENTV_MEDIA_BATCHES: '1' });
  const { project, canvas } = await store.createProject({ name: 'Sync replacement' });
  const inputAssets = [
    await store.saveAssetBuffer(project.id, { buffer: video, kind: 'video', filename: 'clip.mp4' }),
    await store.saveAssetBuffer(project.id, { buffer: audio, kind: 'audio', filename: 'voice.wav' }),
  ];
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: { model, providerId, mode: 'lipsync', inputAssets } });
  await store.addProjectCost(project.id, 0, {
    id: 'original', taskId: 'edit', status: 'pending', accountHash: 'other', canvasId: canvas.id, nodeId: node.id,
    compatible: { protocol: 'openai-videos', providerId: 'other' },
    take: { id: 'old', createdAt: '', mode: 'video-to-video', modelId: 'editing', prompt: '' },
  });
  const run = () => new WorkflowExecutor(store, createWorkflowProviderAdapter(service)).runNode(project.id, canvas.id, node.id, {
    confirmedVideoOrderId: 'original',
    expectedVideoSpecs: { [node.id]: { durationSec: 5, resolution: '720p', syncBinding: req.syncBinding } },
  });
  return { state, store, project, canvas, run, node, service, req };
}

test('Sync replacement advances its hashed key only after an explicit rejection', async t => {
  const { state, store, project, run } = await editToSync(t);
  state.http = 422;
  await assert.rejects(run, /422/);
  assert.equal((await store.getProject(project.id)).videoOrders![0].supersededBy, undefined);
  state.http = 200;
  const { job } = await run();
  assert.equal(state.keys.length, 2);
  assert.notEqual(state.keys[0], state.keys[1]);
  assert.equal((await store.getProject(project.id)).videoOrders![0].supersededBy, job.id);
});

test('Sync rejection propagates a failed project write instead of HTTP 422', async t => {
  const { state, store, run } = await editToSync(t);
  state.http = 422;
  t.mock.method(store, 'addProjectCost', async () => { throw new Error('Receipt storage failed'); });
  await assert.rejects(run, /Receipt storage failed/);
  assert.equal(state.keys.length, 1);
});

test('Sync replacement recovery attaches the exact saved file to its order', async t => {
  const { state, store, run, project, service, canvas, node } = await editToSync(t);
  state.output = Buffer.from('bad output');
  await assert.rejects(run);
  state.output = output;
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const orders = async () => (await store.getProject(project.id)).videoOrders!;
  const [old, replacement] = await orders();
  assert.equal(old.supersededBy, replacement.jobId);
  assert.equal((await executor.recoverVideoOrder(project.id, replacement.id)).status, 'saved');
  const saved = (await orders())[1];
  const clip = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!.data.outputAssets![0];
  assert.deepEqual(saved.take.outputAssets, [clip]);
  assert.deepEqual(await fs.readFile(path.join(project.rootDir, clip.relativePath)), output);
  assert.equal(state.keys.length, 1);
});
