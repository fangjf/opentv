import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { generateLocalImage, testLocalVideoConnection } from '../server/providers/local-video.ts';
import { createServer } from './fixtures/server.ts';

const engines = ['comfyui', 'freevideo', 'sglang', 'tela'] as const;
const id = 'local-minimax-h3';
const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('Test & Connect keeps a working Local H3 provider when a different URL returns an HTML fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'local-connect-'));
  const configPath = join(dir, 'config.json');
  const calls: string[] = [];
  const controller = new AbortController();
  const backend = createHttpServer((req, res) => {
    req.resume();
    calls.push(req.url ?? '');
    if (req.url === '/cancel/system_stats') {
      controller.abort();
      return res.end('{}');
    }
    if (req.url === '/working/object_info') {
      return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
    }
    if (req.url === '/working/prompt') {
      res.statusCode = 400;
      return res.end('{}');
    }
    if (req.url === '/working/system_stats') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ system: {}, devices: [] }));
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<html><title>private fallback page</title></html>');
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => {
    backend.close();
    backend.closeAllConnections();
  });
  const address = backend.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const server = await createServer({
    configPath, projectsDir: join(dir, 'projects'), enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const connect = (engine: string, baseUrl: string, signal?: AbortSignal) => server.app.request('/api/local-h3/connect', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine, baseUrl, verify: true }),
  });
  assert.equal((await connect('comfyui', url + '/working')).status, 200);
  const before = await readFile(configPath, 'utf8');
  assert.equal((await server.providers.listProviders()).find(p => p.id === id)?.baseUrl, url + '/working');
  await assert.rejects(server.providers.generateVideo({
    requiredProviderId: id, model: 'local/minimax-h3-fl2va', prompt: 'Rain',
  }), { code: 'local_video_invalid_request' });
  assert.deepEqual(calls.slice(-2), ['/working/object_info', '/working/prompt']);
  const cancelled = await connect('comfyui', url + '/cancel', controller.signal);
  assert.equal(cancelled.status, 204);
  assert.equal(await readFile(configPath, 'utf8'), before);
  for (const engine of engines) {
    const response = await connect(engine, url + '/wrong');
    assert.equal(response.status, 400, engine);
    const message = await response.text();
    assert.match(message, /system_stats|v1\/models/);
    assert.doesNotMatch(message, /private fallback page/);
    assert.equal(await readFile(configPath, 'utf8'), before);
  }
});

for (const engine of engines) {
  test(engine + ' checks the response shape without requiring optional server metadata', async t => {
    const comfy = engine === 'comfyui' || engine === 'freevideo';
    const valid = comfy ? { devices: [] } : { data: [] };
    let body = '';
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/health')) return new Response(null, { status: 404 });
      return new Response(body);
    });
    const check = () => testLocalVideoConnection({
      id, kind: 'local-video', name: 'Test', enabled: true, baseUrl: 'http://127.0.0.1:8188', notes: 'engine=' + engine,
    });
    for (const invalid of ['{"private":', 'null', '{}', JSON.stringify(comfy ? { data: [] } : { system: {} }),
      JSON.stringify({ ...valid, error: 'private' })]) {
      body = invalid;
      const result = await check();
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.message, /private/);
    }
    body = JSON.stringify(valid);
    assert.equal((await check()).ok, true);
  });
}

test('connects to a FreeVideo page service that answers 404 on ComfyUI /system_stats', async t => {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const target = String(url);
    asked.push(target);
    if (target.endsWith('/freevideo/service')) {
      return new Response(JSON.stringify({ service: 'freevideo-pages', version: '9f41eecfe76e2b4b', pid: 520 }));
    }
    return new Response('Not found', { status: 404 });
  });

  const result = await testLocalVideoConnection({
    id, kind: 'local-video', name: 'Test', enabled: true, baseUrl: 'http://127.0.0.1:8188', notes: 'engine=freevideo',
  });

  assert.equal(result.ok, true);
  assert.match(result.message, /FreeVideo/);
  assert.ok(asked.some((url) => url.endsWith('/freevideo/service')));
});

test('keeps the /system_stats failure when the port is not a FreeVideo page service', async t => {
  let serviceBody = '';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).endsWith('/freevideo/service')) return new Response(serviceBody);
    return new Response('Not found', { status: 404 });
  });
  const check = () => testLocalVideoConnection({
    id, kind: 'local-video', name: 'Test', enabled: true, baseUrl: 'http://127.0.0.1:8188', notes: 'engine=freevideo',
  });

  for (const body of [
    '{"private":',
    'null',
    JSON.stringify({ service: 'comfyui' }),
    JSON.stringify({ service: 'freevideo-pages', error: 'private' }),
  ]) {
    serviceBody = body;
    const result = await check();
    assert.equal(result.ok, false, body);
    assert.match(result.message, /HTTP 404/);
    assert.doesNotMatch(result.message, /private/);
  }
});

test('doctor-h3.mjs reports a FreeVideo page service as running without ComfyUI /system_stats', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-h3-service-'));
  const preload = join(root, 'service.mjs');
  await writeFile(preload, `
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/freevideo/service')) {
        return { ok: true, status: 200, json: async () => ({ service: 'freevideo-pages', version: 'test-version', pid: 1 }) };
      }
      return { ok: false, status: 404, json: async () => null };
    };
  `);

  const { stdout } = await execFileAsync(process.execPath, [
    '--import', pathToFileURL(preload).href,
    join(REPO_ROOT, 'scripts', 'local-h3', 'doctor-h3.mjs'), '--json', '--install-dir', root,
  ], { cwd: REPO_ROOT, timeout: 30_000 });

  const report = JSON.parse(stdout) as {
    activeEngine?: string;
    activeEndpoint?: string;
    services: Array<{ engine: string; running: boolean; endpoint?: string; detail?: string }>;
  };
  const freeVideo = report.services.find((service) => service.engine === 'freevideo');
  assert.equal(freeVideo?.running, true);
  assert.equal(freeVideo?.endpoint, 'http://127.0.0.1:8188');
  assert.equal(report.services.find((service) => service.engine === 'comfyui')?.running, false);
  assert.equal(report.activeEngine, 'freevideo');
  assert.equal(report.activeEndpoint, 'http://127.0.0.1:8188');
});

