import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from '../server/index.ts';
import { matchLanguage } from '../web/src/i18n/locale.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

test('Sculta retries replace stale setup guidance and show the recovered native engine', async t => {
  const executablePath = resolveChromeBinary();
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires Chrome and web build');
  const root = await mkdtemp(path.join(os.tmpdir(), 'sculta-retry-'));
  const server = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'), templatesPath: path.join(root, 'templates.json'),
    prismCatalog: { env: 'off' }, enableWatcher: false, writeRuntimeState: false, tracking: { spmA: null },
  });
  const { url } = await server.listen(0, '127.0.0.1');
  const { project, canvas } = await server.store.createProject({ name: 'Studio' });
  const browser = await launchBrowser(t, { executablePath, args: ['--no-sandbox', '--enable-unsafe-swiftshader'] });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  let attempts = 0;
  let statusChecks = 0;
  let repaired = false;
  const job = { id: 'sculta-retry', kind: 'sculta-build', projectId: project.id, status: 'running' };
  await page.setRequestInterception(true);
  page.on('request', request => {
    const route = new URL(request.url()).pathname;
    const json = (data: unknown, status = 200) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (route.endsWith('/3d/sculta/status')) {
      statusChecks++;
      return json(repaired
        ? { available: true, mode: attempts < 2 ? 'bundled' : 'native', npxAvailable: false }
        : { available: false, mode: 'missing', issue: 'files', npxAvailable: false });
    }
    if (route.endsWith('/3d/sculta/build')) return ++attempts === 1
      ? json({ error: 'Sculta setup [storage]: cannot write' }, 500) : json({ job, jobId: job.id });
    if (route.endsWith('/jobs/' + job.id)) return json({
      job: { ...job, status: 'completed' }, result: { glbAsset: { relativePath: 'assets/3d/test.glb' }, durationMs: 1 },
    });
    return request.continue();
  });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.locator('[data-testid="rail-sculta-3d-btn"]').click();
  await page.waitForSelector('[data-testid="open-director-3d-btn"]');
  await page.locator('.otv-stage3d-secondary-row button:last-child').click();
  const modal = '[data-testid="sculta-studio-modal"]';
  const alert = modal + ' [role="alert"]';
  const build = '[data-testid="sculta-build-btn"]';
  const locale = matchLanguage(await page.evaluate(() => document.documentElement.lang)) ?? 'en-US';
  const copy = getTranslations(locale).scultaSetup;
  await page.waitForSelector(alert);
  assert.equal(await page.$eval(alert, el => el.textContent), copy.files);
  const initialChecks = statusChecks;
  await page.locator(build).click();
  await page.waitForFunction(text => Array.from(document.querySelectorAll('.otv-toast'))
    .some(node => node.textContent?.includes(text)), {}, copy.files);
  assert.equal(statusChecks, initialChecks + 1);
  assert.equal(attempts, 0);
  assert.equal(await page.$eval(alert, el => el.textContent), copy.files);
  repaired = true;
  await page.locator(build).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="sculta-studio-modal"] details') !== null);
  assert.equal(await page.$eval(alert, el => el.textContent), copy.storage);
  await page.locator(build).click();
  await page.waitForSelector(modal + ' .otv-card .otv-badge-success');
  await page.waitForFunction(selector => /^(Ready|建模工具已就绪)$/.test(document.querySelector(selector)?.textContent ?? ''), {}, modal + ' .otv-badge');
  assert.equal(await page.$(alert), null);
});
