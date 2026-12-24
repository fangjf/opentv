import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startMockCollector } from './helpers/tracking-collector.ts';
import { ProviderService } from '../server/providers/store.ts';
import { GenerationTrace, generationStep } from '../server/generation-tracking.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ModelUnavailableError } from '../server/providers/errors.ts';
import { generateOpenDesignVideo } from '../server/providers/opendesign.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

function recording(t: TestContext) {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  return { tracker, events: () => capture.mock.calls.map(call => call.arguments) };
}

for (const scope of ['single_node', 'workflow', 'resolved']) {
  test('video preflight reports exactly once for ' + scope, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'video-failure-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new ProjectStore(dir);
    const { project, canvas } = await store.createProject({ name: 'preflight' });
    const model = 'private-model';
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [{ id: 'clip', type: 'video', position: { x: 0, y: 0 }, data: {
        nodeType: 'video', label: 'clip', prompt: 'private-prompt', status: 'idle', model,
        ...(scope === 'resolved' ? { mode: 'text-to-video' } : {}),
      } }], edges: [],
    });
    const { tracker, events } = recording(t);
    const unavailable = async (): Promise<never> => { throw new ModelUnavailableError(model, 'unavailable'); };
    const unexpected = async (): Promise<never> => assert.fail('unexpected generation');
    const executor = new WorkflowExecutor(store, {
      implicitVideoModel: unavailable, validateMediaBindings: unavailable,
      generateText: unexpected, generateImage: unexpected, generateVideo: unexpected, generateAudio: unexpected,
    }, {}, tracker);
    const workflow = scope === 'workflow';
    await assert.rejects(workflow ? executor.runWorkflow(project.id, canvas.id, { all: true }) :
      executor.runNode(project.id, canvas.id, 'clip'), ModelUnavailableError);
    const terminal = events().filter(([name]) => name.endsWith('_finished'));
    assert.deepEqual(terminal.map(([name]) => name), [workflow ? 'workflow_run_finished' : 'generation_finished']);
    const props = terminal[0][1]!;
    assert.equal(props.outcome, 'failure');
    assert.equal(props.failure_stage, workflow ? 'preflight' : 'prepare');
    if (workflow) assert.equal(props.executed_nodes, 0);
    else assert.equal(props.attempt_no, 1);
    for (const key of ['has_first_frame', 'has_last_frame']) {
      if (scope === 'resolved') assert.equal(props[key], false);
      else assert.equal(key in props, false);
    }
  });
}

