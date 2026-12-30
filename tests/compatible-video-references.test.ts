import { promisify } from 'node:util';
import { videoDownloadAdaptRecoveryMessage } from '../shared/video-download-error.ts';
import { ChildProcess, execFile } from 'node:child_process';
import { reviewRow } from '../shared/run-review.ts';
import { validateProviderMediaInput } from '../server/media/validate-media.ts';
import { listCompatibleModels, testCompatibleConnection, configureCompatibleProxy } from '../server/providers/compatible.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { reconcileEdgesForNodeMode } from '../shared/canvas-ports.ts';
import { collectConsumedNodeMediaRefs, validateCanvasNodeInputs } from '../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, ProviderConfig } from '../shared/types.ts';
import { videoOrderInputKey } from '../shared/video-order-inputs.ts';
import { referenceBase, referenceIssue, type VideoReferences } from '../shared/video-references.ts';
import { generateCompatibleVideo } from '../server/providers/compatible-video.ts';
import { preflightReferences, prepareReferences, publicMedia, referenceReview } from '../server/providers/reference-inputs.ts';
import { lookupReferenceVideo } from '../server/providers/reference-video.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProviderService, createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { confirmRun, reviewRun } from '../server/workflows/run-review.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { makeValidWav, VALID_MP3_BUFFER, VALID_MP4_BUFFER, VALID_PNG_BUFFER, VALID_WAV_BUFFER } from './fixtures/media.ts';

const mode = 'reference-to-video';
const channel = { providerId: 'studio', baseUrl: 'https://api.dev.runwayml.com/v1' };
const provider: ProviderConfig = { id: channel.providerId, kind: 'openai-compatible', name: 'Studio', enabled: true,
  baseUrl: channel.baseUrl, apiKey: 'offline' };
const model = 'seedance2';
const [descriptor] = compatibleCatalog(channel, readCompatibleCatalog([{ id: model }]));
const empty: VideoReferences = { videos: [], audio: [], links: [] };
const options = { ...channel, apiKey: 'offline', model, descriptor, mode, prompt: 'Ocean', duration: 5, resolution: '720p' };
const link = 'https://93.184.216.34/';
const links = [{ kind: 'video' as const, url: link + 'waves.mp4' }, { kind: 'audio' as const, url: link + 'sea.wav?sig=private' }];

async function files(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'otv-references-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = join(dir, 'video.mp4'), audio = join(dir, 'audio.wav');
  await writeFile(video, VALID_MP4_BUFFER);
  await writeFile(audio, VALID_WAV_BUFFER);
  return { dir, video, audio };
}

function serve(t: TestContext, statusCode = 200) {
  return t.mock.method(https, 'get', (url: URL, options: https.RequestOptions, done: (res: Readable) => void) => {
    assert.equal(options.headers, undefined);
    assert.equal(options.agent, false);
    const stream = Readable.from([url.pathname.endsWith('.wav') ? VALID_WAV_BUFFER : VALID_MP4_BUFFER]);
    done(Object.assign(stream, { statusCode, headers: {} }));
    return stream;
  });
}

test('reference senders require an exact channel and model, respecting narrower catalog limits and conflicts', () => {
  assert.equal(descriptor.compatible?.protocol, 'runway-reference');
  assert.deepEqual(descriptor.supportedModes, [mode]);
  const relay = { ...channel, baseUrl: 'https://relay.example/prefix/v1/' };
  assert.equal(referenceBase(relay.baseUrl, 'runway-reference'), 'https://relay.example/prefix/v1');
  assert.equal(referenceBase('https://relay.example/prefix/api/v1', 'openrouter-reference'), 'https://relay.example/prefix/api/v1');
  const customModels = [{ ...descriptor, compatible: { source: 'manual' as const, protocol: 'runway-reference' as const,
    declared: { protocol: 'runway-reference' as const, maxInputVideos: 10 } } }];
  const [plain] = compatibleCatalog(relay, readCompatibleCatalog([{ id: model, type: 'video' }]));
  assert.equal(plain.available, false);
  const resolve = (row: object, baseUrl = relay.baseUrl) => compatibleCatalog({ ...relay, baseUrl, customModels },
    readCompatibleCatalog([{ id: model, ...row }]))[0];
  const limited = resolve({ capabilities: { max_input_videos: 1, max_input_audio: 0 } });
  assert.equal(limited.capabilities?.maxInputVideos, 1);
  assert.equal(referenceIssue(limited, 1, { ...empty, links }), 'video_ref_unsupported');
  assert.equal(resolve({ available: false }).available, false);
  assert.equal(resolve({ protocol: 'openai-videos' }).available, false);
  assert.equal(resolve({ supported_modes: ['image-to-video'] }).available, false);
  for (const url of ['https://name@relay.example', 'http://relay.example', 'https://relay.example/v2',
    'https://relay.example/v1?', 'https://relay.example/v1#']) assert.equal(resolve({}, url).available, false);
});

