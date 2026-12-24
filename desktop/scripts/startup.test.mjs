import './compile-cache.test.mjs';
import './sidecar-failure.test.mjs';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { localCertificates, tunnelProxy } from '../../tests/fixtures/byok-tls.ts';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from '../../tests/fixtures/server.ts';
import { cacheDirectory, pruneOldCaches } from '../src/compile-cache.ts';
import { isFuseMount } from '../src/prewarm.ts';
import { startMemorySampler } from '../src/memory-sampler.ts';
import { readSidecarRss } from '../src/sidecar-network.ts';
import { waitForSidecar } from '../src/sidecar-ipc.ts';
import { createDesktopUpdates } from '../src/updates.ts';
import { checkBudgets } from './budgets.cjs';
import { checkSidecarBudget } from './sidecar-budget.mjs';
import { lazyRemake } from '../../server/remake/lazy.ts';

async function temporary(t) {
  const home = await mkdtemp(join(tmpdir(), 'opentv-startup-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return home;
}

test('only matching IPC readiness unblocks startup, without HTTP', async t => {
  const child = new EventEmitter();
  const origin = 'http://127.0.0.1:1234';
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected poll'));
  const ready = waitForSidecar(child, origin);
  child.emit('message', { type: 'other' });
  assert.equal(child.listenerCount('message'), 1);
  child.emit('message', { type: 'opentv:ready', url: origin });
  await ready;
  assert.equal(fetch.mock.callCount(), 0);
  for (const [event, data] of [['message', { type: 'opentv:ready', url: origin + '0' }],
    ['exit', 1], ['error', Error('spawn')], ['disconnect']]) {
    const rejected = waitForSidecar(child, origin);
    child.emit(event, data);
    await assert.rejects(rejected);
    assert.deepEqual(child.eventNames(), []);
  }
  await assert.rejects(waitForSidecar(child, origin, 5), /timed out/);
  assert.deepEqual(child.eventNames(), []);
});

test('cancelling IPC startup before or during the wait releases every listener', async () => {
  for (const preempt of [true, false]) {
    const child = new EventEmitter();
    const controller = new AbortController();
    if (preempt) controller.abort();
    const ready = waitForSidecar(child, 'http://127.0.0.1:1234', 50, controller.signal);
    controller.abort();
    await assert.rejects(ready, /cancelled/);
    assert.deepEqual(child.eventNames(), []);
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
  }
});

test('reads only a numeric sidecar RSS response and releases the listener', async () => {
  const child = Object.assign(new EventEmitter(), { connected: true, send() {} });
  const sample = readSidecarRss(child);
  child.emit('message', { type: 'opentv:rss', rss: 'private' });
  child.emit('message', { type: 'opentv:rss', rss: 321 });
  assert.equal(await sample, 321);
  assert.deepEqual(child.eventNames(), []);
  assert.equal(await readSidecarRss(null), undefined);
});

function memoryClock(t, draw) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const random = t.mock.method(Math, 'random', () => draw);
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { tick, random };
}

test('memory sampling draws once at startup and skips the chunk and RSS for the other 95%', async t => {
  const { tick, random } = memoryClock(t, 0.05);
  const load = t.mock.fn(() => import('../src/memory-sample.ts'));
  const read = t.mock.fn(async () => 123);
  const capture = t.mock.fn();
  const stop = startMemorySampler({ isActive: () => true, capture }, () => [], read, load);
  t.after(stop);
  assert.equal(random.mock.callCount(), 1);
  random.mock.mockImplementation(() => 0);
  await tick(30_000);
  await tick(60_000);
  assert.equal(load.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(random.mock.callCount(), 1);
});

test('memory sampling keeps the 5% draw and spaces reports by a minute even after slow RSS', async t => {
  const chunk = await import('../src/memory-sample.ts');
  const { tick, random } = memoryClock(t, 0.04999);
  const pending = Promise.withResolvers();
  const read = t.mock.fn(() => pending.promise);
  const capture = t.mock.fn();
  const stop = startMemorySampler({ isActive: () => true, capture }, () => [], read, async () => chunk);
  t.after(stop);
  assert.equal(random.mock.callCount(), 1);
  random.mock.mockImplementation(() => 0.99);
  await tick(30_000);
  assert.equal(read.mock.callCount(), 1);
  await tick(59_000);
  pending.resolve(123);
  await tick(0);
  assert.equal(capture.mock.callCount(), 1);
  await tick(59_999);
  assert.equal(capture.mock.callCount(), 1);
  await tick(1);
  assert.equal(capture.mock.callCount(), 2);
  assert.equal(random.mock.callCount(), 1);
});

test('memory sampling skips disabled telemetry and discards RSS on consent withdrawal', async t => {
  const chunk = await import('../src/memory-sample.ts');
  const { tick } = memoryClock(t, 0);
  let active = false;
  const pending = Promise.withResolvers();
  const load = t.mock.fn(async () => chunk);
  const read = t.mock.fn(() => pending.promise);
  const capture = t.mock.fn();
  const stop = startMemorySampler({ isActive: () => active, capture }, () => [], read, load);
  t.after(stop);
  await tick(30_000);
  assert.equal(load.mock.callCount(), 0);
  active = true;
  await tick(60_000);
  assert.equal(read.mock.callCount(), 1);
  active = false;
  pending.resolve(123);
  await tick(0);
  await tick(60_000);
  assert.equal(load.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(capture.mock.callCount(), 0);
});

test('memory sampling loads on demand, retries a failed import and cancels a pending sample', async t => {
  const { tick } = memoryClock(t, 0);
  let active = false, loads = 0, requests = 0, captures = 0;
  const tracker = { isActive: () => active, capture() { captures++; } };
  const pending = Promise.withResolvers();
  const stop = startMemorySampler(tracker, () => [], async () => ++requests, async () => {
    if (++loads === 1) throw new Error('missing memory chunk');
    if (loads === 2) await pending.promise;
    return import('../src/memory-sample.ts');
  });
  await tick(30_000);
  assert.equal(loads, 0);
  active = true;
  await tick(60_000);
  assert.equal(loads, 1);
  assert.equal(requests, 0);
  await tick(60_000);
  assert.equal(loads, 2);
  stop();
  pending.resolve();
  await import('../src/memory-sample.ts');
  await tick(60_000);
  assert.equal(loads, 2);
  assert.equal(requests, 0);
  assert.equal(captures, 0);
});

test('AppImage warming respects nested and escaped mount points and skips drifting caches', async t => {
  const mounts = String.raw`dev / ext4
dev /mnt/Open\040TV fuse.AppImage
dev /mnt/Open\040TV/local ext4`;
  assert.equal(isFuseMount('/mnt/Open TV/server', mounts), true);
  assert.equal(isFuseMount('/mnt/Open TV/local', mounts), false);
  assert.equal(isFuseMount('/mnt/Open TV2', mounts), false);
  const profile = await temporary(t);
  assert.equal(cacheDirectory(profile, '1.2.3', 'app'), undefined);
  assert.equal(cacheDirectory(profile, '1.2.3', '', '/private/AppTranslocation/id/app'), undefined);
  const cache = cacheDirectory(profile, '1.2.3', '');
  for (const version of ['1.2.3', '1.2.2', 'other']) {
    await mkdir(join(profile, 'compile-cache', version), { recursive: true });
  }
  await pruneOldCaches(cache);
  assert.deepEqual((await readdir(join(profile, 'compile-cache'))).sort(), ['1.2.3', 'other']);
});

test('manual checks skip the delayed startup timer and reuse macOS signature verification', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let verifies = 0;
  const notices = [];
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', signed: async () => { verifies++; return false; },
    notify: async notice => { notices.push(notice); },
  });
  const stop = updates.start(new EventEmitter());
  await updates.check('manual');
  t.mock.timers.tick(12_000);
  await updates.check('manual');
  assert.equal(verifies, 1);
  assert.deepEqual(notices, ['unsupported', 'unsupported']);
  stop();
});

