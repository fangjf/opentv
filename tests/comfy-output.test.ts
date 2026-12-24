import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderService } from '../server/providers/store.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { it, type TestContext } from 'node:test';
import { generateLocalImage, generateLocalVideo } from '../server/providers/local-video.ts';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
type Candidate = [filename: string, body: Buffer, mime?: string, status?: number | 'disconnect' | 'truncated', type?: string | null];

async function workflow(t: TestContext, files: Candidate[], onView?: () => void, duplicate = false) {
  const outputs = Object.fromEntries(files.map(([filename], index) => [
    index, { [filename.endsWith('.png') ? 'images' : 'videos']: [{ filename, ...(files[index][4] !== undefined ? { type: files[index][4] } : {}) }] },
  ]));
  if (duplicate && files[0]) {
    outputs.duplicate = { videos: [{ filename: files[0][0] }], gifs: [{ filename: files[0][0] }] };
  }
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/object_info') return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
    if (url.pathname === '/object_info/MiniMaxH3ImageGenerate') return res.end(JSON.stringify({ MiniMaxH3ImageGenerate: {} }));
    if (url.pathname === '/view') {
      onView?.();
      const [, body, mime, status = 200] = files.find(([name]) => name === url.searchParams.get('filename'))!;
      if (status === 'disconnect') return res.destroy();
      if (status === 'truncated') {
        res.writeHead(200, { 'Content-Length': body.length + 1, Connection: 'close' });
      } else {
        res.statusCode = status;
      }
      if (mime) res.setHeader('Content-Type', mime);
      res.end(body);
      return;
    }
    res.end(JSON.stringify(url.pathname === '/prompt' ? { prompt_id: 'job' }
      : url.pathname === '/history/job' ? { job: { status: { completed: true }, outputs } } : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { baseUrl: 'http://127.0.0.1:' + address.port, notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' };
}

for (const [kind, generate, wrong, expected] of [
  ['image', generateLocalImage, mp4, 'image/png'],
  ['video', generateLocalVideo, png, 'video/mp4'],
] as const) {
  const filename = kind === 'image' ? 'still.png' : 'clip.mp4';
  const cases: Record<string, Candidate[]> = {
    missing: [],
    empty: [[filename, Buffer.alloc(0), expected]],
    'empty without MIME': [[filename, Buffer.alloc(0)]],
    'non-media': [['error.txt', Buffer.from('error'), 'text/plain']],
    'opposite extension': [[kind === 'image' ? 'clip.mp4' : 'still.png', Buffer.from('fixture')]],
    'opposite MIME': [['unknown', Buffer.from('fixture'), kind === 'image' ? 'video/mp4' : 'image/png']],
    opposite: [[kind === 'image' ? 'clip.mp4' : 'still.png', wrong, kind === 'image' ? 'video/mp4' : 'image/png']],
    untyped: [['unknown', wrong]],
    mislabeled: [[filename, wrong, expected]],
  };
  for (const [label, files] of Object.entries(cases)) {
    it(`rejects ${label} ComfyUI ${kind} output before completion`, async t => {
      const progress: string[] = [];
      const opts = await workflow(t, files);
      await assert.rejects(generate({ ...opts, onProgress: message => { progress.push(message); } }),
        { code: 'LOCAL_OUTPUT_INVALID' });
      assert.ok(!progress.includes('Local generation complete'));
    });
  }
}

it('isolates concurrent requests and retains matching outputs across preview and empty nodes', async t => {
  const opts = await workflow(t, [
    ['preview.png', png], ['empty.mp4', Buffer.alloc(0)], ['clip.mp4', mp4, 'application/octet-stream'],
    ['still', png, 'IMAGE/PNG; charset=binary'],
  ]);
  const [image, video] = await Promise.all([generateLocalImage(opts), generateLocalVideo(opts)]);
  assert.deepEqual(image.outputs.map(o => o.buffer), [png, png]);
  assert.deepEqual(video.outputs.map(o => o.buffer), [mp4]);
  assert.equal(video.outputs[0].mimeType, 'video/mp4');
});

it('preserves legacy image and video formats without specific MIME headers', async t => {
  const formats = [
    ['a.jpg', 'image/jpeg'], ['b.jpeg', 'image/jpeg'], ['c.webp', 'image/webp'], ['d.gif', 'image/gif'],
    ['e.mov', 'video/quicktime'], ['f.webm', 'video/webm'],
  ];
  const opts = await workflow(t, formats.map(([name]) => [name, Buffer.from('fixture')]));
  const image = await generateLocalImage(opts);
  const video = await generateLocalVideo(opts);
  assert.deepEqual(image.outputs.map(o => o.mimeType), formats.slice(0, 4).map(([, mime]) => mime));
  assert.deepEqual(video.outputs.map(o => o.mimeType), ['image/gif', 'video/quicktime', 'video/webm']);
});

it('propagates download cancellation', async t => {
  const controller = new AbortController();
  const opts = await workflow(t, [['a.png', png]], () => controller.abort());
  await assert.rejects(generateLocalImage({ ...opts, signal: controller.signal }), { name: 'AbortError' });
});

it('uses signatures without labels and preserves specific MIME for other formats', async t => {
  const opts = await workflow(t, [
    ['a', png], ['b', mp4], ['c', Buffer.from('000000186674797061766966', 'hex'), 'image/avif'],
    ['d', Buffer.from('fixture'), 'VIDEO/X-MATROSKA; version=1'],
  ]);
  const image = await generateLocalImage(opts);
  const video = await generateLocalVideo(opts);
  assert.deepEqual(image.outputs.map(o => o.mimeType), ['image/png', 'image/avif']);
  assert.deepEqual(video.outputs.map(o => o.mimeType), ['video/mp4', 'video/x-matroska']);
});

for (const image of [true, false]) {
  it(`preserves the output error code and recovers on the next ${image ? 'image' : 'video'} service request`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-output-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const files: Candidate[] = [['one', Buffer.alloc(0)], ['two', Buffer.alloc(0)]];
    const { baseUrl, notes } = await workflow(t, files);
    const service = new ProviderService(join(dir, 'config.json'));
    const id = 'local-minimax-h3';
    await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes });
    const request = { prompt: 'blue', providerId: id, requiredProviderId: id };
    const generate = () => image
      ? service.generateImage({ ...request, model: 'local/minimax-h3-image' })
      : service.generateVideo({ ...request, model: 'local-h3' });
    await assert.rejects(generate(), { code: 'LOCAL_OUTPUT_INVALID' });
    files[0][1] = files[1][1] = image ? mp4 : png;
    await assert.rejects(generate(), { code: 'LOCAL_OUTPUT_INVALID' });
    const expected = image ? png : mp4;
    files[1][1] = expected;
    const result = await generate();
    assert.deepEqual(result.outputs.map(o => o.buffer), [expected]);
  });
}

