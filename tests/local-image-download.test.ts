import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { downloadLocalImage } from '../server/providers/local-image-output.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { makeValidPng } from './fixtures/media.ts';

for (const engine of ['sglang', 'tela'] as const) {
  async function imageRunner(t: TestContext, server: Server, dir: string, saveToPath?: string) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Local', enabled: true,
      notes: 'engine=' + engine, baseUrl: 'http://127.0.0.1:' + address.port });
    const run = () => service.generateImage({
      providerId, requiredProviderId: providerId, model: 'local/minimax-h3-image', prompt: 'rain', saveToPath,
    });
    return { service, providerId, run };
  }

  test(engine + ' verifies whole image downloads before replacing a single frame or a batch', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'image-range-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png'].map(name => join(dir, name));
    const originals = [makeValidPng(255, 0, 0), makeValidPng(255, 255, 0)];
    const reset = () => Promise.all(paths.map((path, i) => writeFile(path, originals[i])));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const first = makeValidPng(0, 255, 0);
    const full = makeValidPng(0, 0, 255, 64, 64);
    const prefix = full.subarray(0, 32);
    // A complete gzip member can decode successfully even when the next member is missing.
    const member = gzipSync(prefix);
    const compressed = Buffer.concat([member, gzipSync(full.subarray(32))]);
    assert.notEqual(compressed.length, full.length);
    assert.notEqual(member.length, prefix.length);
    const range = (size: number) => 'bytes 0-' + (size - 1) + '/' + size;
    let batch = false;
    let response: { status: number; bytes: Buffer; range?: string; gzip?: boolean; chunked?: boolean };
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/first.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(first);
      if (req.url === '/download') {
        return res.writeHead(302, { Location: '/frame.png' }).end('redirect');
      }
      if (req.url === '/frame.png') {
        res.statusCode = response.status;
        res.setHeader('Content-Type', 'image/png');
        if (response.range) res.setHeader('Content-Range', response.range);
        if (response.gzip) {
          res.setHeader('Content-Encoding', 'gzip');
          if (response.chunked) res.flushHeaders();
        }
        return res.end(response.bytes);
      }
      const urls = batch ? ['/first.png', '/download'] : ['/frame.png'];
      res.end(JSON.stringify({ data: req.url === '/v1/images/generations' ? urls.map(url => ({ url })) : [] }));
    });
    const { run } = await imageRunner(t, server, dir, paths[0]);
    for (batch of [false, true]) {
      await reset();
      for (response of [
        { status: 206, bytes: prefix, range: 'bytes 0-31/' + full.length },
        { status: 206, bytes: full },
        { status: 206, bytes: full, range: 'bytes 1-' + full.length + '/' + (full.length + 1) },
        { status: 206, bytes: full, range: 'bytes 0-' + (full.length - 1) + '/*' },
        { status: 206, bytes: prefix, range: range(full.length) },
        { status: 206, bytes: member, gzip: true, range: range(compressed.length) },
        // A range matching decoded bytes cannot prove that every encoded byte arrived.
        { status: 206, bytes: member, gzip: true, chunked: true, range: range(prefix.length) },
      ]) {
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), originals);
      }
      for (response of [
        { status: 200, bytes: full }, { status: 206, bytes: full, range: range(full.length) },
        { status: 200, bytes: compressed, gzip: true },
        { status: 206, bytes: compressed, gzip: true, range: range(compressed.length) },
        { status: 206, bytes: compressed, gzip: true, chunked: true, range: range(compressed.length) },
      ]) {
        await reset();
        await run();
        assert.deepEqual(await read(), batch ? [first, full] : [full, originals[1]]);
      }
    }
  });

  test(engine + ' registers no canvas assets from a partial batch and accepts a complete gzip retry', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'image-canvas-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const first = makeValidPng(0, 255, 0, 64, 64);
    const second = makeValidPng(0, 0, 255, 64, 64);
    const compressed = gzipSync(second);
    let complete = false;
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/frame.png') {
        res.writeHead(206, {
          'Content-Type': 'image/png',
          'Content-Range': complete ? 'bytes 0-' + (compressed.length - 1) + '/' + compressed.length : 'bytes 0-31/' + second.length,
          ...(complete ? { 'Content-Encoding': 'gzip' } : {}),
        });
        res.flushHeaders();
        return res.end(complete ? compressed : second.subarray(0, 32));
      }
      const data = [{ b64_json: first.toString('base64') }, { url: '/frame.png' }];
      res.end(JSON.stringify({ data: req.url === '/v1/images/generations' ? data : [] }));
    });
    const { service, providerId } = await imageRunner(t, server, dir);
    const store = new ProjectStore(join(dir, 'projects'));
    const { project, canvas } = await store.createProject({ name: 'Image ranges' });
    const { node } = await store.addNode(project.id, canvas.id, {
      type: 'image', data: { prompt: 'rain', providerId, model: 'local/minimax-h3-image', mode: 'text-to-image' },
    });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const render = () => executor.runNode(project.id, canvas.id, node.id);
    const state = async () => (await store.getCanvas(project.id, canvas.id)).nodes.find(item => item.id === node.id)!.data;
    await assert.rejects(render(), { code: 'LOCAL_OUTPUT_INVALID' });
    const failed = await state();
    assert.equal(failed.status, 'error');
    assert.deepEqual(failed.outputAssets ?? [], []);
    complete = true;
    await render();
    const done = await state();
    assert.equal(done.status, 'completed');
    const saved = (done.outputAssets ?? []).map(asset => readFile(join(project.rootDir, asset.relativePath)));
    assert.deepEqual(await Promise.all(saved), [first, second]);
  });
}

test('rejects unverifiable encoded ranges when a custom fetch bypasses the dispatcher', async t => {
  const png = makeValidPng();
  const headers = new Headers({
    'Content-Type': 'image/png', 'Content-Range': 'bytes 0-' + (png.length - 1) + '/' + png.length,
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(png), { status: 206, headers }));
  const read = () => downloadLocalImage('http://127.0.0.1/frame.png', {}, 'local');
  assert.deepEqual((await read()).buffer, png);
  headers.set('Content-Length', String(png.length + 1));
  await assert.rejects(read(), { code: 'LOCAL_OUTPUT_INVALID' });
  headers.set('Content-Length', String(png.length));
  headers.set('Content-Encoding', 'gzip');
  await assert.rejects(read(), { code: 'LOCAL_OUTPUT_INVALID' });
});
