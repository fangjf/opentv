import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { callOpenTvMcpTool, OPENTV_MCP_TOOL_MAP } from '../server/mcp/tools.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, MissingProviderCredentialsError, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { getAllowedAspectRatios, isModelAvailable, reconcileNodeParamsForModel, speechVoiceState } from '../shared/model-capabilities.ts';
import { validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { makeValidPng, VALID_MP3_BUFFER } from './fixtures/media.ts';

const providerId = 'volcengine-ark';
const baseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
const tasks = `${baseUrl}/contents/generations/tasks`;
const model = 'doubao-seedance-2-5-flash-261115';
const image = 'doubao-seedream-5-0-flash-260915';
const seedAudio = 'doubao-seed-audio-1-5-261128';
const key = 'mock-ark-credential';
const request = { providerId, model, prompt: 'roll' };
const bytePlus = {
  providerId: 'byteplus',
  baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
  model: 'dreamina-seedance-2-5-flash-261115',
  standard26: ['dreamina-seedance-2-6-261215', 'dreamina-seedance-2-6'],
};
const clip = 'https://media.example/clip.mp4?signature=private';
const success = { status: 'succeeded', content: { video_url: clip } };
const mp4 = execFileSync((await resolveMediaBinaries()).ffmpeg!, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
]);

async function setup(context: TestContext, responses: Response[] = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-ark-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: providerId, baseUrl: `${baseUrl}/`, apiKey: key });
  const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === `${baseUrl}/models`) {
      const ids = [model, 'doubao-seedance-1-5-pro-251215', image, 'doubao-seed-2-0-pro', 'doubao-tts', seedAudio];
      return Response.json({ data: ids.map(id => ({ id })) });
    }
    if (url === `${bytePlus.baseUrl}/models`) {
      return Response.json({ data: [bytePlus.model, ...bytePlus.standard26].map(id => ({ id })) });
    }
    if (url === 'https://text.example/models') return Response.json({ data: [{ id: 'deepseek-v4.1-flash' }] });
    if (url === 'https://voice.example/models') {
      return Response.json({ data: ['tts-1', 'gpt-4o-mini-tts', 'whisper-1', 'gpt-4o-transcribe', 'qwen-asr',
        'gpt-audio', 'speech-recognition', seedAudio].map(id => ({ id })) });
    }
    if (String(url).endsWith('/api/v1/models')) {
      return Response.json({ data: [{ model: 'google/imagen-4/text-to-image', categories: ['TEXT-TO-IMAGE'] }] });
    }
    if (url === 'https://relay.example/models') return new Response(null, { status: 503 });
    if (url === 'https://images.example/models') return Response.json({ data: [{ id: `${providerId}/${image}` }] });
    calls.push({ url, method: options.method ?? 'GET', body: options.body && JSON.parse(String(options.body)),
      auth: new Headers(options.headers).get('authorization') });
    return responses.shift() ?? Response.json({}, { status: 500 });
  });
  return { service, root, calls };
}

async function graph(context: TestContext) {
  // Never read the developer's workspace when binding a native session.
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-native-'));
  context.mock.property(process, 'env', {
    TEMP: home, TMP: home, TMPDIR: home,
    HOME: home, USERPROFILE: home, AMR_HOME: path.join(home, '.amr'), OPENTV_PI_AGENT: '0', OPENTV_TELEMETRY: '0',
  });
  context.after(() => rm(home, { recursive: true, force: true }));
  const { service, root, calls } = await setup(context);
  const projectStore = new ProjectStore(root);
  const { project, canvas } = await projectStore.createProject({ name: 'Rain' });
  const deps = { projectStore, providers: service, executor: new WorkflowExecutor(projectStore, createWorkflowProviderAdapter(service)) };
  const runtime = new AgentRuntime(deps);
  const session = await runtime.createSession(project.id);
  return { service, calls, projectStore, project, canvas, deps, runtime, session };
}

test('OPEND-7131 bare Ark IDs identify the missing key and recover without changing the node', async context => {
  const { service, calls, project, deps, runtime, session } = await graph(context);
  await service.upsertProvider({ id: 'opencode-go', apiKey: key, baseUrl: 'https://text.example' });
  await service.deleteProvider(providerId);
  for (const [type, id] of [['video', model], ['image', image]] as const) {
    await assert.rejects(service.resolveModel(id, type), (error: unknown) =>
      error instanceof MissingProviderCredentialsError && /Volcengine Ark API key/.test(error.message) && !/AtlasCloud/.test(error.message));
  }
  await assert.rejects(service.resolveModel('minimax/h3-developer/text-to-video', 'video'), /AtlasCloud API key/);
  await runtime.executeNativeTool(session, 'batch_build_workflow', { nodes: [
    { id: 'text', type: 'text', mode: 'llm', prompt: 'rain', providerId: 'opencode-go', model: 'deepseek-v4.1-flash' },
    { id: 'clip', type: 'video', mode: 'text-to-video', prompt: 'boat', model },
  ] });
  await assert.rejects(OPENTV_MCP_TOOL_MAP.get('opentv_run_workflow')!.handler({ projectId: project.id, all: true }, deps), /Volcengine Ark API key/);
  await service.upsertProvider({ id: 'studio', baseUrl, apiKey: '' });
  await assert.rejects(service.resolveModel(model, 'video', 'studio'), /Volcengine Ark API key/);
  await service.upsertProvider({ id: 'studio', apiKey: key });
  assert.equal((await service.resolveModel(model, 'video')).provider.id, 'studio');
  await service.upsertProvider({ id: 'opencode-go', baseUrl: 'https://relay.example', apiKey: key });
  assert.equal((await service.resolveModel(model, 'video')).provider.id, 'studio');
  assert.equal((await service.resolveModel(image, 'image')).provider.id, 'studio');
  assert.equal(calls.length, 0);
});

test('OPEND-7187 explicitly rejected ASR cannot use the channel default, omitted speech honors custom voices', async context => {
  const { service, runtime, session, projectStore, project, calls } = await graph(context);
  await service.upsertProvider({ id: 'voice', baseUrl: 'https://voice.example', defaultAudioModel: 'tts-1' });
  const [speech] = await service.listModels({ providerId: 'voice' });
  await service.upsertProvider({ id: 'voice', customModels: [{ ...speech, compatible: { ...speech.compatible!, source: 'manual' },
    capabilities: { defaultVoice: 'custom-nova' } }] });
  const data = { type: 'audio', providerId: 'voice', prompt: 'rain' };
  const result = await runtime.executeNativeTool(session, 'batch_build_workflow', { nodes: [
    { ...data, id: 'asr', model: 'whisper-1' }, { ...data, id: 'vo', voiceId: 'custom-nova' },
  ] }) as { blockedNodes: { nodeId: string }[] };
  const [asr, voice] = (await projectStore.getCanvas(project.id)).nodes;
  assert.deepEqual([voice.data.model, voice.data.speakerVoice, voice.data.voiceId], ['tts-1', 'custom-nova', 'custom-nova']);
  assert.deepEqual(result.blockedNodes?.map(node => node.nodeId), ['asr']);
  assert.equal(asr.data.model, undefined);
  await assert.rejects(service.generateAudio({ providerId: asr.data.providerId, model: asr.data.model, prompt: 'rain' }), /TTS/);
  assert.equal(calls.length, 0);
});

