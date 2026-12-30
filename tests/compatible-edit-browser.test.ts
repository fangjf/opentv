import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventBus } from '../server/events.ts';
import { videoChannelHash } from '../server/providers/video-submission.ts';
import { videoOrderInputKey } from '../shared/video-order-inputs.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';
import { browserTestConfig, resolveChromeBinary } from './helpers/browser.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';

const expected = {
  'zh-CN': {
    check: '查询原订单', edit: '用当前视频重新下单', title: '重新下单？', cancel: '取消', confirm: '重新下单',
    notice: /^原订单（cut-123）还没有结果。当前视频还没提交，重新下单可能会扣两次费用。$/,
    message: /^原订单（cut-123）还没有结果，之后仍可能完成并扣费。现在重新下单，可能会扣两次费用。原订单的结果以后仍能取回，会另存为一个版本。$/,
  },
  'en-US': {
    check: 'Check original order', edit: 'Order with current video', title: 'Place a new order?', cancel: 'Cancel', confirm: 'Place a new order',
    notice: /original order .*cut-123.*current video.*two charges/,
    message: /original order .*cut-123.*charged twice.*separate version/,
  },
  'ja-JP': {
    check: '元の注文を確認', edit: '現在の動画で再注文', title: '再注文しますか？', cancel: 'キャンセル', confirm: '再注文する',
    notice: /元の注文.*cut-123.*二重/, message: /元の注文.*cut-123.*二重.*別のバージョン/,
  },
  'ko-KR': {
    check: '기존 주문 확인', edit: '현재 동영상으로 다시 주문', title: '다시 주문하시겠습니까?', cancel: '취소', confirm: '다시 주문',
    notice: /기존 주문.*cut-123.*두 번/, message: /기존 주문.*cut-123.*두 번.*별도 버전/,
  },
};

test('Enter cancels and double clicks submit just one replacement for edits and creation', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { runtime, studio, url } = await createTv104Fixture(t, await resolveMediaBinaries());
  const { store, providers } = studio;
  const providerId = 'studio';
  const editModel = 'snow';
  const baseUrl = 'https://studio.example.invalid/v1';
  const editMode = 'video-to-video';
  const apiKey = 'offline';
  const protocol = 'openai-videos';
  const calls: string[] = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.hostname !== 'studio.example.invalid') return original(input, init);
    if (target.pathname === '/v1/models') return Response.json({ data: [{ id: editModel, type: editMode }, { id: 'sun', type: 'video' }] });
    calls.push((init?.method ?? 'GET') + ' ' + target.pathname);
    if (target.pathname.endsWith('/content')) return new Response(VALID_MP4_BUFFER);
    return Response.json(init?.method === 'POST' ? { id: 'replacement', status: 'completed' } : { id: 'cut-123', status: 'queued' });
  });
  await providers.upsertProvider({ id: providerId, kind: 'openai-compatible', name: 'Studio', enabled: true, baseUrl, apiKey });
  const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const screenshots = browserTestConfig.screenshots;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [locale, edit] of [['zh-CN', true], ['en-US', true], ['ja-JP', true], ['ko-KR', true], ['zh-CN', false]] as const) {
    const model = edit ? editModel : 'sun';
    const mode = edit ? editMode : 'text-to-video';
    const name = edit ? 'Snow' : 'Sunrise';
    const shot = edit ? locale : 'creation-' + locale;
    await providers.updateUserSettings({ locale });
    const { project, canvas } = await store.createProject({ name });
    const save = (filename: string) => store.saveAssetBuffer(project.id, { kind: 'video', filename, buffer: VALID_MP4_BUFFER });
    const source = await save('original.mp4');
    const replacement = await save('replacement.mp4');
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video',
      data: { label: name, model, providerId, mode, prompt: name, inputAssets: edit ? [replacement] : [], durationSec: 5 } });
    if (edit) delete node.data.mode;
    await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    await store.addProjectCost(project.id, 0, {
      id: 'order', taskId: 'cut-123', canvasId: canvas.id, nodeId: node.id, status: 'pending',
      compatible: { providerId, protocol }, accountHash: videoChannelHash(providerId, protocol, baseUrl, apiKey),
      take: { id: 'cut', createdAt: '', providerId, modelId: model, mode, prompt: name },
      inputKey: videoOrderInputKey(project, canvas, { ...node, data: { ...node.data, inputAssets: edit ? [source] : [], durationSec: edit ? 5 : 8 } }, edit),
    });
    const page = await browser.newPage();
    let runs = 0;
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith('/nodes/' + node.id + '/run')) runs++;
    });
    await page.setViewport({ width: 1280, height: 860 });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'networkidle2' });
    const choice = '[data-testid="video-order-switched"]';
    await page.waitForSelector(choice);
    if (screenshots && edit) await page.screenshot({ path: join(screenshots, shot + '.png') });
    const text = (selector: string) => page.$eval(selector, el => el.textContent?.trim());
    const labels = expected[locale];
    assert.match(await text(choice) ?? '', /cut-123/);
    assert.equal(await text('[data-testid="check-original-video-order"]'), labels.check);
    if (edit) {
      assert.equal(await text('[data-testid="confirm-new-video-order"]'), labels.edit);
      assert.match(await text(choice + ' > div:first-child') ?? '', labels.notice);
    }
    const checked = page.waitForResponse(response => response.url().endsWith('/video-orders/order/recover'));
    await page.locator('[data-testid="check-original-video-order"]').click();
    const response = await checked;
    assert.ok(response.ok(), await response.text());
    assert.deepEqual(calls.splice(0), ['GET /v1/videos/cut-123']);
    const reorder = '[data-testid="confirm-new-video-order"]';
    const dialog = '[data-testid="app-confirmation"]';
    const cancel = '[data-testid="app-confirmation-cancel"]';
    const confirm = '[data-testid="app-confirmation-confirm"]';
    await page.locator(reorder).click();
    await page.waitForSelector(dialog, { visible: true });
    await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, cancel);
    await page.keyboard.press('Enter');
    await page.waitForSelector(dialog, { hidden: true });
    assert.equal(runs, 0);
    assert.deepEqual(calls, []);
    await page.waitForSelector(reorder + ':enabled');
    await page.click(reorder, { count: 2 });
    await page.waitForSelector(dialog, { visible: true });
    assert.equal((await page.$$(dialog)).length, 1);
    assert.equal(await text(dialog + ' .otv-modal-title'), labels.title);
    assert.equal(await text(cancel), labels.cancel);
    assert.equal(await text(confirm), labels.confirm);
    assert.match(await text(dialog + ' .otv-confirm-description') ?? '', labels.message);
    assert.equal(runs, 0);
    assert.deepEqual(calls, []);
    if (screenshots) await page.screenshot({ path: join(screenshots, shot + '-confirm.png') });
    await page.click(confirm, { count: 2 });
    await page.waitForFunction(selector => !document.querySelector(selector), {}, choice);
    await page.waitForNetworkIdle();
    // The background job can still be saving after the browser goes idle.
    await t.waitFor(async () => {
      const order = (await store.getProject(project.id)).videoOrders?.at(-1);
      assert.equal(order?.taskId, 'replacement');
      assert.equal(order.status, 'saved', calls.join(','));
    }, { timeout: 10000 });
    assert.equal(runs, 1);
    assert.deepEqual(calls.splice(0), [edit ? 'POST /v1/videos/edits' : 'POST /v1/videos', 'GET /v1/videos/replacement/content']);
    await page.close();
  }
});