test('invalid links describe the selected channel in canvas and server validation', () => {
  const baseUrl = 'https://openrouter.ai/api/v1';
  const [router] = compatibleCatalog({ ...channel, baseUrl }, readCompatibleCatalog([{ id: 'bytedance/seedance-2.0' }]));
  const bad = [{ kind: 'video' as const, url: 'http://media.example/invalid' }];
  const refs = { ...empty, links: bad };
  for (const model of [descriptor, router]) {
    const local = model === descriptor;
    const code = local ? 'video_ref_local' : 'video_ref_https';
    const node = { id: 'shot', type: 'video', data: { mode, model: model.id, providerId: channel.providerId,
      prompt: 'Waves', referenceLinks: bad } } as CanvasNode;
    const canvas = { nodes: [node], edges: [] } as unknown as CanvasDocument;
    const validate = (locale: 'zh-CN' | 'en-US' | 'ja-JP' | 'ko-KR') =>
      validateCanvasNodeInputs(canvas, node, { models: [model], locale });
    assert.equal(validate('en-US')?.code, code);
    assert.equal(validate('en-US')?.message, local
      ? 'Local clips are encoded and sent to this channel, up to 5 MB each. You can also use public HTTPS links.'
      : 'This channel requires accessible HTTPS links. Local media has not been uploaded.');
    assert.equal(validate('zh-CN')?.message, local
      ? '本地音视频会编码后发送给该渠道，每个最多 5 MB；也可以填写公网 HTTPS 链接。'
      : '该渠道需要可访问的 HTTPS 素材链接，本地文件尚未上传。');
    assert.match(validate('ja-JP')!.message, local ? /エンコード後/ : /アップロードされていません/);
    assert.match(validate('ko-KR')!.message, local ? /인코딩 후/ : /업로드되지 않았습니다/);
    assert.throws(() => referenceReview(model, local ? provider : { ...provider, baseUrl }, 0, refs),
      { code, message: validate('en-US')!.message });
  }
  assert.equal(referenceIssue(undefined, 0, refs), 'video_ref_unsupported');
});

test('local references preserve spatial order, duplicates, roles, planned inputs and order changes', () => {
  const target = { id: 'shot', type: 'video', data: { mode, providerId: channel.providerId, model, prompt: 'Waves' } } as CanvasNode;
  const sources = ['video', 'audio', 'video'].map((kind, i) => ({
    id: 'src' + i, type: kind, position: { x: 0, y: 300 - i * 100 },
    data: { outputAssets: [{ kind, id: 'asset' + i, relativePath: 'assets/' + i }] },
  })) as CanvasNode[];
  const edges = sources.map(source => ({ id: source.id, source: source.id, target: target.id, targetHandle: 'ref_' + source.type }));
  const canvas = { nodes: [...sources, target], edges } as CanvasDocument;
  const validate = () => validateCanvasNodeInputs(canvas, target, { models: [descriptor] });
  assert.equal(validate(), null);
  assert.deepEqual(collectConsumedNodeMediaRefs(canvas, target).map(r => r.relativePath), ['assets/2', 'assets/0', 'assets/1']);
  const key = () => videoOrderInputKey({ aspectRatio: '16:9' }, canvas, target);
  const original = key();
  sources[2].position.y = 500;
  assert.notEqual(key(), original);
  target.data.referenceLinks = links;
  assert.doesNotMatch(key(), /sig=private/);
  target.data.mode = 'lipsync';
  assert.deepEqual(reconcileEdgesForNodeMode(target, edges, new Map(sources.map(n => [n.id, n]))).edges, edges);
  assert.ok(validate());
  target.data.mode = mode;
  edges[0].targetHandle = 'video';
  assert.equal(validate()?.code, 'video_ref_role');
  edges[0].targetHandle = 'ref_video';
  sources[0].data.outputAssets = [];
  assert.ok(validate());
  assert.equal(validateCanvasNodeInputs(canvas, target, { models: [descriptor], plannedUpstreamNodeIds: new Set(['src0']) }), null);
});

