import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import files, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveMediaBinaries, validateMp4Buffer } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { reviewRun, confirmRun } from '../server/workflows/run-review.ts';
import { videoOrderInputsChanged } from '../shared/video-order-inputs.ts';
import { validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { videoUpscaleBase } from '../shared/video-upscale.ts';
import { matchesUpscaleOutput } from '../server/providers/video-upscale.ts';
import { externalVideo, inspectVideo } from '../server/providers/upscale-media.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { validUpscaleSpec } from '../shared/model-presets.ts';

const flux = 'black-forest-labs/flux-video-upscale';
const magnific = 'magnific_video_upscaler_creative';
const channel = { providerId: 'studio', baseUrl: 'https://studio.example/relay/v1/' };
const runway = 'runway-video-upscale';
const router = 'openrouter-video-upscale';
function entry(id: string, protocol?: string, extra = {}) {
  return compatibleCatalog(channel, readCompatibleCatalog([{ id, protocol, modality: 'video', ...extra }]))[0];
}

// Resolve fixtures before registering tests so --test-force-exit cannot stop after the first case.
const ffmpeg = (await resolveMediaBinaries()).ffmpeg!;
function clip(size = '64x36', seconds = 1) {
  return execFileSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=' + size + ':r=10:d=' + seconds,
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
}
const original = clip();
const source = 'https://media.example/file.mp4?signature=private';
const output = 'https://cdn.example/video?signature=private';

test('video upscale requires the dedicated protocol, supported model and a single permitted input', () => {
  const model = entry(magnific, runway);
  assert.deepEqual(model.supportedModes, ['upscale']);
  assert.equal(validUpscaleSpec(model, '4k'), true);
  assert.equal(validUpscaleSpec(model, '4k', 2), false);
  assert.equal(validUpscaleSpec(model, '1080p'), false);
  for (const disabled of [entry(magnific), entry(flux, runway), entry(magnific, router),
    entry(magnific, runway, { max_input_videos: 0, capabilities: { max_input_videos: 1 } }),
    entry(magnific, runway, { max_input_videos: 0 }), entry(magnific, runway, { enabled: false }),
    entry(magnific, runway, { supported_modes: ['text-to-video'] }), entry('interpolation', runway),
    entry(flux, router)]) assert.equal(disabled.available, false, JSON.stringify(disabled));
});

async function fixture(t: TestContext, remote: boolean, input = original) {
  const root = await mkdtemp(join(tmpdir(), 'otv-upscale-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const store = new ProjectStore(root);
  const service = new ProviderService(join(root, 'config.json'));
  const { project, canvas } = await store.createProject({ name: 'Upscale' });
  const protocol = remote ? router : runway;
  const model = remote ? flux : magnific;
  const { providerId } = channel;
  const base = remote ? 'https://studio.example/proxy/api/v1' : 'https://studio.example/proxy/v1';
  const custom: ModelDescriptor = { ...entry(model, protocol), available: true, supportedModes: ['upscale'],
    compatible: { source: 'manual', protocol, declared: { protocol } }, capabilities: undefined };
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: false });
  await service.upsertProvider({ id: providerId, name: 'Studio', kind: 'openai-compatible', enabled: true,
    baseUrl: base + '/', apiKey: 'fixture', customModels: [custom] });
  const asset = await store.saveAssetBuffer(project.id, { buffer: input, filename: 'source.mp4', kind: 'video', role: 'clip' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model, providerId, mode: 'upscale', prompt: 'never send this', durationSec: 5,
    ...(remote ? { outscale: 2, videoUpscaleUrl: source } : { resolution: '720p', inputAssets: [asset] }),
  } });
  const calls: string[] = [];
  const responses: Response[] = [];
  const catalog = { id: flux, input_modalities: [{ type: 'video' }], upscale_factor: { min: 1.5, max: 3 } };
  const payloads: unknown[] = [];
  const headers: [string, string | null, string | null, unknown][] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const url = String(input);
    if (url === base + '/models') return Response.json({ data: [] });
    if (url === base + '/videos/models') return Response.json({ data: [catalog] });
    const h = new Headers(init.headers);
    headers.push([url, h.get('authorization'), h.get('x-runway-version'), init.redirect]);
    calls.push(url);
    if (init.method === 'POST') payloads.push(JSON.parse(String(init.body)));
    if (url === source) return new Response(original);
    const result = responses.shift();
    assert.ok(result);
    return result;
  });
  const models = await service.listModels();
  const current = await store.getCanvas(project.id, canvas.id);
  const review = () => reviewRun(store, project.id, canvas.id, { nodeIds: [node.id] }, current.revision!, models, () => true, service);
  const checked = async () => {
    const result = await review();
    assert.doesNotMatch(JSON.stringify(result), /signature=private|fixture|base64/);
    return confirmRun(result, { signature: result.signature, selections: {} }, current, models, project).upscales;
  };
  const run = async (upscales?: Awaited<ReturnType<typeof checked>>) =>
    new WorkflowExecutor(store, createWorkflowProviderAdapter(service)).runNode(project.id, canvas.id, node.id, { upscales });
  const order = async () => (await store.getProject(project.id)).videoOrders![0];
  return { base, node, models, project, current, calls, headers, responses, payloads, checked, run, order, service, asset, store };
}

