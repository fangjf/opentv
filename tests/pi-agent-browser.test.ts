import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { launchBrowser, type TestBrowser } from './helpers/browser.ts';
import type { OpenTvServerHandle } from '../server/index.ts';

async function testHome(t: TestContext, prefix: string) {
  const home = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.mock.method(os, 'homedir', () => home);
  return home;
}

test('browser confirms and aborts real embedded turns over HTTP and SSE', { timeout: 30_000 }, async (t) => {
  const chrome = process.env.CHROME_PATH;
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!chrome || !existsSync(chrome) || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires CHROME_PATH and a built web UI');
  }
  const home = await testHome(t, 'opentv-pi-browser-');
  const env = { ...process.env };
  const amr = path.join(home, '.amr');
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    AMR_HOME: amr, OPENTV_HOME: path.join(home, '.opentv'), OPENTV_TELEMETRY: '0',
  });
  delete process.env.OPENTV_PI_AGENT;
  let missing = false;
  const received: { model: string; messages: unknown[]; tools?: unknown }[] = [];
  const link = httpServer(async (req, res) => {
    if (req.url === '/mini/models') return res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
    if (req.url === '/mini/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      received.push(JSON.parse(raw));
      const choices = [{ index: 0, delta: { role: 'assistant', content: 'Mini received' }, finish_reason: 'stop' }];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: ' + JSON.stringify({ id: 'mini', model: 'gpt-4o', choices }) + '\n\ndata: [DONE]\n\n');
    }
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: missing ? [] : [{ id: 'director', default: true }] }));
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const last = JSON.parse(raw).messages.at(-1);
    const prompt = last.content[0]?.text ?? last.content;
    const input = /<user_query>([\s\S]*?)<\/user_query>/.exec(prompt)?.[1] ?? prompt;
    if (input === 'login') return res.writeHead(401).end('{}');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: unknown, finish_reason: string | null) => res.write(
      'data: ' + JSON.stringify({
        id: 'chat', model: 'director', choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n',
    );
    if (last.role === 'tool') {
      send({ content: 'Tool result received' }, 'stop');
    } else if (input === 'hold') {
      send({ role: 'assistant', content: 'Waiting for stop' }, null);
      return;
    } else {
      send({ role: 'assistant', tool_calls: [{
        id: 'remove', index: 0, type: 'function',
        function: { name: input === 'generate' ? 'opentv_run_node' : 'opentv_delete_node', arguments: JSON.stringify({ nodeId: 'scene' }) },
      }] }, null);
      send({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  link.listen(0, '127.0.0.1');
  await once(link, 'listening');
  let handle: OpenTvServerHandle | undefined;
  let browser: TestBrowser | undefined;
  t.after(async () => {
    await browser?.close();
    await handle?.close();
    link.closeAllConnections();
    link.close();
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  const address = link.address();
  assert.ok(address && typeof address !== 'string');
  await mkdir(amr);
  await writeFile(path.join(amr, 'config.json'), JSON.stringify({
    profiles: { prod: { controlKey: 'fixture', runtimeKey: 'fixture-runtime', apiUrl: 'http://127.0.0.1:' + address.port, linkUrl: 'http://127.0.0.1:' + address.port } },
  }));
  const { createServer } = await import('../server/index.ts');
  handle = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), jobLimits: { tempRoot: home }, enableWatcher: false, webDistDir,
  });
  const { url } = await handle.listen(0, '127.0.0.1');
  browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(7000);
  await page.setRequestInterception(true);
  const changes: string[] = [];
  let sessionUrl = '';
  page.on('request', (req) => {
    const { origin, pathname } = new URL(req.url());
    if (origin !== url) return req.abort();
    if (pathname.endsWith('/turn')) {
      sessionUrl = req.url().slice(0, -'/turn'.length);
      changes.push('turn');
    }
    if (req.method() === 'PATCH' && req.url() === sessionUrl) changes.push('patch');
    // Only the picker and account status need fixtures. Use the real session, SSE and decision routes.
    if (pathname === '/api/models' || pathname === '/api/account/status') {
      const model = {
        id: 'opendesign:director', name: 'Director', displayName: 'Director', modality: 'text',
        isDefault: true, providerKind: 'opendesign-account', providerId: 'opendesign-account', categories: [],
      };
      const mini = { ...model, id: 'gpt-4o', name: 'gpt-4o', displayName: 'gpt-4o',
        providerKind: 'openai-compatible', providerId: 'Mini-A' };
      return req.respond({
        contentType: 'application/json', body: JSON.stringify(pathname === '/api/models' ? [missing ? mini : model] : { signedIn: true }),
      });
    }
    return req.continue();
  });
  await page.evaluateOnNewDocument(() => localStorage.setItem('opentv.locale', location.search.includes('zh-CN') ? 'zh-CN' : 'en-US'));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="home-agent-picker"][data-value="opendesign:director"]');
  await page.keyboard.press('Escape');
  await page.type('[data-testid="home-composer-input"]', 'remove');
  await page.keyboard.press('Enter');
  const click = async (label: string, route: string) => {
    const response = page.waitForResponse((res) => res.url().endsWith('/' + route));
    await page.locator('::-p-aria([name="' + label + '"][role="button"])').click();
    assert.equal((await response).status(), 200);
  };
  const visible = (text: string) => page.waitForFunction((s) => document.body.innerText.includes(s), {}, text);
  await visible('Delete Canvas Node');
  await page.waitForSelector('.otv-approval-dock [role="timer"]', { visible: true });
  await page.click('[aria-label="Collapse panel"]');
  await page.waitForSelector('[data-testid="reopen-agent-btn"][aria-label="Awaiting approval"]');
  await page.click('[data-testid="reopen-agent-btn"]');
  await page.waitForSelector('.otv-approval-dock [role="timer"]', { visible: true });
  await click('Deny', 'approve');
  await visible('You declined this action. It did not run.');
  assert.equal(await page.evaluate(() => document.body.innerText.includes('Tool result received')), false);
  await page.type('.otv-agent-composer textarea', 'hold');
  await page.keyboard.press('Enter');
  await visible('Waiting for stop');
  await click('Stop', 'stop');
  await visible('Generation stopped.');

  // Keep the account signed in but remove its model. A new provider must
  // receive no history or next turn until the user explicitly selects it.
  await handle.providers.upsertProvider({
    id: 'Mini-A', name: 'Mini-A', enabled: true, kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:' + address.port + '/mini', defaultTextModel: 'gpt-4o',
  });
  missing = true;
  changes.length = 0;
  const saved = (await (await fetch(sessionUrl)).json()).session;
  assert.equal(saved.modelId, 'opendesign:director');
  assert.ok(saved.messages.length >= 2);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await visible('Generation stopped.');
  const composer = '.otv-agent-composer textarea';
  await page.type(composer, 'Continue');
  await page.keyboard.press('Enter');
  await visible('Select an available model first.');
  assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), 'Continue');
  assert.deepEqual(changes, []);
  const modelId = 'byok:Mini-A:gpt-4o';
  const sendDirect = (modelId: string) => fetch(sessionUrl + '/turn', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Unselected endpoint', modelId }),
  });
  for (const id of [modelId, 'gpt-4o', '']) {
    const rejected = await sendDirect(id);
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'session_provider_mismatch');
  }
  const unchanged = (await (await fetch(sessionUrl)).json()).session;
  assert.equal(unchanged.modelId, saved.modelId);
  assert.deepEqual(unchanged.messages, saved.messages);
  assert.equal(received.length, 0);
  await page.click('.otv-agent-composer .otv-picker-trigger');
  await page.locator('.otv-picker-model-select[data-model="' + modelId + '"]').click();
  const originalUrl = sessionUrl;
  const action = (name: string) => page.locator('::-p-aria([name="' + name + '"][role="button"])').click();
  await visible('Switch services in a blank chat');
  await action('Open blank chat');
  await page.waitForSelector('.otv-text-service textarea', { visible: true });
  assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), '');
  const original = (await (await fetch(originalUrl)).json()).session;
  assert.equal(original.modelId, saved.modelId);
  assert.deepEqual(original.messages, saved.messages);
  assert.equal(original.localDraft.content, 'Continue');
  await page.type(composer, 'New message');
  await action('Review');
  await visible('Review message');
  assert.equal(received.length, 0);
  assert.deepEqual(changes, ['patch']); // Save the draft on the original session only.
  await action('Send message');
  await visible('Mini received');
  assert.notEqual(sessionUrl, originalUrl);
  const fresh = (await (await fetch(sessionUrl)).json()).session;
  assert.equal(fresh.textOnly, true);
  assert.equal(fresh.returnSessionId, original.id);
  assert.deepEqual(changes, ['patch', 'turn']);
  assert.equal(received.length, 1);
  assert.equal(received[0].model, 'gpt-4o');
  assert.deepEqual(received[0].messages, [{ role: 'user', content: 'New message' }]);
  assert.equal(received[0].tools, undefined);
  assert.equal((await sendDirect('byok:Mini-B:gpt-4o')).status, 409);
  assert.equal((await sendDirect('opendesign:director')).status, 409);
  missing = false;

  await page.goto(url + '/?lang=zh-CN', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="home-agent-picker"][data-value="opendesign:director"]');
  await page.keyboard.press('Escape');
  await page.type('[data-testid="home-composer-input"]', 'generate');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.otv-approval-dock [role="timer"]', { visible: true, timeout: 12_000 });
  await visible('运行画布节点');
  assert.doesNotMatch(await page.$eval('.otv-approval-dock', el => (el as HTMLElement).innerText), /opentv_run_node/);
  await visible('本次操作可能扣费');
  await click('拒绝', 'approve');
  await visible('你已拒绝本次可能产生的扣费，操作未执行。');
  await page.type('.otv-agent-composer textarea', 'login');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.otv-recovery-header')?.textContent?.includes('请先登录'));
});