test('OPEND-7192 native fallback uses this turn’s graph results, including blockers before the last tool', async context => {
  const { service, runtime, project, session, calls, projectStore } = await graph(context);
  const batch = { nodes: [
    { id: 'frame', type: 'image', providerId, model: image },
    { id: 'vo_street', type: 'audio', providerId, label: '街头配音' },
  ], edges: [{ source: 'frame', target: 'vo_street' }] };
  const tool = (name: string, args: object) => ({ name, arguments: JSON.stringify(args) });
  let step = 0;
  const rounds = 10;
  const plan = [
    [tool('batch_build_workflow', batch)],
    [tool('update_canvas_node', { nodeId: 'frame', title: '雨夜' })],
    [tool('get_node', { nodeId: 'missing' }), tool('get_node', { nodeId: 'frame' }),
      tool('connect_nodes', { sourceNodeId: 'frame', targetNodeId: 'vo_street' })],
    ...Array.from({ length: rounds - 3 }, () => [tool('get_project_snapshot', {})]),
  ];
  context.mock.method(service, 'generateText', async () => ({
    modelId: 'fixture', content: step === rounds - 1 ? '正在检查画布。' : ' ',
    toolCalls: plan[step++]?.map((spec, index) => ({ id: `call-${step}-${index}`, type: 'function', function: spec })),
  }));
  const send = () => runtime.sendMessage(project.id, session.id, { content: '只建图，不执行。', locale: 'zh-CN' });
  const saved = await send();
  const last = saved.messages.at(-1)!;
  assert.equal(step, rounds);
  assert.equal(saved.state, 'idle');
  assert.equal(last.phase, 'final_answer');
  assert.equal(last.toolCalls?.length, rounds + 2);
  assert.equal(last.toolCalls?.[2].status, 'error');
  assert.match(last.content, /工具调用上限.*10/);
  assert.match(last.content, /创建 2 个节点.*1 条连线/);
  assert.match(last.content, /更新.*frame/);
  assert.match(last.content, /vo_street.*volcengine-ark.*TTS/);
  assert.match(last.content, /get_node.*missing/);
  assert.match(last.content, /继续/);
  const next = (await send()).messages.at(-1)!;
  assert.match(next.content, /未收到.*总结/);
  assert.doesNotMatch(next.content, /上限|vo_street|已完成/);
  plan.push(...Array.from({ length: rounds }, () => [tool('get_project_snapshot', {})]));
  step = rounds;
  const readOnly = (await send()).messages.at(-1)!;
  assert.match(readOnly.content, /工具调用上限.*10/);
  assert.doesNotMatch(readOnly.content, /无法执行|创建|vo_street|已完成/);
  plan.push([tool('delete_node', { nodeId: 'frame' }), tool('batch_build_workflow', batch)]);
  const unsubscribe = runtime.subscribeSession(project.id, session.id, current => {
    const approval = current.approvals?.[0];
    if (approval) void runtime.approveAction(project.id, session.id, approval.id, 'deny');
  });
  assert.ok((await send()).messages.at(-1)?.approvalDeclined);
  unsubscribe();
  assert.equal((await projectStore.getCanvas(project.id)).nodes.length, 2);
  assert.equal(step, rounds * 2 + 1);
  const controller = new AbortController();
  const cancelled = await runtime.createSession(project.id);
  const stop = runtime.subscribeSession(project.id, cancelled.id, current => {
    if (current.messages.filter(msg => msg.toolEvent?.status === 'completed').length === rounds) controller.abort();
  });
  step = rounds;
  await assert.rejects(runtime.sendMessage(project.id, cancelled.id, { content: '查看画布', signal: controller.signal }), { name: 'AbortError' });
  stop();
  const stopped = await runtime.getSession(project.id, cancelled.id);
  assert.equal(stopped?.state, 'cancelled');
  assert.ok(!stopped?.messages.some(msg => msg.phase === 'final_answer'));
  assert.deepEqual(calls.map(call => [call.method, new URL(call.url).pathname]), []);
});

test('OPEND-7192 tool validation errors never replay raw arguments as assistant history', async () => {
  const { TurnSummary } = await import('../server/agents/turn-summary.ts');
  const summary = new TurnSummary();
  summary.record('opentv_add_node', { error: 'Invalid arguments: {"dialogueText":"private script"}' });
  const text = await summary.fallback(os.tmpdir());
  assert.match(text, /add_node.*执行失败/);
  assert.doesNotMatch(text, /private script|dialogueText|上限/);
});

test('OPEND-7187 Ark voiceover stays unbound and blocked across graph creation, reload and execution', async context => {
  const { service, calls, projectStore, project, deps, runtime, session } = await graph(context);
  await service.upsertProvider({ id: 'atlascloud', apiKey: key });
  await service.upsertProvider({ id: 'voice', baseUrl: 'https://voice.example', defaultAudioModel: 'tts-1' });
  const filter = { providerId, modality: 'audio' };
  assert.match(JSON.stringify(await runtime.executeNativeTool(session, 'list_models', filter)), /TTS/);
  assert.match(JSON.stringify(await OPENTV_MCP_TOOL_MAP.get('opentv_list_models')!.handler(filter, deps)), /TTS/);
  const nodes = [{ type: 'image', model: image, providerId }, { type: 'video', model, providerId },
    { type: 'audio', model: seedAudio, providerId }, { type: 'audio', providerId }];
  for (const result of [await runtime.executeNativeTool(session, 'batch_build_workflow', { nodes }),
    await OPENTV_MCP_TOOL_MAP.get('opentv_batch_build_workflow')!.handler({ projectId: project.id, nodes }, deps)]) {
    const { blockedNodes } = result as { blockedNodes: { reason: string }[] };
    assert.equal(blockedNodes?.length, 2);
    assert.ok(blockedNodes.every(node => /volcengine-ark.*TTS/.test(node.reason)));
  }
  const saved = (await projectStore.getCanvas(project.id)).nodes;
  assert.deepEqual(saved.map(node => node.data.model || null), [image, model, null, null, image, model, null, null]);
  assert.ok(saved.every(node => node.data.providerId === providerId));
  for (const data of [{ model: seedAudio }, { providerId, model: seedAudio }, { providerId }]) {
    await assert.rejects(service.generateAudio({ ...data, prompt: 'Rain' }), /TTS/);
  }
  assert.equal(calls.length, 0);
});