it('retains valid media before and after an expired preview but reports download failures without usable media', async t => {
  const expired: Candidate = ['preview.png', Buffer.alloc(0), undefined, 404];
  const clip: Candidate = ['clip.mp4', mp4];
  for (const files of [[clip, expired], [expired, clip]]) {
    const video = await generateLocalVideo(await workflow(t, files));
    assert.deepEqual(video.outputs.map(o => o.buffer), [mp4]);
  }
  await assert.rejects(generateLocalVideo(await workflow(t, [expired])), /HTTP 404/);
});

it('downloads a ComfyUI file once when videos and gifs both reference it', async t => {
  let downloads = 0;
  const opts = await workflow(t, [['clip.mp4', mp4]], () => { downloads++; }, true);
  const result = await generateLocalVideo(opts);
  assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
  assert.equal(downloads, 1);
});

it('reports invalid formal output instead of an expired temp preview failure', async t => {
  const temp: Candidate = ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'];
  const output: Candidate = ['clip.mp4', Buffer.alloc(0), 'video/mp4'];
  await assert.rejects(generateLocalVideo(await workflow(t, [temp, output])), { code: 'LOCAL_OUTPUT_INVALID' });
});

it('preserves formal ComfyUI download errors and diagnostics', async t => {
  let caught: unknown;
  try {
    await generateLocalVideo(await workflow(t, [['clip.mp4', Buffer.alloc(0), 'video/mp4', 502, 'output']]));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /HTTP 502/);
  assert.equal('code' in caught, false);
  assert.deepEqual(localDiagnostics('comfyui', caught, true), {
    local_engine: 'comfyui', local_failure_source: 'output', http_status: 502,
  });
});

it('treats formal image output as invalid before a temporary preview failure', async t => {
  await assert.rejects(
    generateLocalImage(await workflow(t, [
      ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'],
      ['still.png', Buffer.alloc(0), 'image/png', 200, 'output'],
    ])),
    { code: 'LOCAL_OUTPUT_INVALID' },
  );
});

it('treats formal GIF video output as invalid before a temporary preview failure', async t => {
  await assert.rejects(
    generateLocalVideo(await workflow(t, [
      ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'],
      ['clip.gif', Buffer.alloc(0), 'image/gif', 200, 'output'],
    ])),
    { code: 'LOCAL_OUTPUT_INVALID' },
  );
});

it('does not let an unrelated formal video hide an image download error', async t => {
  let caught: unknown;
  try {
    await generateLocalImage(await workflow(t, [
      ['still.png', Buffer.alloc(0), 'image/png', 500, 'output'],
      ['clip.mp4', Buffer.alloc(0), 'video/mp4', 200, 'output'],
    ]));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /HTTP 500/);
  assert.deepEqual(localDiagnostics('comfyui', caught, true), {
    local_engine: 'comfyui', local_failure_source: 'output', http_status: 500,
  });
});