test('too many planned references are reported before asking for a review', async () => {
  const single = { ...descriptor, capabilities: { ...descriptor.capabilities, maxInputImages: 1 } };
  const check = (count: number) => preflightReferences(single, provider, { nodeType: 'video', label: 'Shot', status: 'idle' }, {
    mode, videoInputs: { referenceImages: Array.from({ length: count }, (_, i) => `__planned_image__:0:${i}`), references: empty },
  }, true);
  await assert.rejects(check(2), { code: 'video_ref_single_image' });
  await assert.rejects(check(1), /Review the references/);
});

test('Runway checks real local media, totals and binding before posting once, with independent audio references', async t => {
  const { dir, video, audio } = await files(t);
  const second = join(dir, 'long.wav');
  await writeFile(second, makeValidWav(8));
  const refs = { videos: [video], audio: [audio, second], links: [] };
  const review = referenceReview(descriptor, provider, 1, refs);
  const tasks = new Map();
  let dispatches = 0;
  const payloads: Record<string, any>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, channel.baseUrl + '/text_to_video');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('X-Runway-Version'), '2024-11-06');
    payloads.push(JSON.parse(String(init.body)));
    return new Response('private', { status: 503 });
  });
  const request = { ...options, referenceImages: [VALID_PNG_BUFFER], referenceReview: review, references: refs,
    idempotencyKey: 'local', beforeDispatch: async () => { dispatches++; } };
  for (const patch of [{ referenceReview: undefined }, { apiKey: 'different' }, { image: video }, { audio }, { mode: 'lipsync' },
    { references: { ...refs, videos: [audio] } }, { references: { ...refs, videos: [join(dir, 'missing')] } },
    { references: { ...refs, audio: [second, second] } }, { references: { ...refs, videos: [video, video, video, video] } }]) {
    await assert.rejects(generateCompatibleVideo({ ...request, ...patch }, tasks));
  }
  assert.equal(dispatches, 0);
  assert.equal(payloads.length, 0);
  await assert.rejects(generateCompatibleVideo(request, tasks), /503/);
  await assert.rejects(generateCompatibleVideo(request, tasks), /outcome unknown/);
  assert.equal(dispatches, 1);
  assert.equal(payloads.length, 1);
  const body = payloads[0];
  assert.equal(body.references[0].uri, 'data:image/png;base64,' + VALID_PNG_BUFFER.toString('base64'));
  assert.equal(body.referenceVideos[0].type, 'video');
  assert.equal(body.referenceAudio.length, 2);
  assert.equal(body.referenceAudio[0].uri, 'data:audio/wav;base64,' + VALID_WAV_BUFFER.toString('base64'));
  assert.equal(body.audio, false);
  assert.equal(body.generate_audio, undefined);
  assert.equal(body.ratio, '1280:720');
  assert.equal(body.promptText, 'Ocean');
  assert.equal((await prepareReferences([], { ...empty, audio: [audio] }))[0].type, 'audio');
  await writeFile(audio, Buffer.alloc(3_750_001));
  await assert.rejects(prepareReferences([], { ...empty, audio: [audio] }));
});