test('desktop listen and projects work while startup watcher sync is blocked', async t => {
  const home = await temporary(t);
  const previous = process.env.OPENTV_DESKTOP_APP;
  process.env.OPENTV_DESKTOP_APP = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENTV_DESKTOP_APP;
    else process.env.OPENTV_DESKTOP_APP = previous;
  });
  const server = await createServer({ projectsDir: join(home, 'projects'), configPath: join(home, 'config.json') });
  const sync = Promise.withResolvers();
  const entered = Promise.withResolvers();
  server.watcher.syncProjects = async () => { entered.resolve(); return sync.promise; };
  t.after(async () => { sync.resolve(false); if (server.server.listening) await server.close(); });
  const { url } = await server.listen(0);
  await entered.promise;
  const health = await (await fetch(url + '/api/health?media=0')).json();
  assert.equal(health.ok, true);
  assert.ok(!('ffmpegPath' in health));
  assert.equal((await fetch(url + '/api/projects', { headers: { 'X-OpenTV-Token': server.apiToken } })).status, 200);
  const closing = server.close();
  const retry = await server.app.request('/api/events', { headers: { 'X-OpenTV-Token': server.apiToken } });
  assert.equal(retry.status, 204);
  assert.equal(retry.headers.get('connection'), 'close');
  sync.resolve(false);
  await closing;
});