for (const type of ['', null]) {
  it(`treats ${type === null ? 'null' : 'empty'} ComfyUI output types as formal outputs`, async t => {
    await assert.rejects(
      generateLocalVideo(await workflow(t, [
        ['preview.mp4', Buffer.alloc(0), 'video/mp4', 502, 'temp'],
        ['clip.mp4', Buffer.alloc(0), 'video/mp4', 200, type],
      ])),
      { code: 'LOCAL_OUTPUT_INVALID' },
    );
  });
}

it('does not let a valid opposite-moda formal output hide a temporary video failure', async t => {
  let caught: unknown;
  try {
    await generateLocalVideo(await workflow(t, [
      ['still.png', png, 'image/png', 200, 'output'],
      ['preview.mp4', Buffer.alloc(0), 'video/mp4', 500, 'temp'],
    ]));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /HTTP 500/);
  assert.equal('code' in caught, false);
  assert.deepEqual(localDiagnostics('comfyui', caught, true), {
    local_engine: 'comfyui', local_failure_source: 'output', http_status: 500,
  });
});

for (const [label, filename, mime] of [['extension', 'clip.mp4', undefined], ['content type', 'clip.bin', 'video/mp4']] as const) {
  it(`rejects a target-declared but byte-mislabeled formal output before ${label} preview failure`, async t => {
    await assert.rejects(
      generateLocalVideo(await workflow(t, [
        ['preview.png', Buffer.alloc(0), undefined, 404, 'temp'],
        [filename, png, mime, 200, 'output'],
      ])),
      { code: 'LOCAL_OUTPUT_INVALID' },
    );
  });
}

for (const failure of ['disconnect', 'truncated'] as const) {
  it(`keeps a usable clip after a preview ${failure} and rejects isolated failures`, async t => {
    const bad: Candidate = ['broken.png', png, undefined, failure];
    const opts = await workflow(t, [['clip.mp4', mp4], bad]);
    const result = await generateLocalVideo(opts);
    assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
    await assert.rejects(generateLocalImage(await workflow(t, [bad])), TypeError);
  });
}

for (const [engine, generate, status] of [
  ['comfyui', generateLocalImage, 401],
  ['freevideo', generateLocalVideo, 403],
] as const) {
  it(`stops ${engine} history polling on HTTP ${status} without exposing the response`, async t => {
    let polls = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/object_info')) return Response.json({ FreeVideoGenerate: {}, SaveVideo: {} });
      if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'job' });
      assert.ok(url.endsWith('/history/job'));
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-key');
      assert.equal(++polls, 1, 'unexpected retry after access was denied');
      return new Response('private response with synthetic-key', { status });
    });
    const request = { notes: 'engine=' + engine, model: 'local-h3', prompt: 'blue', apiKey: 'synthetic-key' };
    await assert.rejects(generate(request), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp('/history.*HTTP ' + status));
      assert.doesNotMatch(error.message, /private response|synthetic-key/);
      assert.deepEqual(localDiagnostics(engine, error, true), {
        local_engine: engine, local_failure_source: 'backend_response', http_status: status,
      });
      return true;
    });
    assert.equal(polls, 1);
  });
}

it('keeps polling after a transient history failure without resubmitting the prompt', async t => {
  let submissions = 0;
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/prompt')) {
      submissions++;
      return Response.json({ prompt_id: 'job' });
    }
    if (url.includes('/view?')) return new Response(png);
    assert.ok(url.endsWith('/history/job'));
    polls++;
    if (polls === 1) return new Response('unavailable', { status: 503 });
    if (polls === 2) return new Response('{"job":');
    if (polls === 3) return Response.json({});
    return Response.json({ job: { outputs: { 2: { images: [{ filename: 'still.png' }] } } } });
  });
  const result = await generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' });
  assert.deepEqual(result.outputs.map(o => o.buffer), [png]);
  assert.equal(submissions, 1);
  assert.equal(polls, 4);
});

it('reports a failed history entry before downloading any partial outputs', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'job' });
    assert.ok(url.endsWith('/history/job'));
    return Response.json({ job: {
      status: { status_str: 'error', messages: ['node failed'] },
      outputs: { 2: { images: [{ filename: 'partial.png' }] } },
    } });
  });
  await assert.rejects(
    generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' }),
    /Local generation failed .*node failed/,
  );
});

it('propagates cancellation even after a usable clip', async t => {
  const controller = new AbortController();
  let downloads = 0;
  const opts = await workflow(t, [['clip.mp4', mp4], ['preview.png', png]], () => {
    if (++downloads === 2) controller.abort();
  });
  await assert.rejects(generateLocalVideo({ ...opts, signal: controller.signal }), { name: 'AbortError' });
});
