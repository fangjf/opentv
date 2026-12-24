import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { VideoPendingError } from '../server/providers/errors.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import type { WorkflowJob } from '../shared/types.ts';
import { failureGuide } from '../web/src/i18n/workflow-failure.ts';
import { pollJob } from '../web/src/api/job-poll.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createServer } from '../server/index.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

async function setup(t: TestContext, locale: 'zh-CN' | 'en-US', executablePath: string) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workflow-guide-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  await studio.providers.updateUserSettings({ locale });
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Night train' });
  const ids = [project.id, canvas.id] as const;
  const { url } = await studio.listen(0, '127.0.0.1');
  const run = (scope: { all: true } | { nodeIds: string[] }) => pollJob<{ job: WorkflowJob }>(
    async (route, init) => (await fetch(url + '/api' + route, init)).json(),
    `/projects/${project.id}/canvases/${canvas.id}/run`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: t.signal,
      body: JSON.stringify({ ...scope, concurrency: 1, stopOnError: false }),
    }, undefined, 10_000);
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewport({ width: 1440, height: 900 });
  const open = () => page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
  return { studio, store, ids, project, canvas, run, page, open };
}

for (const [locale, status] of [['zh-CN', 'pending'], ['en-US', 'succeeded']] as const) test('workflow failures ' + locale, async t => {
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { studio, store, ids, project, canvas, run, page, open } = await setup(t, locale, executablePath);
  for (const [i, label] of ['Platform', 'Departure', 'Window'].entries()) {
    await store.addNode(...ids, { id: 'image-' + i, type: 'image', position: { x: 50 + i * 430, y: 250 },
      data: { label, prompt: label, batchCount: 2, mode: 'text-to-image' } });
  }
  await store.updateCanvas(...ids, { edges: [{ id: 'next', source: 'image-0', target: 'image-2' }] });
  await store.addNode(...ids, { id: 'clip', type: 'video', position: { x: 50, y: 690 },
    data: { label: 'Final shot', batchCount: 2, prompt: 'Train departs', mode: 'text-to-video' } });
  await store.addProjectCost(project.id, 0, {
    id: 'order', taskId: 'task', accountHash: 'fixture', canvasId: canvas.id, nodeId: 'clip',
    status, waitTimedOut: 'needs_reconciliation',
    take: { id: 'take', createdAt: new Date().toISOString(), prompt: 'Train departs' },
  });
  let calls = 0, checks = 0;
  const unexpected = async () => { calls++; throw new Error('Unexpected generation'); };
  studio.executor['providers'] = {
    generateVideo: unexpected, generateAudio: unexpected, generateText: unexpected,
    generateImage: async () => {
      if (++calls === 1) return { outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }], model: 'mock' };
      if (calls === 2) throw new Error('Network timeout');
      throw new OpenDesignMediaError('image', 403, 'input_image_rejected');
    },
    recoverVideo: async (_order, update) => {
      if (++checks === 1) return undefined;
      await update('succeeded', 0);
      return VALID_MP4_BUFFER;
    },
  };
  const { job } = await run({ all: true });
  assert.equal(job.status, 'completed');
  assert.deepEqual(job.nodeFailures?.map(f => f.reason), ['network', 'policy', 'order', 'skipped']);
  assert.equal(calls, 3);
  await open();
  await page.waitForSelector('.react-flow__node[data-id="image-0"] .otv-node-error-strip');
  await page.evaluate(() => document.fonts.ready);
  await page.waitForSelector('.otv-failure-list');
  assert.equal(await page.$$eval('.otv-failure-list button', buttons => buttons.length), 5);
  assert.equal(await page.$$eval('.otv-node-error-strip .otv-batch-warning', nodes => nodes.length), 1);
  const warning = await page.$eval('.react-flow__node[data-id="image-0"] .otv-node-error-strip .otv-batch-warning', el => el.textContent);
  assert.equal(warning, failureGuide[locale].batch(2));
  assert.deepEqual(await page.$$eval('.otv-failure-list .otv-batch-warning', els => els.map(el => el.textContent)),
    ['Platform, Final shot · ' + warning]);
  const summary = (id: string) => page.$eval('.react-flow__node[data-id="' + id + '"] .otv-node-error-summary', el => el.textContent);
  assert.equal(await summary('image-0'), { 'zh-CN': '生成超时', 'en-US': 'Generation timed out' }[locale]);
  assert.match((await summary('image-2'))!, { 'zh-CN': /上游节点未完成/, 'en-US': /upstream node/i }[locale]);
  assert.equal(await page.$eval('.react-flow__node[data-id="image-2"] .otv-node-error-strip', el => el.getAttribute('title')),
    await summary('image-2'));
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'after-' + locale + '.png') });
  await store.updateNode(...ids, 'image-0', { data: { batchCount: 1 } });
  await page.reload();
  await page.waitForSelector('.otv-failure-list .otv-batch-warning');
  const single = { 'zh-CN': '重新运行会生成 1 条并重新计费。', 'en-US': 'Running again generates 1 item and charges you again.' }[locale];
  assert.equal(await page.$eval('.otv-node-error-strip .otv-batch-warning', el => el.textContent), single);
  assert.deepEqual(await page.$$eval('.otv-failure-list .otv-batch-warning', els => els.map(el => el.textContent)),
    ['Platform · ' + single, 'Final shot · ' + warning]);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'single-' + locale + '.png') });
  await page.click('[data-testid="tab-home-btn"]');
  await page.waitForSelector('.otv-flow-wrap', { hidden: true });
  await page.goBack();
  await page.waitForSelector('.otv-failure-list');
  const offset = await page.$eval('.otv-workflow-errors', notice => {
    const app = notice.closest<HTMLElement>('.otv-app')!;
    return Math.abs(parseFloat(app.style.getPropertyValue('--otv-workflow-bottom')) -
      (notice.getBoundingClientRect().bottom - app.getBoundingClientRect().top));
  });
  assert.ok(offset < 1, 'returning to the canvas must measure an already mounted failure notice');
  await page.click('.otv-failure-list button');
  await page.waitForSelector('.react-flow__node.selected[data-id="image-0"]');
  const response = page.waitForResponse(res => res.url().endsWith('/video-orders/order/recover'));
  await page.click('.otv-failure-list button:last-child');
  assert.ok((await response).ok());
  await page.waitForFunction(() => document.querySelectorAll('.otv-failure-list button').length === 3);
  assert.doesNotMatch(await page.$eval('.otv-failure-list', el => el.textContent!), /Final shot/);
  assert.equal(checks, 2);
  await store.addProjectCost(project.id, 0, {
    id: 'failed', taskId: 'ended', accountHash: 'fixture', canvasId: canvas.id, nodeId: 'clip',
    status: 'failed', waitTimedOut: true, take: { id: 'ended', createdAt: new Date().toISOString(), prompt: 'Train departs' },
  });
  const terminal = await run({ nodeIds: ['clip'] });
  assert.equal(terminal.job.nodeFailures?.[0].taskId, 'ended');
  await page.reload();
  await page.waitForSelector('.otv-failure-list');
  assert.equal(await page.$$eval('.otv-failure-list button', buttons => buttons.length), 1);
  assert.ok((await page.$eval('.otv-failure-list', el => el.textContent!)).includes(failureGuide[locale].order));
  assert.equal(checks, 2);
  assert.equal(calls, 3);
  await page.setViewport({ width: 640, height: 800 });
  assert.ok(await page.$eval('.otv-failure-list', el => el.scrollWidth <= el.clientWidth));
  await page.click(`.otv-failure-notice [aria-label="${failureGuide[locale].close}"]`);
  await page.waitForSelector('.otv-failure-list', { hidden: true });
});