test('OpenRouter sends ordered HTTPS links only, records acceptance before rejecting a foreign polling host', async t => {
  const get = serve(t);
  const baseUrl = 'https://openrouter.ai/api/v1';
  const model = 'bytedance/seedance-2.0';
  const [descriptor] = compatibleCatalog({ ...channel, baseUrl }, readCompatibleCatalog([{ id: model }]));
  const references = { ...empty, links };
  const referenceReviewData = referenceReview(descriptor, { ...provider, baseUrl }, 0, references);
  const statuses: string[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, baseUrl + '/videos');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(String(init.body));
    assert.equal(body.task, 'generate');
    assert.deepEqual(body.input_references, links.map(({ kind, url }) => ({ type: kind + '_url', [kind + '_url']: { url } })));
    return Response.json({ id: 'task-1', polling_url: 'https://other.example/api/v1/videos/task-1' }, { status: 202 });
  });
  const request = { ...options, model, baseUrl, descriptor, references, referenceReview: referenceReviewData };
  assert.equal(referenceIssue(descriptor, 1, { ...empty, audio: ['a.wav'] }), 'video_ref_https');
  await assert.rejects(generateCompatibleVideo({ ...request, onReceipt: async receipt => { statuses.push(receipt.status); } }, new Map()), /region/);
  assert.deepEqual(statuses, ['pending']);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(get.mock.callCount(), 2);
});

test('public input and output reads reject private addresses, redirects and oversized responses', async t => {
  const get = serve(t, 302);
  const signal = new AbortController().signal;
  for (const url of ['https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.1.1.1/x', 'http://93.184.216.34/x']) {
    await assert.rejects(publicMedia(url, 500, signal));
  }
  assert.equal(get.mock.callCount(), 0);
  await assert.rejects(publicMedia(link, 500, signal));
  assert.equal(get.mock.callCount(), 1);
  get.mock.restore();
  serve(t);
  await assert.rejects(publicMedia(link, 1, signal));
});

async function confirmedRunway(t: TestContext) {
  const { dir } = await files(t);
  const store = new ProjectStore(dir);
  const service = new ProviderService(join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ ...provider, customModels: [{ ...descriptor, compatible: undefined }] });
  const { project, canvas } = await store.createProject({ name: 'References' });
  const asset = await store.saveAssetBuffer(project.id, { filename: 'clip.mp4', kind: 'video', buffer: VALID_MP4_BUFFER, role: 'reference' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model, mode, providerId: channel.providerId, prompt: 'Waves', inputAssets: [asset],
  } });
  const ids = [project.id, canvas.id] as const;
  const current = await store.getCanvas(...ids);
  const models = await service.listModels({ providerId: channel.providerId });
  const review = await reviewRun(store, ...ids, { nodeIds: [node.id] }, current.revision!, models, () => true, service);
  const checked = confirmRun(review, { signature: review.signature, selections: {} }, current, models, project);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  return { executor, store, service, ids, project, node, checked };
}

test('a confirmed Runway workflow binds the key, saves the ordered receipt and recovers using GET only', async t => {
  const { executor, store, service, ids, project, node, checked } = await confirmedRunway(t);
  const abort = new AbortController();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (init.method === 'POST') {
      abort.abort();
      return Response.json({ id: 'job-1' });
    }
    if (url === link + 'result.mp4') {
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      assert.ok('dispatcher' in init);
      return new Response(VALID_MP4_BUFFER);
    }
    return Response.json({ id: 'job-1', status: 'SUCCEEDED', output: [link + 'result.mp4'] });
  });
  const run = () => executor.runNode(...ids, node.id, { referenceReviews: checked.referenceReviews, signal: abort.signal });
  await assert.rejects(executor.runNode(...ids, node.id), /Review/);
  await service.upsertProvider({ id: provider.id, apiKey: 'changed' });
  await assert.rejects(run(), /Review/);
  assert.equal(calls.length, 0);
  await service.upsertProvider({ id: provider.id, apiKey: provider.apiKey });
  await assert.rejects(run());
  const order = (await store.getProject(project.id)).videoOrders?.[0];
  assert.ok(order);
  assert.equal(order.compatible?.protocol, 'runway-reference');
  assert.match(order.inputKey!, /video/);
  const recover = () => service.recoverVideo(order, async () => {});
  assert.deepEqual(await recover(), VALID_MP4_BUFFER);
  await service.upsertProvider({ id: provider.id, apiKey: 'changed' });
  await assert.rejects(recover(), { name: 'VideoRecoveryAccessError' });
  assert.deepEqual(calls, [channel.baseUrl + '/text_to_video', channel.baseUrl + '/tasks/job-1', link + 'result.mp4']);
});