const scenarios = ['changed', 'hover', 'dock', 'menu', 'all', 'mixed', 'undeclared', 'removed', 'unpinned'];
const languages = [
  { locale: 'zh-CN', run: '运行此节点', mode: '文生视频' },
  { locale: 'en-US', run: 'Run node', mode: 'Text to Video' },
] as const;
for (const { scenario, locale, run, mode } of languages.flatMap(copy => scenarios.map(scenario => ({ scenario, ...copy })))) {
  const recovery = ['changed', 'hover', 'dock', 'menu', 'all', 'mixed'].includes(scenario);
  const title = scenario === 'changed' ? 'Check original order never submits a valid draft after the order fails'
    : scenario === 'mixed' ? 'Run All stays disabled when another target could place an order'
    : recovery ? scenario + ' recovers an edit despite an unavailable draft'
    : 'the dock ignores an edit-like compatible model name when ' + scenario;
  test(title + ' in ' + locale, async t => {
    const executablePath = resolveChromeBinary();
    if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
    const { runtime, studio, url } = await createTv104Fixture(t, await resolveMediaBinaries());
    const { store, providers } = studio;
    const providerId = 'studio';
    const baseUrl = 'https://studio.example.invalid/v1';
    const protocol = 'openai-videos';
    const apiKey = 'offline';
    const model = 'studio/video-to-video';
    const calls: string[] = [];
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.hostname !== 'studio.example.invalid') return original(input, init);
      if (target.pathname === '/v1/models') return Response.json({ data: [
        { id: model, type: 'video', capabilities: { max_input_videos: 1 } }, { id: 'snow', type: 'video-to-video' }, { id: 'sun', type: 'video' },
      ] });
      calls.push((init?.method ?? 'GET') + ' ' + target.pathname);
      return Response.json({ id: 'cut-123', status: 'queued' });
    });
    await providers.updateUserSettings({ locale });
    await providers.upsertProvider({ id: providerId, kind: 'openai-compatible', name: 'Studio', enabled: true, baseUrl, apiKey });
    const { project, canvas } = await store.createProject({ name: 'Snow' });
    const removed = scenario === 'removed' || scenario === 'unpinned';
    const { node } = await store.addNode(project.id, canvas.id, { type: 'video',
      data: { label: 'Snow', model: recovery ? 'opendesign:removed' : removed ? 'studio/removed-video-to-video' : model,
        providerId: recovery ? 'opendesign-account' : providerId, prompt: 'Snow' } });
    delete node.data.mode;
    if (scenario === 'changed') Object.assign(node.data, { model: 'sun', providerId, mode: 'text-to-video', durationSec: 5 });
    if (scenario === 'unpinned') delete node.data.providerId;
    await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
    if (scenario === 'mixed') await store.addNode(project.id, canvas.id, {
      type: 'video', data: { label: 'New draft', model, providerId, prompt: 'Rain' },
    });
    if (recovery) await store.addProjectCost(project.id, 0, {
      id: 'order', taskId: 'cut-123', canvasId: canvas.id, nodeId: node.id, status: 'pending',
      compatible: { providerId, protocol }, accountHash: videoChannelHash(providerId, protocol, baseUrl, apiKey),
      take: { id: 'cut', createdAt: '', providerId, modelId: 'snow', mode: 'video-to-video', prompt: 'Snow' },
    });
    const browser = await runtime.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 860 });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'networkidle2' });
    const selector = '.react-flow__node[data-id="' + node.id + '"]';
    await page.waitForSelector(selector);
    if (scenario === 'hover') await page.hover(selector);
    else if (scenario === 'menu') await page.click(selector, { button: 'right' });
    else await page.$eval(selector, el => (el as HTMLElement).click());
    const control = scenario === 'hover' ? '.otv-node-actions button[aria-label="' + run + '"]'
      : scenario === 'menu' ? '.otv-ctx-header + button'
      : scenario === 'all' || scenario === 'mixed' ? '.otv-bar-run-btn'
      : recovery ? '[data-testid="dock-run-btn"]' : '[data-testid="dock-modes-btn"]';
    await page.waitForSelector(control, { visible: true, timeout: 5000 });
    if (scenario === 'hover') await page.hover(control);
    await page.waitForNetworkIdle();
    const screenshots = browserTestConfig.screenshots;
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await page.screenshot({ path: join(screenshots, scenario + '-' + locale + '.png') });
    }
    if (scenario === 'mixed') {
      assert.equal(await page.$eval(control, el => el.matches(':disabled')), true);
      assert.deepEqual(calls, []);
    } else if (recovery) {
      assert.equal(await page.$eval(control, el => el.matches(':disabled')), false);
      if (scenario === 'dock') assert.equal(await page.$eval(control, el => el.textContent?.trim()), expected[locale].check);
      const submissions: string[] = [];
      page.on('request', req => {
        if (req.method() === 'POST' && req.url().endsWith('/run')) submissions.push(req.url());
      });
      const recover = '/video-orders/order/recover';
      const requests: string[] = [];
      if (scenario === 'changed' || scenario === 'all') {
        await page.setRequestInterception(true);
        const hold = scenario === 'changed' ? '/workflowActions-' : recover;
        page.on('request', req => {
          if (req.url().endsWith(recover)) requests.push(req.url());
          if (!req.url().includes(hold)) void req.continue();
        });
        const paused = page.waitForRequest(req => req.url().includes(hold), { timeout: 5000 });
        assert.equal(await page.$eval('[data-testid="dock-run-btn"]', el => el.textContent?.trim()), expected[locale].check);
        await page.click(control);
        const held = await paused;
        try {
          if (scenario === 'changed') {
            const order = (await store.getProject(project.id)).videoOrders![0];
            const updated = await store.addProjectCost(project.id, 0, { ...order, status: 'failed' });
            eventBus.emit({ type: 'project:updated', projectId: project.id, payload: { project: updated } });
            await page.waitForFunction((selector, text) => {
              const button = document.querySelector(selector);
              return button && !button.matches(':disabled') && button.textContent?.trim() !== text;
            }, { timeout: 5000 }, control, expected[locale].check);
          } else {
            await page.click(control);
            assert.equal(await page.$eval(control, el => el.matches(':disabled')), true);
          }
        } finally {
          await held.continue();
        }
        await page.waitForNetworkIdle();
        assert.deepEqual(submissions, []);
        assert.equal(requests.length, 1);
        if (scenario === 'changed') {
          assert.deepEqual(calls, []);
          return;
        }
        assert.equal(await page.$eval(control, el => el.matches(':disabled')), false);
      } else {
        const checked = page.waitForResponse(response => response.url().endsWith(recover));
        await page.click(control);
        assert.ok((await checked).ok());
      }
      await page.waitForNetworkIdle();
      assert.deepEqual(submissions, []);
      assert.deepEqual(calls, ['GET /v1/videos/cut-123']);
    } else {
      assert.equal(await page.$eval(control, el => el.textContent?.trim()), mode);
      assert.deepEqual(calls, []);
    }
  });
}