test('Runway reviews the local bytes, sends one video, and recovers a bad download without another paid request', async t => {
  const f = await fixture(t, false);
  const { base, node, project, store, responses, calls } = f;
  const issue = (inputAssets: typeof node.data.inputAssets) => validateCanvasNodeInputs(f.current,
    { ...node, data: { ...node.data, inputAssets } }, { models: f.models })?.code;
  assert.equal(issue([]), 'video_upscale_missing_video');
  assert.equal(issue([f.asset, f.asset]), 'video_upscale_single');
  assert.equal(issue([f.asset, { ...f.asset, kind: 'audio' }]), 'video_upscale_single');
  await assert.rejects(f.run(), /Review/);
  const reviews = await f.checked();
  const path = await store.resolveAssetAbsolutePath(project.id, f.asset.relativePath);
  await writeFile(path, clip('128x72'));
  await assert.rejects(f.run(reviews), /changed/);
  assert.deepEqual(calls, []);
  await writeFile(path, original);
  const id = 'task_1';
  const success = () => Response.json({ id, status: 'SUCCEEDED', output: [output] });
  responses.push(Response.json({ id }), success(), new Response('not a movie'));
  await assert.rejects(f.run(reviews));
  assert.deepEqual(calls, [base + '/video_upscale', base + '/tasks/' + id, output]);
  assert.deepEqual(f.payloads, [{ model: magnific, resolution: '720p', videoUri: 'data:video/mp4;base64,' + original.toString('base64') }]);
  assert.deepEqual(f.headers.map(row => row.slice(1)), [
    ['Bearer fixture', '2024-11-06', 'error'], ['Bearer fixture', '2024-11-06', 'manual'], [null, null, 'error'],
  ]);
  const order = await f.order();
  assert.equal(order.compatible?.protocol, runway);
  assert.equal(order.take.durationSec, 1);
  assert.equal(order.status, 'succeeded');
  const warnings: string[] = [];
  const resume = () => new ProviderService(f.service.configPath).recoverVideo(order, async (status, _cost, review) => {
    if (review) warnings.push(status);
  });
  const long = clip('1280x720', 2);
  const expected = clip('1280x720');
  responses.push(success(), new Response(original));
  assert.deepEqual(await resume(), original);
  assert.deepEqual(warnings, ['succeeded']);
  responses.push(success(), new Response(long));
  assert.deepEqual(await resume(), long);
  assert.deepEqual(warnings, ['succeeded', 'succeeded']);
  responses.push(success(), new Response(expected));
  assert.deepEqual(await resume(), expected);
  assert.equal(warnings.length, 2);
  responses.push(success(), new Response(long));
  await new WorkflowExecutor(store, createWorkflowProviderAdapter(f.service)).recoverVideoOrder(project.id, order.id);
  const restored = (await store.getCanvas(project.id, f.current.id)).nodes[0].data;
  assert.equal(restored.durationSec, node.data.durationSec);
  const recovered = restored.takeHistory?.at(-1);
  assert.equal(recovered?.durationSec, 1);
  assert.ok(recovered?.outputAssets?.length);
  assert.equal(recovered.upscaleNeedsReview, true);
  await f.service.upsertProvider({ id: channel.providerId, baseUrl: 'https://other.example/v1', apiKey: 'other' });
  await assert.rejects(resume());
  assert.equal(f.payloads.length, 1);
});

