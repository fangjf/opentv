import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import files, { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { PNG } from 'pngjs';
import { webp } from './fixtures/local-output.ts';
import { pngChunk } from './fixtures/media.ts';
import { parse } from 'yaml';
import { REPO_ROOT } from '../server/paths.ts';
import { detectRemakeShots, resolveMediaBinaries, videoEncoderArgs } from '../server/media/ffmpeg.ts';
import { writePortrait } from '../server/media/image-integrity.ts';
import { inLibrary } from '../server/projects/library-scope.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore, writeJsonAtomic } from '../server/projects/store.ts';
import { pickClosestDuration } from '../shared/model-capabilities.ts';
import type { ImageGenerationRequest, ProviderService } from '../server/providers/store.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import { downloadVideo, MAX_UPLOAD_BYTES, resolvePublicUrl } from '../server/remake/url-ingest.ts';
import { cyberChangan, neonRain } from '../web/src/data/standaloneExamplePreviews.ts';

const exec = promisify(execFile);
const dir = await mkdtemp(path.join(os.tmpdir(), 'remake-tests-'));
let ffmpeg: string;
let image: Buffer;
const video = Buffer.from('mock video response');
before(async () => {
  ffmpeg = (await resolveMediaBinaries()).ffmpeg!;
  await exec(ffmpeg, ['-f', 'lavfi', '-i', 'color=c=red:s=128x96', '-frames:v', '1', path.join(dir, 'ref.png')]);
  image = await readFile(path.join(dir, 'ref.png'));
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

const media = (buffer: Buffer, mimeType: string) => ({
  outputs: [{ buffer, mimeType }], modelId: 'test', providerId: 'mock', estimatedCostUsd: 0,
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(dir, 'projects-'));
  const store = new ProjectStore(root);
  const app = new Hono();
  const images: ImageGenerationRequest[] = [];
  const models = ['image', 'video', 'audio'];
  const provider = {
    listModels: async ({ modality }: { modality: string }) => models.includes(modality) ? [{ id: 'test-' + modality, modality }] : [],
    generateImage: async (req: ImageGenerationRequest) => { images.push(req); return media(image, 'image/png'); },
  };
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const finished = () => capture.mock.calls.filter(c => c.arguments[0] === 'generation_finished').map(c => c.arguments[1]!);
  const service = registerRemakeRoutes(app, { store, tracker, providers: provider as unknown as ProviderService });
  async function request(route: string, body?: unknown, status = 200, method = body === undefined ? 'GET' : 'POST') {
    const response = await app.request('/api/remake/' + route, {
      method, headers: { host: 'localhost:3000', ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    assert.ok(!text.includes(root));
    return JSON.parse(text);
  }
  return { app, service, finished, request, store, root, provider, images };
}

test('legacy session routes are absent while adaptation history stays available', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.request('adapt/sessions'), { sessions: [] });
  for (const [method, route] of [
    ['GET', 'sessions'], ['POST', 'sessions'], ['POST', 'sessions/p/swap-actor'],
    ['PATCH', 'sessions/p/roles/1'], ['POST', 'sessions/p/render-full'],
  ]) {
    const res = await f.app.request('/api/remake/' + route, { method, headers: { host: 'localhost' } });
    assert.equal(res.status, 404, route);
  }
  assert.deepEqual(await f.store.listProjects(), []);
});

test('legacy remake records still round-trip in project archives without a session endpoint', async t => {
  const { store } = await fixture(t);
  const { project, canvas } = await store.createProject({ name: 'Archived project' });
  const file = 'sessions/remake/remake.json';
  const record = {
    schemaVersion: 2, projectId: project.id, canvasId: canvas.id,
    shots: [{ visualPrompt: 'Late dusk' }], cast: [],
  };
  await writeJsonAtomic(path.join(project.rootDir, file), record);
  const { buffer } = await exportProjectZip(store, project.id);
  const { project: copy } = await importProjectZip(store, buffer);
  assert.notEqual(copy.id, project.id);
  const saved = JSON.parse(await readFile(path.join(copy.rootDir, file), 'utf8'));
  assert.deepEqual(saved, { ...record, projectId: copy.id });
});

test('URL validation rejects private, mixed DNS, mapped, link-local and non-HTTP destinations', async () => {
  for (const host of ['localhost.', '127.1', '127.54.22.1', '0x7f000001', '10.4.5.6', '172.31.2.3',
    '192.168.1.4', '169.254.169.254', '0.0.0.0', '[::]', '[::1]', '[::ffff:127.0.0.1]', '[fe80::1]', '[fc00::2]']) {
    await assert.rejects(resolvePublicUrl(`http://${host}/video.mp4`), /public HTTP/);
  }
  for (const url of ['ftp://example.com', 'file:///etc/passwd', 'https://localhost@8.8.8.8']) {
    await assert.rejects(resolvePublicUrl(url), /public HTTP/);
  }
  const mixed = async () => [{ address: '8.8.8.8', family: 4 }, { address: '192.168.0.1', family: 4 }];
  await assert.rejects(resolvePublicUrl('https://test.example/', mixed as unknown as typeof import('node:dns/promises').lookup));
  assert.equal((await resolvePublicUrl('https://8.8.8.8')).address, '8.8.8.8');
});

test('strict routes reject legacy paths, oversized bodies, disguised playlists and invalid uploads', async t => {
  const f = await fixture(t);
  for (const field of ['videoPath', 'actorPhotoPath']) {
    await f.request('adapt/analyze', { sampleId: 'sample-neon-rain', [field]: '/secret' }, 400);
    const form = new FormData();
    form.set(field, '/secret');
    await f.request('adapt/analyze', form, 400);
  }
  const response = await f.app.request('/api/remake/adapt/analyze', {
    method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json', 'content-length': String(MAX_UPLOAD_BYTES + 1) }, body: '{}',
  });
  assert.equal(response.status, 413);
  for (const name of ['bad.mp4', 'bad.exe']) {
    const form = new FormData();
    form.append('video', new Blob(['#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1/test\n']), name);
    await f.request('adapt/analyze', form, 422);
  }
  const { capabilities } = await f.request('capabilities');
  assert.equal(capabilities.faceDetectionAvailable, false);
  assert.equal(capabilities.maxDurationSec, 300);
  assert.equal(capabilities.maxShots, 60);
  assert.equal(capabilities.ttsAvailable, true);
  assert.equal(capabilities.textRewriteAvailable, false);
  assert.equal((await f.store.listProjects()).length, 0);
});

test('180 second low-cut input keeps the whole timeline within 30 shots', async () => {
  const file = path.join(dir, 'long.mp4');
  await exec(ffmpeg, ['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=2:d=181',
    ...await videoEncoderArgs(ffmpeg, 64, 64, 2), file]);
  const detected = await detectRemakeShots(file);
  assert.equal(detected.durationSec, 180);
  assert.equal(detected.shots.length, 30);
  assert.equal(detected.shots.at(-1)?.endSec, 180);
  assert.ok(detected.shots.every(s => s.durationSec >= 1.2));
});

test('cast telemetry reports paid invalid portraits as failures', async t => {
  const f = await fixture(t);
  f.provider.generateImage = async () => ({ ...media(Buffer.alloc(0), 'image/png'), estimatedCostUsd: 0.1 });
  await assert.rejects(f.service.generateCast({ description: 'A detective', imageModel: 'test-image' }));
  assert.deepEqual(f.finished().map(e => [e.outcome, e.estimated_cost_usd]), [['failure', 0.1]]);
});

test('cast route registers a reusable material and an accessible portrait', async t => {
  const f = await fixture(t);
  const cast = await f.request('cast/generate', { description: 'A detective', name: 'Inspector' }, 201);
  assert.equal(cast.member.libraryItemId, cast.item.id);
  assert.equal(cast.modelUsed, 'test');
  assert.ok((await f.store.listMaterials()).some(m => m.id === cast.item.materialId));
  const library = await f.request('library?kind=character&q=inspector');
  assert.ok(library.items.some((i: { id: string }) => i.id === cast.item.id));
  const photo = await f.app.request(cast.item.imageUrl);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/png');
  assert.ok((await photo.arrayBuffer()).byteLength);
  assert.equal(f.images.length, 1);
  assert.deepEqual(await f.store.listProjects(), []);
});

for (const size of [256, 512, 1024]) {
  test('cast registers a ' + size + 'px portrait with unused final IDAT bytes', async t => {
    const f = await fixture(t);
    const pixels = new PNG({ width: size, height: size });
    for (let i = 0; i < size * size; i++) {
      pixels.data[i * 4] = i % size;
      pixels.data[i * 4 + 1] = Math.floor(i / size);
      pixels.data[i * 4 + 2] = 66;
      pixels.data[i * 4 + 3] = 255;
    }
    const png = PNG.sync.write(pixels);
    const payload = png.subarray(41, -16);
    assert.equal(payload.length, png.readUInt32BE(33));
    const final = Buffer.alloc(65_536);
    assert.ok(payload.length < final.length);
    payload.copy(final);
    const source = Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', final), png.subarray(-12)]);
    f.provider.generateImage = async () => media(source, 'image/png');
    const cast = await f.request('cast/generate', { description: 'A pilot' }, 201);
    const photo = await f.app.request(cast.item.imageUrl);
    assert.equal(photo.status, 200);
    const decoded = PNG.sync.read(Buffer.from(await photo.arrayBuffer()));
    assert.deepEqual([decoded.width, decoded.height], [size, size]);
    assert.ok(decoded.data.equals(pixels.data));
  });
}

function mockRename(t: TestContext, rename: (from: string, to: string) => Promise<void>) {
  const attempt = t.mock.method(files, 'rename', rename);
  syncBuiltinESMExports();
  t.after(() => {
    attempt.mock.restore();
    syncBuiltinESMExports();
  });
  return attempt;
}

for (const format of ['png', 'jpeg', 'webp']) {
  for (const code of ['EBUSY', 'EPERM']) {
    test(`cast registers and serves a ${format} portrait after Windows ${code}`, async t => {
      const f = await fixture(t);
      // FFmpeg can always decode WebP, but its encoder is optional.
      let source = webp;
      let size = [1, 1];
      if (format !== 'webp') {
        const file = path.join(f.root, 'source.' + format);
        await exec(ffmpeg, ['-i', path.join(dir, 'ref.png'), '-frames:v', '1', file]);
        source = await readFile(file);
        size = [128, 96];
      }
      f.provider.generateImage = async () => media(source, 'image/' + format);
      const rename = files.rename;
      const attempts: string[] = [];
      let restorePlatform: () => void;
      mockRename(t, async (from, to) => {
        if (path.basename(path.dirname(from)).startsWith('.opentv-portrait-')) {
          attempts.push(from);
          if (attempts.length === 1) {
            const platform = t.mock.property(process, 'platform', 'win32');
            restorePlatform = () => platform.mock.restore();
            throw Object.assign(new Error(code), { code });
          }
          restorePlatform();
        }
        await rename(from, to);
      });
      const cast = await f.request('cast/generate', { description: 'A pilot', name: 'Pilot' }, 201);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1], attempts[0]);
      const library = await f.request('library?kind=character&q=pilot');
      assert.ok(library.items.some((item: { id: string }) => item.id === cast.item.id));
      const photo = await f.app.request(cast.item.imageUrl);
      assert.equal(photo.status, 200);
      const decoded = PNG.sync.read(Buffer.from(await photo.arrayBuffer()));
      assert.deepEqual([decoded.width, decoded.height], size);
    });
  }
}

for (const switched of [false, true]) {
  test('portrait publication stops on ' + (switched ? 'a library change' : 'a permanent rename error'), async t => {
    const { root, store } = await fixture(t);
    const output = path.join(root, 'portrait.png');
    await files.writeFile(output, 'previous');
    const failure = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const stale = new Error('library changed');
    t.mock.property(process, 'platform', 'win32');
    const attempt = mockRename(t, async () => { throw failure; });
    attempt.mock.mockImplementationOnce(async () => {
      if (switched) t.mock.method(store.library, 'assertCurrent', () => { throw stale; });
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    await assert.rejects(inLibrary(store.library, () => writePortrait('unused', output, undefined, async (_, staged) => {
      await files.writeFile(staged, image);
      return { stderr: '' };
    })), error => error === (switched ? stale : failure));
    assert.equal(attempt.mock.callCount(), switched ? 1 : 2);
    assert.equal(await readFile(output, 'utf8'), 'previous');
  });
}

function blockCleanup(t: TestContext, prefix: string) {
  const remove = files.rm;
  const blocked = new Set<string>();
  const cleanup = t.mock.method(files, 'rm', async (...args: Parameters<typeof remove>) => {
    if (path.basename(String(args[0])).startsWith(prefix)) {
      blocked.add(String(args[0]));
      throw Object.assign(new Error(String(args[0])), { code: 'EBUSY' });
    }
    return remove(...args);
  });
  const warnings = t.mock.method(console, 'warn', () => {});
  syncBuiltinESMExports();
  t.after(async () => {
    cleanup.mock.restore();
    syncBuiltinESMExports();
    for (const folder of blocked) await remove(folder, { recursive: true, force: true });
  });
  return () => {
    assert.ok(blocked.size);
    const messages = warnings.mock.calls.map(call => call.arguments.join(' ')).join('\n');
    assert.match(messages, /EBUSY/);
    for (const folder of blocked) assert.ok(!messages.includes(path.dirname(folder)));
    if (prefix === 'opentv-png-') {
      const options = cleanup.mock.calls.find(call => blocked.has(String(call.arguments[0])))?.arguments[1];
      assert.ok(options?.recursive && (options.maxRetries ?? 0) > 0);
    }
  };
}

for (const prefix of ['.opentv-portrait-', 'opentv-png-']) {
  test('a busy ' + prefix + ' directory does not orphan the saved portrait', async t => {
    const f = await fixture(t);
    f.provider.generateImage = async () => media(Buffer.concat([image, Buffer.alloc(70_000)]), 'image/png');
    const checkWarning = blockCleanup(t, prefix);
    const cast = await f.request('cast/generate', { description: 'A pilot', name: 'Pilot' }, 201);
    const library = await f.request('library?kind=character&q=pilot');
    assert.ok(library.items.some((item: { id: string }) => item.id === cast.item.id));
    const photo = await f.app.request(cast.item.imageUrl);
    assert.equal(photo.status, 200);
    const decoded = PNG.sync.read(Buffer.from(await photo.arrayBuffer()));
    assert.deepEqual([decoded.width, decoded.height], [128, 96]);
    assert.ok(decoded.data.equals(PNG.sync.read(image).data));
    checkWarning();
  });
}

test('busy PNG input cleanup preserves the decoder error', async t => {
  const input = path.join(dir, 'padded.png');
  await files.writeFile(input, Buffer.concat([image, Buffer.alloc(70_000)]));
  const checkWarning = blockCleanup(t, 'opentv-png-');
  const failure = new Error('decoder failed');
  await assert.rejects(writePortrait(input, path.join(dir, 'out.png'), 'png_pipe', async () => {
    throw failure;
  }), error => error === failure);
  checkWarning();
});

test('direct URLs stream media by MIME, reject private redirects and enforce size before saving', async t => {
  const root = await mkdtemp(path.join(dir, 'download-'));
  let calls = 0;
  t.mock.method(http, 'get', (url: URL, _opts: unknown, respond: (response: unknown) => void) => {
    calls++;
    const body = new PassThrough();
    respond(Object.assign(body, url.pathname === '/redirect' ? {
      statusCode: 302, headers: { location: 'https://127.0.0.1/secret.mp4' },
    } : { statusCode: 200, headers: { 'content-type': 'video/mp4',
      'content-length': String(url.pathname === '/large' ? MAX_UPLOAD_BYTES + 1 : video.length) } }));
    body.end(video);
    return body;
  });
  await assert.rejects(downloadVideo('http://8.8.8.8/redirect', root), { code: 'UNSAFE_URL' });
  assert.equal(calls, 1);
  await assert.rejects(downloadVideo('http://8.8.8.8/large', root), { status: 413 });
  const file = await downloadVideo('http://8.8.8.8/download?token=private', root);
  assert.deepEqual(await readFile(file), video);
});

test('mutations require a loopback host, local origin and a valid JSON or upload body', async t => {
  const f = await fixture(t);
  async function reject(headers: Record<string, string>, status: number, code: string,
    route = 'adapt/analyze', method = 'POST', body = '{}') {
    const response = await f.app.request('/api/remake/' + route, {
      method, body, headers: { host: '127.0.0.1:3000', 'content-type': 'application/json; charset=utf-8', ...headers },
    });
    assert.equal(response.status, status, JSON.stringify(headers));
    assert.equal((await response.json()).code, code);
  }
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    await reject({ host: 'localhost.example.com:8000' }, 403, 'FORBIDDEN_HOST', 'adapt/example/draft', method);
  }
  await reject({ host: '' }, 403, 'FORBIDDEN_HOST');
  await reject({ host: '[::1]:4000', origin: 'https://example.com' }, 403, 'FORBIDDEN_ORIGIN');
  await reject({ origin: 'null' }, 403, 'FORBIDDEN_ORIGIN');
  await reject({ origin: 'https://localhost:8080', 'sec-fetch-site': 'cross-site' }, 403, 'FORBIDDEN_ORIGIN');
  for (const route of ['adapt/analyze', 'adapt/lookup', 'cast/generate', 'adapt/build-workflow']) {
    await reject({ 'content-type': 'text/plain' }, 415, 'UNSUPPORTED_MEDIA_TYPE', route);
  }
  await reject({ 'content-type': 'multipart/form-data' }, 415, 'UNSUPPORTED_MEDIA_TYPE', 'adapt/draft-script');
  await reject({ 'content-type': 'multipart/form-data; boundary=foo' }, 400, 'INVALID_INPUT');
  await reject({ host: 'localhost', origin: 'http://[::1]:3900' }, 400, 'INVALID_INPUT', 'adapt/analyze', 'POST', '{');
  await reject({ origin: 'http://127.0.0.1' }, 400, 'INVALID_INPUT', 'adapt/lookup', 'POST', '{');
  assert.equal(f.images.length, 0);
  assert.deepEqual(await f.store.listProjects(), []);
});

test('standalone home streams the remake videos and uses compressed posters', async context => {
  const { service } = await fixture(context);
  for (const [id, preview] of [['sample-neon-rain', neonRain], ['sample-cyber-changan', cyberChangan]] as const) {
    assert.equal(preview.video, service.listSamples().find(sample => sample.id === id)?.videoUrl);
    const poster = await readFile(new URL(preview.poster));
    assert.equal(poster.toString('ascii', 8, 12), 'WEBP');
    assert.ok(poster.length < 200_000);
  }
});

test('desktop ships only the cover and analysis video resolved for each built-in sample', async context => {
  const { app, service } = await fixture(context);
  const samples = service.listSamples();
  assert.deepEqual(samples.map(sample => sample.id).sort(), ['sample-cyber-changan', 'sample-neon-rain']);
  const files: string[] = [];
  for (const sample of samples) {
    for (const kind of ['cover', 'video'] as const) {
      const { absPath } = service.resolveSampleMediaPath(sample.id, kind);
      const relative = path.relative(path.join(REPO_ROOT, 'examples'), absPath).split(path.sep).join('/');
      assert.match(relative, kind === 'cover' ? /^[\w-]+\/thumb-1\.webp$/ : /^[\w-]+\/final\.mp4$/);
      files.push(relative);
      const response = await app.request(kind === 'cover' ? sample.coverUrl : sample.videoUrl, {
        headers: { range: 'bytes=0-15' },
      });
      assert.equal(response.status, 206, relative);
      assert.equal(response.headers.get('content-type'), kind === 'cover' ? 'image/webp' : 'video/mp4');
      const header = Buffer.from(await response.arrayBuffer());
      if (kind === 'cover') assert.equal(header.toString('ascii', 8, 12), 'WEBP');
      else assert.equal(header.toString('ascii', 4, 8), 'ftyp');
    }
  }
  const config = parse(await readFile(path.join(REPO_ROOT, 'desktop/electron-builder.yml'), 'utf8'));
  const resources = config.extraResources.filter((entry: { from: string }) => entry.from === '../examples');
  assert.equal(resources.length, 1);
  assert.equal(resources[0].to, 'app-server/examples');
  assert.deepEqual(resources[0].filter.sort(), files.sort());
});

test('missing sample files return 404 on streaming and 422 on analysis', async t => {
  const f = await fixture(t);
  t.mock.method(f.service, 'resolveSampleMediaPath', () => ({
    absPath: path.join(f.root, 'missing.mp4'), mimeType: 'video/mp4',
  }));
  await f.request('sample-media/sample-neon-rain/video', undefined, 404);
  const failure = await f.request('adapt/analyze', { sampleId: 'sample-neon-rain' }, 422);
  assert.equal(failure.code, 'INVALID_MEDIA');
  assert.match(failure.error, /内置样片.*本地视频/);
});

test('CDN ports pass only for public HTTP destinations', async () => {
  for (const port of [80, 443, 1024, 8082, 65535]) {
    assert.equal((await resolvePublicUrl('https://8.8.8.8:' + port + '/stream')).address, '8.8.8.8');
    await assert.rejects(resolvePublicUrl('http://192.168.1.2:' + port), { code: 'UNSAFE_URL' });
  }
  for (const port of [0, 22, 25, 1023, 65536]) {
    await assert.rejects(resolvePublicUrl('http://8.8.8.8:' + port), { code: 'UNSAFE_URL' });
  }
});

test('detected cuts bound evenly subdivided long takes', async () => {
  const file = path.join(dir, 'scenes.mp4');
  await exec(ffmpeg, ['-f', 'lavfi', '-i',
    'color=black:s=64x64:r=8:d=2[a];color=white:s=64x64:r=8:d=12[b];color=black:s=64x64:r=8:d=2[c];[a][b][c]concat=n=3:v=1:a=0',
    ...await videoEncoderArgs(ffmpeg, 64, 64, 8), file]);
  const { shots } = await detectRemakeShots(file);
  assert.deepEqual(shots.map(s => s.endSec), [2, 6, 10, 14, 16]);
  assert.ok(shots.every(s => s.durationSec <= 5.5));
});

test('OpenDesign keeps longer durations unless the model advertises a restriction', () => {
  assert.equal(pickClosestDuration([], 12), 12);
  assert.equal(pickClosestDuration([], undefined, 10), 10);
  assert.equal(pickClosestDuration([4, 5, 10], 9), 10);
  assert.equal(pickClosestDuration([4, 5], 12), 5);
  assert.equal(pickClosestDuration([4, 5], 2), 4);
});