test('OpenRouter recovery checks the task before using its same-origin content path', async t => {
  const { ffmpeg } = await resolveMediaBinaries();
  const baseUrl = 'https://relay.example/team/api/v1';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.notEqual(init.method, 'POST');
    assert.ok(['manual', 'error'].includes(init.redirect!));
    return url.endsWith('/content') ? new Response(VALID_MP4_BUFFER) : Response.json({ id: 'job', status: calls.length === 1 ? 'pending' : 'completed' });
  });
  const opts = { baseUrl, apiKey: 'offline', model: 'bytedance/seedance-2.0', once: true, signal: new AbortController().signal, update: async () => {} };
  await assert.rejects(lookupReferenceVideo(opts, 'openrouter-reference', '../job', ffmpeg!));
  assert.equal(await lookupReferenceVideo(opts, 'openrouter-reference', 'job', ffmpeg!), undefined);
  assert.deepEqual(await lookupReferenceVideo(opts, 'openrouter-reference', 'job', ffmpeg!), VALID_MP4_BUFFER);
  assert.deepEqual(calls, [baseUrl + '/videos/job', baseUrl + '/videos/job', baseUrl + '/videos/job/content']);
});

test('a relay preserves the configured prefix and cannot replay an ambiguous 502', async t => {
  const baseUrl = 'https://relay.example/studio/v1/';
  const customModels = [{ ...descriptor, compatible: { source: 'manual' as const, protocol: 'runway-reference' as const,
    declared: { protocol: 'runway-reference' as const } } }];
  const [relay] = compatibleCatalog({ ...channel, baseUrl, customModels }, readCompatibleCatalog([{ id: model }]));
  const referenceReviewData = referenceReview(relay, { ...provider, baseUrl }, 1, empty);
  const request = { ...options, baseUrl, descriptor: relay, referenceImages: [VALID_PNG_BUFFER],
    references: empty, referenceReview: referenceReviewData, idempotencyKey: 'reviewed' };
  const tasks = new Map();
  const post = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, baseUrl + 'text_to_video');
    return new Response(null, { status: 502 });
  });
  await assert.rejects(generateCompatibleVideo(request, tasks), /502/);
  await assert.rejects(generateCompatibleVideo(request, tasks), /outcome unknown/);
  assert.equal(post.mock.callCount(), 1);
});

test('self-contained reference inputs reject ID3-tagged playlist markers before launching a decoder', async t => {
  const { audio } = await files(t);
  const spawn = t.mock.method(ChildProcess.prototype as ChildProcess & { spawn(): never }, 'spawn', () => { throw new Error('Unexpected external decoder'); });
  for (const marker of ['169.254.169.254', 'file://']) {
    await writeFile(audio, Buffer.concat([Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]), Buffer.from('#EXTM3U\n# ' + marker)]));
    await assert.rejects(validateProviderMediaInput(audio, 'audio', { selfContained: true }));
    await assert.rejects(prepareReferences([], { ...empty, audio: [audio] }));
  }
  assert.equal(spawn.mock.callCount(), 0);
});

test('Runway uses the registered audio/mpeg type for local MP3 clips', async t => {
  const { audio } = await files(t);
  await writeFile(audio, VALID_MP3_BUFFER);
  const [clip] = await prepareReferences([], { ...empty, audio: [audio] });
  assert.equal(clip.uri.split(',')[0], 'data:audio/mpeg;base64');
});

test('reference review blocks unsupported node and project ratios before confirmation', () => {
  const node = { id: 'ref', type: 'video', data: { model, mode, providerId: provider.id, prompt: 'Ocean' } } as CanvasNode;
  const canvas = { nodes: [node], edges: [] } as unknown as CanvasDocument;
  for (const ratio of ['auto', '3:2', '2.39:1']) {
    const row = reviewRow(canvas, node, [descriptor], new Set(['ref']), ratio);
    assert.equal(row.state, 'blocked');
    assert.deepEqual(row.aspectRatios, descriptor.capabilities?.aspectRatios);
  }
  node.data.aspectRatio = '3:2';
  assert.equal(reviewRow(canvas, node, [descriptor], new Set(['ref']), '16:9').state, 'blocked');
});

