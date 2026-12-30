import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderService } from '../server/providers/store.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { it, beforeEach, type TestContext } from 'node:test';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';
import { makeValidPng, VALID_MP3_BUFFER, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateLocalImage, generateLocalVideo } from '../server/providers/local-video.ts';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';
import { localMediaMessage } from '../web/src/i18n/local-media.ts';
import { classifyTrackingError } from '../shared/tracking-config.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';
import { gif, jpeg, localErrorPages, mkv, mov, transportStream, webm, webp } from './fixtures/local-output.ts';
import { mp4, png, setCompleteResponse, workflow, type Candidate } from './helpers/comfy-output.ts';

beforeEach(t => { if ('mock' in t) isolateLocalWorkflows(t); });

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

for (const engine of ['comfyui', 'freevideo']) {
  for (const video of [true, false]) {
    it(engine + ' only saves a complete /view range for ' + (video ? 'video' : 'image') + ' output', async t => {
      const dir = await mkdtemp(join(tmpdir(), 'comfy-range-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const filename = video ? 'clip.mp4' : 'frame.png';
      const saveToPath = join(dir, filename);
      const full = video ? VALID_MP4_BUFFER : makeValidPng(20, 40, 60);
      await writeFile(saveToPath, full);
      const item: Candidate = [filename, full.subarray(0, 32), video ? 'video/mp4' : 'image/png', 206];
      const { baseUrl } = await workflow(t, [item]);
      const providerId = 'local-minimax-h3';
      const service = new ProviderService(join(dir, 'config.json'));
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const input = { providerId, requiredProviderId: providerId, prompt: 'blue', saveToPath };
      const run = () => video ? service.generateVideo({ ...input, model: 'local-h3' })
        : service.generateImage({ ...input, model: 'local/minimax-h3-image' });
      const complete = 'bytes 0-' + (full.length - 1) + '/' + full.length;
      for (const range of ['bytes 0-31/' + full.length, undefined, 'bytes 0-31/*', 'bytes 1-32/33', complete]) {
        item[6] = { range };
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readFile(saveToPath), full);
      }
      item[1] = full;
      item[6] = { range: complete.replace('bytes 0-', 'bytes 000-') };
      await writeFile(saveToPath, 'previous');
      assert.deepEqual((await run()).outputs[0].buffer, full);
      assert.deepEqual(await readFile(saveToPath), full);
      const encoded = gzipSync(full);
      item[1] = gzipSync(full.subarray(0, 32));
      item[6] = { range: 'bytes 0-' + (encoded.length - 1) + '/' + encoded.length, gzip: true, chunked: true };
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await readFile(saveToPath), full);
      item[1] = encoded;
      for (const range of ['bytes 0-31/' + encoded.length, 'bytes 0-31/32', 'bytes 1-32/33']) {
        item[6] = { range, gzip: true };
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await readFile(saveToPath), full);
      }
    });

    it(engine + ' prefers a complete compressed ' + (video ? 'clip' : 'frame') + ' over its preview', async t => {
      const full = video ? VALID_MP4_BUFFER : makeValidPng(20, 40, 60);
      const preview = video ? Buffer.concat([full, Buffer.from('0000000866726565', 'hex')]) : makeValidPng(0, 0, 255);
      const body = gzipSync(full);
      const ext = video ? '.mp4' : '.png';
      const type = video ? 'video/mp4' : 'image/png';
      const range = 'bytes 0-' + (body.length - 1) + '/' + body.length;
      const item: Candidate = ['final' + ext, body, type, 206, 'output'];
      const opts = await workflow(t, [item, ['preview' + ext, preview, type, 200, 'temp']]);
      const generate = video ? generateLocalVideo : generateLocalImage;
      for (const chunked of [false, true]) {
        item[6] = { range, gzip: true, chunked };
        const result = await generate({ ...opts, notes: 'engine=' + engine });
        assert.deepEqual(result.outputs.map(output => output.buffer), [full]);
      }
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

it('keeps saved images in batch order and falls back to previews only when no saved image succeeds', async t => {
  const files: Candidate[] = [
    ['small.png', png, 'image/png', 200, 'temp'],
    ['first.png', png, 'image/png', 200, 'output'],
    ['crop.png', png, 'image/png', 200, 'temp'],
    ['second.png', png],
  ];
  const names = async (candidates: Candidate[]) => {
    const result = await generateLocalImage(await workflow(t, candidates));
    return result.outputs.map(o => new URL(o.sourceUrl!).searchParams.get('filename'));
  };
  assert.deepEqual(await names(files), ['first.png', 'second.png']);
  assert.deepEqual(await names([files[0], files[2]]), ['small.png', 'crop.png']);
  assert.deepEqual(await names([files[0], ['missing.png', png, 'image/png', 404]]), ['small.png']);
});

it('never downloads a ComfyUI input as the result of an image edit', async t => {
  const input: Candidate = ['reference.png', png, 'image/png', 200, 'input'];
  const preview: Candidate = ['preview.png', png, 'image/png', 200, 'temp'];
  let downloads = 0;
  const view = () => { downloads++; };
  await assert.rejects(generateLocalImage(await workflow(t, [input], view)), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.equal(downloads, 0);
  const result = await generateLocalImage(await workflow(t, [input, preview], view));
  assert.equal(downloads, 1);
  assert.equal(new URL(result.outputs[0].sourceUrl!).searchParams.get('filename'), 'preview.png');
});

it('preserves legacy image and video formats without specific MIME headers', async t => {
  const formats: [string, string, Buffer][] = [
    ['a.jpg', 'image/jpeg', jpeg], ['b.jpeg', 'image/jpeg', jpeg],
    ['c.webp', 'image/webp', webp], ['d.gif', 'image/gif', gif],
    ['e.mov', 'video/quicktime', mov], ['f.webm', 'video/webm', webm],
  ];
  const opts = await workflow(t, formats.map(([name, , bytes]) => [name, bytes]));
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
    ['d', mkv, 'VIDEO/X-MATROSKA; version=1'],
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

async function checkFailedMiddle(
  file: Candidate, types: string[], run: () => Promise<unknown>, saved: () => Promise<Buffer[]>, previous: Buffer[],
) {
  const [, original, mime] = file;
  for (const type of types) {
    for (const body of localErrorPages) {
      file[1] = body;
      file[2] = type;
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID', message: 'Local generation completed without usable output' });
      assert.deepEqual(await saved(), previous);
    }
  }
  file[1] = original;
  file[2] = mime;
}

it('keeps a saved frame when ComfyUI returns documents and still accepts a valid preview', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-still-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saveToPath = join(dir, 'frame.png');
  await writeFile(saveToPath, png);
  const files: Candidate[] = [
    ['frame.png', Buffer.from('<html>private-detail</html>'), 'image/png'],
    ['preview.png', Buffer.from('{"error":"private-detail"}'), 'application/octet-stream', 200, 'temp'],
  ];
  const { baseUrl, notes } = await workflow(t, files);
  const service = new ProviderService(join(dir, 'config.json'));
  const providerId = 'local-minimax-h3';
  await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes });
  await assert.rejects(service.generateImage({
    providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath,
  }), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(await readFile(saveToPath), png);
  files[1][1] = png;
  const result = await generateLocalImage({ baseUrl, notes: 'engine=freevideo', model: 'local/minimax-h3-image', prompt: 'blue' });
  assert.deepEqual(result.outputs.map(o => o.buffer), [png]);
});

for (const engine of ['comfyui', 'freevideo']) for (const [format, mime] of [
  [undefined, undefined], [undefined, 'application/octet-stream'],
  ['image/png', undefined], ['image/png', 'application/octet-stream'], ['text/plain', 'image/png'],
  [undefined, 'video/mp4'], [undefined, 'audio/mpeg'],
  ['audio/mpeg', undefined], ['audio/mpeg', 'audio/mpeg'], ['video/h264-mkv', 'application/octet-stream'],
]) {
  it(`${engine} keeps all saved frames when the middle image is an error without an extension (history ${format}, header ${mime})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-text-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
    const previous = paths.map((_, i) => makeValidPng(0, 0, i + 1));
    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const frames = paths.map((_, i) => makeValidPng(i + 1, 0, 0));
    const files: Candidate[] = frames.map((frame, i) => [i + '.png', frame, 'image/png']);
    const latent = Buffer.concat([Buffer.from([0x40, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('{"latent_tensor":{}}')]);
    files[1] = ['unlabelled', frames[1], mime, 200, 'output', format];
    files.splice(2, 0, ['stream', transportStream(188)], ['bluray', transportStream(192)]);
    files.push(['ComfyUI_00001_.latent', latent, 'application/octet-stream']);
    const { baseUrl } = await workflow(t, files);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateImage({
      providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath: paths[0],
    });
    const saved = () => Promise.all(paths.map(path => readFile(path)));
    for (const body of [...localErrorPages, Buffer.from('503 unavailable'), Buffer.alloc(0)]) {
      files[1][1] = body;
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await saved(), previous);
    }
    files[1][1] = frames[1];
    await run();
    assert.deepEqual(await saved(), frames);
  });
}

for (const [engine, type, slot] of [
  ['comfyui', 'output', 1], ['freevideo', 'output', 0], ['freevideo', 'output', 1],
  ['comfyui', 'temp', 1], ['freevideo', 'temp', 1],
] as const) {
  it(engine + ' leaves all saved frames intact when a failed image would shift the ' + type + ' batch at slot ' + slot, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-batch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].map(name => join(dir, name));
    const previous = paths.map((_, i) => makeValidPng(0, 0, i + 1));
    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const frames = paths.map((_, i) => makeValidPng(i + 1, 0, 0));
    const files: Candidate[] = frames.map((frame, i) => [i + '.png', frame, 'image/png', 200, type]);
    if (engine === 'freevideo') files[slot] = ['unlabelled', frames[slot], 'application/octet-stream', 200, type, 'application/octet-stream'];
    if (type === 'output') files.push(['preview.png', png, 'image/png', 200, 'temp']);
    const { baseUrl } = await workflow(t, files);
    const service = new ProviderService(join(dir, 'config.json'));
    const providerId = 'local-minimax-h3';
    await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
      baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateImage({
      providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath: paths[0],
    });
    const saved = () => Promise.all(paths.map(path => readFile(path)));
    if (slot === 1 && type === 'output') {
      await checkFailedMiddle(files[slot], ['image/png', 'text/plain'], run, saved, previous);
    }
    for (const body of ['<html>private-detail</html>', '{"error":"private-detail"}']) {
      files[slot][1] = Buffer.from(body);
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await saved(), previous);
    }
    files[slot][1] = frames[slot].subarray(0, 32);
    files[slot][3] = 206;
    files[slot][6] = { range: 'bytes 0-31/' + frames[slot].length };
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await saved(), previous);
    files[slot][6] = undefined;
    files[slot][1] = frames[slot];
    files[slot][3] = 502;
    await assert.rejects(run(), /HTTP 502/);
    assert.deepEqual(await saved(), previous);
    files[slot][3] = 200;
    await run();
    assert.deepEqual(await saved(), frames);
  });
}

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' uses a preview when the saved file contains an encoded error page', async t => {
    const output: Candidate = ['image.png', png, 'image/png'];
    const opts = await workflow(t, [output, ['preview.png', png, 'image/png', 200, 'temp']]);
    for (const page of localErrorPages) {
      output[1] = page;
      const result = await generateLocalImage({ ...opts, notes: 'engine=' + engine });
      assert.deepEqual(result.outputs.map(o => o.buffer), [png]);
    }
  });

  for (const extra of [
    ['metadata.json', Buffer.from('{"seed":42}'), 'application/json'],
    ['caption.TXT', Buffer.alloc(0), 'text/plain', 404],
    ['clip.mkv', Buffer.alloc(0), undefined, 404, 'output', 'video/h264-mkv'],
    ['extra.MKV', Buffer.alloc(0), undefined, 404],
    ['clip.AVI', Buffer.alloc(0), undefined, 502],
    ['sound.wav', Buffer.alloc(0), undefined, 404],
    ['movie', Buffer.alloc(0), undefined, 404, 'output', 'video/h264-mkv'],
    ['sound', Buffer.alloc(0), undefined, 502, 'output', 'audio/flac'],
    ['track', Buffer.from('RIFF\x24\0\0\0WAVEfmt ', 'latin1'), 'audio/wav'],
    ['song', Buffer.from('ID3\x04\0\0', 'latin1'), 'audio/mpeg'],
    ['voice', Buffer.from('ffe318c4', 'hex'), 'audio/mpeg', 200, 'output', 'audio/mpeg'],
    ['surround', Buffer.from('0b77a1b2', 'hex'), 'audio/ac3'],
    ['score', Buffer.from('3026b2758e66cf11', 'hex'), 'audio/x-ms-wma'],
    ['render', mp4, 'video/mp4'],
    ['render', mkv, 'application/octet-stream'],
    ['ComfyUI_00001_.latent', Buffer.alloc(0), undefined, 404],
    ['mask.npy', Buffer.from('\x93NUMPY\x01\0', 'latin1'), 'application/octet-stream'],
  ] satisfies Candidate[]) {
    it(engine + ' saves the PNG alongside ' + extra[0], async t => {
      const dir = await mkdtemp(join(tmpdir(), 'comfy-sidecar-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const saveToPath = join(dir, 'frame.png');
      const frame = makeValidPng(0, 255, 0);
      const { baseUrl } = await workflow(t, [extra, ['frame.png', frame, 'image/png']]);
      const service = new ProviderService(join(dir, 'config.json'));
      const providerId = 'local-minimax-h3';
      await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
        baseUrl, notes: 'engine=' + engine });
      const result = await service.generateImage({
        providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath,
      });
      assert.deepEqual(result.outputs.map(output => output.savedPath), [saveToPath]);
      assert.deepEqual(await readFile(saveToPath), frame);
    });
  }
}

for (const [name, format] of [['still.gif'], ['still.mpg', 'image/png'], ['unknown']] as const) {
  it('keeps a failed ' + name + ' in the image batch', async t => {
    await assert.rejects(generateLocalImage(await workflow(t, [
      ['first.png', png], [name, Buffer.alloc(0), undefined, 502, 'output', format], ['last.png', png],
    ])), /HTTP 502/);
  });
}

it('keeps a genuine GIF even if history labels it as video', async t => {
  const result = await generateLocalImage(await workflow(t, [
    ['still.gif', gif, 'video/mp4', 200, 'output', 'video/h264-mp4'],
  ]));
  assert.deepEqual(result.outputs.map(output => output.mimeType), ['image/gif']);
});

async function mixedImageBatch(t: TestContext, engine: string, type: string, middle: Candidate, count: number) {
  const dir = await mkdtemp(join(tmpdir(), 'mixed-output-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = ['frame.png', 'frame-2.png', 'frame-3.png'].slice(0, count).map(name => join(dir, name));
  const names = /２/.test(middle[0]) ? ['img１.png', 'img３.png']
    : middle[0].startsWith('frame') ? ['frame_00001.png', 'frame_00003.png'] : ['first.png', 'last.png'];
  const first: Candidate = [names[0], makeValidPng(21), 'image/png', 200, type];
  const last: Candidate = [names[1], makeValidPng(42), 'image/png', 200, type];
  const other: Candidate = type === 'output'
    ? ['preview.png', makeValidPng(99), 'image/png', 200, 'temp']
    : ['expired.png', Buffer.alloc(0), undefined, 404, 'output'];
  const { baseUrl } = await workflow(t, [other, first, middle, last]);
  const service = new ProviderService(join(dir, 'config.json'));
  const providerId = 'local-minimax-h3';
  await service.upsertProvider({ id: providerId, kind: 'local-video', name: 'Test', enabled: true,
    baseUrl, notes: 'engine=' + engine });
  const run = (saveToPath = paths[0]) => service.generateImage({
    providerId, model: 'local/minimax-h3-image', prompt: 'blue', saveToPath,
  });
  const saved = () => Promise.all(paths.map(file => readFile(file)));
  return { first, last, paths, run, saved };
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const type of ['output', 'temp']) {
    for (const format of ['video/gif', 'video/', 'video/h264-mp4']) {
      it(`${engine} preserves the middle ${type} GIF labelled ${format} until a complete retry`, async t => {
        const middle: Candidate = ['middle.GIF', gif, 'video/mp4', 200, type, format];
        const { first, last, paths, run, saved } = await mixedImageBatch(t, engine, type, middle, 3);
        const previous = [first[1], gif, last[1]];
        await run();
        assert.deepEqual(await saved(), previous);
        first[1] = makeValidPng(3);
        last[1] = makeValidPng(4);
        for (const status of [404, 502, 'disconnect'] as const) {
          middle[3] = status;
          await assert.rejects(run(), typeof status === 'number' ? new RegExp('HTTP ' + status) : TypeError);
          assert.deepEqual(await saved(), previous);
        }
        middle[3] = 200;
        middle[1] = VALID_MP4_BUFFER;
        middle[6] = { cutAt: 32 };
        await assert.rejects(run(), TypeError);
        assert.deepEqual(await saved(), previous);
        middle[6] = undefined;
        for (const body of [Buffer.alloc(0), Buffer.from('Bad gateway'), mp4, VALID_MP3_BUFFER]) {
          middle[1] = body;
          await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await saved(), previous);
        }
        const retry = Buffer.from(gif);
        retry[16] = 0; // Change the second palette entry.
        middle[1] = retry;
        assert.deepEqual((await run()).outputs.map(output => output.savedPath), paths);
        assert.deepEqual(await saved(), [first[1], retry, last[1]]);
      });
    }
    for (const [name, mime, format] of [['clip.gif', 'video/mp4', 'video/h264-mp4'], ['clip.GIF', 'application/octet-stream']]) {
      it(`${engine} returns both ${type} frames around the movie ${name} but does not number files`, async t => {
        const { first, last, run, saved } = await mixedImageBatch(t, engine, type, [name, VALID_MP4_BUFFER, mime, 200, type, format], 2);
        assert.deepEqual((await run('')).outputs.map(output => output.buffer), [first[1], last[1]]);
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        await assert.rejects(saved(), { code: 'ENOENT' });
      });
    }
    const extras: Candidate[] = [];
    for (const ext of ['mpg', 'mpeg', 'ts', 'm2ts', 'AIFF', 'wma', 'wmv', 'flv']) {
      extras.push(['aux.' + ext, Buffer.alloc(0), undefined, 404, type]);
    }
    for (const extra of extras) {
      it(engine + ' keeps both ' + type + ' frames in order around ' + extra[0], async t => {
        const { first, last, paths, run, saved } = await mixedImageBatch(t, engine, type, extra, 2);
        const frames = [first[1], last[1]];
        const result = await run();
        assert.deepEqual(result.outputs.map(output => output.savedPath), paths);
        assert.deepEqual(await saved(), frames);
        first[3] = 502;
        await assert.rejects(run(), /HTTP 502/);
        assert.deepEqual(await saved(), frames);
        first[3] = 200;
        extra[1] = Buffer.from('Bad gateway');
        extra[2] = 'image/png';
        extra[3] = 200;
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await saved(), frames);
      });
    }
  }
}
// The box structure is whole, but the picture data is not there.
const zeroedMovie = Buffer.from(VALID_MP4_BUFFER);
zeroedMovie.fill(0, zeroedMovie.indexOf('mdat') + 4);
for (const engine of ['comfyui', 'freevideo']) {
  for (const [name, [filename, body, mime, format]] of Object.entries({
    'a movie in a numbered series': ['frame_00002.gif', VALID_MP4_BUFFER, 'video/mp4', 'video/h264-mp4'],
    'a movie in a series with fullwidth numbers': ['img２.gif', VALID_MP4_BUFFER, 'video/mp4', 'video/h264-mp4'],
    'a movie in a series with uneven separators': ['frame-0002_.gif', VALID_MP4_BUFFER, 'video/mp4', 'video/h264-mp4'],
    'a movie labelled video/gif in the history': ['middle.gif', VALID_MP4_BUFFER, 'video/mp4', 'video/gif'],
    'a movie labelled as a GIF in the history': ['middle.gif', VALID_MP4_BUFFER, 'video/mp4', 'image/gif'],
    'a movie labelled as a GIF by the server': ['middle.gif', VALID_MP4_BUFFER, 'image/gif', undefined],
    'a complete movie under the same label': ['middle.GIF', VALID_MP4_BUFFER, 'video/mp4', 'video/h264-mp4'],
    'a movie without pictures': ['middle.gif', zeroedMovie, 'video/mp4', 'video/h264-mp4'],
  } satisfies Record<string, [string, Buffer, string, string | undefined]>)) {
    it(`${engine} keeps all saved files when ${name} replaces the middle one`, async t => {
      const middle: Candidate = [filename, gif, 'image/gif', 200, 'output', format];
      const { first, last, run, saved } = await mixedImageBatch(t, engine, 'output', middle, 3);
      const previous = [first[1], gif, last[1]];
      await run();
      assert.deepEqual(await saved(), previous);
      first[1] = makeValidPng(3);
      last[1] = makeValidPng(4);
      middle[1] = body;
      middle[2] = mime;
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await saved(), previous);
    });
  }
}

it('saves both pictures when an extra movie shares its name with a sidecar', async t => {
  const frames = [makeValidPng(1), makeValidPng(2)];
  const result = await generateLocalImage(await workflow(t, [
    ['first.png', frames[0], 'image/png'], ['clip_001.gif', VALID_MP4_BUFFER, 'video/mp4', 200, 'output', 'video/h264-mp4'],
    ['clip_001.json', Buffer.from('{}'), 'application/json'], ['last.png', frames[1], 'image/png'],
  ]));
  assert.deepEqual(result.outputs.map(output => output.buffer), frames);
});

it('keeps the slot of a movie that cannot be checked without FFprobe', async t => {
  const tools = await resolveMediaBinaries(); // the shared cached result
  const { ffprobe } = tools;
  t.after(() => { tools.ffprobe = ffprobe; });
  tools.ffprobe = undefined;
  await assert.rejects(generateLocalImage(await workflow(t, [
    ['first.png', png], ['clip.gif', VALID_MP4_BUFFER, 'video/mp4', 200, 'output', 'video/h264-mp4'], ['last.png', png],
  ])), { code: 'LOCAL_OUTPUT_INVALID' });
});

it('uses a complete preview batch when all saved images fail and previews include sidecars', async t => {
  const frames = [makeValidPng(1), makeValidPng(2)];
  const result = await generateLocalImage(await workflow(t, [
    ['failed.png', Buffer.from('{"error":true}'), 'image/png', 200, 'output'],
    ['first.png', frames[0], 'image/png', 200, 'temp'],
    ['metadata.json', Buffer.from('{"seed":42}'), 'application/json', 200, 'temp'],
    ['caption.txt', Buffer.alloc(0), 'text/plain', 404, 'temp'],
    ['mix.opus', Buffer.alloc(0), undefined, 404, 'temp'],
    ['render', Buffer.alloc(0), undefined, 502, 'temp', 'video/h264-mkv'],
    ['second.png', frames[1], 'image/png', 200, 'temp'],
  ]));
  assert.deepEqual(result.outputs.map(output => output.buffer), frames);
});

it('retains SVG image outputs with an XML declaration', async t => {
  const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>');
  const result = await generateLocalImage(await workflow(t, [['art.svg', svg, 'image/svg+xml']]));
  assert.deepEqual(result.outputs.map(o => o.buffer), [svg]);
});

it('keeps the previous clip when a ComfyUI video download returns an error document', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-video-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saveToPath = join(dir, 'take.mp4');
  await writeFile(saveToPath, mp4);
  const files: Candidate[] = [
    ['clip.mp4', Buffer.from('<html>private-detail</html>'), 'application/octet-stream'],
    ['other.mp4', Buffer.from('{"error":"private-detail"}'), 'video/mp4'],
  ];
  const { baseUrl, notes } = await workflow(t, files);
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes });
  await assert.rejects(service.generateVideo({
    model: 'local-h3', prompt: 'blue', providerId: id, requiredProviderId: id, saveToPath,
  }), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(await readFile(saveToPath), mp4);
  files[1][1] = mp4;
  const retry = () => generateLocalVideo({ baseUrl, notes, model: 'local-h3', prompt: 'blue' });
  await assert.rejects(retry(), { code: 'LOCAL_OUTPUT_INVALID' });
  files[0][1] = mp4;
  assert.deepEqual((await retry()).outputs.map(o => o.buffer), [mp4, mp4]);
});

async function savedClipBatch(t: TestContext, engine: string, status: number, type: Candidate[4]) {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-clips-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
  // A one-byte payload in an MP4 free box distinguishes each valid take.
  const clip = (id: number) => Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000966726565', 'hex'), Buffer.from([id])]);
  const previous = paths.map((_, i) => clip(i));
  const clips = paths.map((_, i) => clip(i + 10));
  await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
  const files: Candidate[] = clips.map((body, i) => [i + '.mp4', body, 'video/mp4', status, type]);
  const { baseUrl } = await workflow(t, files);
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=' + engine });
  const run = () => service.generateVideo({
    model: 'local-h3', prompt: 'blue', providerId: id, requiredProviderId: id, saveToPath: paths[0],
  });
  const saved = () => Promise.all(paths.map(path => readFile(path)));
  return { paths, previous, clips, files, run, saved };
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const type of [undefined, null, 'output']) {
    for (const status of [200, 206]) {
      it(`${engine} leaves all saved clips intact when one of them is an error page (type ${type}, HTTP ${status})`, async t => {
        const { paths, previous, clips, files, run, saved } = await savedClipBatch(t, engine, status, type);
        for (const slot of [0, 1]) {
          for (const [body, mime] of [
            [Buffer.from('<html>private-detail</html>'), 'text/html'],
            [Buffer.from('\x1b[31mError reading file\x1b[0m'), 'video/mp4'],
            [Buffer.from('Bad gateway\0', 'utf16le'), 'video/mp4'],
            [Buffer.from('Bad gateway\0', 'utf16le').swap16(), 'text/plain'],
            ...['text/plain', 'video/mp4', 'application/octet-stream', undefined].map(mime => [Buffer.from('Bad gateway'), mime] as const),
            [Buffer.from('Passerelle défaillante', 'utf16le'), 'text/plain; charset=utf-16le'],
            [Buffer.from('\ufeffBad gateway', 'utf16le'), 'video/mp4'],
            [Buffer.from('\ufeffBad gateway', 'utf16le').swap16(), undefined],
          ] as const) {
            files[slot] = [slot + '.mp4', body, mime, status, type];
            setCompleteResponse(files, status);
            await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
            assert.deepEqual(await saved(), previous);
          }
          files[slot] = [slot + '.mp4', clips[slot], 'video/mp4', status, type];
        }
        setCompleteResponse(files, status);
        await run();
        assert.deepEqual(await saved(), clips);
        // An empty placeholder has no valid byte range. Keep the other two clips at their original status.
        files[0] = ['0.mp4', Buffer.alloc(0), 'video/mp4', 200, type];
        const result = await run();
        assert.deepEqual(result.outputs.map(o => o.savedPath), paths.slice(0, 2));
        assert.deepEqual(await saved(), [clips[1], clips[2], clips[2]]);
      });
    }
  }
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const status of [204, 205]) {
    for (const slot of [0, 1]) {
      it(`${engine} preserves all takes on HTTP ${status} at slot ${slot} and saves a complete retry`, async t => {
        const { previous, clips, files, run, saved } = await savedClipBatch(t, engine, 200, 'output');
        const valid = files[slot];
        files[slot] = [valid[0], Buffer.alloc(0), undefined, status, 'output'];
        await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await saved(), previous);
        files[slot] = valid;
        await run();
        assert.deepEqual(await saved(), clips);
      });
    }
  }
}

it('does not substitute a preview when the saved clip explicitly has no content', async t => {
  await assert.rejects(generateLocalVideo(await workflow(t, [
    ['clip.mp4', Buffer.alloc(0), 'video/mp4', 204, 'output'],
    ['preview.mp4', VALID_MP4_BUFFER, 'video/mp4', 200, 'temp'],
  ])), { code: 'LOCAL_OUTPUT_INVALID' });
});

it('keeps a clip next to a container it cannot recognize', async t => {
  // mkvmerge writes short sizes, so the start of the file can have no zero byte.
  for (const head of ['1a45dfa3010000000000001f', '1a45dfa39f']) {
    const mkv = Buffer.concat([Buffer.from(head + '4286810142f7810142f2810442f381084282886d6174726f736b61', 'hex'), Buffer.alloc(600, 0xec)]);
    const result = await generateLocalVideo(await workflow(t, [['clip.mp4', mp4], ['copy.mkv', mkv, 'application/octet-stream']]));
    assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
  }
});

it('rejects a text response with a video MIME type for a file without an extension', async t => {
  await assert.rejects(generateLocalVideo(await workflow(t, [
    ['clip.mp4', mp4], ['render', Buffer.from('Bad gateway'), 'video/mp4'],
  ])), { code: 'LOCAL_OUTPUT_INVALID' });
});

it('keeps a usable FreeVideo preview when the saved clip contains a JSON error', async t => {
  const opts = await workflow(t, [
    ['clip.mp4', Buffer.from('{"error":"private-detail"}')],
    ['preview.mp4', mp4, 'video/mp4', 200, 'temp'],
  ]);
  const result = await generateLocalVideo({ ...opts, notes: 'engine=freevideo' });
  assert.deepEqual(result.outputs.map(o => o.buffer), [mp4]);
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

for (const [engine, generate, code] of [
  ['comfyui', generateLocalVideo, 'local_video_backend_response'],
  ['freevideo', generateLocalImage, 'local_image_backend_response'],
] as const) {
  it(engine + ' rejects unusable prompt replies before announcing or polling a job', async t => {
    const calls: string[] = [], progress: string[] = [];
    let reply = '';
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/object_info') return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
      calls.push(req.url!);
      if (req.url === '/prompt') return res.end(reply);
      res.writeHead(403).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const invalidIds = [{}, ['private-input'], true, 0, -1, 1.5, '', '  ', '.', '..', '\ud800'];
    for (reply of [...invalidIds.map(prompt_id => JSON.stringify({ prompt_id })),
      '<html>private-input</html>', 'null', '{}', '']) {
      calls.length = progress.length = 0;
      await assert.rejects(generate({
        baseUrl, notes: 'engine=' + engine, model: 'local-h3', prompt: 'blue',
        onProgress: message => { progress.push(message); },
      }), error => {
        assert.deepEqual(calls, ['/prompt']);
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /private-input/);
        assert.equal(localDiagnostics(engine, error, true).local_failure_source, 'backend_response');
        return 'code' in error && error.code === code;
      });
      assert.ok(!progress.some(message => message.includes('Queued') || message.includes('private-input')));
    }
  });
}

it('retains numeric job IDs and accepts node warnings alongside a usable prompt ID', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/prompt') return Response.json({ prompt_id: 42, node_errors: { 9: {} } });
    if (path === '/history/42') return Response.json({ 42: { outputs: { 1: { images: [{ filename: 'out.png' }] } } } });
    assert.equal(path, '/view');
    return new Response(png);
  });
  const result = await generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' });
  assert.equal(result.predictionId, '42');
  assert.deepEqual(calls, ['/prompt', '/history/42', '/view']);
});

it('preserves cancellation while reading a successful prompt response', async t => {
  const controller = new AbortController();
  const response = new Response();
  t.mock.method(response, 'json', async () => {
    controller.abort();
    controller.signal.throwIfAborted();
  });
  t.mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(generateLocalImage({
    notes: 'engine=freevideo', model: 'local-h3', prompt: 'blue', signal: controller.signal,
  }), error => error === controller.signal.reason);
});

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

for (const [engine, generate] of [['comfyui', generateLocalVideo], ['freevideo', generateLocalImage]] as const) {
  it(engine + ' reports the failing node without copying inputs or tracebacks into the canvas error', async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/object_info') return Response.json({});
      // ComfyUI can accept a prompt even when another output failed validation.
      if (path === '/prompt') return Response.json({ prompt_id: 'private-job', node_errors: { 7: { errors: [] } } });
      assert.equal(path, '/history/private-job');
      return Response.json({ 'private-job': {
        status: { status_str: 'error', messages: [
          ['execution_start', { prompt_id: 'private-job' }],
          ['execution_error', {
            node_id: '402', exception_message: 'private-exception', traceback: ['private-trace'],
            current_inputs: { text: ['private-prompt API key is missing'] },
          }],
        ] },
        outputs: { 2: { images: [{ filename: 'partial.png' }] } },
      } });
    });
    await assert.rejects(generate({ notes: 'engine=' + engine, model: 'local-h3', prompt: 'blue' }), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-|API key/i);
      assert.match(error.message, /^#402 · Local generation failed/);
      assert.equal(classifyTrackingError(error), 'runtime');
      assert.equal(operationFailure(error), undefined);
      assert.equal(localDiagnostics(engine, error, true).local_failure_source, 'backend_response');
      const messages = new Set<string>();
      for (const locale of ['en-US', 'zh-CN', 'ja-JP', 'ko-KR'] as const) {
        const displayed = formatUserError(error.message, locale, { context: 'node' });
        assert.equal(displayed, localMediaMessage(error.message, locale));
        assert.match(displayed, /^#402 · /);
        messages.add(displayed);
      }
      assert.equal(messages.size, 4);
      return true;
    });
    assert.deepEqual(calls.filter(path => path !== '/object_info'), ['/prompt', '/history/private-job']);
  });
}

for (const [status, body, prefix] of [
  [400, { error: { type: 'prompt_outputs_failed_validation', details: 'private-input API key is missing' },
    node_errors: { 42: { errors: [{ extra_info: { received_value: 'private-input' } }] } } }, '#42 · '],
  [400, { error: { type: 'missing_node_type', extra_info: { node_id: '17' } }, node_errors: {} }, '#17 · '],
  [422, { error: { message: 'private-input' }, node_errors: ['private-id'] }, 'HTTP 422'],
  [422, { error: { extra_info: { node_id: '' } }, node_errors: { 402: {} } }, '#402 · '],
  [400, { error: { extra_info: { node_id: 'private-id' } }, node_errors: { 'private-id': {}, '041': {} } }, '#041 · '],
  [200, { node_errors: { 1429: {} } }, '#1429 · '],
  [200, { error: { extra_info: { node_id: 0 } }, node_errors: { 401: {} } }, '#0 · '],
  [200, { error: { message: 'private-text' }, node_errors: { 'private-id': {} } }, 'Local H3 rejected'],
] as const) {
  it(`reports rejected video prompts without echoing inputs (HTTP ${status}, ${prefix.trim()})`, async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/object_info')) return Response.json({});
      calls.push(new URL(url).pathname);
      return Response.json(body, { status });
    });
    await assert.rejects(generateLocalVideo({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'test' }), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-|API key/i);
      assert.ok(error.message.startsWith(prefix));
      assert.equal(classifyTrackingError(error), 'validation');
      assert.deepEqual(operationFailure(error), { status: 400, code: 'local_video_invalid_request' });
      const detail = localDiagnostics('comfyui', error, true);
      assert.equal(detail.local_failure_source, 'invalid_request');
      assert.equal(detail.http_status, status === 200 ? undefined : status);
      assert.match(formatUserError(error.message, 'zh-CN', { context: 'node' }), /本地 H3 拒绝/);
      return true;
    });
    assert.deepEqual(calls, ['/prompt']);
  });
}

for (const [status, category] of [[401, 'auth'], [402, 'runtime'], [403, 'auth'], [429, 'rate_limit'], [500, 'server_error']] as const) {
  it('cancels a non-validation prompt response without reading it, HTTP ' + status, async t => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const response = new Response(body, { status });
    const json = t.mock.method(response, 'json', async () => assert.fail('unexpected JSON read'));
    t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/object_info') ? Response.json({}) : response);
    await assert.rejects(generateLocalVideo({ notes: 'engine=freevideo', model: 'local-h3', prompt: 'test' }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp('HTTP ' + status));
      assert.equal(localDiagnostics('freevideo', error, true).http_status, status);
      assert.equal(classifyTrackingError(error), category);
      return true;
    });
    assert.equal(json.mock.callCount(), 0);
    assert.equal(cancelled, true);
  });
}

it('preserves cancellation while reading a rejected ComfyUI prompt', async t => {
  const controller = new AbortController();
  const response = new Response(null, { status: 422 });
  t.mock.method(response, 'json', async () => {
    controller.abort(new Error('cancelled by caller'));
    throw new DOMException('interrupted read', 'AbortError');
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/object_info') ? Response.json({}) : response);
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local-h3', prompt: 'test', signal: controller.signal,
  }), error => controller.signal.aborted && error === controller.signal.reason);
});

it('ignores malformed validation JSON without leaking the response', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith('/object_info')
    ? Response.json({}) : new Response('private-response', { status: 400 }));
  await assert.rejects(generateLocalVideo({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'test' }), error => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /private-|#/);
    assert.equal(classifyTrackingError(error), 'validation');
    return true;
  });
});

it('reports a failed history entry before downloading any partial outputs', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'job' });
    assert.ok(url.endsWith('/history/job'));
    return Response.json({ job: {
      status: { status_str: 'failed', messages: ['private detail', ['execution_error', { node_id: 'private-id' }]] },
      outputs: { 2: { images: [{ filename: 'partial.png' }] } },
    } });
  });
  await assert.rejects(
    generateLocalImage({ notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Local generation failed/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    },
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
