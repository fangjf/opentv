import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setupMcpHost } from '../server/mcp/hosts.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { createServer } from './fixtures/server.ts';
import { resolveChromeBinary } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const webDistDir = resolve('web/dist');
const executablePath = resolveChromeBinary();
for (const locale of locales) {
  test('stale HTTP guidance matches the Repair action in ' + locale, {
    skip: !executablePath || !existsSync(join(webDistDir, 'index.html')),
  }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'mcp-ui-'));
    const fixture = manageOpenDesignFixture(t, home);
    fixture.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
    const configPath = join(home, 'config.json');
    await writeFile(configPath, JSON.stringify({ settings: { locale, telemetryEnabled: false } }));
    const studio = await createServer({ configPath, projectsDir: join(home, 'projects'), webDistDir,
      enableWatcher: false, writeRuntimeState: false });
    fixture.trackStudio(studio);
    const { url } = await studio.listen(0, '127.0.0.1');
    const browser = await fixture.launchBrowser({ executablePath: executablePath!, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 850 });
    await page.evaluateOnNewDocument(() => {
      const original = window.fetch;
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        if (!response.url.endsWith('/api/mcp/config')) return response;
        const config = await response.json();
        config.clients[0].connection = { status: 'outdated', transport: 'http',
          reason: 'HTTP session authorization or address is stale.' };
        return Response.json(config);
      };
    });
    await page.goto(url + '/mcp-hub');
    const note = await page.waitForSelector('.otv-mcp-note', { timeout: 10000 });
    const reason = await note!.evaluate(el => el.textContent);
    assert.equal(reason, getTranslations(locale).plugins.staleSession);
    const action = await page.$eval('[data-testid="mcp-install-host-btn"]', el => el.textContent.trim());
    assert.ok(action && reason.includes(action));
    assert.doesNotMatch(reason, /。。/);
  });
}

test('the selected HTTP port and address match the manual configuration when switching hosts', {
  skip: !executablePath || !existsSync(join(webDistDir, 'index.html')),
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'mcp-custom-ui-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, OPENTV_HOME: home, OPENTV_TELEMETRY: '0' });
  const projectsDir = join(home, 'projects');
  const studio = await createServer({ configPath: join(home, 'config.json'), projectsDir, webDistDir,
    enableWatcher: false, writeRuntimeState: false });
  fixture.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const port = new URL(url).port === '42000' ? 42001 : 42000;
  const endpoint = 'http://127.0.0.1:' + port + '/mcp';
  await setupMcpHost({ host: 'workbuddy', transport: 'http', endpoint, home, projectsDir });
  const browser = await fixture.launchBrowser({ executablePath: executablePath!, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 960 });
  await page.goto(url + '/mcp-hub');
  await page.locator('[data-testid="mcp-host-card-workbuddy"]').click();
  await page.locator('[data-testid="mcp-advanced-toggle"]').click();
  const httpTab = '[aria-label="MCP Transport"] [role="tab"]:last-of-type';
  await page.locator(httpTab).click();
  const address = '.otv-mcp-advanced .otv-grid-2 code';
  assert.equal(await page.$eval(address, e => e.textContent), endpoint);
  assert.ok(await page.$eval(httpTab, (e, p) => e.textContent?.includes(':' + p), port));
  await page.waitForFunction(value => document.querySelector('.otv-code-block')?.textContent?.includes(value), {}, endpoint);
  await page.locator('[data-testid="mcp-host-card-chatgpt"]').click();
  await page.waitForFunction((selector, value) => document.querySelector(selector)?.textContent === value,
    {}, address, url + '/mcp');
});