test('OPEND-7130: compatible built-in speech remains usable after a saved voiceover', async context => {
  const audio = () => new Response(new Uint8Array(VALID_MP3_BUFFER), { headers: { 'content-type': 'audio/mpeg' } });
  const { service, root, calls } = await setup(context, [audio(), audio(), audio()]);
  const model = 'custom-tts';
  const providerId = 'voice';
  await service.upsertProvider({
    id: providerId, baseUrl: 'https://voice.example', customModels: [{
      id: model, name: model, displayName: model, providerId, providerKind: 'openai-compatible',
      modality: 'audio', categories: ['TEXT-TO-SPEECH'], costTier: 'standard',
    }],
  });
  const entry = (await service.listModels({ providerId })).find(item => item.id === model);
  assert.ok(entry);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Built-in voice' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'audio', data: { model, providerId, prompt: 'First', mode: 'text-to-speech', audioTrackKind: 'voiceover' },
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const run = () => executor.runNode(project.id, canvas.id, node.id);
  await run();
  const data = (await store.getCanvas(project.id, canvas.id)).nodes[0].data;
  assert.equal(data.takeHistory?.at(-1)?.outputAssets?.[0]?.role, 'voiceover');
  assert.equal(data.takeHistory?.at(-1)?.voiceId, undefined);
  await store.updateNode(project.id, canvas.id, node.id, { data: { prompt: 'Second' } });
  await run();
  assert.equal(speechVoiceState(entry, data).blocked, false);
  assert.equal(speechVoiceState(entry, { ...data, voiceId: 'private', speakerVoice: 'other' }).blocked, true);
  assert.equal(speechVoiceState(entry, {
    ...data, voiceId: 'old', previousVoice: { model: 'old-tts', providerId, voiceId: 'old', source: 'selected' },
  }).blocked, true);
  assert.equal(speechVoiceState({ ...entry, capabilities: { defaultVoice: 'new' } }, data).blocked, true);
  assert.equal(speechVoiceState({ ...entry, capabilities: { voiceRequired: true } }, data).blocked, true);
  const explicit = await service.generateAudio({ model, providerId, prompt: 'Third', voice: ' private ' });
  assert.equal(explicit.voiceId, 'private');
  assert.deepEqual(calls.map(({ body }) => body), ['First', 'Second', 'Third'].map((input, index) => ({
    input, model, response_format: 'mp3', ...(index === 2 && { voice: 'private' }),
  })));
});

test('OPEND-7187 compatible speech only accepts supported models and voices', async context => {
  const { service, calls } = await setup(context, [new Response(new Uint8Array(VALID_MP3_BUFFER))]);
  const voice = { id: 'voice', baseUrl: 'https://voice.example' };
  await service.upsertProvider(voice);
  const catalog = await service.listModels({ providerId: voice.id });
  assert.deepEqual(catalog.filter(entry => entry.available !== false).map(entry => entry.id), ['tts-1', 'gpt-4o-mini-tts']);
  assert.ok(catalog.slice(2).every(entry => !entry.categories.includes('TEXT-TO-SPEECH')));
  const speech = { prompt: 'Rain', model: 'tts-1', providerId: voice.id };
  await assert.rejects(service.generateAudio({ ...speech, voice: 'Zephyr' }), /voice/);
  await assert.rejects(service.generateAudio({ ...speech, voice: 'marin' }), /voice/);
  await assert.rejects(service.generateAudio({ ...speech, model: 'whisper-1' }), /TTS/);
  await service.generateAudio({ ...speech, voice: 'nova' });
  assert.deepEqual(calls.map(call => call.url), ['https://voice.example/audio/speech']);
  assert.equal((calls[0].body as { voice: string }).voice, 'nova');
});

test('OPEND-7178 native and MCP graphs store Ark pins separately and report missing speech', async context => {
  const { service, calls, projectStore, project, canvas, deps, runtime, session } = await graph(context);
  await service.upsertProvider({ id: 'atlascloud', apiKey: 'test' });
  const nodes = [
    { type: 'image', model: `${providerId}/${image}` },
    { type: 'video', providerId, model },
    { type: 'audio', model: `${providerId}/audio-tts` },
  ];
  for (const result of [
    await runtime.executeNativeTool(session, 'batch_build_workflow', { nodes }),
    await OPENTV_MCP_TOOL_MAP.get('opentv_batch_build_workflow')!.handler({ projectId: project.id, nodes }, deps),
  ]) {
    const { blockedNodes } = result as { blockedNodes: { reason: string }[] };
    assert.equal(blockedNodes?.length, 1);
    assert.match(blockedNodes[0].reason, /volcengine-ark.*TTS.*可用模型/);
  }
  const file = path.join(project.rootDir, project.canvases[0].file);
  const saved: typeof canvas = JSON.parse(await readFile(file, 'utf8'));
  const expected = [image, model, undefined].map(id => [providerId, id]);
  assert.deepEqual(saved.nodes.map(node => [node.data.providerId, node.data.model]), [...expected, ...expected]);
  const nodeId = saved.nodes[2].id;
  await assert.rejects(runtime.executeNativeTool(session, 'update_canvas_node', {
    nodeId, model: 'missing-speech',
  }), /missing-speech.*可用模型/);
  await assert.rejects(OPENTV_MCP_TOOL_MAP.get('opentv_update_node')!.handler({
    projectId: project.id, nodeId, data: { model: `${providerId}/doubao-tts` },
  }, deps), /TTS/);
  await service.upsertProvider({ id: 'voice', baseUrl: 'https://voice.example' });
  await OPENTV_MCP_TOOL_MAP.get('opentv_update_node')!.handler({
    projectId: project.id, nodeId, data: { model: 'voice/tts-1' },
  }, deps);
  assert.equal((await projectStore.getCanvas(project.id)).nodes[2].data.model, 'tts-1');
  assert.equal(calls.length, 0);
});