test('media revalidation honors validator precedence, modifications, and byte ranges', async t => {
  const home = await temporary(t);
  const server = await createServer({ projectsDir: join(home, 'projects'), configPath: join(home, 'config.json'), enableWatcher: false });
  t.after(() => server.close());
  const { project } = await server.store.createProject({ name: 'Test' });
  const file = join(project.rootDir, 'assets', 'clip.mp4');
  await writeFile(file, '1234');
  const old = new Date(Math.floor(Date.now() / 1000) * 1000 - 120_000);
  await utimes(file, old, old);
  const url = '/api/projects/' + project.id + '/assets/file?path=assets/clip.mp4';
  const get = headers => server.app.request(url, { headers });
  const first = await get();
  assert.equal(await first.text(), '1234');
  const etag = first.headers.get('etag');
  const date = first.headers.get('last-modified');
  assert.equal(date, old.toUTCString());
  assert.match(etag, /^W\//);
  const cached = await get({ 'if-none-match': '"other", ' + etag });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');
  assert.equal((await get({ 'if-modified-since': date })).status, 304);
  const head = await server.app.request(url, { method: 'HEAD', headers: { range: 'bytes=1-2' } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '4');
  assert.equal(head.body, null);
  const full = await get({ range: 'bytes=1-2', 'if-range': etag });
  assert.equal(full.status, 200);
  assert.equal(await full.text(), '1234');
  const resumed = await get({ range: 'bytes=1-2', 'if-range': date });
  assert.equal(resumed.status, 206);
  assert.equal(resumed.headers.get('content-range'), 'bytes 1-2/4');
  assert.equal(await resumed.text(), '23');
  const range = await get({ range: 'bytes=1-2' });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '23');
  // The HTTP date still looks identical after a second write 500 ms later.
  await writeFile(file, '5678');
  const withinSecond = new Date(old.getTime() + 500);
  await utimes(file, withinSecond, withinSecond);
  const ambiguous = await get({ range: 'bytes=1-2', 'if-range': date });
  assert.equal(ambiguous.status, 200);
  assert.equal(await ambiguous.text(), '5678');
  assert.equal(ambiguous.headers.has('last-modified'), false);
  assert.notEqual(ambiguous.headers.get('etag'), etag);
  const revalidated = await get({ 'if-modified-since': date });
  assert.equal(revalidated.status, 200);
  assert.equal(await revalidated.text(), '5678');
  const partial = await get({ range: 'bytes=1-2' });
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), '67');
  await writeFile(file, 'changed');
  const later = new Date(old.getTime() + 1000);
  await utimes(file, later, later);
  const stale = await get({ range: 'bytes=1-2', 'if-range': date });
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get('last-modified'), later.toUTCString());
  assert.equal(await stale.text(), 'changed');
  const updated = await get({ 'if-none-match': etag, 'if-modified-since': date });
  assert.equal(updated.status, 200);
  assert.equal(await updated.text(), 'changed');
});

