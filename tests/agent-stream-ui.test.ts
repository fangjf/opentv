import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBrowser } from './helpers/browser.ts';
import { preview } from 'vite';
import type { AgentMessage, AppEventType } from '../shared/types.ts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const dist = path.resolve(import.meta.dirname, '../web/dist');

test('Agent composer streams accepted turns, asks in order and recovers after disconnect', async (t) => {
  if (!existsSync(chrome) || !existsSync(path.join(dist, 'index.html'))) {
    return t.skip('Requires npm run build and a local CHROME_PATH');
  }

  const projectId = 'project-test';
  const sessionId = 'session-test';
  const canvas = { id: 'canvas-test', projectId, revision: 'r1', name: 'Test', nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  const second = { ...canvas, id: 'canvas-two', revision: 'r2', name: 'Second' };
  const project = { id: projectId, name: 'Test', activeCanvasId: canvas.id, canvases: [canvas], aspectRatio: '9:16' };
  const models = ['First', 'Second'].map((name) => ({
    name, id: 'opendesign:' + name, displayName: name, modality: 'text', isDefault: name === 'Second',
    providerKind: 'opendesign-account', providerId: 'opendesign-account', categories: [],
  }));
  const compatible = ['Mini-A', 'Mini-B'].map(providerId => ({
    name: 'gpt-4o', displayName: 'gpt-4o', id: 'gpt-4o', providerId,
    providerKind: 'openai-compatible', modality: 'text', categories: [],
  }));
  const targetFor = (providerId: string) => ({
    id: 'target-' + providerId, providerId, host: 'offline.test', endpointId: providerId, accountAlias: 'fixture',
  });
  const session = {
    textTarget: undefined as ReturnType<typeof targetFor> | undefined,
    id: sessionId, projectId, canvasId: canvas.id, title: 'Session', agentId: 'opentv-native', accountOwner: 'fixture-owner',
    state: 'idle', updatedAt: new Date().toISOString(), mode: 'auto', modelId: models[1].id, messages: [] as AgentMessage[],
  };
  const otherSession = { ...session, id: 'other', title: 'Other session', messages: [] };
  const secondSession = {
    ...otherSession, id: 'stage-two', canvasId: second.id, modelId: 'byok:Mini-A:gpt-4o', textTarget: targetFor('Mini-A'),
  };
  const stagePosts: { session: string; canvasId: string; modelId: string; selectedNodeIds: string[]; expectedRevision: string }[] = [];
  let stageMode = false;
  let holdSelection: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const sessions = '/api/projects/' + projectId + '/agent/sessions';
  let stream: ServerResponse | undefined;
  let accepts = 0;
  const sent: string[] = [];
  let slowPatch: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let patchStarted = false;
  let failPatch = false;
  let slowTurn: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let undos = 0;
  const undo = Promise.withResolvers<void>();
  let reads = 0;
  const decisions: unknown[] = [];
  const emit = (type: AppEventType, payload: Record<string, unknown>) => {
    assert.ok(stream && !stream.destroyed);
    const event = { type, projectId, sessionId, payload, timestamp: new Date().toISOString() };
    stream.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const server = await preview({
    configFile: false,
    build: { outDir: dist },
    preview: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'agent-test-api',
      configurePreviewServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = req.url?.split('?')[0] ?? '';
          if (!url.startsWith('/api/')) return next();
          if (url === '/api/events') {
            stream = res;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            emit('connected', {});
            return;
          }
          let raw = '';
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw || '{}');
          const json = (value: unknown, status = 200) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(value));
          };
          const target = url.match(/^\/api\/providers\/([^/]+)\/text-target$/);
          if (target) return json({ target: targetFor(target[1]) });
          switch (url) {
            case '/api/settings': return json({ telemetryEnabled: false });
            case '/api/account/status': return json({ signedIn: true, userId: 'fixture-user', workspaceId: 'fixture-workspace', activeWorkspace: { workspaceId: 'fixture-workspace' } });
            case '/api/models': return json([...models, ...compatible]);
            case '/api/projects': return json(req.method === 'POST' ? { project, canvas } : stageMode ? [project] : []);
            case '/api/projects/' + projectId: return json({ project, activeCanvas: canvas });
            case '/api/projects/' + projectId + '/canvases/' + canvas.id: return json({ canvas });
            case '/api/projects/' + projectId + '/canvases/' + second.id: return json({ canvas: second });
            case sessions: {
              if (req.method === 'POST') return json({ session });
              reads++;
              // SSE reconnect refreshes the entire project, including the second canvas.
              const canvasId = new URL(req.url!, 'http://localhost').searchParams.get('canvasId');
              const all = stageMode ? [session, otherSession, secondSession] : [session, otherSession];
              return json({ sessions: canvasId ? all.filter(s => s.canvasId === canvasId) : all });
            }
            case sessions + '/' + sessionId: {
              if (req.method === 'PATCH') {
                patchStarted = true;
                if (holdSelection) await holdSelection.promise;
                if (failPatch) return json({ error: 'Selection failed' }, 409);
                Object.assign(session, body, { updatedAt: new Date().toISOString() });
                const snapshot = structuredClone(session);
                if (slowPatch) await slowPatch.promise;
                return json({ session: snapshot });
              }
              return json({ session });
            }
            case sessions + '/' + sessionId + '/messages':
            case sessions + '/' + secondSession.id + '/messages': {
              const selected = url.endsWith('/' + secondSession.id + '/messages') ? secondSession : session;
              stagePosts.push({
                session: selected.id, canvasId: body.canvasId, modelId: body.modelId,
                selectedNodeIds: body.selectedNodeIds, expectedRevision: body.expectedRevision,
              });
              const job = { id: selected.id, projectId, kind: 'agent-message', status: 'queued', progress: 0 };
              return json({ jobId: job.id, job }, 202);
            }
            case '/api/jobs/' + sessionId:
            case '/api/jobs/' + secondSession.id: {
              const selected = url.endsWith('/' + secondSession.id) ? secondSession : session;
              const job = { id: selected.id, projectId, kind: 'agent-message', status: 'completed', progress: 100 };
              return json({ job, result: { session: selected } });
            }
            case sessions + '/' + secondSession.id + '/turn':
            case sessions + '/' + sessionId + '/turn': {
              if (stageMode) {
                const selected = url.endsWith('/' + secondSession.id + '/turn') ? secondSession : session;
                stagePosts.push({
                  session: selected.id,
                  canvasId: body.canvasId,
                  modelId: body.modelId,
                  selectedNodeIds: body.selectedNodeIds,
                  expectedRevision: body.expectedRevision,
                });
                return json({ session: structuredClone(selected), queued: false });
              }
              sent.push(body.modelId);
              const messageId = 'reply-' + ++accepts;
              const createdAt = new Date().toISOString();
              session.modelId = body.modelId;
              session.messages.push({ id: 'input-' + accepts, role: 'user', content: body.content, createdAt });
              if (accepts > 1) {
                session.textTarget = targetFor('opendesign-account');
                session.messages.push({ id: messageId, role: 'assistant', content: '', createdAt, streaming: true });
              }
              Object.assign(session, { state: 'running', error: undefined, errorCode: undefined, turnError: undefined, updatedAt: createdAt });
              const accepted = structuredClone(session);
              if (slowTurn) await slowTurn.promise;
              return json({ session: accepted, queued: false });
            }
            case sessions + '/' + sessionId + '/undo-deletion':
              undos++;
              await undo.promise;
              return json({ session });
            case sessions + '/' + sessionId + '/approve':
              decisions.push(body);
              Object.assign(session, { state: 'running', approvals: [], updatedAt: new Date().toISOString() });
              return json({ session });
            case sessions + '/' + sessionId + '/stop':
              Object.assign(session, { state: 'cancelled', error: 'Stopped', updatedAt: new Date().toISOString() });
              return json({ session });
            default: return json([]);
          }
        });
      },
    }],
  });
  t.after(() => { stream?.end(); return server.close(); });
  const origin = new URL(server.resolvedUrls!.local[0]).origin;
  const browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(6000);
  await page.setRequestInterception(true);
  page.on('request', (req) => new URL(req.url()).origin === origin ? req.continue() : req.abort());
  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('opentv.locale', location.search.includes('zh-CN') ? 'zh-CN' : 'en-US');
    Object.assign(window, { __OPENTV_DESKTOP__: {
      openExternal: async (url: string) => { document.body.dataset.opened = url; return { ok: true }; },
    } });
  });
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 250 && !condition(); i++) await delay(20);
    assert.ok(condition(), errors.join('\n') || 'Expected API request');
  };
  const visible = (text: string) => page.waitForFunction((s) => document.body.innerText.includes(s), {}, text);
  const click = async (label: string) => {
    await page.locator(`::-p-aria([name="${label}"][role="button"])`).click();
  };
  // IconTooltips clears the native title while the pointer is over the button.
  const stopButton = '.otv-agent-composer [aria-label="Stop"]';
  const send = async (input: string) => {
    const turn = accepts + 1;
    await page.type('.otv-agent-composer textarea', input);
    await page.keyboard.press('Enter');
    await until(() => accepts === turn);
    // The preceding cancelled turn still says "Stopped" until this POST is applied.
    await page.waitForSelector(stopButton, { visible: true });
  };
  const snapshot = (patch: Record<string, unknown>) => {
    Object.assign(session, patch, { updatedAt: new Date().toISOString() });
    emit('agent:session', { session });
  };
  const finish = async (content: string, code?: string, details?: Record<string, unknown>) => {
    const reply = session.messages.at(-1)!;
    Object.assign(reply, { content, streaming: false });
    snapshot({ state: code ? 'failed' : 'idle', error: code ? content : undefined,
      turnError: code ? { code, details, message: content } : undefined });
    await page.waitForFunction(selector => !document.querySelector(selector), {}, stopButton);
  };
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="home-agent-picker"][data-value="opendesign:Second"]');
  const homeInput = '[data-testid="home-composer-input"]';
  await page.type(homeInput, 'Create shots');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="home-agent-picker"][data-value="opendesign:Second"]');
  assert.equal(await page.$eval(homeInput, el => (el as HTMLTextAreaElement).value), 'Create shots');
  await page.focus(homeInput);
  await page.keyboard.press('Enter');
  await until(() => accepts === 1 && !!stream);
  assert.equal(session.modelId, models[1].id);
  await page.waitForSelector(stopButton, { visible: true });
  // The first POST was accepted before binding a service. The failure snapshot
  // changes only omitFromContext on that same user message.
  await visible('Create shots');
  session.messages[0].omitFromContext = true;
  snapshot({ state: 'failed', error: 'login error', errorCode: 'AUTH_ERROR',
    turnError: { code: 'not_signed_in', message: 'login error' } });
  await visible('Sign-in required');
  assert.equal(await page.evaluate(() => document.body.innerText.includes('Sending paused')), false);
  assert.ok(await page.$('.otv-agent-composer textarea:enabled'));
  await click('Retry');
  await until(() => accepts === 2);
  assert.equal(session.messages[1].content, 'Create shots');
  assert.deepEqual(sent, [models[1].id, models[1].id]);
  await page.waitForSelector(stopButton, { visible: true });
  const reply = session.messages.at(-1)!;
  reply.content = 'First fragment';
  snapshot({});
  await visible(reply.content);
  emit('agent:delta', { messageId: 'stale', delta: 'Stale frame' });
  const summary = 'Required provider "atlascloud" has no credentials or conflicts with the requested model. No fallback is authorized.';
  session.messages.splice(-1, 0, {
    id: 'tool:wf', role: 'tool', content: summary, createdAt: new Date().toISOString(),
    toolEvent: { callId: 'wf', tool: 'opentv_run_workflow', label: 'Executed canvas workflow',
      status: 'failed', summary, startedAt: Date.now() },
  });
  snapshot({});
  await visible('Workflow blocked');
  assert.equal(await page.$eval('.otv-tool-failure', (el, expected) =>
    el.textContent === expected && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight, summary), true);

  for (const [id, label] of [['one', 'Deny'], ['two', 'Allow charges for this tool this session']]) {
    const charge = id === 'two' ? { workspace: 'Team B', changed: true, videoAudio: [{ id: 'clip', enabled: true }] } : undefined;
    snapshot({ state: 'waiting', approvals: [{ id, target: 'opentv_run_node', title: 'Generate ' + id, detail: 'Test', charge }] });
    await visible('Generate node output');
    await visible(charge ? 'OpenDesign charges may apply to Team B' : 'This action may use credits.');
    if (charge) {
      await visible('Account, workspace or settings changed. Confirm again.');
      await visible('clip · Audio generation on');
    }
    await click(label);
    await until(() => decisions.length === (id === 'one' ? 1 : 2));
    await page.waitForSelector(stopButton, { visible: true });
  }
  assert.deepEqual(decisions, [{ approvalId: 'one', decision: 'deny' }, { approvalId: 'two', decision: 'session' }]);
  assert.equal(await page.evaluate(() => document.body.innerText.includes('Stale frame')), false);
  snapshot({ state: 'waiting', approvals: [{
    id: 'file', kind: 'file', target: 'opentv_write_canvas_file', title: 'legacy', detail: 'assets/scripts/one.md',
  }] });
  await visible('Write or replace a canvas script');
  await visible('one.md');
  await click('Deny');
  await until(() => decisions.length === 3);
  await page.waitForSelector(stopButton, { visible: true });
  await finish('Saved answer');
  await visible('Saved answer');
  snapshot({ canUndoDeletion: true, turnActivity: undefined });
  await click('Undo node deletion');
  await until(() => undos === 1);
  try {
    const disabled = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find(b => b.textContent === 'Undo node deletion')!;
      button.click();
      return button.disabled;
    });
    assert.equal(disabled, true);
    assert.equal(undos, 1);
  } finally {
    undo.resolve();
  }
  snapshot({ canUndoDeletion: false });
  const dashboard = 'https://open-design.ai/cloud/dashboard?billing=';
  const fallback = dashboard + 'recharge&workspaceId=fixture-workspace';
  for (const [rechargeUrl, expected] of [
    ['https://billing.open-design.ai/top-up', 'https://billing.open-design.ai/top-up'],
    ['https://open-design.ai/plans', 'https://open-design.ai/plans'],
    ['', fallback],
    ['javascript:void(0)', fallback],
    ['http://open-design.ai/top-up', fallback],
    ['https://user:pass@open-design.ai/top-up', fallback],
    ['https://example.invalid/top-up', fallback],
    ['https://other-open-design.ai/top-up', fallback],
  ]) {
    await send('Billing');
    const link = rechargeUrl.includes('billing.') ? { recharge_url: rechargeUrl } : rechargeUrl ? { rechargeUrl } : {};
    await finish('billing error', 'insufficient_balance', { resetAt: '2030-12-01T00:00:00Z', ...link });
    await visible('Insufficient plan allowance');
    await visible('Insufficient credits');
    await visible('2030');
    const opened = await page.evaluate(() => {
      delete document.body.dataset.opened;
      document.querySelector<HTMLAnchorElement>('[role=alert] a[data-hook-id=agent_topup]')!.click();
      return document.body.dataset.opened;
    });
    assert.equal(opened, expected);
  }
  for (const rechargeUrl of [undefined, 'https://example.invalid/plan', 'https://billing.open-design.ai/plan']) {
    await send('Upgrade');
    await finish('tier error', 'tier_limit_exceeded', { rechargeUrl });
    const link = await page.waitForSelector('[role=alert] a[data-hook-id=agent_upgrade]');
    assert.equal(await link!.evaluate(el => (el as HTMLAnchorElement).href),
      rechargeUrl?.includes('billing.') ? rechargeUrl : dashboard + 'plan&workspaceId=fixture-workspace');
  }
  await send('Limited');
  await finish('rate error', 'rate_limited');
  await visible('Please try again later');
  await send('Reconnect');
  session.messages.at(-1)!.content = 'Partial';
  snapshot({});
  await visible('Partial');
  const beforeReconnect = reads;
  session.messages.at(-1)!.content = 'Partial response recovered';
  session.updatedAt = new Date().toISOString();
  stream!.end();
  await visible('Partial response recovered');
  assert.ok(reads > beforeReconnect);
  await click('Stop');
  await visible('Stopped');
  await send('Login');
  await finish('login error', 'not_signed_in');
  await visible('Sign in to OpenDesign');
  await visible('Sign-in required');
  await send('Unavailable');
  await finish('No such model', 'model_unavailable');
  await visible('This model is unavailable');

  // Dispatch Enter in the selection's event loop tick, before React can render
  // the PATCH response. Model changes within one service reuse this session.
  const selectAndSend = async (target: string) => {
    await page.type('.otv-agent-composer textarea', 'Rapid switch');
    await page.click('.otv-agent-composer .otv-picker-trigger');
    const option = '.otv-picker-model-select[data-model="' + target + '"]';
    await page.waitForSelector(option);
    await page.evaluate(selector => {
      document.querySelector<HTMLButtonElement>(selector)!.click();
      document.querySelector('.otv-agent-composer textarea')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    }, option);
  };
  for (const [target, slow] of [
    [models[0].id, false],
    [models[1].id, false],
    [models[0].id, true],
  ] as const) {
    const before = sent.length;
    patchStarted = false;
    slowPatch = slow ? Promise.withResolvers<void>() : undefined;
    slowTurn = Promise.withResolvers<void>();
    try {
      await selectAndSend(target);
      await until(() => patchStarted);
      if (slowPatch) {
        await delay(120);
        assert.equal(sent.length, before);
        slowPatch.resolve();
      }
      await until(() => sent.length > before);
      assert.deepEqual(sent.slice(before), [target]);
      // A terminal SSE snapshot may arrive before the accepted POST response
      // and share its millisecond timestamp.
      const reply = session.messages.at(-1)!;
      Object.assign(reply, { streaming: false, content: 'Delivered to ' + target + ' turn ' + before });
      Object.assign(session, { state: 'idle', turnActivity: undefined });
      emit('agent:session', { session });
      await visible(reply.content);
    } finally {
      slowPatch?.resolve();
      slowTurn.resolve();
    }
    await delay(150);
    assert.equal(await page.$(stopButton), null);
    await visible('Delivered to ' + target + ' turn ' + before);
  }
  failPatch = true;
  const beforeFailure = sent.length;
  await selectAndSend(models[1].id);
  await visible('Selection failed');
  assert.equal(sent.length, beforeFailure);
  assert.equal(await page.$eval('.otv-agent-composer textarea', el => (el as HTMLTextAreaElement).value), 'Rapid switch');
  // The inline stage must wait for the same selection as the sidebar, even
  // before the PATCH reaches the server. A second canvas has its own selection.
  stageMode = true;
  project.canvases.push(second);
  for (const item of project.canvases) {
    Object.assign(item, { nodes: [{
      id: 'stage-' + item.id, type: 'stage3d', position: { x: 120, y: 120 },
      data: { label: 'Stage', status: 'idle' },
    }] });
  }
  const input = '.otv-agent-composer textarea';
  const button = '[data-testid="agent-composer-send-btn"]';
  const openStage = async (id: string) => {
    await page.goto(origin + '/projects/' + projectId + '/canvas/' + id, { waitUntil: 'domcontentloaded' });
    const stageNode = '.react-flow__node[data-id="stage-' + id + '"]';
    await page.waitForSelector(stageNode);
    await page.click(stageNode);
    const modelId = id === second.id ? secondSession.modelId : session.modelId;
    await page.waitForSelector('.otv-agent-composer .otv-picker-trigger[data-value="' + modelId + '"]');
    await page.waitForSelector(input + ':enabled');
  };
  await openStage(canvas.id);
  for (const [target, held, fail] of [
    [models[1].id, true, false],
    [models[0].id, false, false],
    [models[1].id, true, true],
  ] as const) {
    failPatch = fail;
    patchStarted = false;
    holdSelection = held ? Promise.withResolvers<void>() : undefined;
    const before = stagePosts.length;
    await page.type(input, 'Build a stage');
    await page.click('.otv-agent-composer .otv-picker-trigger');
    const selector = '.otv-picker-model-select[data-model="' + target + '"]';
    await page.waitForSelector(selector);
    try {
      await page.evaluate(({ selector, input, button, held }) => {
        document.querySelector<HTMLButtonElement>(selector)!.click();
        if (held) document.querySelector<HTMLButtonElement>(button)!.click();
        else document.querySelector(input)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }, { selector, input, button, held });
      await until(() => patchStarted);
      if (held) {
        await delay(150);
        assert.equal(stagePosts.length, before);
      }
    } finally {
      holdSelection?.resolve();
    }
    if (fail) {
      await visible('Selection failed');
    } else {
      await until(() => stagePosts.length > before);
      await page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === '', {}, input);
    }
    await page.waitForSelector(input + ':enabled');
    assert.deepEqual(stagePosts.slice(before), fail ? [] : [{
      session: sessionId, canvasId: canvas.id, modelId: target,
      selectedNodeIds: ['stage-' + canvas.id], expectedRevision: canvas.revision,
    }]);
    assert.equal(await page.$eval(input, el => (el as HTMLTextAreaElement).value), fail ? 'Build a stage' : '');
  }
  await openStage(second.id);
  await page.type(input, 'Different stage');
  await page.keyboard.press('Enter');
  await until(() => stagePosts.length === 3);
  assert.deepEqual(stagePosts.at(-1), {
    session: secondSession.id, canvasId: second.id, modelId: secondSession.modelId,
    selectedNodeIds: ['stage-' + second.id], expectedRevision: second.revision,
  });
  // Identical raw model IDs at different services require a blank chat.
  await page.waitForFunction(selector => document.querySelector<HTMLTextAreaElement>(selector)?.value === '', {}, input);
  await selectAndSend('byok:Mini-B:gpt-4o');
  await visible('Switch services in a blank chat');
  await visible('Endpoint Mini-B');
  await click('Cancel');
  await page.waitForSelector(input);
  assert.equal(stagePosts.length, 3);
  assert.equal(await page.$eval(input, el => (el as HTMLTextAreaElement).value), 'Rapid switch');
  assert.deepEqual(errors, []);
});