test('settings preserve valid permission defaults across patches', async t => {
  const home = await testHome(t, 'opentv-permission-');
  const { createServer } = await import('./fixtures/server.ts');
  const handle = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), jobLimits: { tempRoot: home }, enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await handle.close();
    await rm(home, { recursive: true, force: true });
  });
  const settings = async (patch?: object) => {
    const res = await handle.app.request('/api/settings', patch && {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    assert.equal(res.status, 200);
    return (await res.json()).settings;
  };
  const legacy = await settings();
  const saved = await settings({
    permissionMode: 'on-request', defaultAgent: { agentId: 'opentv-native', reasoning: 'high' },
  });
  const reloaded = await settings();
  assert.equal(reloaded.permissionMode, 'on-request');
  assert.equal(legacy.permissionMode, 'auto');
  assert.equal(saved.permissionMode, 'on-request');
  assert.equal(reloaded.defaultAgent.reasoning, 'high');
  await settings({ permissionMode: 'invalid' });
  await settings({ followUpBehavior: 'queue' });
  assert.equal((await settings()).permissionMode, 'on-request');
  const { project } = await handle.store.createProject({ name: 'New conversation' });
  const create = async (permissionMode?: 'auto') => {
    const res = await handle.app.request(`/api/projects/${project.id}/agent/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'codex', permissionMode }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).session.permissionMode;
  };
  assert.equal(await create(), 'on-request');
  assert.equal(await create('auto'), 'auto');
  await settings({ permissionMode: 'auto' });
  assert.equal((await settings()).permissionMode, 'auto');
});

test('first stage messages and setup replay persist the actual session destination', { timeout: 60_000 }, async t => {
  const chrome = process.env.CHROME_PATH;
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!chrome || !existsSync(chrome) || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires CHROME_PATH and a built web UI');
  }
  const home = await testHome(t, 'opentv-first-stage-');
  const env = { ...process.env };
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    AMR_HOME: path.join(home, '.amr'), OPENTV_HOME: path.join(home, '.opentv'), OPENTV_TELEMETRY: '0',
  });
  const { createServer } = await import('../server/index.ts');
  const handle = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), jobLimits: { tempRoot: home }, enableWatcher: false, webDistDir,
  });
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(async () => {
    await browser.close();
    await handle.close();
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  const { project } = await handle.store.createProject({ name: 'Stage' });
  const runtime = handle.agentRuntime;
  const sent: { sessionId: string; modelId?: string; canvasId?: string }[] = [];
  const turns: Parameters<typeof runtime.startTurn>[2][] = [];
  // The API, disk-backed runtime.createSession, submission checks and polling
  // are real. Stop at inference so this matrix needs no provider credentials.
  t.mock.method(runtime, 'sendMessage', async (...args: Parameters<typeof runtime.sendMessage>) => {
    const [projectId, sessionId, input] = args;
    sent.push({ sessionId, canvasId: input.canvasId, modelId: input.modelId });
    turns.push(input);
    return runtime.getSession(projectId, sessionId);
  });
  t.mock.method(runtime, 'startTurn', async (...args: Parameters<typeof runtime.startTurn>) => {
    const [projectId, sessionId, input] = args;
    sent.push({ sessionId, canvasId: input.canvasId, modelId: input.modelId });
    turns.push(input);
    return { session: (await runtime.getSession(projectId, sessionId))!, queued: false };
  });
  const account = { id: 'opendesign-account', kind: 'opendesign-account', name: 'Cloud', enabled: true };
  const atlas = { id: 'atlascloud', kind: 'atlascloud', name: 'Atlas', enabled: true };
  const mini = { id: 'Mini-A', kind: 'openai-compatible', name: 'Mini', enabled: true, baseUrl: url };
  const preset = 'deepseek-ai/deepseek-v4.1-flash';
  for (const [scenario, modelId] of [
    ['account', 'opendesign:director'], ['home', 'opendesign:director'],
    ['auto', 'opendesign:director'], ['compatible', 'byok:Mini-A:gpt-4o'],
    ['atlas', 'byok:atlascloud:' + preset], ['setup', 'opendesign:director'], ['empty', ''],
    ['home-files', 'opendesign:director'], ['setup-files', 'opendesign:director'], ['setup-panel', 'opendesign:director'], ['setup-home', 'opendesign:director'],
    ['setup-reload', 'opendesign:director'], ['setup-deleted', 'opendesign:director'],
    ['setup-empty', ''], ['setup-retry', 'opendesign:director'],
    ['setup-default', 'opendesign:director'], ['setup-local', 'opendesign:director'],
    ['setup-compatible', 'byok:Mini-A:gpt-4o'], ['setup-atlas', 'byok:atlascloud:' + preset],
  ] as const) {
    await t.test(scenario, async scenarioTest => {
      const legacy = scenario === 'setup-retry' || scenario === 'atlas' ? 'Legacy stored brief' : undefined;
      const canvas = await handle.store.createCanvas(project.id, { activate: true, nodes: [{
        id: 'stage', type: 'stage3d', position: { x: 120, y: 120 },
        data: { nodeType: 'stage3d', label: 'Stage', status: 'idle', prompt: legacy },
      }] });
      const sessions = () => runtime.listSessions(project.id, { canvasId: canvas.id });
      let signedIn = ['account', 'auto', 'home', 'home-files', 'empty'].includes(scenario);
      const local = scenario === 'setup-local';
      if (local) scenarioTest.mock.method(handle.providers, 'getAgentSessionIdentity',
        async () => signedIn ? { owner: 'A/one', login: 'login' } : undefined);
      const existing = scenario === 'setup-default' || local
        ? await runtime.createSession(project.id, { canvasId: canvas.id, modelId: 'default' }) : undefined;
      const checkUnchanged = async () => {
        assert.deepEqual((await sessions()).map(s => s.id), existing && !(local && signedIn) ? [existing.id] : []);
      };
      const before = sent.length;
      const compatible = scenario.endsWith('compatible');
      let configured = !scenario.startsWith('setup');
      const catalog = Promise.withResolvers<void>();
      let projectsCreated = 0;
      const panel = scenario === 'setup-panel';
      let failCatalog = scenario === 'setup-reload';
      let rejectSend = panel || scenario === 'setup-deleted' || scenario === 'setup-retry' || scenario === 'setup-home';
      let uploads = 0;
      const filesOnly = scenario === 'setup-files' || scenario === 'home-files';
      let draftId: string | undefined;
      const captured = scenarioTest.mock.method(handle.tracker, 'capture', () => {});
      if (filesOnly) scenarioTest.mock.method(handle.tracker, 'getBrowserRuntimeConfig', () => ({
        enabled: true, locked: false, tracert: { spmA: 99, endpoint: url + '/mock-collector', environment: 'test' },
      }));
      const homeLaunch = filesOnly || scenario === 'setup-home' || scenario === 'home';
      const toggle = scenario === 'account' || scenario === 'auto';
      const savePermission = Promise.withResolvers<void>();
      const response = await fetch(url + '/api/settings', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          permissionMode: homeLaunch || panel || scenario === 'setup-retry' || scenario === 'auto' ? 'on-request' : 'auto',
          defaultAgent: { agentId: 'opentv-native', reasoning: 'high' },
        }),
      });
      assert.equal(response.status, 200);
      const page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.setDefaultTimeout(10000);
      await page.setRequestInterception(true);
      page.on('request', async request => {
        const { origin, pathname } = new URL(request.url());
        if (origin !== url) return request.abort();
        const reply = (data: unknown) => request.respond({ contentType: 'application/json', body: JSON.stringify(data) });
        // Hold the real PATCH until the stage has created its session.
        if (toggle && pathname === '/api/settings' && request.method() === 'PATCH') await savePermission.promise;
        if (pathname === '/mock-collector') return reply({});
        if (pathname === '/api/account/login') signedIn = true;
        if (pathname.startsWith('/api/account/')) return reply({ account: { signedIn, connectorInstalled: true } });
        if (pathname === '/api/providers' && request.method() === 'POST') {
          configured = true;
          return reply({ provider: { ...(compatible ? mini : atlas), hasApiKey: true } });
        }
        if (pathname === '/api/providers') return reply({ providers: [
          account, { ...atlas, hasApiKey: scenario === 'atlas' }, ...(compatible ? [{ ...mini, enabled: configured }] : []),
        ] });
        if (pathname === '/api/projects' && request.method() === 'POST') {
          projectsCreated++;
          draftId = JSON.parse(request.postData()!).draftId;
        }
        if (pathname.endsWith('/assets') && request.method() === 'POST' && ++uploads === 2 && scenario === 'setup-files') {
          return request.respond({ status: 503 });
        }
        if (rejectSend && /\/(turn|messages)$/.test(pathname) && request.method() === 'POST') {
          rejectSend = false;
          return request.respond({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Rejected' }) });
        }
        if (pathname === '/api/models') {
          if (signedIn && failCatalog) return request.respond({ status: 503 });
          if (signedIn && scenario === 'setup') await catalog.promise;
          const source = signedIn ? account : compatible && configured ? mini : atlas;
          const id = signedIn ? 'opendesign:director' : compatible && configured ? 'gpt-4o' : preset;
          return reply({ models: scenario === 'empty' || (scenario === 'setup-empty' && signedIn) ? [] : [{
            id, name: id, displayName: id, modality: 'text', providerId: source.id, providerKind: source.kind,
            available: configured || signedIn, categories: [],
          }] });
        }
        return request.continue();
      });
      try {
        await page.evaluateOnNewDocument(() => localStorage.setItem('opentv.locale', 'en-US'));
        await page.goto(homeLaunch ? url + (scenario === 'home-files' ? '/?lang=ja-JP' : '') : url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'domcontentloaded' });
        const stage = '.otv-agent-composer textarea';
        const composer = '.otv-agent-composer textarea';
        const input = homeLaunch ? '[data-testid="home-composer-input"]' : panel ? composer : stage;
        const draft = () => page.$eval(input, el => (el as HTMLTextAreaElement).value);
        if (!homeLaunch && !panel) {
          await page.waitForSelector('.react-flow__node[data-id="stage"]');
          await page.click('.react-flow__node[data-id="stage"]');
        }
        const togglePermission = async (target: 'on-request' | 'auto') => {
          await page.click('.otv-mode-status-chip');
          const label = target === 'on-request' ? 'Step-by-step' : 'Auto-approve';
          await page.waitForSelector('.otv-composer-seg-btn');
          await page.evaluate((text) => {
            const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.otv-composer-seg-btn'));
            buttons.find((btn) => btn.textContent?.trim() === text)?.click();
          }, label);
          await page.keyboard.press('Escape');
          await page.waitForSelector(`.otv-mode-status-chip[data-permission-mode="${target}"]`, { visible: true });
          assert.equal(await page.$eval('[data-permission-mode]', chip => chip.textContent?.trim()), label);
        };
        await page.waitForSelector(input + ':enabled');
        if (scenario === 'home') {
          await togglePermission('auto');
          await togglePermission('on-request');
        }
        if (toggle) await togglePermission(scenario === 'account' ? 'on-request' : 'auto');
        if (scenario === 'setup') {
          await page.type(composer, 'draft');
          await page.keyboard.press('Enter');
          await page.waitForSelector('[data-testid="provider-setup-modal"]');
          assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), 'draft');
          await checkUnchanged();
          await page.click('[data-testid="provider-setup-modal"] .otv-modal-header button');
          await page.waitForSelector('[data-testid="provider-setup-modal"]', { hidden: true });
          await page.$eval(composer, el => (el as HTMLTextAreaElement).select());
          await page.keyboard.press('Backspace');
        }
        const poll = () => page.waitForResponse(res => (res.url().includes('/jobs/') || res.url().includes('/turn')) && res.ok());
        if (panel) {
          await page.locator('.react-flow__node[data-id="stage"]').click();
          await page.waitForFunction(() => document.querySelector('.otv-agent-chips-row')?.textContent?.includes('1 nodes'));
          await page.click('.otv-composer-settings-btn');
          await page.waitForSelector('[data-testid="agent-scope"]');
          await page.click('[data-testid="agent-scope"]');
          await page.locator('[data-testid="agent-scope-option-selected"]').click();
          await page.locator('[data-composer-mode="plan"]').click();
          await page.waitForSelector('[data-testid="agent-scope"][data-value=""]');
          await page.locator('[data-composer-mode="auto"]').click();
          await page.click('[data-testid="agent-scope"]');
          await page.locator('[data-testid="agent-scope-option-selected"]').click();
          await page.keyboard.press('Escape');
          await page.type(input, '@');
          await page.locator('.otv-mention-popover .otv-picker-row').click();
        }
        if (filesOnly) {
          const files = ['brief.txt', 'story.txt'].map(name => path.join(home, name));
          for (const file of files) await writeFile(file, path.basename(file));
          const picker = await page.waitForSelector('[data-testid="home-attach-files-input"]');
          await (await picker!.toElement('input')).uploadFile(...files);
          await page.focus(input);
        } else await page.type(input, 'Build stage');
        if (scenario === 'home' || scenario === 'home-files') {
          await Promise.all([
            page.waitForResponse(res => res.url().endsWith('/turn') && res.ok()),
            page.keyboard.press('Enter'),
          ]);
        } else if (scenario === 'empty' || scenario.startsWith('setup')) await page.keyboard.press('Enter');
        else await Promise.all([poll(), page.keyboard.press('Enter')]);
        if (scenario === 'empty') {
          await page.waitForFunction(() => document.body.innerText.includes('This model is unavailable'));
          await checkUnchanged();
          assert.equal(sent.length, before);
          assert.equal(await page.$eval(stage, el => (el as HTMLTextAreaElement).value), 'Build stage');
          return;
        }
        if (scenario.startsWith('setup')) {
          const login = '[data-testid="provider-setup-signin-btn"]';
          await page.waitForSelector(login);
          await checkUnchanged();
          assert.equal(sent.length, before);
          if (existing && local) {
            // A second local window saves unrelated work while setup is visible.
            existing.localDraft = { content: 'local only' };
            await runtime.saveSession(existing);
          }
          const confirm = '[data-testid="provider-setup-continue-btn"]';
          if (!compatible && scenario !== 'setup-atlas') {
            const ready = page.waitForResponse(res => res.url().includes('/models?refresh=true'));
            await page.click(login);
            if (scenario === 'setup') {
              await page.waitForSelector(confirm);
              const early = await page.$eval(confirm, el => {
                const button = el as HTMLButtonElement;
                button.click();
                return { disabled: button.disabled, busy: button.getAttribute('aria-busy') };
              });
              catalog.resolve();
              await ready;
              assert.deepEqual(early, { disabled: true, busy: 'true' }, 'early confirmation must be disabled while loading models');
              assert.equal(await draft(), 'Build stage');
            } else await ready;
            if (scenario === 'setup-reload') {
              const reload = '[data-testid="provider-setup-reload-btn"]';
              await page.waitForSelector(reload);
              assert.match(await page.$eval('.otv-setup-subtitle', el => el.textContent ?? ''), /Failed to load models/);
              assert.ok(await page.$(confirm + ':disabled'));
              assert.equal(await draft(), 'Build stage');
              failCatalog = false;
              const refreshed = page.waitForResponse(res => res.ok() && res.url().includes('/models?refresh=true'));
              await page.click(reload);
              await refreshed;
            }
            if (scenario === 'setup-empty') {
              await page.waitForFunction(() => document.querySelector('[data-testid="provider-setup-modal"]')?.textContent?.includes('unavailable'));
              assert.ok(await page.$(confirm + ':disabled'));
              assert.equal(await draft(), 'Build stage');
              await checkUnchanged();
              return;
            }
          } else {
            await page.click('[data-testid="provider-setup-byok-btn"]');
            await page.waitForSelector('[data-testid="settings-providers-panel"] .otv-sc-list-item');
            await page.evaluate(name => {
              const rows = document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item');
              Array.from(rows).find(row => row.textContent?.includes(name))!.click();
            }, compatible ? mini.name : atlas.name);
            const ready = page.waitForResponse(res => configured && res.url().includes('/api/models'));
            await page.locator('::-p-aria([name="Save"][role="button"])').click();
            await ready;
            await page.keyboard.press('Escape');
          }
          await checkUnchanged();
          if (scenario === 'setup-files') {
            const failed = page.waitForResponse(res => res.status() === 503 || res.url().endsWith('/turn'));
            await page.locator(confirm).click();
            assert.equal((await failed).status(), 503);
            await page.waitForSelector(confirm + ':enabled');
            assert.equal(sent.length, before);
          }
          if (rejectSend) {
            const rejected = page.waitForResponse(res => res.status() === 409);
            await page.locator(confirm).click();
            await rejected;
            await page.waitForSelector(confirm + ':enabled');
            assert.equal(await draft(), panel ? '@node:stage Build stage' : 'Build stage');
            if (panel) assert.ok(await page.$('[data-testid="agent-scope-chip"][data-value="selected"]'));
            assert.equal(sent.length, before);
            if (scenario === 'setup-retry') {
              assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes[0].data.prompt, legacy);
              // Settings unmounts the modal. Repeated detours must keep the same retry destination.
              const [retry] = await sessions();
              const visitSettings = async (modifier: 'Control' | 'Meta') => {
                await page.keyboard.down(modifier);
                await page.keyboard.press(',');
                await page.keyboard.up(modifier);
                await page.waitForSelector('[data-testid="settings-modal"]');
                await page.keyboard.press('Escape');
                await page.waitForSelector(stage);
                await page.waitForSelector(confirm + ':enabled');
                assert.deepEqual((await sessions()).map(session => session.id), [retry.id]);
                assert.equal(await draft(), 'Build stage');
              };
              await visitSettings('Control');
              await visitSettings('Control');
              await scenarioTest.test('Cmd+, opens Settings with focus inside the retry dialog', async () => {
                await page.focus(confirm);
                assert.ok(await page.$(confirm + ':focus'));
                await visitSettings('Meta');
              });
            }
            if (scenario === 'setup-deleted') {
              const [retry] = await sessions();
              assert.ok(await runtime.deleteSession(project.id, retry.id));
              await page.waitForSelector(confirm + ':disabled');
              assert.match(await page.$eval('.otv-setup-subtitle', el => el.textContent ?? ''), /session changed/);
              assert.equal(await draft(), 'Build stage');
              return;
            }
          }
          await page.locator(confirm).click();
          await page.waitForSelector('[data-testid="provider-setup-modal"]', { hidden: true });
        }
        if (homeLaunch) {
          await page.waitForFunction(() => location.pathname.includes('/projects/'));
          assert.equal(projectsCreated, 1);
          const projectId = new URL(page.url()).pathname.split('/')[2];
          const created = await runtime.listSessions(projectId);
          assert.equal(created.length, 1);
          assert.equal(created[0].modelId, modelId);
          assert.equal(created[0].permissionMode, 'on-request');
          assert.equal(turns.at(-1)?.reasoning, 'high');
          assert.equal(sent.length, before + 1);
          assert.equal(sent[before].sessionId, created[0].id);
          await page.waitForSelector(composer);
          await page.waitForSelector('.react-flow');
          assert.equal(await page.$eval(composer, el => (el as HTMLTextAreaElement).value), '', 'accepted home turn must not be restored');
          if (filesOnly) {
            const work = captured.mock.calls.find(call => call.arguments[0] === 'work_created')?.arguments[1];
            assert.equal(work?.source, 'home_prompt');
            assert.ok(draftId);
            assert.equal(work?.draft_id, draftId);
            const director = (await handle.store.getCanvas(projectId, created[0].canvasId!)).nodes.find(n => n.type === 'director');
            assert.equal(director?.data.label, scenario === 'home-files' ? 'AI監督' : 'AI Director');
            assert.equal(director?.data.prompt, scenario === 'home-files' ? '添付ファイル（brief.txt、story.txt）を確認してください。'
              : 'Please inspect and work with my attached file(s): brief.txt, story.txt.');
            assert.equal(uploads, scenario === 'setup-files' ? 3 : 2);
            assert.equal(turns[before].content, '');
            assert.deepEqual(turns[before].attachments?.map(a => a.name), ['brief.txt', 'story.txt']);
          }
          if (scenario === 'home') {
            created[0].queuedMessages = [{ id: 'q', requestId: 'r', content: '', createdAt: Date.now(), updatedAt: Date.now(),
              attachments: ['brief.txt', 'story.txt'].map(name => ({ id: name, name, kind: 'script', relativePath: name, createdAt: created[0].createdAt })) }];
            await runtime.saveSession(created[0]);
            await page.reload({ waitUntil: 'domcontentloaded' });
            const label = await page.waitForSelector('.otv-queue-text');
            assert.deepEqual(await label!.evaluate(el => [el.textContent, el.getAttribute('title')]), ['brief.txt, story.txt', 'brief.txt, story.txt']);
            await label!.click();
            assert.equal(await page.$eval('.otv-queue-item input', el => (el as HTMLInputElement).value), '');
          }
          await page.goBack();
          await page.waitForSelector(input);
          assert.equal(await draft(), '');
          return;
        }
        if (scenario.startsWith('setup')) {
          assert.equal(await draft(), '', 'clear the originating draft after acceptance');
        }
        const saved = await sessions();
        assert.equal(saved.length, 1);
        assert.equal(saved[0].agentId, 'opentv-native');
        if (toggle) {
          const expected = scenario === 'account' ? 'on-request' : 'auto';
          assert.equal(saved[0].permissionMode, expected);
          // Locale migration can finish its own settings PATCH before the permission change.
          const patched = page.waitForResponse(res =>
            res.url().endsWith('/api/settings') && res.request().method() === 'PATCH' &&
            JSON.parse(res.request().postData() ?? '{}').permissionMode === expected,
          );
          savePermission.resolve();
          assert.ok((await patched).ok());
          const settings = async () => (await (await fetch(url + '/api/settings')).json()).settings;
          assert.equal((await settings()).permissionMode, expected);
          const toggled = expected === 'auto' ? 'on-request' : 'auto';
          await togglePermission(toggled);
          await page.waitForFunction(
            (want) => document.querySelectorAll('.otv-mode-status-chip.is-confirm').length === (want === 'on-request' ? 1 : 0),
            {},
            toggled,
          );
          assert.equal((await sessions())[0].permissionMode, toggled);
          assert.equal((await settings()).permissionMode, expected);

          await page.click('[data-testid="agent-session-trigger"]');
          await page.locator('.otv-session-drawer button[title="New session"]').click();
          await page.waitForSelector('.otv-session-drawer', { hidden: true });
          const after = await sessions();
          assert.equal(after.length, 2);
          assert.equal(after.find(s => s.id !== saved[0].id)?.title, 'New Session');
          assert.equal(after.find(s => s.id !== saved[0].id)?.permissionMode, expected);
        }
        if (panel || scenario === 'setup-retry') {
          assert.equal(saved[0].permissionMode, 'on-request');
          assert.equal(saved[0].reasoning, 'high');
          const turn = turns.at(-1)!;
          assert.equal(turn.permissionMode, 'on-request');
          assert.equal(turn.reasoning, 'high');
          if (panel) {
            assert.deepEqual(turn.mentions?.map(m => m.id), ['stage']);
            assert.equal(turn.explicitSettings?.executionScope, 'selected');
            assert.equal(turn.followUpMode, 'queue');
          }
        }
        // A sign-in may only carry the explicitly confirmed draft into a fresh session.
        if (existing && local) {
          assert.notEqual(saved[0].id, existing.id);
          assert.equal(saved[0].accountOwner, 'A/one');
          assert.deepEqual(saved[0].messages, []);
          assert.doesNotMatch(JSON.stringify(turns[before]), /local only/);
          signedIn = false;
          assert.equal((await sessions())[0].localDraft?.content, 'local only');
        } else if (existing) assert.equal(saved[0].id, existing.id);
        else assert.equal(saved[0].modelId, modelId);
        assert.deepEqual(sent.slice(before), [{ sessionId: saved[0].id, canvasId: canvas.id, modelId }]);
        assert.deepEqual(turns[before].selectedNodeIds, ['stage']);
        assert.equal(turns[before].expectedRevision, canvas.revision);
      } finally {
        savePermission.resolve();
        await page.close();
      }
    });
  }
});

test('legacy Stage3D clears the stored prompt on acceptance across reloads while streaming', { timeout: 30_000 }, async t => {
  const chrome = process.env.CHROME_PATH;
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!chrome || !existsSync(chrome) || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires CHROME_PATH and a built web UI');
  }
  const home = await testHome(t, 'opentv-stage-stream-');
  const env = { ...process.env };
  const amr = path.join(home, '.amr');
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    AMR_HOME: amr, OPENTV_HOME: path.join(home, '.opentv'), OPENTV_TELEMETRY: '0',
  });
  delete process.env.OPENTV_PI_AGENT;
  const reply = Promise.withResolvers<void>();
  const received: string[] = [];
  const link = httpServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'director', default: true }] }));
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const last = JSON.parse(raw).messages.at(-1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (content: string, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id: 'stage', model: 'director', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason }],
    }) + '\n\n');
    if (last.role === 'tool') {
      send('Stage finished', 'stop');
    } else {
      received.push(JSON.stringify(last));
      send('Building the scene', null);
      await reply.promise;
      // The seed write must not invalidate the running turn's next tool.
      const tool = { name: 'opentv_stage_update', arguments: JSON.stringify({ nodeId: 'stage', lightingPreset: 'golden' }) };
      const delta = { tool_calls: [{ id: 'light', index: 0, type: 'function', function: tool }] };
      res.write('data: ' + JSON.stringify({
        id: 'stage', model: 'director', choices: [{ index: 0, delta, finish_reason: 'tool_calls' }],
      }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  link.listen(0, '127.0.0.1');
  await once(link, 'listening');
  let handle: OpenTvServerHandle | undefined;
  let browser: TestBrowser | undefined;
  t.after(async () => {
    reply.resolve();
    await browser?.close();
    await handle?.close();
    link.closeAllConnections();
    link.close();
    process.env = env;
    await rm(home, { recursive: true, force: true });
  });
  const address = link.address();
  assert.ok(address && typeof address !== 'string');
  await mkdir(amr);
  const endpoint = 'http://127.0.0.1:' + address.port;
  await writeFile(path.join(amr, 'config.json'), JSON.stringify({
    profiles: { prod: { controlKey: 'fixture', runtimeKey: 'fixture-runtime', apiUrl: endpoint, linkUrl: endpoint } },
  }));
  const { createServer } = await import('../server/index.ts');
  handle = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), jobLimits: { tempRoot: home }, enableWatcher: false, webDistDir,
  });
  const { url } = await handle.listen(0, '127.0.0.1');
  const { project } = await handle.store.createProject({ name: 'Stage' });
  const canvas = await handle.store.createCanvas(project.id, { activate: true, nodes: [{
    id: 'stage', type: 'stage3d', position: { x: 120, y: 120 },
    data: { nodeType: 'stage3d', label: 'Stage', status: 'idle', prompt: 'Legacy stored brief' },
  }] });
  browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(7000);
  await page.setRequestInterception(true);
  page.on('request', req => {
    const { origin, pathname } = new URL(req.url());
    if (origin !== url) return req.abort();
    if (pathname === '/api/account/status' || pathname === '/api/models') {
      const model = { id: 'opendesign:director', name: 'Director', displayName: 'Director', modality: 'text',
        isDefault: true, providerKind: 'opendesign-account', providerId: 'opendesign-account', categories: [] };
      return req.respond({ contentType: 'application/json', body: JSON.stringify(pathname === '/api/models' ? [model] : { signedIn: true }) });
    }
    return req.continue();
  });
  await page.evaluateOnNewDocument(() => localStorage.setItem('opentv.locale', 'en-US'));
  await page.goto(url + '/projects/' + project.id + '/canvas/' + canvas.id, { waitUntil: 'domcontentloaded' });
  const dock = '[data-testid="stage3d-ai-prompt-input"]';
  const readDock = async () => {
    await page.locator('.react-flow__node[data-id="stage"]').click();
    await page.waitForSelector(dock);
    return page.$eval(dock, el => (el as HTMLTextAreaElement).value);
  };
  assert.equal(await readDock(), 'Legacy stored brief');
  await page.locator(dock).fill('New dock brief');
  const accepted = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/messages'));
  await page.keyboard.press('Enter');
  assert.equal((await accepted).status(), 202);
  await page.waitForFunction(() => document.body.innerText.includes('Building the scene'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await readDock(), '', 'during reply');
  reply.resolve();
  await page.waitForFunction(() => document.body.innerText.includes('Stage finished'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await readDock(), '', 'after reply');
  const saved = (await handle.store.getCanvas(project.id, canvas.id)).nodes[0].data;
  assert.equal(saved.prompt, '');
  assert.equal(saved.stage3d?.lightingPreset, 'golden');
  assert.equal(received.length, 1);
  assert.match(received[0], /New dock brief/);
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /opentv_build_3d_sculta|Three\.js Y-up|projectId:/);
});
