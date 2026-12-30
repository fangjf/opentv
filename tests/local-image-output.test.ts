import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { localErrorPages } from './fixtures/local-output.ts';
import { makeValidJpeg, makeValidPng } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

for (const engine of ['sglang', 'tela'] as const) {
  test(engine + ' checks the entire image batch before replacing any saved frames', async t => {
    isolateLocalWorkflows(t);
    const dir = await mkdtemp(join(tmpdir(), 'local-still-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
    const [saveToPath, second] = paths;
    const previous = paths.map((_, i) => makeValidPng(i + 1, 0, 0));
    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const saved = () => Promise.all(paths.map(path => readFile(path)));
    const first = makeValidPng(0, 255, 0);
    const encoded = { b64_json: first.toString('base64') };
    let data: unknown = [];
    const blue = makeValidPng(0, 0, 255, 512, 512);
    const gzip = gzipSync(blue);
    let encoding: string | string[] = 'gzip';
    let compressed = gzip;
    let mime = 'image/png';
    let download: Buffer = Buffer.from('\uFEFF <!-- proxy --> <!-- gateway --> <!DOCTYPE html><html>private-detail</html>');
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/redirect') return res.writeHead(302, { Location: '/gzip' }).end();
      if (req.url === '/gzip') return res.writeHead(200, {
        'Content-Type': 'image/png', 'Content-Encoding': encoding, 'Content-Length': compressed.length,
        'Content-Range': `bytes 0-${compressed.length - 1}/${compressed.length}`,
      }).end(compressed);
      if (req.url === '/chunked') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
        res.write(gzipSync(first));
        return res.end();
      }
      if (req.url === '/frame.png') return res.writeHead(200, { 'Content-Type': mime }).end(download);
      if (req.method === 'POST' && req.url === '/v1/images/generations') {
        return res.end(data === null ? '<html>private-detail</html>' : JSON.stringify({ data }));
      }
      res.end(JSON.stringify({ data: [] }));
    });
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

    const url = { url: '/frame.png' };
    const document = { b64_json: Buffer.from(' [{"error":"private-detail"}]').toString('base64') };
    const expectInvalidBatch = async () => {
      await assert.rejects(run(), error => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /private-detail|Gateway|网关|アクセス/i);
        assert.equal(localDiagnostics(engine, error, true).local_failure_source, 'output');
        return 'code' in error && error.code === 'LOCAL_OUTPUT_INVALID';
      });
      assert.deepEqual(await saved(), previous);
    };
    for (const batch of [null, [encoded, url], [document], [encoded, { b64_json: '  ' }], [null, encoded], [{}, encoded]]) {
      data = batch;
      await expectInvalidBatch();
    }
    const pair = [{ url: '/chunked' }, { url: '/redirect' }];
    data = pair;
    compressed = gzip.subarray(0, gzip.length / 2);
    const store = new ProjectStore(join(dir, 'projects'));
    const { project, canvas } = await store.createProject({ name: 'fixture' });
    const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: {
      prompt: 'rain', model: 'local/minimax-h3-image', providerId,
    } });
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    const runNode = () => executor.runNode(project.id, canvas.id, node.id);
    await assert.rejects(runNode());
    assert.deepEqual(await store.listAssets(project.id), []);
    const after = await store.getCanvas(project.id, canvas.id);
    assert.equal(after.nodes.find(item => item.id === node.id)?.data.status, 'error');

    for (const batch of [[{ url: '/gzip' }], pair]) {
      data = batch;
      for (compressed of [gzip.subarray(0, gzip.length / 2), gzip.subarray(0, -1)]) {
        await assert.rejects(run(), error => {
          assert.ok(error instanceof Error && error.cause instanceof Error);
          return 'code' in error && error.code === 'LOCAL_OUTPUT_INVALID';
        });
        assert.deepEqual(await saved(), previous);
      }
    }

    data = pair;
    const truncated = gzip.subarray(0, gzip.length / 2);
    for (const [outer, wrap] of Object.entries({ gzip: gzipSync, br: brotliCompressSync, deflate: deflateSync })) {
      // Repeated header fields also describe a single encoding chain.
      encoding = outer === 'br' ? ['gzip', outer] : 'gzip, ' + outer;
      compressed = wrap(truncated);
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await saved(), previous);
      await assert.rejects(runNode());
      assert.deepEqual(await store.listAssets(project.id), []);
    }

    encoding = 'gzip';
    compressed = gzip;
    const retry = await run();
    assert.deepEqual(retry.outputs.map(output => output.buffer), [first, blue]);
    assert.deepEqual(await readFile(saveToPath), first);
    assert.deepEqual(await readFile(second), blue);
    await runNode();
    assert.equal((await store.listAssets(project.id)).length, 2);

    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const third = makeValidPng(255, 255, 0);
    data = [encoded, url, { b64_json: third.toString('base64') }];
    for (const type of ['image/png', 'text/plain']) {
      mime = type;
      for (const body of [Buffer.alloc(0), ...localErrorPages]) {
        download = body;
        await expectInvalidBatch();
      }
    }
    mime = 'image/png';
    download = makeValidPng(0, 0, 255);
    await run();
    assert.deepEqual(await saved(), [first, download, third]);

    // The caller can reuse these paths as video frames even if the backend returned JPEGs.
    const jpeg = makeValidJpeg(1);
    data = [{ b64_json: jpeg.toString('base64') }, url];
    download = makeValidJpeg(2);
    const result = await run();
    assert.deepEqual(result.outputs.map(output => output.mimeType), ['image/jpeg', 'image/jpeg']);
    assert.deepEqual(await readFile(saveToPath), jpeg);
    assert.deepEqual(await readFile(second), download);
  });
}
