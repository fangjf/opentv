import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Window } from 'happy-dom';
import { productApiPrefix } from '@opendesignai/contracts';
import { assertContract, checkProduct, createFakeHost, formatReport } from '@opendesignai/contracts/testing';
import manifest from '@opendesignai/opentv/open-design.json' with { type: 'json' };

const prefix = productApiPrefix(manifest.name);

function setupWindow(t, path) {
  const window = new Window({ url: `http://localhost${path}` });
  t.after(() => window.happyDOM.close());
  for (const key of [
    'window', 'document', 'location', 'history', 'HTMLElement', 'Element', 'Node',
    'MutationObserver', 'ResizeObserver', 'EventTarget', 'Event', 'MessageEvent', 'MouseEvent',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  ]) globalThis[key] = window[key];
  // The mounted renderer must use the supplied bridge even inside Electron.
  const preload = t.mock.fn(() => undefined);
  Object.defineProperty(window, '__OPENTV_DESKTOP__', { get: preload });
  t.after(() => assert.equal(preload.mock.callCount(), 0));
  const release = 'sha256:' + 'a'.repeat(64);
  window.document.head.innerHTML = `<meta name="od-release" content="${release}">`;
  const requests = [];
  const streams = new Set();
  globalThis.EventSource = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor() { assert.fail("Mounted events must use shell fetch"); }
  };
  globalThis.fetch = window.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    requests.push({ url, release: headers.get('x-od-release') });
    if (url !== prefix + '/events') return Response.json([]);
    const body = new ReadableStream({
      start(controller) {
        streams.add(controller);
        init.signal.addEventListener('abort', () => streams.delete(controller), { once: true });
      },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  };
  return { window, streams, requests, release };
}

test('a failed formatter import leaves the shell ready for another mount', async t => {
  const basePath = '/studios/test-tv';
  const { window } = setupWindow(t, basePath);
  const shell = createFakeHost({ product: manifest.name, basePath });
  const el = window.document.createElement('div');
  const { mount } = await import('@opendesignai/opentv/App');
  let attempts = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (/\/errorDisplay-[^/]+\.js$/.test(specifier)) {
        attempts++;
        throw new Error('Loading chunk errorDisplay failed');
      }
      return next(specifier, context);
    },
  });
  try {
    await assert.rejects(mount(el, shell.context()), /Loading chunk errorDisplay failed/);
    assert.ok(attempts > 1);
    assert.equal(el.childNodes.length, 0);
    assert.equal(shell.activeSubscriptions(), 0);
  } finally {
    hooks.deregister();
  }
});