test('OpenRouter preserves the configured prefix, accepts a URL only, and keeps a mismatched regional receipt', async t => {
  const f = await fixture(t, true);
  const { base, node, calls, responses } = f;
  const issue = (videoUpscaleUrl: string, extra = {}) => validateCanvasNodeInputs(f.current,
    { ...node, data: { ...node.data, videoUpscaleUrl, ...extra } }, { models: f.models })?.code;
  for (const value of ['', 'file:///video.mp4', 'http://media.example/video', 'https://x@y.example/path']) assert.equal(issue(value), 'video_upscale_url');
  assert.equal(issue(source, { resolution: '720p' }), 'upscale_invalid_spec');
  for (const outscale of [1.5, 1.75, 3]) assert.equal(issue(source, { outscale }), undefined);
  for (const outscale of [1, 3.5, 0, null]) assert.equal(issue(source, { outscale }), 'upscale_invalid_spec');
  assert.equal(issue(source, { inputAssets: [f.asset] }), 'video_upscale_url');
  const id = 'gen-vid-123';
  const reviews = await f.checked();
  assert.deepEqual(calls, []);
  responses.push(Response.json({ id, polling_url: 'https://region.example/videos/' + id }, { status: 202 }));
  await assert.rejects(f.run(reviews));
  assert.deepEqual(calls, [source, base + '/videos']);
  assert.deepEqual(f.payloads, [{ model: flux, input_references: [{ type: 'video_url', video_url: { url: source } }], upscale_factor: 2 }]);
  assert.deepEqual(f.headers.map(row => row.slice(1)), [[null, null, 'error'], ['Bearer fixture', null, 'error']]);
  const order = await f.order();
  assert.equal(order.taskId, id);
  assert.equal(order.take.outscale, 2);
  assert.equal(order.take.durationSec, 1);
  assert.equal(order.take.resolution, undefined);
  assert.doesNotMatch(JSON.stringify(order), /signature=private/);
  assert.equal(videoOrderInputsChanged(order, f.project, f.current, node), false);
  assert.equal(videoOrderInputsChanged(order, f.project, f.current, { ...node, data: { ...node.data, outscale: 3 } }), true);
  const resume = () => f.service.recoverVideo(order, async () => {});
  responses.push(Response.json({ id, status: 'completed', unsigned_urls: ['https://other.example/stolen'] }));
  await assert.rejects(resume(), /content URL/);
  const task = base + '/videos/' + id;
  responses.push(Response.json({ id, status: 'completed', unsigned_urls: [task + '/content?index=0'] }), new Response(clip('128x72')));
  assert.ok(await resume());
  assert.deepEqual(calls.slice(2), [task, task, task + '/content']);
  responses.push(Response.json({ id, status: 'completed' }), new Response(clip('128x72')));
  await new WorkflowExecutor(f.store, createWorkflowProviderAdapter(f.service)).recoverVideoOrder(f.project.id, order.id);
  const restored = (await f.store.getCanvas(f.project.id, f.current.id)).nodes[0].data;
  assert.equal(restored.durationSec, node.data.durationSec);
  assert.equal(restored.takeHistory?.at(-1)?.durationSec, 1);
  assert.equal(f.payloads.length, 1);
});