test('official reference base URLs use one version segment for probes and catalogs and close failed discovery', async t => {
  const calls: string[] = [];
  let closed = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url.endsWith('/videos/models')) return new Response(new ReadableStream({ cancel() { closed++; } }), { status: 404 });
    return Response.json({ data: [] });
  });
  const runway = { ...channel, apiKey: 'offline', baseUrl: 'https://api.dev.runwayml.com' };
  const router = { ...runway, baseUrl: 'https://openrouter.ai/' };
  await testCompatibleConnection(runway);
  await listCompatibleModels({ ...runway, preview: true });
  await testCompatibleConnection(router);
  await listCompatibleModels({ ...router, preview: true });
  assert.deepEqual(calls, ['https://api.dev.runwayml.com/v1/organization',
    'https://openrouter.ai/api/v1/models', 'https://openrouter.ai/api/v1/models', 'https://openrouter.ai/api/v1/videos/models']);
  assert.equal(closed, 1);
});

test('OpenRouter accepts an ID without polling_url and only reads its configured task and content', async t => {
  const baseUrl = 'https://openrouter.ai/api/v1';
  const model = 'bytedance/seedance-2.0';
  const [descriptor] = compatibleCatalog({ ...channel, baseUrl }, readCompatibleCatalog([{ id: model }]));
  const review = referenceReview(descriptor, { ...provider, baseUrl }, 1, empty);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url);
    if (init.method === 'POST') return Response.json({ id: 'job' }, { status: 202 });
    return url.endsWith('/content') ? new Response(VALID_MP4_BUFFER) : Response.json({ id: 'job', status: 'completed' });
  });
  const result = await generateCompatibleVideo({ ...options, baseUrl, descriptor, model, referenceReview: review,
    references: empty, referenceImages: [VALID_PNG_BUFFER] }, new Map());
  assert.equal(result.predictionId, 'job');
  assert.deepEqual(calls, ['POST ' + baseUrl + '/videos', 'GET ' + baseUrl + '/videos/job', 'GET ' + baseUrl + '/videos/job/content']);
});

test('bad links keep retrieval errors separate from invalid media without disclosing addresses', async t => {
  serve(t, 302);
  for (const [url, code] of [['https://localhost/bad', 'UNSAFE_URL'], [link + 'clip?sig=private', 'DOWNLOAD_FAILED']]) {
    await assert.rejects(prepareReferences([], { ...empty, links: [{ kind: 'video', url }] }), error => {
      assert.equal((error as Error & { code: string }).code, code);
      assert.doesNotMatch(String(error), /localhost|private|93\.184/);
      return true;
    });
  }
});

test('a missing ffprobe blocks even image-only video generation before dispatch', async t => {
  const tools = await resolveMediaBinaries();
  const { ffprobe } = tools;
  t.after(() => { tools.ffprobe = ffprobe; });
  delete tools.ffprobe;
  const beforeDispatch = t.mock.fn(async () => {});
  const post = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
  await assert.rejects(generateCompatibleVideo({ ...options, beforeDispatch, referenceImages: [VALID_PNG_BUFFER],
    references: empty, referenceReview: referenceReview(descriptor, provider, 1, empty) }, new Map()), { code: 'FFMPEG_UNAVAILABLE' });
  assert.equal(beforeDispatch.mock.callCount() + post.mock.callCount(), 0);
});

test('Runway reference results use the configured proxy with no credentials or redirects', async t => {
  const { ffmpeg } = await resolveMediaBinaries();
  const direct = serve(t);
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:1' });
  t.after(() => configureCompatibleProxy({}));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit & { dispatcher?: unknown }) => {
    calls.push(url);
    assert.ok(init.dispatcher);
    if (url === link) {
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return new Response(VALID_MP4_BUFFER);
    }
    return Response.json({ id: 'job', status: 'SUCCEEDED', output: [link] });
  });
  const opts = { ...options, once: true, signal: new AbortController().signal, update: async () => {} };
  assert.deepEqual(await lookupReferenceVideo(opts, 'runway-reference', 'job', ffmpeg!), VALID_MP4_BUFFER);
  assert.equal(direct.mock.callCount(), 0);
  assert.deepEqual(calls, [channel.baseUrl + '/tasks/job', link]);
});