test('the built product mounts twice below the supplied basename and releases its resources', async (t) => {
  const basePath = '/studios/test-tv';
  const { window, streams, requests, release } = setupWindow(t, basePath + '/projects?hostChrome=1');
  const css = (await readdir(new URL('./dist/', import.meta.url))).find(name => name.endsWith('.css'));
  const style = window.document.createElement('style');
  style.textContent = await readFile(new URL('./dist/' + css, import.meta.url), 'utf8');
  window.document.head.append(style);
  const report = await checkProduct({
    manifest,
    load: () => import('@opendesignai/opentv/App'),
    host: {
      basePath,
      state: {
        locale: 'en-US',
        storage: { local: new Map([['opentv.theme', 'dark']]), session: new Map() },
      },
    },
    settle: () => delay(100),
    async exercise({ element, host }) {
      const projects = await waitFor(() => element.querySelector('[data-testid="nav-projects"]'));
      assert.equal(projects?.getAttribute('href'), basePath + '/projects');
      assert.equal(projects.getAttribute('aria-current'), 'page');
      assert.equal(streams.size, 1);
      assert.equal(host.state.storage.local.get('od.opentv.v1.theme'), 'dark');
      assert.match(projects.textContent, /Projects/i);
      host.emit('i18n@1', 'localeChanged', { locale: 'zh-CN' });
      element.dataset.theme = 'light';
      await delay(30);
      assert.equal(element.firstElementChild.dataset.theme, 'light');
      assert.match(projects.textContent, /项目/);
      element.querySelector('[data-testid="sidebar-user-btn"]').click();
      await delay(50);
      assert.ok(element.querySelector('[data-opentv-portals] .otv-od-positioner'));
      // Leave one cycle connected and the other waiting for the reconnect timer.
      if (requests.filter(r => r.url === prefix + '/events').length === 2) {
        streams.values().next().value.close();
        await waitFor(() => streams.size === 0);
      }
    },
  });
  console.log(formatReport(report));
  assertContract(report);
  assert.equal(report.checks.find(check => check.id === 'globals.styles').status, 'pass');
  assert.equal(requests.filter(r => r.url === prefix + '/events').length, 2);
  assert.ok(requests.some(r => r.url === prefix + '/projects'));
  for (const request of requests) {
    assert.ok(request.url.startsWith(prefix + '/'), request.url);
    assert.equal(request.release, release, request.url);
  }
  assert.equal(streams.size, 0);
  for (const id of ['mount.remount', 'unmount.releases-listeners', 'unmount.releases-timers']) {
    assert.equal(report.runtimeChecks.find((check) => check.id === id).status, 'pass', id);
  }

  const { mount } = await import('@opendesignai/opentv/App');
  const shell = createFakeHost({ product: manifest.name, basePath });
  const context = shell.context();
  const el = window.document.createElement('div');
  await assert.rejects(mount(el, { ...context, basePath: '' }), /base path/);
  window.document.documentElement.dataset.theme = 'light';
  const handle = await mount(el, context);
  assert.equal(el.firstElementChild.dataset.theme, 'light');
  window.document.body.append(el);
  await waitFor(() => el.querySelector('[data-testid="sidebar-user-btn"]'));
  const calls = method => shell.calls.filter(call => call.kind === 'invoke' && call.method === method).length;
  await waitFor(() => calls('getSummary') && calls('listModels'));
  const summaries = calls('getSummary');
  const catalogs = calls('listModels');
  shell.emit('session@1', 'accountChanged', { state: 'signed-in', user: { id: 'fixture', name: 'Test member' } });
  shell.emit('billing@1', 'summaryChanged', { available: true, plan: 'studio', balance: '42 credits' });
  await waitFor(() => el.querySelector('[data-testid="sidebar-user-btn"]')?.textContent.includes('Test member'));
  assert.match(el.querySelector('[data-testid="account-usage"]').textContent, /42 credits/);
  assert.match(el.querySelector('[data-testid="sidebar-user-btn"]').textContent, /studio/i);
  assert.ok(calls('getSummary') > summaries);
  assert.ok(calls('listModels') > catalogs);
  const refreshed = calls('listModels');
  shell.emit('models@1', 'catalogChanged', null);
  await waitFor(() => calls('listModels') > refreshed);
  assert.ok(!requests.some(r => /^\/(account|models)(?:[/?]|$)/.test(r.url.slice(prefix.length))));
  window.document.documentElement.dataset.theme = 'dark';
  await delay(30);
  assert.equal(el.firstElementChild.dataset.theme, 'dark');
  await Promise.all([handle.unmount(), handle.unmount()]);
  assert.equal(el.childNodes.length, 0);
  assert.equal(shell.activeSubscriptions(), 0);

  // A rejected lazy chunk must leave shell navigation and reload under host control.
  const log = console.error;
  t.mock.method(console, 'error', (...args) => {
    if (!args.some((arg) => String(arg).includes('Loading chunk AssetsPage failed'))) log(...args);
  });
  const hooks = registerHooks({
    load(url, context, next) {
      if (/\/AssetsPage-[^/]+\.js$/.test(url)) throw new Error('Loading chunk AssetsPage failed');
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  window.history.replaceState(null, '', basePath + '/assets');
  const errorMount = await mount(el, { ...context, locale: 'en-US' });
  try {
    const boundary = await waitFor(() => el.querySelector('[data-testid="route-error-boundary"]'));
    assert.match(boundary.textContent, /Failed to load page module/);
    assert.match(boundary.textContent, /Go back to Home/);
    assert.doesNotMatch(boundary.textContent, /reload the page/i);
    const buttons = Array.from(boundary.querySelectorAll('button'));
    assert.ok(buttons.every((button) => !button.textContent.includes('Reload Page')));
    buttons.find((button) => button.textContent.includes('Back to Home')).click();
    await waitFor(() => window.location.pathname.replace(/\/$/, '') === basePath);
  } finally {
    await errorMount.unmount();
  }
  assert.equal(streams.size, 0);
});

async function waitFor(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value) return value;
    await delay(25);
  }
  assert.fail('Timed out waiting for the mounted product');
}

test('the mounted product omits standalone outbound attribution parameters', async () => {
  const dist = new URL('./dist/', import.meta.url);
  for (const name of await readdir(dist)) {
    if (!name.endsWith('.js')) continue;
    const source = await readFile(new URL(name, dist), 'utf8');
    assert.equal(source.includes('od_entry_source'), false, name);
  }
});

test('entry CSS keeps Stage3D and shared balance cards while loading route-specific styles on demand', async () => {
  const dist = new URL('./dist/', import.meta.url);
  const styles = (await readdir(dist)).filter((name) => /^opentv-[\w-]+\.css$/.test(name));
  assert.equal(styles.length, 1);
  const entry = await readFile(new URL('App.js', dist), 'utf8');
  assert.ok(entry.includes(`import "./${styles[0]}"`));
  const css = await readFile(new URL(styles[0], dist), 'utf8');
  assert.match(css, /\.otv-stage3d-section/);
  assert.match(css, /\.otv-stage3d-chip/);
  assert.match(css, /\.otv-kpi-strip\b/);
  assert.match(css, /\.otv-kpi-cell\b/);
  assert.match(css, /\.otv-announcement-content\b/);
  assert.match(css, /\.otv-route-panel-skeleton\b/);
  assert.match(css, /\.otv-skeleton-line\b/);
  assert.doesNotMatch(css, /\.otv-campaign-(?:banner|dialog)\b|\.otv-skel-canvas\b/);
  assert.doesNotMatch(css, /\.adp-root\b|\.otv-sc-nav\b|\.otv-usage-project-filters\b/);
});

test('home previews use the product API and ship no media files', async (t) => {
  const basePath = '/studios/test-tv';
  const { window } = setupWindow(t, basePath + '/');
  const { mount } = await import('@opendesignai/opentv/App');
  const el = window.document.body.appendChild(window.document.createElement('div'));
  const host = createFakeHost({
    product: manifest.name, basePath,
    state: {
      account: { state: 'signed-out', guestMode: true },
      billing: { available: true, plan: 'free' },
      storage: { local: new Map(), session: new Map([[`od.${manifest.name}.v${manifest.od.storage.schemaVersion}.homeDraft`, 'Saved draft']]) },
    },
  });
  const handle = await mount(el, host.context());
  try {
    const input = await waitFor(() => el.querySelector('[data-testid="home-composer-input"]'));
    assert.equal(input.value, 'Saved draft');
    assert.equal(el.querySelectorAll(`img[src^="${prefix}/covers/"]`).length, 8);
    const signIn = await waitFor(() => el.querySelector('[data-testid="sidebar-quick-signin-btn"]:not(:disabled)'));
    signIn.click();
    await waitFor(() => host.state.chrome.some(call => call.method === 'requestSignIn'));
    host.state.account = { state: 'signed-in', user: { id: 'test', name: 'Test account' } };
    host.emit('session@1', 'accountChanged', host.state.account);
    await waitFor(() => el.querySelector('[data-testid="sidebar-user-btn"]')?.textContent.includes('Test account'));
    host.state.billing = { available: true, plan: 'pro', balance: '$17' };
    host.emit('billing@1', 'summaryChanged', host.state.billing);
    await waitFor(() => el.querySelector('[data-testid="account-usage"]')?.textContent.includes('$17'));
    assert.match(el.querySelector('[data-testid="sidebar-user-btn"]').textContent, /pro/i);
    host.emit('billing@1', 'summaryChanged', { available: false });
    await waitFor(() => !el.querySelector('[data-testid="account-usage"]')?.textContent.includes('$17'));
    // The home module constructs the URLs at runtime. Check what the player receives.
    for (const [card, id] of [
      ['case-neon-rain', 'short-drama-neon-rain'],
      ['case-cyber-changan', 'comic-drama-cyber-changan'],
    ]) {
      const button = await waitFor(() => el.querySelector(`[data-testid="home-poster-${card}"]`));
      button.click();
      const video = await waitFor(() => el.querySelector('dialog video'));
      assert.equal(video.getAttribute('poster'), `${prefix}/examples/${id}/poster.png`);
      assert.equal(video.getAttribute('src'), `${prefix}/examples/${id}/preview.mp4`);
      video.closest('dialog').close();
      await waitFor(() => !el.querySelector('dialog video'));
    }
  } finally {
    await handle.unmount();
  }

  const files = await readdir(new URL('./dist/', import.meta.url), { recursive: true });
  assert.deepEqual(files.filter((name) => /\.(?:mp4|png|jpe?g|webp)$/i.test(name)), []);
});

test('leave guard serializes bridge calls, retries failures and clears on disposal', async () => {
  const { canvasGuard } = await import('./src/host.ts');
  const first = Promise.withResolvers();
  const calls = [];
  const guard = canvasGuard({
    available: () => true,
    chrome: {
      async setLeaveGuard({ guard }) {
        calls.push(!!guard);
        if (calls.length === 1) return first.promise;
        if (calls.length === 2) throw new Error('transport');
        if (calls.length === 4) return { ok: false };
        return { ok: true };
      },
    },
  }, 'en-US');
  void guard.set(true);
  await Promise.resolve();
  const clearing = guard.set(false);
  assert.deepEqual(calls, [true]);
  first.resolve({ ok: true });
  await clearing;
  await guard.set(true);
  await guard.set(false);
  await guard.dispose();
  assert.deepEqual(calls, [true, false, false, true, true, false, false]);
});

test('a host without chrome or billing access explains unavailable actions without local login', async t => {
  const basePath = '/studios/test-tv';
  const { window, requests } = setupWindow(t, basePath + '/settings/account');
  const { mount } = await import('@opendesignai/opentv/App');
  const host = createFakeHost({
    product: manifest.name, basePath, capabilities: manifest.od.capabilities,
    state: { locale: 'en-US', account: { state: 'signed-out' }, billing: { available: false } },
  });
  const el = window.document.body.appendChild(window.document.createElement('div'));
  const handle = await mount(el, host.context());
  try {
    const login = await waitFor(() => el.querySelector('[data-testid="opendesign-login"]'));
    assert.equal(login.disabled, true);
    assert.match(login.title, /host sign-in unavailable/i);
    const settingsStyle = el.querySelector('style[data-otv-style="settings-center"]');
    assert.match(settingsStyle?.textContent ?? '', /\.otv-sc-nav\b/);
    login.click();
    host.emit('session@1', 'accountChanged', { state: 'signed-in', user: { id: 'fixture' } });
    await waitFor(() => el.querySelector('button[title="Host sign-out unavailable"]:disabled'));
    assert.ok(!requests.some(r => r.url.startsWith(prefix + '/account/')));
    assert.equal(host.state.billingFlows.length, 0);
  } finally {
    await handle.unmount();
  }
});

test('resuming a guest home launch clears the mounted draft only after turn acceptance', async t => {
  const basePath = '/studios/test-tv';
  const { window } = setupWindow(t, basePath + '/');
  const key = `od.${manifest.name}.v${manifest.od.storage.schemaVersion}.homeDraft`;
  const host = createFakeHost({
    product: manifest.name, basePath,
    state: {
      account: { state: 'signed-out', guestMode: true },
      storage: { local: new Map(), session: new Map([[key, 'Guest draft']]) },
    },
  });
  const fetch = window.fetch;
  const canvas = { id: 'canvas-1', projectId: 'test', revision: 'rev-guest', nodes: [], edges: [] };
  const project = { id: 'test', name: 'Guest draft', activeCanvasId: canvas.id, canvases: [canvas] };
  const session = {
    id: 's1', projectId: project.id, canvasId: canvas.id, messages: [],
    agentId: 'opentv-native', modelId: 'opendesign:director',
  };
  const turns = [];
  let attempts = 0;
  globalThis.fetch = window.fetch = async (url, init) => {
    if (url === prefix + '/providers') return Response.json([{ kind: 'opendesign-account', enabled: true }]);
    if (url === prefix + '/projects' && init.method === 'POST') {
      if (++attempts === 1) return Response.json({ error: 'offline' }, { status: 503 });
      return Response.json({ project, canvas });
    }
    if (url.endsWith('/agent/sessions') && init.method === 'POST') return Response.json({ session });
    if (url.endsWith('/turn')) {
      const { content, canvasId, expectedRevision } = JSON.parse(init.body);
      turns.push({ content, canvasId, expectedRevision });
      if (turns.length === 1) return Response.json({ error: 'busy' }, { status: 409 });
      return Response.json({ session, queued: false });
    }
    return fetch(url, init);
  };
  const { mount } = await import('@opendesignai/opentv/App');
  const el = window.document.body.appendChild(window.document.createElement('div'));
  const handle = await mount(el, host.context());
  const button = id => waitFor(() => el.querySelector(`[data-testid="${id}"]:not(:disabled)`));
  try {
    (await button('home-composer-launch')).click();
    (await button('provider-setup-signin-btn')).click();
    await waitFor(() => host.state.chrome.some(call => call.method === 'requestSignIn'));
    host.state.models.models.push({
      id: 'opendesign:director', provider: 'opendesign', modelId: session.modelId,
      label: 'Director', kind: 'text', enabled: true,
    });
    host.state.account = { state: 'signed-in', user: { id: 'test' } };
    host.emit('session@1', 'accountChanged', host.state.account);
    (await button('provider-setup-continue-btn')).click();
    await waitFor(() => attempts === 1);
    const retry = await button('provider-setup-continue-btn');
    assert.equal(host.state.storage.session.get(key), 'Guest draft');
    retry.click();
    await waitFor(() => turns.length === 1);
    const retryTurn = await button('provider-setup-continue-btn');
    assert.equal(host.state.storage.session.get(key), 'Guest draft');
    retryTurn.click();
    await waitFor(() => window.location.pathname.includes('/projects/test/canvas/'));
    assert.equal(attempts, 2);
    const expected = { content: 'Guest draft', canvasId: canvas.id, expectedRevision: canvas.revision };
    assert.deepEqual(turns, [expected, expected]);
    assert.equal(host.state.storage.session.has(key), false);
  } finally {
    await handle.unmount();
  }
});