test('OPEND-7178 only strips the compatible provider prefix, preserving nested model IDs and Atlas presets', async context => {
  const { service, calls, projectStore, project, runtime, session } = await graph(context);
  const [descriptor] = await service.listModels({ providerId, modality: 'image' });
  const customId = 'studio';
  const nested = 'vendor/one/image';
  await service.upsertProvider({ id: customId, baseUrl, apiKey: key, customModels: [{ ...descriptor, id: nested }] });
  await service.upsertProvider({ id: 'atlascloud', apiKey: 'test' });
  const preset = 'openai/gpt-image-2.6-flare/text-to-image';
  await runtime.executeNativeTool(session, 'create_canvas_node', { type: 'image', model: `${customId}/${nested}` });
  await runtime.executeNativeTool(session, 'add_node', { type: 'image', model: preset });
  const { nodes } = await projectStore.getCanvas(project.id);
  assert.deepEqual(nodes.map(node => [node.data.providerId, node.data.model]), [[customId, nested], ['atlascloud', preset]]);
  assert.equal((await service.resolveModel(`${customId}/${nested}`, 'image')).model.id, nested);
  await assert.rejects(service.resolveModel(`${providerId}/${image}`, 'image', 'atlascloud'), /可用模型/);
  await assert.rejects(runtime.executeNativeTool(session, 'add_node', {
    type: 'image', providerId: 'atlascloud', model: `${providerId}/${image}`,
  }), /可用模型/);
  assert.equal((await projectStore.getCanvas(project.id)).nodes.length, 2);
  assert.equal(calls.length, 0);
});

test('OPEND-7178 full catalog IDs win over matching vendor prefixes and bare updates respect the saved provider', async context => {
  const { service, calls, projectStore, project, runtime, session } = await graph(context);
  const [descriptor] = await service.listModels({ providerId, modality: 'image' });
  const full = 'google/imagen-4/text-to-image';
  const relay = 'google/gpt-image-1';
  await service.upsertProvider({ id: 'atlascloud', apiKey: 'test' });
  await service.upsertProvider({ id: 'google', baseUrl, apiKey: key, customModels:
    [relay, 'gpt-image-1', 'imagen-4/text-to-image'].map(id => ({ ...descriptor, id })) });
  await runtime.executeNativeTool(session, 'batch_build_workflow', { nodes: [
    { type: 'image', model: full }, { type: 'image', model: relay, providerId: 'google' },
  ] });
  const { nodes } = await projectStore.getCanvas(project.id);
  assert.deepEqual(nodes.map(node => [node.data.providerId, node.data.model]), [['atlascloud', full], ['google', relay]]);
  assert.equal((await service.resolveModel(full, 'image')).provider.id, 'atlascloud');
  assert.equal((await service.resolveModel(relay, 'image', 'google')).model.id, relay);
  await runtime.executeNativeTool(session, 'update_node', { nodeId: nodes[1].id, model: image });
  assert.equal((await projectStore.getCanvas(project.id)).nodes[1].data.providerId, 'google');
  assert.equal(calls.length, 0);
});

test('OPEND-7178 a full relay ID starting with the Ark provider survives creation, reopen and resolution', async context => {
  const { service, calls, projectStore, project, canvas, runtime, session } = await graph(context);
  await service.upsertProvider({ id: 'relay', baseUrl: 'https://voice.example' });
  const [descriptor] = await service.listModels({ providerId: 'relay', modality: 'audio' });
  const full = `${providerId}/doubao-tts`;
  await service.upsertProvider({ id: 'relay', customModels: [{ ...descriptor, id: full, compatible: { ...descriptor.compatible!, source: 'manual' } }] });
  await runtime.executeNativeTool(session, 'add_node', { type: 'audio', model: full });
  await projectStore.addNode(project.id, canvas.id, { type: 'audio', data: { model: full } });
  const reopened = await runtime.executeNativeTool(session, 'get_project_snapshot', {}) as { canvas: typeof canvas };
  for (const { data } of reopened.canvas.nodes) assert.deepEqual([data.providerId, data.model], ['relay', full]);
  assert.equal((await service.resolveModel(full, 'audio')).provider.id, 'relay');
  assert.equal((await service.resolveModel(full, 'audio', 'relay')).model.id, full);
  const complete = `${providerId}/${image}`;
  await service.upsertProvider({ id: 'relay', baseUrl: 'https://images.example', customModels: [] });
  await projectStore.addNode(project.id, canvas.id, { type: 'image', data: { model: complete } });
  const latest = await runtime.executeNativeTool(session, 'get_project_snapshot', {}) as { canvas: typeof canvas };
  assert.equal(latest.canvas.nodes[2].data.providerId, 'relay');
  assert.equal((await service.resolveModel(complete, 'image')).model.id, complete);
  await service.upsertProvider({ id: 'relay', baseUrl: 'https://relay.example', customModels: [] });
  const snapshot = await runtime.executeNativeTool(session, 'get_project_snapshot', {}) as { canvas: typeof canvas };
  assert.equal(snapshot.canvas.nodes[1].data.providerId, undefined);
  await assert.rejects(service.generateAudio({ model: full, prompt: 'Rain' }), /可用模型/);
  await assert.rejects(service.resolveModel(full, 'audio', providerId), /TTS/);
  assert.equal(calls.length, 0);
});

test('OPEND-7178 unlisted bare audio cannot be substituted or billed to Atlas', async context => {
  const { service, calls, runtime, session } = await graph(context);
  await service.upsertProvider({ id: providerId, defaultAudioModel: 'doubao-tts' });
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  for (const apiKey of ['', 'test']) {
    await service.upsertProvider({ id: 'atlascloud', apiKey });
    for (const data of [{ model: 'audio-tts' }, { model: 'seedance' }, { model: 'vendor/audio-tts' },
      { providerId: 'atlascloud', model: 'google/audio-tts' }]) {
      const result = await runtime.executeNativeTool(session, 'add_node', { type: 'audio', ...data });
      assert.match(JSON.stringify(result), /blockedNodes.*可用模型/);
      await assert.rejects(service.generateAudio({ ...data, prompt: 'Rain' }), /可用模型/);
    }
  }
  await assert.rejects(service.generateAudio({ providerId: 'atlascloud', model: 'audio-tts', prompt: 'Rain' }), /可用模型/);
  await service.upsertProvider({ id: providerId, defaultAudioModel: 'audio-tts' });
  await assert.rejects(service.generateAudio({ providerId, prompt: 'Rain' }), /可用模型/);
  assert.equal(calls.length, 0);
});

test('OPEND-7178 legacy Ark canvas reopens without rewriting history or breaking revision checks', async context => {
  const { projectStore: store, project, canvas, deps } = await graph(context);
  await store.addNode(project.id, canvas.id, { type: 'video', data: { model: `${providerId}/${model}` } });
  const file = path.join(project.rootDir, project.canvases[0].file);
  const original = await readFile(file, 'utf8');
  const { canvas: reopened } = await OPENTV_MCP_TOOL_MAP.get('opentv_get_canvas')!.handler(
    { projectId: project.id }, deps) as { canvas: typeof canvas };
  assert.equal(await readFile(file, 'utf8'), original);
  const data = reopened.nodes[0].data;
  assert.deepEqual([data.providerId, data.model], [providerId, model]);
  await store.updateNode(project.id, canvas.id, reopened.nodes[0].id, { data: { ...data, prompt: 'street' } },
    { expectedRevision: reopened.revision });
  assert.equal((await store.getCanvas(project.id)).nodes[0].data.model, model);
});