test('review and workflow reject a batched reference producer before any upstream generation', async t => {
  const { dir } = await files(t);
  const store = new ProjectStore(dir);
  const service = new ProviderService(join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ ...provider, customModels: [{ ...descriptor, compatible: undefined }] });
  const { project, canvas } = await store.createProject({ name: 'References' });
  const ids = [project.id, canvas.id] as const;
  const { node: source } = await store.addNode(...ids, { type: 'image', data: {
    prompt: 'Ocean', mode: 'text-to-image', batchCount: 2,
  } });
  const { node } = await store.addNode(...ids, { type: 'video', data: {
    model, mode, providerId: provider.id, prompt: 'Waves',
  } });
  const edge = { id: 'img', source: source.id, target: node.id, targetHandle: 'ref_image' };
  await store.updateCanvas(...ids, { edges: [edge] });
  const models = await service.listModels({ providerId: provider.id });
  const current = await store.getCanvas(...ids);
  const adapter = createWorkflowProviderAdapter(service);
  const image = t.mock.method(adapter, 'generateImage', async () => { throw new Error('Unexpected image'); });
  const video = t.mock.method(adapter, 'generateVideo', async () => { throw new Error('Unexpected video'); });
  const executor = new WorkflowExecutor(store, adapter);
  const review = () => reviewRun(store, ...ids, { all: true }, current.revision!, models, () => true, service);
  assert.equal(validateCanvasNodeInputs(current, node, { models, plannedUpstreamNodeIds: new Set([source.id]) })?.code,
    'video_ref_unsupported');
  await assert.rejects(review(), { code: 'video_ref_unsupported' });
  const referenceReviews = new Map([[node.id, referenceReview(descriptor, provider, 1, empty)]]);
  await assert.rejects(executor.runWorkflow(...ids, { all: true, referenceReviews }), { code: 'video_ref_unsupported' });
  assert.equal(image.mock.callCount() + video.mock.callCount(), 0);
});

test('locked, wired and planned character images count once in review and workflow execution', async t => {
  const { dir } = await files(t);
  const store = new ProjectStore(dir);
  const service = new ProviderService(join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ ...provider, customModels: [{ ...descriptor, compatible: undefined }] });
  const { project, canvas } = await store.createProject({ name: 'Characters' });
  const ids = [project.id, canvas.id] as const;
  const { node: source } = await store.addNode(...ids, { type: 'image', data: { mode: 'text-to-image', prompt: 'Hero' } });
  const { node } = await store.addNode(...ids, { type: 'video', data: { model, mode, providerId: provider.id, prompt: 'Waves' } });
  const entities = [{ id: 'hero', name: 'Hero', kind: 'character' as const, description: '', visualPrompt: '', refNodeId: source.id }];
  await store.updateProject(project.id, { entities });
  await store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['hero'] } });
  const models = await service.listModels({ providerId: provider.id });
  const review = async () => {
    const current = await store.getCanvas(...ids);
    const result = await reviewRun(store, ...ids, { all: true }, current.revision!, models, () => true, service);
    assert.equal(result.rows.find(r => r.id === node.id)?.references?.images, 1);
    return confirmRun(result, { signature: result.signature, selections: {} }, current, models, { ...project, entities });
  };
  const checked = await review();
  const adapter = createWorkflowProviderAdapter(service);
  const calls: string[] = [];
  t.mock.method(adapter, 'validateMediaBindings', async () => {});
  t.mock.method(adapter, 'generateImage', async () => {
    calls.push('image');
    return { outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }], model: 'fixture' };
  });
  t.mock.method(adapter, 'generateVideo', async (req: { referenceImagePaths: string[] }) => {
    calls.push('video:' + req.referenceImagePaths.length);
    return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model };
  });
  const executor = new WorkflowExecutor(store, adapter);
  await executor.runWorkflow(...ids, { all: true, referenceReviews: checked.referenceReviews });
  assert.deepEqual(calls, ['image', 'video:1']);
  const current = await store.getCanvas(...ids);
  assert.equal(validateCanvasNodeInputs(current, node, { models, entities }), null);
  await store.updateCanvas(...ids, { edges: [{ id: 'also-wired', source: source.id, target: node.id, targetHandle: 'ref_image' }] });
  await review();
});