test('Runway rejects more than 30 seconds before submission', async t => {
  const f = await fixture(t, false, clip('64x36', 31));
  await assert.rejects(f.run(await f.checked()), /30 seconds/);
  assert.deepEqual(f.calls, []);
});

test('upscale channels reject alternate URL components and untrusted external assets', async () => {
  for (const base of ['https://x:y@g.example', 'https://g.example/v1#', 'https://g.example/v1?x', 'http://g.example/v1']) {
    assert.equal(videoUpscaleBase(base, router), undefined);
  }
  for (const url of ['https://127.0.0.1/a', 'https://[::1]/a', 'https://localhost/a', 'file:///a', 'https://cdn.example:123/a']) {
    await assert.rejects(externalVideo(url, new AbortController().signal), /public HTTPS/);
  }
});

test('the dedicated Runway channel accepts video without becoming a general video default', async t => {
  const { runwayProviderId, runwayUrl } = await import('../shared/runway.ts');
  const { defaultModelChoices, modelDefaults } = await import('../web/src/platform/models.ts');
  const { resolveNodeModeSwitchPatch } = await import('../web/src/components/canvas/nodeModeSelection.ts');
  const { upscalePatch } = await import('../web/src/store/upscalePatch.ts');
  const f = await fixture(t, false);
  await f.service.upsertProvider({ id: runwayProviderId, enabled: true, apiKey: 'fixture' });
  const models = await f.service.listModels();
  assert.equal(defaultModelChoices(models).video.length, 0);
  assert.equal(modelDefaults(models, {}).video, undefined);
  const model = models.find(m => m.id === magnific && m.providerId === runwayProviderId);
  assert.ok(model);
  const nodeData = { ...f.node.data, providerId: channel.providerId, mode: 'text-to-video', model: 'ordinary' };
  const patch = resolveNodeModeSwitchPatch({ nodeType: 'video', nodeData, models, modeId: 'upscale',
    providers: await f.service.listProviders(), accountStatus: null });
  assert.equal(patch.providerId, channel.providerId);
  assert.equal(patch.model, magnific);
  assert.equal(upscalePatch({ ...f.node, data: nodeData }, patch).resolution, '720p');
  const file = await f.store.resolveAssetAbsolutePath(f.project.id, f.asset.relativePath);
  const data = { ...f.node.data, providerId: runwayProviderId };
  const videoReview = await f.service.reviewVideoUpscale(data, model, file);
  const request = { ...data, video: file, prompt: '', videoReview, idempotencyKey: 'one' };
  await assert.rejects(f.service.generateVideo({ ...request, videoReview: undefined }));
  await assert.rejects(f.service.generateVideo({ ...request, resolution: '4k' }));
  await assert.rejects(f.service.generateVideo({ ...request, audio: original }));
  await assert.rejects(f.service.generateVideo({ ...request, signal: AbortSignal.abort() }));
  assert.deepEqual(f.calls, []);
  let dispatches = 0;
  f.responses.push(new Response('private provider response', { status: 503 }));
  const run = () => f.service.generateVideo({ ...request, beforeDispatch: async () => { dispatches++; } });
  await assert.rejects(run(), /outcome unknown/);
  await assert.rejects(run(), /outcome unknown/);
  assert.equal(dispatches, 1);
  assert.deepEqual(f.calls, [runwayUrl + '/video_upscale']);
});

test('OpenRouter completes a confirmed upscale and stores source duration instead of generation defaults', async t => {
  const f = await fixture(t, true);
  const id = 'gen-video';
  const polling_url = f.base + '/videos/' + id;
  f.responses.push(Response.json({ id, polling_url }, { status: 202 }),
    Response.json({ id, polling_url, status: 'completed' }), new Response(clip('128x72')));
  await f.run(await f.checked());
  const order = await f.order();
  assert.equal(order.status, 'saved');
  assert.equal(order.take.durationSec, 1);
  assert.deepEqual(f.calls, [source, f.base + '/videos', polling_url, polling_url + '/content']);
  const data = (await f.store.getCanvas(f.project.id, f.current.id)).nodes[0].data;
  assert.equal(data.durationSec, f.node.data.durationSec);
  assert.equal(data.takeHistory?.at(-1)?.outscale, 2);
  assert.equal(data.takeHistory?.at(-1)?.durationSec, 1);
  assert.equal(data.resolution, undefined);
});