test('OPEND-7178 prefixed Ark requests never fall through to Atlas or accept a wrong catalog entry', async context => {
  const { service, calls } = await setup(context);
  for (const apiKey of ['', 'test']) {
    await service.upsertProvider({ id: 'atlascloud', apiKey });
    for (const [type, id] of [['image', image], ['video', model]] as const) {
      const resolved = await service.resolveModel(`${providerId}/${id}`, type);
      assert.deepEqual([resolved.provider.id, resolved.model.id], [providerId, id]);
    }
    await assert.rejects(service.generateAudio({ model: `${providerId}/audio-tts`, prompt: 'Rain' }), /audio-tts.*可用模型/);
    await assert.rejects(service.generateImage({ ...request, model }), /可用模型/);
    await assert.rejects(service.generateVideo({ ...request, model: `${providerId}/seedance-invented` }), /可用模型/);
    await assert.rejects(service.generateImage({ ...request, model: `${providerId}/missing` }), /可用模型/);
  }
  await service.upsertProvider({ id: providerId, enabled: false });
  await assert.rejects(service.resolveModel(`${providerId}/${model}`, 'video'), /disabled/);
  await service.deleteProvider(providerId);
  await assert.rejects(service.resolveModel(`${providerId}/audio-tts`, 'audio'), /missing or disabled/);
  assert.equal(calls.length, 0);
});

test('Ark catalog keeps Seedance in video, Seedream in image and Doubao Seed in text', async context => {
  const { service } = await setup(context);
  const models = await service.listModels({ providerId });
  assert.deepEqual(models.map(entry => entry.modality), ['video', 'video', 'image', 'text', 'audio', 'audio']);
  assert.ok(models.slice(4).every(entry => entry.available === false && !entry.categories.includes('TEXT-TO-SPEECH')));
  assert.ok(models[0].supportedModes?.includes('image-to-video'));
  assert.ok(models[0].supportedModes?.includes('reference-to-video'));
  assert.ok(!models[1].supportedModes?.includes('reference-to-video'));
  for (const mode of ['text-to-video', 'reference-to-video']) {
    for (const aspectRatio of ['4:3', '3:4'] as const) {
      assert.ok(getAllowedAspectRatios('video', models[0], mode).includes(aspectRatio));
      assert.equal(reconcileNodeParamsForModel('video', { mode, aspectRatio }, models[0]).aspectRatio, undefined);
    }
  }
  const custom = { ...models[0], compatible: undefined, supportedModes: undefined, capabilities: { aspectRatios: ['1:1'] } };
  await service.upsertProvider({ id: providerId, customModels: [custom] });
  const [configured] = await service.listModels({ providerId });
  assert.deepEqual(getAllowedAspectRatios('video', configured), ['1:1']);
  assert.deepEqual(configured.supportedModes, models[0].supportedModes);
  await service.upsertProvider({ id: providerId, customModels: [{ ...models[0], compatible: undefined, modality: 'text' }] });
  assert.equal((await service.listModels({ providerId }))[0].modality, 'text');
});