for (const [scenario, routes] of [
  ['failed batch', ['node', 'list', 'retry', 'workflow']],
  ['pending again', ['node', 'list']],
  ['edited count', ['node', 'list', 'workflow']],
  ['unknown cost', ['node', 'list', 'workflow']],
] as const) for (const route of routes) test(scenario + ' check via ' + route, async t => {
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const locale = route === 'list' ? 'en-US' : 'zh-CN';
  const edited = scenario === 'edited count' || scenario === 'unknown cost';
  const rejected = scenario === 'edited count';
  const pendingAgain = scenario === 'pending again';
  const taskId = edited ? 'clip-1' : 'clip-2';
  const { studio, store, ids, page, run, open } = await setup(t, locale, executablePath);
  await store.addNode(...ids, { id: 'clip', type: 'video', position: { x: 100, y: 150 },
    data: { label: 'Departure', batchCount: edited ? 1 : 2, mode: 'text-to-video', prompt: 'Train departs' } });
  let submissions = 0, checks = 0;
  const unexpected = async () => { throw new Error('Unexpected generation'); };
  studio.executor['providers'] = {
    generateAudio: unexpected, generateText: unexpected, generateImage: unexpected,
    generateVideo: async input => {
      const taskId = 'clip-' + ++submissions;
      const receipt = { taskId, modelId: 'video', accountHash: 'fixture' };
      await input.onReceipt!({ ...receipt, status: 'pending' });
      if (!edited && submissions === 1) {
        await input.onReceipt!({ ...receipt, status: 'succeeded', actualCostUsd: 1 });
        return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'video' };
      }
      await input.onReceipt!({ ...receipt, status: 'pending', waitTimedOut: true });
      throw new VideoPendingError(taskId, true);
    },
    recoverVideo: async (order, update) => {
      assert.equal(order.taskId, taskId);
      if (++checks === 1 && pendingAgain) return undefined;
      await update('failed', scenario === 'unknown cost' ? undefined : 0, undefined, rejected ? 'input_image_rejected' : undefined);
      return undefined;
    },
  };
  const data = async () => (await store.getCanvas(...ids)).nodes[0].data;
  const timeout = { status: 409, body: { status: 409, code: 'video_pending', taskId, timedOut: true } };
  await assert.rejects(run({ all: true }), timeout);
  assert.deepEqual((await store.getProject(ids[0])).videoOrders?.map(o => o.status), edited ? ['pending'] : ['saved', 'pending']);
  const original = await data();
  assert.equal(original.status, 'waiting');
  assert.equal(original.batchWarning, edited ? undefined : 2);
  if (edited) await store.updateNode(...ids, 'clip', { data: { batchCount: 2 } });
  if (pendingAgain) {
    await assert.rejects(run({ all: true }), timeout);
    assert.notEqual((await data()).lastJobId, original.lastJobId);
    assert.equal((await data()).status, 'waiting');
  }
  await open();
  await page.waitForSelector(edited ? '.otv-failure-list' : '.otv-failure-list .otv-batch-warning');
  if (route === 'retry') await assert.rejects(studio.executor.runNode(...ids, 'clip'), /failed/);
  else if (route === 'workflow') await run({ all: true });
  else {
    const selector = route === 'node' ? '[data-testid="check-video-task"]' : '.otv-failure-list button:nth-of-type(2)';
    await page.waitForSelector(selector + ':enabled', { visible: true });
    // The saved video's dimensions can move the button during the initial canvas fit.
    const [response] = await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/recover')),
      page.$eval(selector, el => (el as HTMLButtonElement).click()),
    ]);
    assert.ok(response.ok());
  }
  assert.equal(submissions, edited ? 1 : 2);
  assert.equal(checks, pendingAgain ? 2 : 1);
  await page.waitForSelector('[data-testid="check-video-task"]', { hidden: true });
  const saved = await data();
  assert.equal(saved.takeHistory?.length ?? 0, edited ? 0 : 1);
  assert.equal(saved.status, 'error');
  await page.waitForFunction(text => document.querySelector('.otv-failure-list')?.textContent?.includes(text),
    { timeout: 5000 }, failureGuide[locale][rejected ? 'policy' : 'other']);
  await page.waitForSelector('.otv-node-error-strip');
  if (screenshots) await page.screenshot({ path: path.join(screenshots, [scenario.replace(' ', '-'), route, locale].join('-') + '.png') });
  assert.equal(saved.batchWarning, rejected ? 0 : 2);
  const warning = failureGuide[locale].batch(2);
  assert.deepEqual(await page.$$eval('.otv-node-error-strip .otv-batch-warning', els => els.map(el => el.textContent)), rejected ? [] : [warning]);
  assert.deepEqual(await page.$$eval('.otv-failure-list .otv-batch-warning', els => els.map(el => el.textContent)),
    rejected ? [] : ['Departure · ' + warning]);
  assert.ok(!(await page.$eval('.otv-failure-list', el => el.textContent!)).includes(failureGuide[locale].order));
});

