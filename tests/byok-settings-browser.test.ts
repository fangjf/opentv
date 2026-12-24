import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { browserTestConfig, launchBrowser } from './helpers/browser.ts';

test('BYOK preset edits, probes and saves stay on the selected endpoint', async t => {
  const { executablePath } = browserTestConfig;
  const webDistDir = resolve('web/dist');
  if (!executablePath || !existsSync(join(webDistDir, 'index.html'))) return t.skip('Requires CHROME_PATH and web/dist');
  const dir = await mkdtemp(join(tmpdir(), 'byok-ui-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ providers: [
    { id: 'openai', kind: 'openai-compatible', name: 'OpenAI', enabled: false, baseUrl: 'https://api.openai.com/v1' },
    { id: 'gemini', kind: 'openai-compatible', name: 'Gemini', enabled: true, apiKey: 'fixture', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    { id: 'atlascloud', name: 'Disabled Atlas', kind: 'atlascloud', enabled: false, apiKey: 'fixture' },
    { id: 'custom-atlas', name: 'Custom Atlas', kind: 'atlascloud', enabled: true, apiKey: 'fixture', baseUrl: 'https://atlas.invalid' },
  ] }));
  const calls: string[] = [];
  let status = 403;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (String(url).startsWith('https://generativelanguage.googleapis.com/')) {
      return Response.json({ data: [{ id: 'another' }, { id: 'models/gemini-3.8-flash' }] });
    }
    if (String(url).startsWith('https://api.openai.com/')) {
      calls.push((init?.method ?? 'GET') + ' ' + new URL(url).pathname);
      if (status !== 200) return Response.json({ error: { message: 'private upstream detail' } }, { status });
    }
    return Response.json({ data: [{ id: 'other' }, { id: 'gpt-4.1-mini' }] });
  });
  const server = await createServer({ configPath, projectsDir: join(dir, 'projects'), templatesPath: join(dir, 'templates.json'),
    webDistDir, enableWatcher: false, tracking: { spmA: null }, prismCatalog: { env: 'off' } });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { url } = await server.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1100, height: 800 });
  await page.goto(url + '/settings/general');
  await page.waitForSelector('[data-testid="settings-language-select"]');
  await page.click('[data-testid="settings-language-select"]');
  await page.locator('[data-testid="settings-language-select-option-en-US"]').click();
  await page.click('[data-testid="settings-nav-models"]');
  await page.waitForSelector('.otv-sc-list-item');
  await page.evaluate(() => Array.from(document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item'))
    .find(item => item.textContent?.includes('OpenAI'))!.click());
  await page.waitForFunction(() => document.body.innerText.includes('Suggested text model'));
  const field = 'input[placeholder="https://api.example.com/v1"]';
  await page.locator(field).fill('https://api.openai.com');
  await page.waitForSelector('.otv-sc-connection[role=alert]');
  assert.equal(await page.$eval('.otv-sc-detail-header button', el => (el as HTMLButtonElement).disabled), true);
  assert.equal(calls.length, 0);
  await t.test('unrecognized preset paths warn without blocking save or test', async () => {
    await page.locator(field).fill('https://api.deepseek.com/other');
    await page.waitForSelector('.otv-sc-connection[role=alert]');
    assert.equal((await page.$$('.otv-sc-detail-header button:disabled')).length, 0);
  });
  await page.locator(field).fill('https://api.openai.com/v1/// ');
  await page.click('.otv-sc-input-wrap input[type=password]');
  assert.equal(await page.$eval(field, el => (el as HTMLInputElement).value), 'https://api.openai.com/v1');
  await page.keyboard.type(' fixture-only ');
  const probe = '.otv-sc-detail-header .otv-sc-row-actions button:first-child';
  await page.click(probe);
  await page.waitForFunction(() => document.body.innerText.includes('lacks permission'));
  assert.doesNotMatch(await page.$eval('body', body => body.innerText), /fixture-only|private upstream/);
  status = 200;
  await page.click(probe);
  await page.waitForFunction(() => document.body.innerText.includes('Only a real generation'));
  assert.deepEqual(calls, ['GET /v1/models', 'GET /v1/models']);
  await page.locator('::-p-aria([name="Save and enable"][role="button"])').click();
  await page.waitForSelector('[data-model-id="gpt-4.1-mini"]');
  assert.equal(await page.$eval('.otv-sc-model-row', row => row.getAttribute('data-model-id')), 'gpt-4.1-mini');
  await page.click('[data-testid="declare-model"]');
  await page.waitForSelector('[data-testid="model-declaration"] input');
  const model = '[data-testid="model-declaration"] input';
  assert.equal(await page.$eval(model, input => (input as HTMLInputElement).value), 'gpt-4.1-mini');
  await page.locator(model).fill('unknown-id');
  await page.waitForFunction(() => document.body.innerText.includes('absent from the current list'));
  assert.ok(await page.$('[data-testid="save-declaration"]:enabled'));
  for (const name of ['Disabled Atlas', 'Custom Atlas']) {
    await t.test(name + ' only previews models', async () => {
      await page.evaluate(label => Array.from(document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item'))
        .find(item => item.textContent?.includes(label))!.click(), name);
      await page.waitForFunction(label => document.querySelector('.otv-sc-detail-title')?.textContent?.includes(label), {}, name);
      await page.click(probe);
      await page.waitForSelector('.otv-go-success');
      await page.waitForSelector('button.otv-sc-default-btn');
      assert.equal((await page.$$('button.otv-sc-default-btn:enabled')).length, 0);
      assert.equal(await page.$('.otv-sc-default-hint'), null);
      assert.match(await page.$eval('.otv-go-success', el => el.textContent!), /Preview only/);
    });
  }
  await t.test('Gemini ranks resource names first and accepts the bare ID in the editor', async () => {
    await page.evaluate(() => Array.from(document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item'))
      .find(item => item.textContent?.includes('Gemini'))!.click());
    await page.waitForSelector('[data-model-id="models/gemini-3.8-flash"]');
    assert.equal(await page.$eval('.otv-sc-model-row', row => row.getAttribute('data-model-id')), 'models/gemini-3.8-flash');
    await page.click('[data-testid="declare-model"]');
    await page.waitForSelector(model);
    assert.equal(await page.$eval(model, input => (input as HTMLInputElement).value), 'gemini-3.8-flash');
    assert.equal(await page.$('[data-testid="model-declaration"] [role=status]'), null);
  });
});
