import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mediaRetryCopy } from '../web/src/i18n/media-retry.ts';
import { imageLedger } from '../server/workflows/image-batches.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { browserTestConfig, launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

const executablePath = resolveChromeBinary();
const screenshots = browserTestConfig.screenshots;

for (const enabled of [true, false]) {
  test('image retry controls and submission count with media batches ' + enabled, async t => {
    if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires web build and Chrome');
    const { studio, state } = await createQuotaFixture(t, { mediaBatches: enabled });
    const { store, executor } = studio;
    const { project, canvas } = await store.createProject({ name: 'Lighthouse' });
    const args = [project.id, canvas.id, 'shot'] as const;
    await store.updateCanvas(project.id, canvas.id, { nodes: [{
      type: 'image', id: 'shot', position: { x: 100, y: 100 },
      data: { nodeType: 'image', label: 'Lighthouse', status: 'idle', providerId: 'opendesign-account',
        model: 'opendesign:nano-banana-3', mode: 'text-to-image', batchCount: 3,
        aspectRatio: '16:9', resolution: '2K', prompt: 'A lighthouse at sunrise' },
    }] });
    state.onImageSubmitted = () => { state.imageFault = { status: 429, body: { code: 'rate_limited' } }; };
    await assert.rejects(executor.runNode(...args));
    state.onImageSubmitted = state.imageFault = undefined;
    const { url } = await studio.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox', '--disable-gpu'] });
    try {
      let previews = 0;
      const show = async (status: string) => {
        for (const [index, locale] of (['zh-CN', 'en-US'] as const).entries()) {
          await studio.providers.updateUserSettings({ locale });
          const page = await browser.newPage();
          await page.setViewport({ width: 1600, height: 1120 });
          await page.setRequestInterception(true);
          page.on('request', request => {
            if (request.url().endsWith('/media-retry')) previews++;
            if (request.url().endsWith('/api/models/estimate')) {
              void request.respond({ contentType: 'application/json', body: JSON.stringify({
                costUsd: 0.02, confirmedCredits: 200, expiresAt: new Date(Date.now() + 60_000).toISOString(),
              }) });
            } else void request.continue();
          });
          await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id);
          const selector = '.react-flow__node[data-id="shot"]';
          await page.waitForSelector(selector);
          await page.$eval(selector, element => (element as HTMLElement).click());
          await page.waitForSelector('.otv-param-dock');
          if (enabled) await page.waitForSelector('[data-testid="media-retry"][data-state="' + status + '"]', { timeout: 7000 });
          if (['retry', 'expired', 'check', 'lookup'].includes(status)) {
            const expected = status === 'lookup'
              ? ['结果未确认，可查询原订单。', 'Result unconfirmed. You can check the original order.']
              : ['结果未确认，请先核对订单。', 'Result unconfirmed. Check the order first.'];
            assert.equal(await page.$eval('.otv-node-error-summary', el => el.textContent), expected[index]);
          }
          if (status === 'off') {
            assert.match(await page.$eval('.otv-node-error-summary', el => el.textContent!), /频繁|too many|rate limit/i);
          }
          if (status === 'partial') {
            await page.waitForFunction(() => document.querySelector('[data-testid="media-fill"]')?.textContent?.includes('$0.04'), { timeout: 5000 });
            assert.match(await page.$eval('[data-testid="media-all"]', el => el.textContent!), /\$0\.06/);

            const label = await page.$eval('[data-testid="media-fill"]', el => el.textContent!);
            assert.ok(label.includes(mediaRetryCopy[locale].fill(2)), label);
          } else if (status === 'changed' || status === 'off') {
            await page.waitForFunction(() => document.querySelector('.otv-param-dock')?.textContent?.includes('$0.06'));
          }
          if (screenshots) {
            await mkdir(screenshots, { recursive: true });
            await page.evaluate(() => document.fonts.ready);
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await page.screenshot({ path: path.join(screenshots, locale + '-' + status + '.png') });
          }
          if (!enabled) {
            assert.equal(await page.$('[data-testid="media-retry"]'), null);
            assert.equal(previews, 0);
          }
          if (status === 'partial' && index === 1) {
            const completed = page.waitForFunction(() => !document.querySelector('[data-testid="media-retry"]') &&
              !!document.querySelector('[data-testid="dock-run-btn"]:not([disabled])'));
            await page.click('[data-testid="media-fill"]');
            await completed;
          }
          await page.close();
        }
      };
      if (!enabled) return await show('off');
      {
        await store.updateNode(...args, { data: { prompt: 'A lighthouse at sunset' } });
        await show('changed');
        await store.updateNode(...args, { data: { prompt: 'A lighthouse at sunrise' } });
        const db = new DatabaseSync(imageLedger(project.rootDir, canvas.id, 'shot'));
        try {
          const update = (status: string, time: number) => db.prepare(
            "UPDATE batches SET data=json_set(data,'$.items[1].status',?,'$.items[1].firstSubmittedAt',?)",
          ).run(status, time);
          update('unknown', Date.now());
          await t.test('retry red strip', () => show('retry'));
          update('unknown', Date.now() - 86_400_000);
          await t.test('expired red strip', () => show('expired'));
          update('unknown', Date.now() + 86_400_000);
          await t.test('check red strip', () => show('check'));
          update('submitted', Date.now());
          db.exec("UPDATE batches SET data=json_set(data,'$.items[1].taskId','accepted')");
          await t.test('lookup red strip', () => show('lookup'));
          db.exec("UPDATE batches SET data=json_remove(data,'$.items[1].taskId')");
          update('failed', Date.now());
        } finally { db.close(); }
      }
      await show('partial');
      const id = state.requests[0].key!.split('-b0-')[0];
      assert.deepEqual(state.requests.map(r => r.key), ['-b0-r0', '-b1-r0', '-b1-r1', '-b2-r0'].map(k => id + k));
    } finally { await browser.close(); }
  });
}