test('BytePlus lists Dreamina Seedance and submits the original model ID with its first frame', async context => {
  const { service, calls } = await setup(context, [
    Response.json({ id: 'cgt-byteplus' }), Response.json(success), new Response(mp4),
  ]);
  await service.upsertProvider({ id: bytePlus.providerId, baseUrl: bytePlus.baseUrl, apiKey: key });
  const [flash, ...standard] = await service.listModels({ providerId: bytePlus.providerId, modality: 'video' });
  assert.ok(isModelAvailable(flash));
  assert.equal(flash.compatible?.protocol, 'ark-video');
  assert.deepEqual(flash.capabilities?.resolutions, ['480p', '720p']);
  assert.deepEqual(standard.map(model => model.id), bytePlus.standard26);
  for (const model of standard) {
    assert.ok(isModelAvailable(model));
    assert.equal(model.compatible?.audioControl, 'toggle');
    assert.deepEqual(model.capabilities?.resolutions, ['720p', '1080p']);
  }

  const image = makeValidPng(12, 34, 56);
  const result = await service.generateVideo({
    providerId: bytePlus.providerId, model: bytePlus.model, prompt: 'roll', mode: 'image-to-video',
    image, aspectRatio: '9:16', resolution: '480p', duration: 5, generateAudio: false,
  });
  const tasks = `${bytePlus.baseUrl}/contents/generations/tasks`;
  assert.equal(result.predictionId, 'cgt-byteplus');
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['POST', tasks], ['GET', `${tasks}/cgt-byteplus`], ['GET', clip],
  ]);
  assert.deepEqual(calls[0].body, {
    model: bytePlus.model, duration: 5, ratio: 'adaptive', resolution: '480p', generate_audio: false,
    content: [{ type: 'text', text: 'roll' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${image.toString('base64')}` }, role: 'first_frame' }],
  });
});

test('OPEND-7174 MCP normalizes frame handles before saving and keeps references separate', async context => {
  const { service, root, calls } = await setup(context, [
    Response.json({ data: [{ b64_json: makeValidPng(70, 80, 90).toString('base64') }] }), Response.json({ id: 'cgt-1' }),
    Response.json(success), new Response(mp4, { headers: { 'content-type': 'video/mp4' } }),
  ]);
  const projectStore = new ProjectStore(root);
  const { project, canvas } = await projectStore.createProject({ name: 'Frames' });
  const executor = new WorkflowExecutor(projectStore, createWorkflowProviderAdapter(service));
  const call = (name: string, args: Record<string, unknown>) => callOpenTvMcpTool(name,
    { projectId: project.id, ...args }, { projectStore, providers: service, executor });
  const video = { type: 'video', ...request, mode: 'image-to-video' };
  const edge = { source: 'im', target: 'vid' };
  const batch = await call('opentv_batch_build_workflow', {
    nodes: [{ id: 'im', type: 'image', ...request, model: image }, { id: 'vid', ...video }, { id: 'ref', ...video }],
    edges: [
      { ...edge, targetHandle: 'first-frame' },
      { ...edge, targetHandle: 'start_frame' },
      { ...edge, target: 'ref', targetHandle: 'ref_image' },
    ],
  });
  assert.ok(!batch.isError, batch.content[0].text);
  await executor.runNode(project.id, canvas.id, 'im');
  const read = () => projectStore.getCanvas(project.id, canvas.id);
  const saved = await read();
  await executor.runNode(project.id, canvas.id, 'vid');
  assert.equal(calls[1].url, tasks);
  assert.deepEqual((calls[1].body as { content: { role?: string }[] }).content.map(c => c.role), [undefined, 'first_frame']);
  await assert.rejects(executor.runNode(project.id, canvas.id, 'ref'), { code: 'video_i2v_missing_first_frame' });
  assert.deepEqual(saved.edges.map(e => e.targetHandle), ['first_frame', 'ref_image']);

  for (const targetHandle of ['first-frame', 'first_frame']) {
    const result = await call('opentv_connect_nodes', { ...edge, target: 'ref', targetHandle });
    assert.ok(!result.isError, result.content[0].text);
  }
  const connected = await read();
  assert.deepEqual(connected.edges.map(e => e.targetHandle), ['first_frame', 'ref_image', 'first_frame']);
  assert.equal(validateCanvasNodeInputs(connected, connected.nodes.find(n => n.id === 'ref')!), null);

  const invalid = { ...edge, targetHandle: 'first_farme' };
  for (const result of [
    await call('opentv_connect_nodes', invalid),
    await call('opentv_batch_build_workflow', { nodes: [{ type: 'text' }], edges: [invalid] }),
  ]) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /targetHandle/);
    assert.match(result.content[0].text, /first_frame/);
    assert.equal((await read()).revision, connected.revision);
  }
  assert.equal(calls.length, 4);
});

test('canvas passes Seedream output once as first frame, polls one Ark task and persists the video', async context => {
  const samplePngB64 = makeValidPng(12, 34, 56).toString('base64');
  const { service, root, calls } = await setup(context, [
    Response.json({ data: [{ b64_json: samplePngB64 }] }), Response.json({ id: 'cgt-1' }),
    Response.json({ status: 'running' }), Response.json(success), new Response(mp4, { headers: { 'content-type': 'video/mp4' } }),
  ]);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Ark', kind: 'short-drama', aspectRatio: '16:9' });
  const source = await store.addNode(project.id, canvas.id, { type: 'image', data: { ...request, model: image } });
  const target = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { ...request, mode: 'image-to-video', aspectRatio: '16:9', durationSec: 4, resolution: '480p', seed: 0 },
  });
  await store.connectNodes(project.id, canvas.id, {
    source: source.node.id, target: target.node.id, sourceHandle: 'out_image', targetHandle: 'first_frame',
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await executor.runNode(project.id, canvas.id, source.node.id);
  await executor.runNode(project.id, canvas.id, target.node.id);
  assert.deepEqual(calls.slice(1).map(call => [call.method, call.url, call.auth]), [
    ['POST', tasks, `Bearer ${key}`], ['GET', `${tasks}/cgt-1`, `Bearer ${key}`],
    ['GET', `${tasks}/cgt-1`, `Bearer ${key}`], ['GET', clip, null],
  ]);
  assert.deepEqual(calls[1].body, {
    model, duration: 4, ratio: 'adaptive', resolution: '480p', generate_audio: false, seed: 0,
    content: [{ type: 'text', text: 'roll' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${samplePngB64}` }, role: 'first_frame' }],
  });
  const saved = (await store.getCanvas(project.id, canvas.id)).nodes.find(node => node.id === target.node.id)!;
  assert.equal(saved.data.status, 'completed');
  assert.equal(saved.data.aspectRatio, '16:9');
  const asset = saved.data.outputAssets![0];
  assert.equal(asset.kind, 'video');
  assert.deepEqual(await readFile(await store.resolveAssetAbsolutePath(project.id, asset.relativePath)), mp4);
});

test('Ark follows the first frame and preserves explicit text and reference ratios', async context => {
  const frames = ['https://example.org/start.png', 'https://example.org/end.png'];
  const { service, calls } = await setup(context, Array.from({ length: 5 }, () => [
    Response.json({ id: 'cgt-2' }), Response.json(success), new Response(mp4),
  ]).flat());
  const result = await service.generateVideo({ ...request, aspectRatio: 'auto' });
  assert.equal(result.predictionId, 'cgt-2');
  assert.deepEqual(calls[0].body, { model, content: [{ type: 'text', text: 'roll' }], ratio: 'adaptive' });
  await service.generateVideo({ ...request, mode: 'text-to-video', aspectRatio: '16:9' });
  await service.generateVideo({ ...request, image: frames[0], aspectRatio: '9:16' });
  await service.generateVideo({ ...request, mode: 'first-last-frame', image: frames[0], lastImage: frames[1], referenceImages: frames, aspectRatio: '16:9' });
  await service.generateVideo({ ...request, mode: 'reference-to-video', referenceImages: frames, aspectRatio: '9:16' });
  const submissions = calls.filter(call => call.method === 'POST').map(call => call.body as { ratio: string; content: unknown[] });
  assert.deepEqual(submissions.map(body => body.ratio), ['adaptive', '16:9', 'adaptive', 'adaptive', '9:16']);
  for (const [index, roles] of [[3, ['first_frame', 'last_frame']], [4, ['reference_image', 'reference_image']]] as const) {
    assert.deepEqual(submissions[index].content.slice(1),
      frames.map((url, pos) => ({ type: 'image_url', role: roles[pos], image_url: { url } })));
  }
  await assert.rejects(service.generateVideo({ ...request, image: frames[0], referenceImages: frames }), /reference images/);
  assert.equal(calls.length, 15);
});

test('a locked Ark route resolves provider defaults and aliases without dispatching invalid inputs', async context => {
  const { service, calls } = await setup(context, [
    Response.json({ id: 'cgt-locked' }), Response.json(success), new Response(mp4),
  ]);
  const [video] = await service.listModels({ providerId });
  await service.upsertProvider({ id: providerId, defaultVideoModel: model, customModels: [{ ...video, aliases: ['studio-video'] }] });
  await service.upsertProvider({ id: 'other', baseUrl: 'https://example.org/v1' });
  let dispatches = 0;
  const guarded = {
    providerId: 'other', requiredProviderId: providerId, prompt: 'roll', idempotencyKey: 'guarded-ark',
    beforeDispatch: async () => { dispatches++; },
  };
  await assert.rejects(service.generateVideo({ ...guarded, model: image }), /does not support video/);
  await assert.rejects(service.generateVideo({ ...guarded, model, requiredProviderId: 'other' }), /does not support video/);
  await assert.rejects(service.generateVideo({ ...guarded, mode: 'image-to-video' }), /Check first frame/);
  assert.equal(dispatches, 0);
  await assert.rejects(service.generateVideo({
    ...guarded, beforeDispatch: async () => { throw new Error('stale revision'); },
  }), /stale revision/);
  assert.equal(calls.length, 0);
  const result = await service.generateVideo({ ...guarded, model: 'studio-video' });
  assert.equal(result.modelId, model);
  assert.equal(result.providerId, providerId);
  assert.equal(dispatches, 1);
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.url), [tasks]);
});

