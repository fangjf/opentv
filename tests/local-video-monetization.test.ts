import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';
import { nodeFailure } from '../server/workflows/failure-summary.ts';
import { ApiError, pollJob } from '../web/src/api/job-poll.ts';
import { formatProgress } from '../web/src/i18n/job-progress.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { linkBilling } from '../web/src/utils/linkBilling.ts';
import { classifyNodeError, nodeErrorHookId } from '../web/src/utils/monetization.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const cases = [
  [401, 'auth_expired', 'session_expired_401'],
  [402, 'insufficient_balance', 'node_402_topup'],
  [403, 'tier_limit_exceeded', 'node_403_upgrade'],
  [429, 'rate_limited', null],
] as const;

async function pollFailure(error: Error) {
  const job = { id: 'job', projectId: 'project', status: 'error', error: error.message };
  const result = operationFailure(error);
  return pollJob(async <T>(url: string) => (url === '/submit' ? { jobId: job.id, job } : { job, result }) as T,
    '/submit').then(() => assert.fail('expected a rejected job'), (failure: unknown) => {
      assert.ok(failure instanceof ApiError);
      return failure;
    });
}

for (const [status, cloudCode, hook] of cases) {
  test('cloud media keeps account handling for ' + status, async () => {
    const failure = await pollFailure(new OpenDesignMediaError('video', status, 'fixture', 'workspace'));
    assert.equal(failure.status, status);
    for (const input of [failure, 'OpenDesign HTTP ' + status]) {
      const code = classifyNodeError(input);
      assert.equal(code, cloudCode);
      assert.equal(nodeErrorHookId(code, false), hook);
      const prompt = formatUserError(input, 'en-US', { errorCode: code });
      assert.match(prompt, { 401: /session expired/, 402: /credits exhausted/, 403: /multimodal tier/, 429: /Too many requests/ }[status]);
    }
    assert.equal(linkBilling(failure)?.code, status === 402 || status === 403 ? cloudCode : undefined);
  });

  for (const engine of ['comfyui', 'freevideo', 'sglang', 'tela']) {
    test(engine + ' local refusal ' + status, async t => {
      const posts: string[] = [];
      t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        if (init.method !== 'POST') return Response.json({});
        posts.push(new URL(url).pathname);
        return new Response(null, { status });
      });
      const failure = await generateLocalVideo({
        model: 'local/minimax-h3-fl2va', notes: 'engine=' + engine, prompt: 'rain', baseUrl: 'http://localhost:8188',
      }).then(() => assert.fail('expected refusal'), (error: unknown) => {
        assert.ok(error instanceof Error);
        return error;
      });
      assert.deepEqual(posts, [engine === 'comfyui' || engine === 'freevideo' ? '/prompt' : '/v1/videos']);
      assert.equal(nodeFailure({ id: 'clip' } as Parameters<typeof nodeFailure>[0], failure).reason, 'other');
      const api = await pollFailure(failure);
      assert.deepEqual(api.body, { status: 400, code: 'local_video_backend_response' });
      assert.equal(api.status, 400);
      for (const [name, input] of [['ApiError', api], ['string', api.message]] as const) {
        await t.test(name, () => {
          const code = classifyNodeError(input);
          assert.notEqual(code, 'auth_expired');
          assert.equal(nodeErrorHookId(code, false), null);
          assert.equal(code, undefined);
          assert.equal(linkBilling(input), undefined);
          for (const context of ['node', 'toast'] as const) {
            assert.equal(formatUserError(input, 'en-US', { context, errorCode: code }), api.message);
          }
        });
      }
      await t.test('workflow and task list', () => {
        const summary = '1 个节点失败，跳过 0 个依赖节点。请重试 Shot · ' + api.message;
        assert.equal(classifyNodeError(summary), undefined);
        assert.match(formatUserError(summary, 'en-US'), /Local H3/);
        assert.match(formatProgress(api.message, 'zh-CN'), /本地 H3/);
      });
    });
  }
}

test('a local code remains authoritative when the display message changes', () => {
  for (const code of ['local_video_backend_response', 'local_image_invalid_request']) {
    assert.equal(classifyNodeError(new ApiError('HTTP 401', 400, { code })), undefined);
  }
});

test('saved local transfer and polling failures never create account actions', () => {
  for (const [status] of cases) {
    for (const prefix of ['ComfyUI /upload/image failed', 'SGLang video poll failed', 'Tela video content download failed',
      'Failed to download local output', 'Local ComfyUI/FreeVideo /prompt failed', 'Tela /v1/videos failed']) {
      const message = prefix + ' (HTTP ' + status + ')';
      assert.equal(classifyNodeError(message), undefined);
      assert.doesNotMatch(formatUserError(message, 'en-US'), /credits exhausted|Too many requests/);
    }
  }
});

test('signed-in node runs keep local failures out of account state', async t => {
  const { useAppStore: store, api, ApiError: StoreError, server } = await loadCanvasStore(t);
  const node = { id: 'clip', type: 'video', position: { x: 0, y: 0 }, data: {
    label: 'clip', nodeType: 'video', model: 'local/minimax-h3-fl2va', providerId: 'local-minimax-h3',
    mode: 'text-to-video', prompt: 'Rain', status: 'idle',
  } };
  const doc = { projectId: 'p', id: 'a', name: 'Scene', revision: 'initial',
    updatedAt: '2026-01-01T00:00:00.000Z', nodes: [node], edges: [] };
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': doc }, locale: 'en-US',
    providers: [{ id: 'local-minimax-h3', kind: 'local-video', enabled: true }],
    accountStatus: { signedIn: true }, refreshCanvasMediaHealth: async () => {},
    refreshProjects: async () => {}, refreshProjectAssets: async () => {} });
  api.saveCanvas = async () => doc;
  const { humanizeNodeError } = await server.ssrLoadModule('/src/components/remake/AdaptProductionStage.tsx');
  for (const [status] of cases) {
    const message = 'HTTP ' + status + ' · Local H3 returned an error. Check the engine logs.';
    api.runNode = async () => { throw new StoreError(message, 400, { status: 400, code: 'local_video_backend_response' }); };
    await store.getState().runNode('clip');
    const state = store.getState();
    assert.equal(state.sessionExpired, false);
    assert.equal(state.toasts.at(-1)?.message, message);
    assert.equal(state.toasts.at(-1)?.billing, undefined);
    const data = state.getActiveCanvas().nodes[0].data;
    assert.equal(data.errorMessage, message);
    assert.equal(data.errorCode, undefined);
    assert.equal(nodeErrorHookId(data.errorCode, false), null);
    assert.equal(humanizeNodeError(message), message);
    const summary = '1 个节点失败，跳过 0 个依赖节点。请重试 Shot · ' + message;
    api.runWorkflow = async () => ({ job: { id: 'w', status: 'error', error: summary } });
    await state.runWorkflow({ all: true });
    assert.ok(store.getState().toasts.at(-1)?.message.endsWith('Shot · ' + message));
    assert.equal(store.getState().sessionExpired, false);
    api.runWorkflow = api.runNode;
    await state.runWorkflow({ all: true });
    assert.equal(store.getState().toasts.at(-1)?.message, message);
    assert.equal(store.getState().sessionExpired, false);
  }
  api.runNode = async () => { throw new StoreError('OpenDesign HTTP 401', 401, { authExpired: true }); };
  await store.getState().runNode('clip');
  assert.equal(store.getState().sessionExpired, true);
  assert.equal(store.getState().getActiveCanvas().nodes[0].data.errorCode, 'auth_expired');
});