test('ComfyUI distinguishes reachable servers from missing built-in video nodes on a LAN port', async t => {
  const baseUrl = 'http://192.168.1.21:8189/comfy';
  const provider = { id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=comfyui' } as const;
  const requests: string[] = [];
  let catalog: Record<string, unknown> = { KSampler: {}, SaveVideo: {} };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    return Response.json(url.endsWith('/system_stats') ? { system: {} } : catalog);
  });
  const result = await testLocalVideoConnection(provider, {});
  assert.deepEqual(result.missingVideoNodes, ['MiniMaxH3Loader', 'MiniMaxH3Sampler']);
  assert.deepEqual(requests, [baseUrl + '/system_stats', baseUrl + '/object_info']);
  assert.match(result.message, /FreeVideo.*h3-ncnn-vulkan.*OPENTV_LOCAL_H3_WORKFLOW/);
  requests.length = 0;
  const custom = await testLocalVideoConnection(provider, { OPENTV_LOCAL_H3_WORKFLOW: 'custom.json' });
  assert.equal(custom.missingVideoNodes, undefined);
  assert.deepEqual(requests, [baseUrl + '/system_stats']);
  catalog = { FreeVideoGenerate: {}, SaveVideo: {} };
  assert.equal((await testLocalVideoConnection(provider, {})).missingVideoNodes, undefined);
});

test('video discovery cannot block saving and using a verified ComfyUI image provider', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'local-image-connect-'));
  const server = await createServer({
    configPath: join(dir, 'config.json'), projectsDir: join(dir, 'projects'), enableWatcher: false, writeRuntimeState: false,
  });
  const catalogs: Record<string, unknown> = {
    checkpoint: { FreeVideoGenerate: { input: { required: { model: [[]] } } }, SaveVideo: {} },
    incompatible: { FreeVideoGenerate: { output: ['LATENT'] }, SaveVideo: {} },
    output: { FreeVideoGenerate: {} },
    nodes: { KSampler: {}, SaveVideo: {} },
    malformed: { KSampler: {}, invalid: null },
  };
  const backend = createHttpServer((req, res) => {
    req.resume();
    const [, scenario, route, node] = new URL(req.url!, 'http://localhost').pathname.split('/');
    if (route === 'prompt') return res.end('{"prompt_id":"image"}');
    if (route === 'history') return res.end(JSON.stringify({
      image: { outputs: { save: { images: [{ filename: 'result.png' }] } } },
    }));
    if (route === 'view') return res.end(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    if (route === 'system_stats') return res.end('{"system":{}}');
    if (node === 'MiniMaxH3ImageGenerate') return res.end('{"MiniMaxH3ImageGenerate":{}}');
    if (scenario === 'timeout') return;
    if (scenario === 'broken') return res.end('{');
    if (scenario === 'offline') return res.destroy();
    if (!catalogs[scenario]) res.statusCode = Number(scenario);
    res.end(JSON.stringify(catalogs[scenario] ?? { KSampler: {} }));
  });
  t.after(async () => {
    backend.close();
    backend.closeAllConnections();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const address = backend.address();
  assert.ok(address && typeof address === 'object');
  for (const scenario of [...Object.keys(catalogs), '401', '403', '500', '503', 'broken', 'offline', 'timeout']) {
    const baseUrl = 'http://127.0.0.1:' + address.port + '/' + scenario;
    const response = await server.app.request('/api/local-h3/connect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'comfyui', baseUrl, verify: true }),
    });
    assert.equal(response.status, 200, scenario);
    const expected = scenario === 'nodes' ? ['MiniMaxH3Loader', 'MiniMaxH3Sampler']
      : scenario === 'output' ? ['VHS_VideoCombine'] : undefined;
    assert.deepEqual((await response.json()).missingVideoNodes, expected, scenario);
    const saved = (await server.providers.listProviders()).find(p => p.id === id);
    assert.ok(saved?.enabled && saved.baseUrl === baseUrl, scenario);
    assert.equal(saved.defaultImageModel, 'local/minimax-h3-image');
    const check = await testLocalVideoConnection(saved, {});
    assert.equal(check.ok, true, scenario);
    assert.deepEqual(check.missingVideoNodes, expected, scenario);
    if (scenario === 'timeout') assert.ok(check.latencyMs! < 2500);
    const image = await generateLocalImage({ ...saved, model: saved.defaultImageModel, prompt: 'sky' }, {});
    assert.equal(image.outputs[0].mimeType, 'image/png', scenario);
  }
});

test('caller cancellation during video discovery is propagated', async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/system_stats')) return Response.json({ system: {} });
    controller.abort();
    throw controller.signal.reason;
  });
  await assert.rejects(testLocalVideoConnection({
    id, kind: 'local-video', name: 'Test', enabled: true, baseUrl: 'http://localhost:8188', notes: 'engine=comfyui',
  }, {}, controller.signal), { name: 'AbortError' });
});
