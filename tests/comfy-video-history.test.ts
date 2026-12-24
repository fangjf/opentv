import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { ProviderService } from '../server/providers/store.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';

type File = { filename: string; type?: string | null; status?: number };
const source = { filename: 'source.mp4', type: 'input' };
const trim = { filename: 'trim.mp4', type: 'temp' };
const crop = { filename: 'crop.mp4', type: 'temp' };
const final = { filename: 'final.mp4', type: 'output' };
const baseUrl = 'http://127.0.0.1:8188';
const request = { model: 'local-h3', prompt: 'cut', baseUrl, notes: 'engine=comfyui' };

function history(t: TestContext, files: File[]) {
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const downloads: string[] = [];
  // Native LoadVideo, VideoTrim, VideoCrop and SaveVideo all use the images key.
  const outputs = Object.fromEntries(files.map(({ filename, type }, i) => [i, { images: [{ filename, type }] }]));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/object_info') return Response.json({ FreeVideoGenerate: {}, SaveVideo: {} });
    if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
    if (pathname === '/history/job') return Response.json({ job: { status: { completed: true }, outputs } });
    assert.equal(pathname, '/view');
    const file = files.find(f => f.filename === searchParams.get('filename'));
    assert.ok(file);
    downloads.push(file.filename);
    const bytes = file.filename.endsWith('.png') ? VALID_PNG_BUFFER : VALID_MP4_BUFFER;
    return new Response(new Uint8Array(bytes), { status: file.status ?? 200 });
  });
  return downloads;
}

it('saves only the finished ComfyUI clip to the requested path', async t => {
  const downloads = history(t, [source, trim, crop, final]);
  const dir = await mkdtemp(join(tmpdir(), 'comfy-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = join(dir, 'cut.mp4');
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: request.notes });
  const result = await service.generateVideo({
    model: request.model, prompt: request.prompt, providerId: id, requiredProviderId: id, saveToPath: saved,
  });
  assert.deepEqual(downloads, ['final.mp4']);
  assert.deepEqual(result.outputs.map(o => o.savedPath), [saved]);
  assert.deepEqual(await readFile(saved), VALID_MP4_BUFFER);
});

it('keeps saved videos in order with interleaved previews and missing output types', async t => {
  const downloads = history(t, [{ filename: 'a.mp4' }, trim, { filename: 'b.mp4', type: null }, crop]);
  const result = await generateLocalVideo({ ...request, notes: 'engine=freevideo' });
  assert.deepEqual(downloads, ['a.mp4', 'b.mp4']);
  assert.equal(result.outputs.length, 2);
});

it('falls back to both previews if no saved video downloads successfully', async t => {
  const downloads = history(t, [trim, { filename: 'frame.png' }, { ...final, status: 502 }, crop, source]);
  const result = await generateLocalVideo(request);
  assert.deepEqual(downloads, ['frame.png', 'final.mp4', 'trim.mp4', 'crop.mp4']);
  assert.equal(result.outputs.length, 2);
});

it('rejects input-only history without downloading the original video', async t => {
  const downloads = history(t, [source]);
  await assert.rejects(generateLocalVideo(request), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(downloads, []);
});