test('explicit submission refusals release the same key without leaking provider response text', async t => {
  const f = await fixture(t, false);
  const video = await f.store.resolveAssetAbsolutePath(f.project.id, f.asset.relativePath);
  const videoReview = (await f.checked()).get(f.node.id);
  assert.ok(videoReview && 'kind' in videoReview);
  let rejected = 0;
  const run = () => f.service.generateVideo({ ...f.node.data, video, videoReview, prompt: '', idempotencyKey: 'retry',
    onDispatchRejected: () => { rejected++; } });
  for (const status of [400, 401, 402, 403, 413, 415, 422, 429]) {
    f.responses.push(new Response('private-provider-body', { status }));
    await assert.rejects(run(), { status, message: `Video submission rejected (HTTP ${status}).` });
  }
  assert.equal(rejected, 8);
  assert.equal(f.payloads.length, 8);
});

test('a transient poll retries the accepted ID and saves a playable off-spec result with a warning', async t => {
  const f = await fixture(t, false);
  const id = 'accepted';
  f.responses.push(Response.json({ id }), new Response(null, { status: 503 }),
    Response.json({ id, status: 'SUCCEEDED', output: [output] }), new Response(original));
  await f.run(await f.checked());
  const order = await f.order();
  assert.equal(order.status, 'saved');
  assert.equal(f.payloads.length, 1);
  assert.deepEqual(f.calls.slice(1), [f.base + '/tasks/' + id, f.base + '/tasks/' + id, output]);
  const take = (await f.store.getCanvas(f.project.id, f.current.id)).nodes[0].data.takeHistory?.at(-1);
  assert.ok(take?.outputAssets?.length);
  assert.equal(take?.upscaleNeedsReview, true);
});

test('upscale checks display rotation, K tiers, encoder alignment and frame padding', async () => {
  // A quarter-turn in the MP4 track header changes the display dimensions without re-encoding the clip.
  const bytes = Buffer.from(original);
  const track = bytes.indexOf('tkhd');
  assert.ok(track > 0);
  const matrix = track + (bytes[track + 4] === 0 ? 44 : 56);
  assert.equal(bytes.readInt32BE(matrix), 65536);
  for (const [i, value] of [0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824].entries()) {
    bytes.writeInt32BE(value, matrix + i * 4);
  }
  const source = await inspectVideo(bytes, new AbortController().signal);
  assert.deepEqual([source.width, source.height], [36, 64]);
  const check = (width: number, height: number, resolution: string, durationSec = 1) =>
    matchesUpscaleOutput(source, { width, height, durationSec }, { resolution });
  assert.ok(check(720, 1296, '720p', 1.4));
  assert.ok(check(576, 1024, '1k'));
  assert.ok(check(1152, 2048, '2k'));
  assert.ok(check(2160, 3840, '4k'));
  assert.ok(check(2304, 4096, '4k'));
  assert.equal(check(1280, 720, '720p'), false);
  assert.equal(check(720, 1280, '4k'), false);
  assert.equal(check(720, 1280, '720p', 3), false);
  assert.ok(matchesUpscaleOutput(source, { width: 72, height: 128, durationSec: 1 }, { outscale: 2 }));
});