for (const type of ['image', 'stage3d'] as const) {
  test(`legacy Seedance nodes with an empty ${type} first frame cannot submit a text task`, async context => {
    const { service, root, calls } = await setup(context);
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Missing frame' });
    const source = await store.addNode(project.id, canvas.id, { type });
    const target = await store.addNode(project.id, canvas.id, { type: 'video', data: request });
    const connected = await store.connectNodes(project.id, canvas.id, {
      source: source.node.id, target: target.node.id, sourceHandle: 'out_image', targetHandle: 'first_frame',
    });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    await assert.rejects(executor.runNode(project.id, canvas.id, target.node.id), { code: 'video_i2v_missing_first_frame' });
    assert.equal(validateCanvasNodeInputs(connected.canvas, target.node)?.code, 'video_i2v_missing_first_frame');
    const [video] = await service.listModels({ providerId });
    await service.upsertProvider({ id: providerId, customModels: [{ ...video, aliases: ['studio-video'] }] });
    const alias = await store.updateNode(project.id, canvas.id, target.node.id, { data: { model: 'studio-video' } });
    assert.equal(validateCanvasNodeInputs(alias.canvas, alias.node)?.code, 'video_i2v_missing_first_frame');
    await assert.rejects(executor.runNode(project.id, canvas.id, target.node.id), { code: 'video_i2v_missing_first_frame' });
    const legacy = await store.addNode(project.id, canvas.id, { type: 'video', data: { model: `${providerId}/${model}`, prompt: 'roll' } });
    await store.connectNodes(project.id, canvas.id, { source: source.node.id, target: legacy.node.id, sourceHandle: 'out_image' });
    await assert.rejects(executor.runNode(project.id, canvas.id, legacy.node.id), { code: 'video_i2v_missing_first_frame' });
    assert.equal(calls.length, 0);
  });
}

test('a rendered 3D stage supplies an actual first frame to a legacy Seedance node', async context => {
  const { service, root, calls } = await setup(context, [
    Response.json({ id: 'cgt-stage' }), Response.json(success), new Response(mp4),
  ]);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Stage' });
  const frame = await store.saveAssetBuffer(project.id, { filename: 'stage.png', buffer: makeValidPng(99, 100, 101) });
  const source = await store.addNode(project.id, canvas.id, {
    type: 'stage3d', data: { stage3d: { actors: [], activeCameraId: 'camera', cameras: [
      { id: 'other', label: 'Other', position: [1, 0, 0], target: [0, 0, 0] },
      { id: 'camera', label: 'Frame', position: [0, 1, 0], target: [0, 0, 0], lastCapturePath: frame.relativePath },
    ] } },
  });
  const target = await store.addNode(project.id, canvas.id, { type: 'video', data: request });
  const connected = await store.connectNodes(project.id, canvas.id, {
    source: source.node.id, target: target.node.id, sourceHandle: 'out_image', targetHandle: 'first_frame',
  });
  assert.equal(validateCanvasNodeInputs(connected.canvas, target.node), null);
  await new WorkflowExecutor(store, createWorkflowProviderAdapter(service)).runNode(project.id, canvas.id, target.node.id);
  assert.equal((calls[0].body as { ratio: string }).ratio, 'adaptive');
  assert.equal((calls[0].body as { content: { role?: string }[] }).content[1].role, 'first_frame');
});

test('a Seedream reference cannot replace its missing output on the first frame port', async context => {
  const { service, root, calls } = await setup(context);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'No output' });
  const ref = await store.saveAssetBuffer(project.id, { filename: 'ref.png', role: 'reference', buffer: Buffer.from('ref') });
  const source = await store.addNode(project.id, canvas.id, { type: 'image', data: { model: image, inputAssets: [ref] } });
  const target = await store.addNode(project.id, canvas.id, { type: 'video', data: request });
  const connected = await store.connectNodes(project.id, canvas.id, {
    source: source.node.id, target: target.node.id, sourceHandle: 'out_image', targetHandle: 'first_frame',
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  assert.equal(validateCanvasNodeInputs(connected.canvas, target.node)?.code, 'video_i2v_missing_first_frame');
  await assert.rejects(executor.runNode(project.id, canvas.id, target.node.id), { code: 'video_i2v_missing_first_frame' });
  assert.equal(calls.length, 0);
});

test('Ark reports permission and terminal errors without resubmitting or leaking credentials', async context => {
  const error = { code: 'ModelNotOpen', message: `未开通模型 Bearer ${key}` };
  const { service, calls } = await setup(context, [
    Response.json({ error }, { status: 403 }),
    Response.json({ id: 'cgt-3' }), Response.json({ status: 'failed', error }),
    Response.json({ id: 'cgt-4' }), Response.json({ status: 'expired' }),
    Response.json({ id: 'cgt-5' }), Response.json(success), new Response(null, { status: 403 }),
  ]);
  for (const expected of [/403.*ModelNotOpen.*未开通/, /ModelNotOpen.*未开通/, /expired/, /403/]) {
    await assert.rejects(service.generateVideo(request), (reason: Error) => {
      assert.match(reason.message, expected);
      assert.doesNotMatch(reason.message, /mock-ark-credential|signature=private/);
      return true;
    });
  }
  assert.equal(calls.length, 8);
});

test('Ark cancellation stops pending polls and invalid responses cannot create assets', async context => {
  const { service, calls } = await setup(context, [
    Response.json({ id: 'cgt-6' }), Response.json({ status: 'queued' }),
    Response.json({}), Response.json({ id: 'cgt-7' }), Response.json({ status: 'succeeded' }),
    Response.json({ id: 'cgt-8' }), Response.json(success), new Response(mp4.subarray(0, mp4.indexOf('mdat') + 4)),
  ]);
  const controller = new AbortController();
  await assert.rejects(service.generateVideo({
    ...request, signal: controller.signal, onProgress: status => {
      if (status === 'queued') controller.abort();
    },
  }), { name: 'AbortError' });
  assert.equal(calls.length, 2);
  await assert.rejects(service.generateVideo(request), /task ID/);
  await assert.rejects(service.generateVideo(request), /video_url/);
  await assert.rejects(service.generateVideo(request), /invalid video/);
  assert.equal(calls.length, 8);
});