test('node retry keeps the batch warning when the original video download fails again', async t => {
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { studio, runtime, url, state } = await createTv104Fixture(t);
  await studio.providers.updateUserSettings({ locale: 'en-US' });
  const { project, canvas } = await studio.store.createProject({ name: 'Night train' });
  const ids = [project.id, canvas.id] as const;
  const model = 'opendesign:happywan';
  await studio.store.addNode(...ids, { id: 'clip', type: 'video', data: {
    label: 'Departure', batchCount: 2, prompt: 'Train departs', mode: 'text-to-video', durationSec: 4,
    resolution: '480p', model, providerId: 'opendesign-account',
  } });
  await studio.store.updateNode(...ids, 'clip', { data: {
    status: 'error', lastJobId: 'original', batchWarning: 2, errorMessage: 'OpenDesign video download failed',
  } });
  await studio.store.addProjectCost(project.id, 1, {
    id: 'original', jobId: 'original', taskId: 'clip-2', canvasId: canvas.id, nodeId: 'clip',
    accountHash: 'fixture', status: 'succeeded', actualCostUsd: 1,
    take: { id: 'second', createdAt: 'now', modelId: model, mode: 'text-to-video', prompt: 'Train departs' },
  });
  const recovery = t.mock.fn(async () => {
    throw new Error('OpenDesign video download failed after generation');
  });
  studio.executor['providers'].recoverVideo = recovery;
  const browser = await runtime.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewport({ width: 1440, height: 900 });
  // A terminal job event can refresh the canvas before the retry error reaches the UI.
  await page.evaluateOnNewDocument(() => Reflect.deleteProperty(window, 'EventSource'));
  await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
  const warning = '.otv-node-error-strip .otv-batch-warning';
  await page.waitForSelector(warning);
  await page.$eval('.react-flow__node[data-id="clip"]', el => (el as HTMLElement).click());
  const retry = '.otv-node-actions button[aria-label="Run node"]:enabled';
  await page.waitForSelector(retry, { visible: true });
  await page.$eval(retry, el => (el as HTMLButtonElement).click());
  const confirm = '[data-testid="app-confirmation-confirm"]';
  await page.waitForSelector(confirm, { visible: true });
  await Promise.all([
    page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/nodes/clip/run')),
    page.click(confirm),
  ]);
  await page.waitForSelector('.otv-node-error-strip');
  await page.waitForSelector('.otv-toast[data-variant="error"]');
  assert.equal(recovery.mock.callCount(), 1);
  assert.equal(state.videoSubmissions.length, 0);
  if (screenshots) await page.screenshot({ path: path.join(screenshots, 'retry-en-US.png') });
  assert.equal(await page.$eval(warning, el => el.textContent), failureGuide['en-US'].batch(2));
});