test('upscale inspection writes one file and cleanup failures preserve both MP4 validation results', async t => {
  const remove = files.rm;
  const attempts: number[] = [];
  const writes = t.mock.method(files, 'writeFile');
  const busy = t.mock.method(files, 'rm', async (dir: string, options: import('node:fs').RmOptions) => {
    attempts.push(options.maxRetries ?? 0);
    await remove(dir, options);
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();
  t.after(() => { writes.mock.restore(); busy.mock.restore(); syncBuiltinESMExports(); });
  const signal = new AbortController().signal;
  const result = await inspectVideo(original, signal);
  assert.equal(result.durationSec, 1);
  assert.equal(writes.mock.callCount(), 1);
  await validateMp4Buffer(original, ffmpeg, signal);
  assert.deepEqual(attempts, [3, 3]);
  await assert.rejects(validateMp4Buffer(Buffer.from('invalid'), ffmpeg, signal), /could not decode/);
});

test('Runway review requires one video before opening the input or reviewing its destination', async t => {
  const f = await fixture(t, false);
  const review = t.mock.method(f.service, 'reviewVideoUpscale');
  const snapshot = structuredClone(f.current);
  t.mock.method(f.store, 'getCanvas', async () => snapshot);
  const data = snapshot.nodes[0].data;
  for (const [mode, inputs] of [
    ['image-to-video', [{ ...f.asset, kind: 'image' }]],
    ['upscale', [f.asset, f.asset]],
    ['upscale', [f.asset, { ...f.asset, kind: 'audio' }]],
  ] as const) {
    data.mode = mode;
    data.inputAssets = [...inputs];
    await assert.rejects(f.checked(), /Prepare one source video/);
    assert.equal(review.mock.callCount(), 0);
  }
  assert.deepEqual(f.calls, []);
});

for (const kind of ['image', 'audio'] as const) {
  test('FLUX review rejects an extra ' + kind + ' before reviewing the link', async t => {
    const f = await fixture(t, true);
    const review = t.mock.method(f.service, 'reviewVideoUpscale');
    const snapshot = structuredClone(f.current);
    snapshot.nodes[0].data.inputAssets = [{ ...f.asset, kind }];
    t.mock.method(f.store, 'getCanvas', async () => snapshot);
    await assert.rejects(f.checked(), /Prepare one source video/);
    assert.equal(review.mock.callCount(), 0);
    assert.deepEqual(f.calls, []);
  });
}

for (const priorCheck of [false, true]) test('a completed unchanged video upscale is reused with prior order check ' + priorCheck, async t => {
  const f = await fixture(t, false);
  const id = 'completed';
  f.responses.push(Response.json({ id }), Response.json({ id, status: 'SUCCEEDED', output: [output] }),
    new Response(clip('1280x720')));
  const approval = await f.checked();
  if (priorCheck) await f.store.updateNode(f.project.id, f.current.id, f.node.id, { data: {
    status: 'error', lastJobId: 'check', videoOrderCheck: { orderId: 'old', jobId: 'check' },
  } });
  await f.run(approval);
  f.calls.length = 0;
  const { node: other } = await f.store.addNode(f.project.id, f.current.id, { type: 'text', data: { prompt: 'Write a caption' } });
  const current = await f.store.getCanvas(f.project.id, f.current.id);
  assert.equal(current.nodes[0].data.videoOrderCheck, undefined);
  const review = await reviewRun(f.store, f.project.id, f.current.id, { all: true }, current.revision!, f.models, () => true, f.service);
  assert.equal(review.rows[0].state, 'reuse');
  assert.equal(review.rows[0].videoUpscale, undefined);
  assert.equal(f.payloads.length, 1);
  const confirmed = confirmRun(review, { signature: review.signature, selections: {} }, current, f.models, f.project);
  assert.deepEqual(confirmed.nodeIds, [other.id]);
  assert.equal(confirmed.upscales.size, 0);
  const executor = new WorkflowExecutor(f.store, createWorkflowProviderAdapter(f.service));
  const { job } = await executor.runWorkflow(f.project.id, current.id, { nodeIds: confirmed.nodeIds, upscales: confirmed.upscales });
  assert.equal(job.status, 'completed');
  assert.deepEqual(f.calls, []);
});