test('paid Runway reference download failures leave an error node and a recoverable completed order', async t => {
  const { executor, store, ids, node, checked } = await confirmedRunway(t);
  const result = 'https://cdn.example/result.mp4?sig=private';
  const calls: string[] = [];
  let available = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method ?? 'GET');
    if (init.method === 'POST') return Response.json({ id: 'paid' });
    if (url === result) return available ? new Response(VALID_MP4_BUFFER) : new Response(null, { status: 503 });
    return Response.json({ id: 'paid', status: 'SUCCEEDED', output: [result] });
  });
  await assert.rejects(executor.runNode(...ids, node.id, { referenceReviews: checked.referenceReviews }), {
    name: 'Error', code: 'DOWNLOAD_FAILED', message: videoDownloadAdaptRecoveryMessage('en-US'),
  });
  const failed = (await store.getCanvas(...ids)).nodes[0].data;
  assert.equal(failed.status, 'error');
  assert.equal(failed.errorMessage, videoDownloadAdaptRecoveryMessage('en-US'));
  const [order] = (await store.getProject(ids[0])).videoOrders!;
  assert.equal(order.status, 'succeeded');
  available = true;
  assert.equal((await executor.recoverVideoOrder(ids[0], order.id)).status, 'saved');
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.status, 'completed');
  assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET', 'GET']);
});

test('Runway result errors preserve safe codes and do not turn failures into input errors', async t => {
  const { ffmpeg } = await resolveMediaBinaries();
  const signal = new AbortController().signal;
  const url = 'https://cdn.example:8443/clip.mp4';
  await assert.rejects(publicMedia(url, 32, signal), { name: 'NodeValidationError', code: 'UNSAFE_URL' });
  await assert.rejects(publicMedia(url, 32, signal, true), { name: 'Error', code: 'UNSAFE_URL' });
  let output = '';
  t.mock.method(globalThis, 'fetch', async (target: string) => target === output
    ? new Response('invalid result') : Response.json({ id: 'job', status: 'SUCCEEDED', output: [output] }));
  for (output of ['', 'https://cdn.example/clip.mp4']) {
    await assert.rejects(lookupReferenceVideo({ ...options, signal, once: true, update: async () => {} },
      'runway-reference', 'job', ffmpeg!), { name: 'Error', message: videoDownloadAdaptRecoveryMessage('en-US') });
  }
});

for (const ext of ['bmp', 'gif', 'avif']) {
  test('legacy image references accept ' + ext + ' while Seedance keeps its image allowlist', async t => {
    const { dir } = await files(t);
    const { ffmpeg } = await resolveMediaBinaries();
    const filename = 'frame.' + ext;
    const file = join(dir, filename);
    await promisify(execFile)(ffmpeg!, ['-f', 'lavfi', '-i', 'color=blue:s=16x16', '-frames:v', '1',
      ...(ext === 'avif' ? ['-c:v', 'libaom-av1', '-still-picture', '1'] : []), file]);
    await assert.rejects(prepareReferences([file], empty), { code: 'video_ref_invalid' });
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'Image reference' });
    const image = await store.saveAssetBuffer(project.id, { filename, kind: 'image', buffer: await readFile(file), role: 'reference' });
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      mode, providerId: 'opendesign-account', prompt: 'Clouds', inputAssets: [image],
    } });
    const sent: string[] = [];
    const executor = new WorkflowExecutor(store, {
      async generateText() { throw new Error('unexpected text'); },
      async generateImage() { throw new Error('unexpected image'); },
      async generateAudio() { throw new Error('unexpected audio'); },
      async generateVideo(input) {
        sent.push(...input.referenceImagePaths ?? []);
        return { model: 'legacy', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
      },
    });
    const { node: strict } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
      model, mode, providerId: provider.id, prompt: 'Clouds', inputAssets: [image],
    } });
    const referenceReviews = new Map([[strict.id, referenceReview(descriptor, provider, 1, empty)]]);
    await assert.rejects(executor.runNode(project.id, canvas.id, strict.id, { referenceReviews }), { code: 'media_input_corrupt' });
    assert.deepEqual(sent, []);
    await executor.runNode(project.id, canvas.id, node.id);
    assert.equal(sent.length, 1);
    assert.deepEqual(await readFile(sent[0]), await readFile(file));
  });
}
