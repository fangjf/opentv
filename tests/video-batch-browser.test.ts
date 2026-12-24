import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserTestConfig, launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';

test('Studio confirms an expired submission and offers the same order after a rejected replacement', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches: true });
  const { store, executor, providers } = studio;
  const { url } = await studio.listen(0, '127.0.0.1');
  const { project, canvas } = await store.createProject({ name: 'Sunrise' });
  const node = createVideoNode('film', 'Sunrise', 'Sunrise at sea');
  await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  const orders = async () => (await store.getProject(project.id)).videoOrders!;
  state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id));
  const [original] = await orders();
  original.batch!.firstSubmittedAt -= 86_400_000;
  await store.addProjectCost(project.id, 0, original);
  const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const choice = '[data-testid="confirm-new-video-order"]';
  const confirm = '[data-testid="app-confirmation-confirm"]';
  const cancel = '[data-testid="app-confirmation-cancel"]';
  const screenshots = browserTestConfig.screenshots;
  for (const [locale, warning, replace] of [
    ['zh-CN', /先核对.*两次费用/, false], ['en-US', /Check orders.*charged twice/, true],
  ] as const) {
    await providers.updateUserSettings({ locale });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 860 });
    await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'networkidle2' });
    await page.locator(choice).click();
    await page.waitForSelector(confirm);
    const text = await page.$eval('.otv-confirm-description', el => el.textContent);
    assert.match(text ?? '', warning);
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await page.screenshot({ path: join(screenshots, locale + '-expired.png') });
    }
    await page.click(cancel);
    assert.equal(state.requests.length, 1);
    if (replace) {
      state.faultHandler = () => ({ status: 422, body: { error: 'rejected' } });
      for (const status of ['failed', 'saved']) {
        await page.locator(choice).click();
        await page.locator(confirm).click();
        await t.waitFor(async () => assert.equal((await orders()).at(-1)?.status, status), { timeout: 15_000 });
        state.faultHandler = undefined;
        await page.waitForNetworkIdle();
      }
    }
    await page.close();
  }
  const [old, failed, saved] = await orders();
  assert.equal(old.supersededBy, saved.jobId);
  assert.deepEqual(state.requests.map(r => r.key), [original.batch!.key, failed.batch!.id + '-b0-r0', failed.batch!.id + '-b0-r1']);
});

test('expired multi-output video offers review without a replacement order', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires build and Chrome');
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches: true });
  const { store, executor } = studio;
  const { project, canvas } = await store.createProject({ name: 'Sunrise' });
  const node = createVideoNode('film', 'Sunrise', 'Sunrise at sea', { batchCount: 3 });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node] });
  state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id));
  const [original] = (await store.getProject(project.id)).videoOrders!;
  original.batch!.firstSubmittedAt -= 86_400_000;
  await store.addProjectCost(project.id, 0, original);
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'networkidle2' });
  await page.$eval('.react-flow__node[data-id="film"]', element => (element as HTMLElement).click());
  await page.waitForSelector('[data-testid="media-retry"][data-state="expired"]');
  assert.equal(await page.$('[data-testid="confirm-new-video-order"], [data-testid="media-fill"], [data-testid="media-all"]'), null);
  assert.deepEqual(state.requests.map(r => r.key), [original.batch!.key]);
  await page.close();
});
