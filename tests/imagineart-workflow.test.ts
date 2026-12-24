import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { makeValidPng } from './fixtures/media.ts';

async function setup(t: TestContext, batchCount: number, cancel = false) {
  const dir = await mkdtemp(join(tmpdir(), 'imagineart-workflow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Images' });
  const args = [project.id, canvas.id, 'shot'] as const;
  await store.addNode(project.id, canvas.id, {
    id: 'shot', type: 'image', data: {
      label: 'Shot', prompt: 'flowers', model: 'imagineart:flowers', providerId: 'imagineart', batchCount,
    },
  });
  const config = join(dir, 'config.json');
  await writeFile(config, JSON.stringify({ providers: [{
    id: 'imagineart', kind: 'imagineart', name: 'ImagineArt', enabled: true,
    baseUrl: 'https://imagine.example/v1', apiKey: 'fixture',
  }] }));
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts++;
      assert.ok(String(url).endsWith('/image/generate'));
      if (posts === batchCount) return Response.json({ message: 'Rejected' }, { status: 400 });
      return Response.json({ data: { id: 'first' } }, { status: 202 });
    }
    if (String(url).endsWith('/models?limit=100')) return Response.json({
      data: [{ id: 'flowers', type: 'image', inputs: [{ name: 'prompt', required: true }, { name: 'image_url' }] }],
      pagination: { has_more: false },
    });
    if (String(url).endsWith('/generations/first/status')) return Response.json({
      data: { id: 'first', status: 'completed', images: [{ url: 'https://cdn.example/first.png' }] },
    });
    assert.equal(String(url), 'https://cdn.example/first.png');
    return new Response(new Uint8Array(makeValidPng()), { headers: { 'Content-Type': 'image/png' } });
  });
  const controller = new AbortController();
  const adapter = createWorkflowProviderAdapter(new ProviderService(config));
  const executor = new WorkflowExecutor(store, cancel ? {
    ...adapter,
    generateImage: input => adapter.generateImage({
      ...input,
      beforeDispatch: async () => {
        await input.beforeDispatch?.();
        if (posts === batchCount - 1) controller.abort();
      },
    }),
  } : adapter);
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, 'shot');
  const run = () => executor.runNode(...args, { guarded: true, signal: controller.signal.aborted ? undefined : controller.signal });
  return { run, receipt, store, args, posts: () => posts };
}

test('ImagineArt releases a guarded image receipt on cancellation just before POST', async t => {
  const { run, receipt, posts } = await setup(t, 1, true);
  await assert.rejects(run(), /cancel|abort/i);
  assert.equal(posts(), 0);
  assert.equal(await receipt.pendingJob(), undefined);
});

test('ImagineArt releases a guarded image receipt after a definite 400', async t => {
  const { run, receipt, posts } = await setup(t, 1);
  await assert.rejects(run(), /ImagineArt submit error \(400\)/);
  assert.equal(posts(), 1);
  assert.equal(await receipt.pendingJob(), undefined);
});

for (const cancel of [false, true]) {
  test(`ImagineArt protects the first image when the second is ${cancel ? 'cancelled' : 'rejected'}`, async t => {
    const { run, receipt, posts } = await setup(t, 2, cancel);
    await assert.rejects(run(), cancel ? /cancel|abort/i : /ImagineArt submit error \(400\)/);
    const expected = cancel ? 1 : 2;
    assert.equal(posts(), expected);
    const pending = await receipt.pendingJob();
    const retry = await run().then(() => 'submitted', (error: Error) => error.message);
    assert.equal(posts(), expected);
    assert.ok(pending);
    assert.match(retry, /Do not retry automatically/);
  });
}

test('ImagineArt explains the public HTTPS requirement before submitting a local image', async t => {
  const { store, args, run, posts } = await setup(t, 1);
  const asset = await store.saveAssetBuffer(args[0], { buffer: makeValidPng(), filename: 'ref.png', kind: 'image' });
  await store.updateNode(...args, { data: { mode: 'image-to-image', inputAssets: [asset] } });
  await assert.rejects(run(), (error: Error) => {
    assert.match(error.message, /ImagineArt needs public https:\/\/ URLs/);
    for (const [locale, reason] of [
      ['en-US', /local .*files/i], ['zh-CN', /本地文件/], ['ja-JP', /ローカルファイル/], ['ko-KR', /로컬 파일/],
    ] as const) {
      const notice = formatUserError(error, locale, { context: 'toast' });
      assert.match(notice, /ImagineArt.*HTTPS/i);
      assert.match(notice, reason);
    }
    return true;
  });
  assert.equal(posts(), 0);
});