const secret = 'https://private.example.com/image /users/private/file.png private-prompt';
for (const scenario of ['first', 'both', 'reference', 'style', 'none', 'read', 'upload', 'submit', 'download']) {
  test('platform video telemetry follows the wire request and failure in ' + scenario, async t => {
    const style = scenario === 'style';
    const { state, home } = await createTv104Fixture(t, style ? await resolveMediaBinaries() : undefined);
    const collector = await startMockCollector();
    t.after(() => collector.close());
    const tracker = new OpenTvTracker({
      configDir: home, env: {}, endpoint: collector.url, environment: 'test', forceAllowInTests: true,
      initialTelemetryEnabled: true, readMachineId: () => null,
    });
    t.after(() => tracker.shutdown());
    const trace = new GenerationTrace(tracker, { nodeType: 'video', runScope: 'single_node' });
    const model = 'opendesign:magi-2';
    trace.resolved(model, 'opendesign-account');
    const first = ['first', 'both', 'read', 'upload'].includes(scenario);
    const last = scenario === 'both';
    const code = scenario === 'first' ? 'plan_required' : secret;
    if (['first', 'both', 'none', 'style'].includes(scenario)) {
      state.terminalStatus = 'failed';
      state.taskError = style ? 'content_policy_violation' : { code, message: secret };
    }
    if (scenario === 'upload') state.rejectUpload = true;
    if (scenario === 'submit') state.rejectSubmit = true;
    state.videoErrorBody = { code: scenario === 'submit' ? 'insufficient_balance' : 'invalid_token', message: secret };
    if (scenario === 'download') state.contentStatus = 402;
    const result = trace.run(() => generateOpenDesignVideo({
      model, prompt: secret, workspaceId: 'ws_plus',
      image: scenario === 'read' ? path.join(home, 'missing.png') : first || style ? VALID_PNG_BUFFER : undefined,
      video: style ? VALID_MP4_BUFFER : undefined,
      lastImage: last ? VALID_PNG_BUFFER : undefined,
      referenceImages: scenario === 'reference' ? [VALID_PNG_BUFFER] : undefined,
    }));
    if (scenario === 'reference') {
      await result;
      trace.finish({ outcome: 'success' });
    } else {
      await assert.rejects(result, error => {
        trace.finish({ outcome: 'failure', error, attemptNo: 1 });
        return true;
      });
    }
    await tracker.flush();
    const terminal = collector.events.filter(e => e.event === 'generation_finished');
    assert.equal(terminal.length, 1);
    const props = terminal[0].properties!;
    assert.doesNotMatch(JSON.stringify(collector.batches), /private|file\.png|missing\.png|https?:\/\//);
    if (scenario === 'both' || scenario === 'download') assert.equal(props.error_category, 'runtime');
    if (scenario === 'submit') assert.equal(props.error_category, 'server_error');
    const roles = (state.videoSubmissions[0]?.body.images as { role: string }[] | undefined)?.map(i => i.role) ?? [];
    if (state.videoSubmissions.length) {
      assert.equal(roles.includes('first_frame'), first);
      assert.equal(roles.includes('last_frame'), last);
    }
    if (style) assert.deepEqual(roles, ['reference']);
    const expectedCode = style ? 'content_policy_violation' : scenario === 'first' ? code : 'other';
    const stage = state.terminalStatus ? 'poll' : scenario === 'reference' ? undefined : scenario;
    assert.deepEqual([props.has_first_frame, props.has_last_frame, props.failure_stage, props.upstream_error_code],
      [first, last, stage, state.terminalStatus ? expectedCode : undefined]);
  });
}

test('platform image reference validation reports read before dispatch', async t => {
  const { studio } = await createQuotaFixture(t);
  const resolved = await studio.providers.resolveModel('opendesign:nano-banana-3', 'image');
  t.mock.method(studio.providers, 'resolveModel', async () => ({
    ...resolved, model: { ...resolved.model, supportsReferenceImages: true },
  }));
  const { tracker, events } = recording(t);
  const trace = new GenerationTrace(tracker, { nodeType: 'image' });
  await assert.rejects(trace.run(() => studio.providers.generateImage({
    model: 'opendesign:nano-banana-3', prompt: 'rain', referenceImages: [path.join(tmpdir(), 'private-missing.png')],
  })), error => {
    assert.equal((error as { code?: string }).code, 'media_input_missing');
    trace.finish({ outcome: 'failure', error });
    return true;
  });
  assert.equal(events().at(-1)![1]!.failure_stage, 'read');
  assert.doesNotMatch(JSON.stringify(events()), /private-missing/);
});

for (const nodeType of ['image', 'audio'] as const) {
  test('platform ' + nodeType + ' reports download when the generated asset returns 404', async t => {
    const { studio } = await createQuotaFixture(t, { unpricedDownloadFailure: true });
    const { tracker, events } = recording(t);
    const trace = new GenerationTrace(tracker, { nodeType });
    const { providers } = studio;
    const model = nodeType === 'image' ? 'opendesign:nano-banana-3' : 'opendesign:elevenlabs-sound-v3';
    if (nodeType === 'audio') {
      const resolved = await providers.resolveModel('opendesign:nano-banana-3', 'image');
      t.mock.method(providers, 'resolveModel', async () => ({
        provider: resolved.provider, model: { ...resolved.model, id: model, modality: nodeType },
      }));
    }
    const request = { model, prompt: 'rain' };
    await assert.rejects(trace.run(() => nodeType === 'image'
      ? providers.generateImage(request) : providers.generateAudio(request)), error => {
      assert.match(String(error), /404/);
      trace.finish({ outcome: 'failure', error });
      return true;
    });
    const terminal = events().filter(([name]) => name === 'generation_finished');
    assert.deepEqual(terminal.map(([, props]) => props?.failure_stage), ['download']);
    assert.equal(terminal[0][1]?.upstream_error_code, undefined);
    assert.equal(trace.failureDetails(nodeType).failureStage, 'save');
  });
}

test('quote failures stay with the failed operation and never overwrite another failure', async t => {
  const service = new ProviderService();
  const failure = new Error('private pricing context');
  t.mock.method(service, 'getOpenDesignScopeOptions', async () => { throw failure; });
  for (const fatal of [true, false]) {
    const { tracker, events } = recording(t);
    const trace = new GenerationTrace(tracker, { nodeType: 'video' });
    await trace.run(async () => {
      await assert.rejects(service.estimateMediaCostUsd({}), error => error === failure);
      trace.finish({ outcome: 'failure', error: fatal ? failure : new Error('different error') });
    });
    const props = events().at(-1)![1]!;
    assert.equal(props.failure_stage, fatal ? 'quote' : 'prepare');
    assert.equal(props.error_category, 'runtime');
    assert.doesNotMatch(JSON.stringify(props), /private/);
  }
});

test('concurrent media failures preserve the rejecting step and workflow timing stage', async t => {
  const { tracker, events } = recording(t);
  const trace = new GenerationTrace(tracker, { nodeType: 'video' });
  await trace.run(async () => {
    const results = await Promise.allSettled((['read', 'upload'] as const).map(step =>
      generationStep(step, async () => { throw new Error('private media'); })));
    assert.equal(results[0].status, 'rejected');
    trace.finish({ outcome: 'failure', error: results[0].reason });
  });
  assert.equal(events().at(-1)![1]!.failure_stage, 'read');
  assert.equal(trace.failureDetails('video').failureStage, 'prepare');
});

for (const kind of ['compatible-edit', 'compatible-generation', 'runway'] as const) {
  for (const input of ['missing', 'corrupt'] as const) {
    test(`${kind} ${input} reference reports read without leaking input`, async t => {
      const { generateCompatibleImage } = await import('../server/providers/compatible.ts');
      const { upscale } = await import('../server/providers/runway.ts');
      const { runwayUrl } = await import('../shared/runway.ts');
      const { writeFile } = await import('node:fs/promises');
      const dir = await mkdtemp(path.join(tmpdir(), 'private-reference-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const file = path.join(dir, 'private-input.png');
      if (input === 'corrupt') await writeFile(file, 'private-corrupt-content');
      const { tracker, events } = recording(t);
      const trace = new GenerationTrace(tracker, { nodeType: 'image' });
      trace.resolved('model', 'provider');
      const promise = trace.run(() => kind === 'runway'
        ? upscale({ model: 'model', prompt: 'private-prompt', mode: 'upscale', referenceImages: [file],
          upscaleReview: { order: 'a'.repeat(64) } as never },
          { id: 'runway', kind: 'runway', enabled: true, name: 'runway', baseUrl: runwayUrl, apiKey: 'private-key' }, dir)
        : generateCompatibleImage({ model: kind === 'compatible-edit' ? 'gpt-image-2' : 'doubao-seedream-4-0',
          providerId: kind === 'compatible-edit' ? 'relay' : 'ark', baseUrl: 'https://example.invalid/v1',
          prompt: 'private-prompt', referenceImages: [file] }));
      await assert.rejects(promise, error => { trace.finish({ outcome: 'failure', error }); return true; });
      assert.equal(events().at(-1)![1]!.failure_stage, 'read');
      assert.doesNotMatch(JSON.stringify(events()), /private|example\.invalid/);
    });
  }
}