test('missing samples and regressions fail budgets', () => {
  checkBudgets('normal', { homeMs: 500 });
  for (const value of [0, NaN, 9001]) assert.throws(() => checkBudgets('invalid', { homeMs: value }));
});

test('sidecar budget keeps the primary failure and cleans up after abnormal exits', async t => {
  const root = await temporary(t);
  const entry = join(root, 'child.mjs');
  await writeFile(entry, "process.send({ type: 'opentv:ready', url: 'invalid' }, () => process.exit(7));");
  await assert.rejects(checkSidecarBudget(entry, root), /Unexpected backend origin/);
  assert.deepEqual(await readdir(root), ['child.mjs']);

  await writeFile(entry, `
    process.on('message', message => {
      if (message === 'opentv:rss') process.send({ type: 'opentv:rss', rss: 1048576 });
      if (message === 'opentv:shutdown') process.exit(7);
    });
    process.send({ type: 'opentv:ready', url: 'http://127.0.0.1:' + process.env.PORT });
  `);
  await assert.rejects(checkSidecarBudget(entry, root), /did not shut down cleanly/);
  assert.deepEqual(await readdir(root), ['child.mjs']);
});

test('remake initialization shares in-flight work and retries after failure', async () => {
  let attempts = 0;
  const load = lazyRemake({
    get store() {
      attempts++;
      throw new Error('unavailable ' + attempts);
    },
  });
  const initial = load();
  assert.equal(load(), initial);
  await assert.rejects(initial, /unavailable 1/);
  await assert.rejects(load(), /unavailable 2/);
});

test('lazy remake keeps the guarded multipart routes visible before loading', async t => {
  const home = await temporary(t);
  const server = await createServer({ projectsDir: join(home, 'projects'), configPath: join(home, 'config.json'), enableWatcher: false });
  t.after(() => server.close());
  const send = (route, headers = {}) => {
    const body = new FormData();
    body.set('unknownField', 'invalid');
    return server.app.request('/api/remake/' + route, { method: 'POST', headers, body });
  };
  assert.equal((await send('adapt/analyze', { origin: 'https://other.example' })).status, 403);
  assert.equal((await send('cast/generate')).status, 415);
  assert.equal((await send('adapt/analyze')).status, 400);
});