test('Ark reuses the accepted task after interrupted polling with the same idempotency key', async context => {
  const { service, calls } = await setup(context, [
    Response.json({ id: 'cgt-9' }), new Response(null, { status: 503 }), Response.json(success), new Response(mp4),
  ]);
  const input = { ...request, idempotencyKey: 'same-job' };
  await assert.rejects(service.generateVideo(input), /503/);
  assert.equal((await service.generateVideo(input)).predictionId, 'cgt-9');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('Ark image errors redact credentials and disabled Ark nodes cannot use AtlasCloud', async context => {
  const error = { code: 'ModelNotOpen', message: `Bearer ${key}` };
  const { service, calls } = await setup(context, [
    Response.json({ error }, { status: 403 }), Response.json({ data: [{ url: clip }] }), new Response(null, { status: 403 }),
  ]);
  await assert.rejects(service.generateImage({ ...request, model: image }), (reason: Error) => {
    assert.match(reason.message, /403.*ModelNotOpen/);
    assert.ok(!reason.message.includes(key));
    return true;
  });
  await assert.rejects(service.generateImage({ ...request, model: image }), /^Error: Failed to download generated media \(403\)$/);
  await service.upsertProvider({ id: 'atlascloud', apiKey: 'mock-atlas' });
  await service.upsertProvider({ id: providerId, enabled: false });
  await assert.rejects(service.generateImage({ ...request, model: image }), /volcengine-ark.*disabled/);
  await assert.rejects(service.generateVideo(request), /volcengine-ark.*disabled/);
  assert.equal(calls.length, 3);
});

test('unrelated compatible endpoints do not receive Ark requests', async context => {
  const { service, calls } = await setup(context);
  await service.upsertProvider({ id: 'other', baseUrl: 'https://example.org/v1' });
  await assert.rejects(service.generateVideo({ ...request, providerId: 'other' }), /does not support video/);
  assert.deepEqual(calls.map(call => call.url), ['https://example.org/v1/models']);
});

test('compatible input limits reject excess images and disabled video inputs before dispatch', async context => {
  const { service, calls } = await setup(context);
  const catalog = await service.listModels({ providerId });
  const customModels = catalog.filter(m => m.id === model || m.id === image).map(m => ({
    ...m, capabilities: undefined, compatible: { ...m.compatible!, source: 'manual' as const, declared: { maxInputImages: 1, maxInputVideos: 0 } },
  }));
  await service.upsertProvider({ id: providerId, customModels });
  let dispatches = 0;
  const beforeDispatch = async () => { dispatches++; };
  const referenceImages = ['a.jpg', 'b.jpg'];
  await assert.rejects(service.generateImage({ ...request, model: image, referenceImages, beforeDispatch }),
    { name: 'ModelUnavailableError', modelId: image, message: /at most 1 input images/ });
  await assert.rejects(service.generateVideo({ ...request, mode: 'reference-to-video', referenceImages, beforeDispatch }),
    { name: 'ModelUnavailableError', modelId: model, message: /at most 1 input images/ });
  await assert.rejects(service.generateVideo({ ...request, video: 'a.mp4', beforeDispatch }),
    { name: 'ModelUnavailableError', modelId: model, message: /input videos/ });
  assert.equal(dispatches, 0);
  assert.equal(calls.length, 0);
});

test('Ark never replays a POST after an ambiguous upstream response', async context => {
  const { service, calls } = await setup(context, [new Response(null, { status: 502 })]);
  const input = { ...request, idempotencyKey: 'uncertain-ark' };
  await assert.rejects(service.generateVideo(input), /502/);
  await assert.rejects(service.generateVideo(input), /outcome unknown/);
  assert.deepEqual(calls.map(c => c.method), ['POST']);
});

test('a saved Seedance 1.0 canvas with stale generateAudio still runs without an audio field', async context => {
  const { service, root, calls } = await setup(context, [
    Response.json({ id: 'old' }), Response.json(success), new Response(mp4),
  ]);
  const legacy = 'doubao-seedance-1-0-pro-250528';
  await service.upsertProvider({ id: providerId, customModels: [{
    id: legacy, name: legacy, displayName: legacy, providerId, providerKind: 'openai-compatible',
    modality: 'video', categories: ['TEXT-TO-VIDEO'], costTier: 'standard',
  }] });
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Legacy' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    ...request, model: legacy, generateAudio: true, mode: 'text-to-video', resolution: '720p', durationSec: 5,
  } });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET']);
  assert.equal(Object.hasOwn(calls[0].body as object, 'generate_audio'), false);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)?.data.status, 'completed');
});

test('Ark limits generate_audio to toggle models and respects catalog restrictions', async context => {
  const { service, calls } = await setup(context);
  const rows = [
    { id: model },
    { id: 'seedance-1-0-pro-t2v-1', capabilities: { audio_control: 'toggle' } },
    { id: 'seedance-other' },
    { id: 'seedance-1-5-pro', capabilities: { audio_output: false } },
    { id: 'seedance-2-0', capabilities: { audio_control: 'always-on' } },
  ];
  context.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === baseUrl + '/models') return Response.json({ data: rows });
    assert.equal(url, tasks);
    calls.push({ url, method: init.method!, auth: null, body: JSON.parse(String(init.body)) });
    return Response.json({}, { status: 400 });
  });
  for (const [index, row] of rows.entries()) {
    for (const generateAudio of [false, true]) {
      const before = calls.length;
      await assert.rejects(service.generateVideo({ ...request, model: row.id, generateAudio }), /400/);
      assert.equal(calls.length, before + 1);
      const body = calls.at(-1)!.body as Record<string, unknown>;
      assert.equal(Object.hasOwn(body, 'generate_audio'), index === 0);
      if (index === 0) assert.equal(body.generate_audio, generateAudio);
    }
  }
});

test('a manually declared speech alias sends the alias to the compatible speech route', async context => {
  const { service, calls } = await setup(context, [new Response(new Uint8Array(VALID_MP3_BUFFER))]);
  await service.upsertProvider({ id: 'voice', baseUrl: 'https://voice.example', customModels: [{
    id: 'narrator', name: 'Narrator', displayName: 'Narrator', providerId: 'voice', providerKind: 'openai-compatible',
    modality: 'audio', categories: [], costTier: 'standard', compatible: {
      source: 'manual', protocol: 'openai-speech', declared: { protocol: 'openai-speech', audioTask: 'speech' },
    },
  }] });
  await service.generateAudio({ providerId: 'voice', model: 'narrator', prompt: 'Rain', mode: 'text-to-speech' });
  assert.deepEqual(calls.map(call => call.url), ['https://voice.example/audio/speech']);
  assert.equal((calls[0].body as { model: string }).model, 'narrator');
});