test('bundled BYOK transport loads Undici and streams text through a real CONNECT tunnel', async t => {
  const { cwd, root } = await localCertificates(t);
  // Match the sidecar's split ESM output and CommonJS loader in build.mjs.
  await build({
    entryPoints: [join(import.meta.dirname, '../../server/providers/compatible.ts')],
    outdir: cwd, outExtension: { '.js': '.mjs' },
    platform: 'node', target: 'node22', bundle: true, format: 'esm', splitting: true,
    banner: { js: "import { createRequire as createSidecarRequire } from 'node:module'; globalThis.require ??= createSidecarRequire(import.meta.url);" },
  });
  const requests = [];
  const upstream = createHttpsServer({
    key: await readFile(join(cwd, 'server.key')), cert: await readFile(join(cwd, 'server.pem')),
  }, async (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!JSON.parse(body).stream) return res.writeHead(400).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\ndata: {"choices":');
    setImmediate(() => res.end('[{"delta":{"content":" second"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  });
  const listen = async server => {
    t.after(() => { server.close(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const tunnels = [];
  const proxyPort = await listen(tunnelProxy(await listen(upstream), tunnels));
  const entry = pathToFileURL(join(cwd, 'compatible.mjs'));
  // Only the new dispatcher knows the proxy. Native fetch cannot resolve .invalid.
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { configureCompatibleProxy, listCompatibleModels, generateByokText } from '${entry.href}';
    configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:${proxyPort}' });
    const baseUrl = 'https://api.example.invalid/v1';
    const [model] = await listCompatibleModels({ providerId: 'relay', baseUrl });
    assert.equal(model?.id, 'fixture');
    const deltas = [];
    const result = await generateByokText({
      baseUrl, model: model.id, messages: [{ role: 'user', content: 'fixture' }],
      onDelta: delta => deltas.push(delta),
    });
    assert.deepEqual(deltas, ['first', ' second']);
    assert.equal(result.content, 'first second');
    assert.equal(result.finishReason, 'stop');
  `], { timeout: 20000, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
    ELECTRON_RUN_AS_NODE: '1', NODE_EXTRA_CA_CERTS: root,
  } });
  assert.deepEqual(requests, ['GET /v1/models', 'POST /v1/chat/completions']);
  assert.ok(tunnels.length > 0 && tunnels.every(host => host === 'api.example.invalid:443'));
});

test('desktop PAC queues outbound bootstrap work while local Studio stays available', async t => {
  const home = await temporary(t);
  const gate = Promise.withResolvers();
  const calls = [];
  const runtimeConfig = {
    current: () => ({}), start() { calls.push('config'); }, close() {},
    refresh() { calls.push('wake'); },
  };
  const server = await createServer({
    projectsDir: join(home, 'projects'), configPath: join(home, 'config.json'), enableWatcher: false,
    initialProxy: gate.promise, runtimeConfig,
  });
  t.after(async () => { gate.resolve(); await server.close(); });
  server.providers.listModelsWithWarnings = async () => { calls.push('models'); return { models: [], warnings: [] }; };
  server.providers.getAccountStatus = async () => { calls.push('account'); return {}; };
  server.agentRuntime.refreshAgentAccount = async () => {};
  server.templateStore.listTemplates = async () => { calls.push('templates'); return []; };
  server.templateStore.getCatalogStatus = async () => ({});
  await server.listen(0);
  const remote = ['models', 'account/status', 'templates', 'runtime-config?wake=1']
    .map(route => server.app.request('/api/' + route));
  for (const route of ['health?media=0', 'projects', 'settings', 'runtime-config']) {
    assert.equal((await server.app.request('/api/' + route)).status, 200);
  }
  assert.deepEqual(calls, []);
  gate.resolve();
  for (const response of await Promise.all(remote)) assert.equal(response.status, 200);
  assert.deepEqual(calls.sort(), ['account', 'config', 'models', 'templates', 'wake']);
});

test('PAC cannot resume an abandoned mutation or block local project media', async () => {
  const { Hono } = await import('hono');
  const { deferDesktopNetwork } = await import('../../server/desktop-proxy.ts');
  const gate = Promise.withResolvers();
  const app = new Hono();
  deferDesktopNetwork(app, gate.promise);
  const actions = [];
  app.all('*', c => {
    actions.push(c.req.method);
    return c.text('local');
  });
  const controller = new AbortController();
  const deleted = app.request('/api/projects/example?deleteFiles=true', { method: 'DELETE', signal: controller.signal });
  controller.abort();
  const reads = await Promise.race([
    Promise.all(['file', 'thumb'].flatMap(asset => ['GET', 'HEAD'].map(method =>
      app.request('/api/projects/example/assets/' + asset + '?path=assets/still.png', { method })))),
    new Promise(resolve => setImmediate(resolve)),
  ]);
  gate.resolve();
  assert.equal((await deleted).status, 499);
  assert.deepEqual(reads?.map(response => response.status), [200, 200, 200, 200]);
  assert.deepEqual(actions, ['GET', 'HEAD', 'GET', 'HEAD']);
});

test('a renderer request can cancel without releasing the shared PAC wait', async t => {
  const gate = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.includes('waitForProxy')) await gate.promise;
    return new Response(null);
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: { proxyPending: '' } } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  });
  const { apiFetch } = await import('../../web/src/api/transport.ts?pac');
  const controller = new AbortController();
  const models = apiFetch('/models');
  const request = apiFetch('/templates', { signal: controller.signal });
  controller.abort();
  const aborted = await Promise.race([
    request.then(() => false, error => error.name === 'AbortError'),
    new Promise(resolve => setImmediate(() => resolve(false))),
  ]);
  assert.deepEqual(calls, ['/api/health?media=0&waitForProxy=1']);
  gate.resolve();
  await models;
  assert.equal(aborted, true);
  assert.deepEqual(calls, ['/api/health?media=0&waitForProxy=1', '/api/models']);
});
