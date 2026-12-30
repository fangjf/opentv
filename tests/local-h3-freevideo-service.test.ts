import { generateLocalImage, generateLocalVideo, listLocalVideoModelsLive } from '../server/providers/local-video.ts';
import { ProviderService } from '../server/providers/store.ts';
import errors from '../shared/local-image-errors.json' with { type: 'json' };
import { structuredTrackingError } from '../shared/tracking-error.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const SYNTHETIC_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

const SYNTHETIC_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

// Each picture travels as its own upload; a reference that repeats a frame reuses that frame's file.
const SYNTHETIC_LAST_PNG = Buffer.concat([SYNTHETIC_PNG, Buffer.from([0x01])]);
const SYNTHETIC_REFERENCE_PNG = Buffer.concat([SYNTHETIC_PNG, Buffer.from([0x02])]);

const PROMPT_ID = 'fv-prompt-1';
const IMAGE_JOB_ID = 'fv-image-1';
const IMAGE_TOKEN = 'synthetic-image-token';
const servers: http.Server[] = [];

after(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface PageServiceState {
  prompt?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
  uploads: string[];
  historyCalls: number;
  viewQueries: URLSearchParams[];
  imageJobs: Array<Record<string, unknown>>;
  imageStatusCalls: number;
  imageFailure?: string;
}

// FreeVideo 0.7+'s own page service: no ComfyUI /system_stats or /object_info, its own nodes on
// /prompt, and ComfyUI-shaped /upload/image, /history and /view.
async function startPageService(imageFailure?: string): Promise<{ baseUrl: string; state: PageServiceState }> {
  const state: PageServiceState = {
    uploads: [], historyCalls: 0, viewQueries: [], imageJobs: [], imageStatusCalls: 0, imageFailure,
  };
  const json = (res: http.ServerResponse, value: unknown) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const notFound = (res: http.ServerResponse) => {
    res.writeHead(404);
    res.end('Not found');
  };
  const readBody = (req: http.IncomingMessage) => new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/freevideo/service') {
      return json(res, { service: 'freevideo-pages', version: 'test-version', pid: 4242 });
    }
    if (req.method === 'GET' && (url.pathname === '/system_stats' || url.pathname.startsWith('/object_info'))) {
      return notFound(res);
    }
    if (req.method === 'GET' && url.pathname === '/freevideo/image-gen') {
      return json(res, {
        ready: true,
        token: IMAGE_TOKEN,
        models: [
          { id: 'minimax-h3-image', label: 'MiniMax H3 Image', available: true, ready: true, max_images: 16 },
          { id: 'qwen-image-2.1-turbo', label: 'Qwen-Image 2.1', available: true, ready: true, max_images: 4 },
          { id: 'moss-image-sft', label: 'MOSS-Image', available: true, ready: false, max_images: 0 },
        ],
      });
    }
    if (req.method === 'POST' && url.pathname === '/freevideo/image-gen/generate') {
      if (req.headers['x-freevideo-image'] !== IMAGE_TOKEN) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'reload' }));
      }
      return void readBody(req).then((body) => {
        state.imageJobs.push(JSON.parse(body.toString('utf8')) as Record<string, unknown>);
        json(res, { job: IMAGE_JOB_ID });
      });
    }
    if (req.method === 'POST' && url.pathname === '/freevideo/image-gen/status') {
      return void readBody(req).then(() => {
        state.imageStatusCalls++;
        json(res, state.imageFailure
          ? { phase: 'failed', error: state.imageFailure }
          : state.imageStatusCalls === 1
            ? { phase: 'progress', step: 1, total: 4 }
            : { phase: 'complete', file: 'freevideo-image/image-test-01.png', seconds: 2.5 });
      });
    }
    if (req.method === 'POST' && url.pathname === '/upload/image') {
      return void readBody(req).then((body) => {
        state.uploads.push(`uploaded_${state.uploads.length + 1}.png`);
        const subfolder = body.includes('freevideo-image-ref') ? 'freevideo-image-ref' : '';
        json(res, { name: state.uploads[state.uploads.length - 1], subfolder, type: 'input' });
      });
    }
    if (req.method === 'POST' && url.pathname === '/prompt') {
      return void readBody(req).then((body) => {
        state.prompt = JSON.parse(body.toString('utf8')).prompt;
        json(res, { prompt_id: PROMPT_ID, number: 1, node_errors: {} });
      });
    }
    if (req.method === 'GET' && url.pathname === `/history/${PROMPT_ID}`) {
      state.historyCalls++;
      if (state.historyCalls === 1) return json(res, {});
      return json(res, {
        [PROMPT_ID]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: {
            '1': {
              images: [{ filename: 'freevideo_0001.mp4', subfolder: 'videos', type: 'output' }],
              animated: [true],
              freevideo_summary: [{ video: 'videos/freevideo_0001.mp4' }],
            },
          },
        },
      });
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      state.viewQueries.push(url.searchParams);
      if (url.searchParams.get('subfolder') === 'freevideo-image') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(SYNTHETIC_PNG);
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.end(SYNTHETIC_MP4);
    }
    return notFound(res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, state };
}

describe('FreeVideo 0.7+ page service generation', () => {
  it('queues FreeVideo\'s own nodes and reads the video back', async () => {
    const { baseUrl, state } = await startPageService();

    const result = await generateLocalVideo({
      baseUrl,
      notes: 'engine=freevideo',
      model: 'local/minimax-h3-fl2va',
      prompt: 'Neon rain alley, heroine turns toward camera',
      image: SYNTHETIC_PNG,
      lastImage: SYNTHETIC_LAST_PNG,
      referenceImages: [SYNTHETIC_REFERENCE_PNG],
      duration: 5,
      aspectRatio: '16:9',
      resolution: '720p',
      seed: 12345,
    });

    assert.equal(result.predictionId, PROMPT_ID);
    assert.equal(result.outputs.length, 1);
    assert.equal(result.outputs[0].mimeType, 'video/mp4');
    assert.deepEqual(result.outputs[0].buffer, SYNTHETIC_MP4);
    assert.equal(state.viewQueries[0]?.get('filename'), 'freevideo_0001.mp4');
    assert.equal(state.viewQueries[0]?.get('subfolder'), 'videos');
    assert.equal(state.viewQueries[0]?.get('type'), 'output');

    const graph = state.prompt ?? {};
    const nodes = Object.entries(graph);
    const generate = nodes.filter(([, node]) => node.class_type === 'FreeVideoGenerate');
    assert.equal(generate.length, 1);
    assert.ok(nodes.every(([, node]) => ['FreeVideoGenerate', 'FreeVideoMedia'].includes(node.class_type ?? '')));

    const inputs = generate[0][1].inputs ?? {};
    assert.deepEqual(Object.keys(inputs).sort(), ['height', 'media', 'seconds', 'seed', 'text', 'width']);
    assert.equal(inputs.text, 'Neon rain alley, heroine turns toward camera');
    assert.equal(inputs.seconds, 5);
    assert.equal(inputs.seed, 12345);
    for (const side of ['width', 'height'] as const) {
      const value = inputs[side];
      assert.ok(typeof value === 'number' && Number.isInteger(value) && value >= 256 && value % 32 === 0, `${side}=${value}`);
    }

    const media = inputs.media as [string, number];
    assert.ok(Array.isArray(media) && media.length === 2 && typeof media[1] === 'number');
    const mediaNode = graph[media[0]];
    assert.equal(mediaNode?.class_type, 'FreeVideoMedia');
    const assets = JSON.parse(String(mediaNode?.inputs?.assets)) as Array<{ file: string; role: string }>;
    assert.deepEqual(assets.map((asset) => asset.role), ['first', 'last', 'reference']);
    assert.deepEqual(assets.map((asset) => asset.file), state.uploads);
    assert.equal(state.uploads.length, 3);
  });

  it('sends no media node when the request has no pictures', async () => {
    const { baseUrl, state } = await startPageService();

    await generateLocalVideo({
      baseUrl,
      notes: 'engine=freevideo',
      model: 'local/minimax-h3-fl2va',
      prompt: 'A quiet harbour at dawn',
      duration: 6,
      aspectRatio: '9:16',
      resolution: '480p',
      seed: 7,
    });

    const graph = state.prompt ?? {};
    assert.deepEqual(Object.keys(graph), ['1']);
    const inputs = graph['1']?.inputs ?? {};
    assert.ok(!('media' in inputs));
    assert.equal(inputs.seconds, 6);
    assert.equal(inputs.seed, 7);
  });

  it('lists FreeVideo\'s ready image models when the catalog refreshes', async () => {
    const { baseUrl } = await startPageService();
    const provider = {
      id: 'local-minimax-h3', kind: 'local-video' as const, name: 'Local MiniMax H3 (Free)', enabled: true,
      baseUrl, notes: 'engine=freevideo',
    };

    const models = await listLocalVideoModelsLive(provider);
    const images = models.filter((model) => model.modality === 'image');
    assert.deepEqual(images.map((model) => model.id), ['local/minimax-h3-image', 'local/qwen-image-2.1']);
    assert.deepEqual(images.map((model) => model.name), ['MiniMax H3 Image', 'Qwen-Image 2.1']);
    assert.ok(images[0]?.aliases?.includes('minimax-h3-image'));
    assert.ok(images[1]?.aliases?.includes('qwen-image-2.1'));
    assert.ok(models.some((model) => model.id === 'local/minimax-h3-fl2va'));
    assert.ok(!models.some((model) => model.id.includes('moss')));

    const root = await mkdtemp(join(tmpdir(), 'freevideo-models-'));
    const service = new ProviderService(join(root, 'config.json'));
    try {
      await service.upsertProvider(provider);
      const refreshed = await service.listModelsWithWarnings({ refresh: true, modality: 'image' });
      assert.deepEqual(refreshed.models.filter((model) => model.providerId === provider.id).map((model) => model.id).sort(),
        ['local/minimax-h3-image', 'local/qwen-image-2.1']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('generates an image through FreeVideo\'s image service and reads it back', async () => {
    const { baseUrl, state } = await startPageService();

    const result = await generateLocalImage({
      baseUrl,
      notes: 'engine=freevideo',
      model: 'local/minimax-h3-image',
      prompt: 'A still life',
      aspectRatio: '1:1',
      seed: 42,
      referenceImages: [SYNTHETIC_PNG],
    });

    assert.equal(result.predictionId, IMAGE_JOB_ID);
    assert.equal(result.outputs.length, 1);
    assert.equal(result.outputs[0]?.mimeType, 'image/png');
    assert.deepEqual(result.outputs[0]?.buffer, SYNTHETIC_PNG);

    const job = state.imageJobs[0] ?? {};
    assert.equal(job.prompt, 'A still life');
    assert.equal(job.model, 'minimax-h3-image');
    assert.equal(job.seed, 42);
    assert.equal(job.width, 2048);
    assert.equal(job.height, 2048);
    assert.deepEqual(job.images, ['freevideo-image-ref/uploaded_1.png']);
    assert.equal(state.imageStatusCalls, 2);
    assert.equal(state.prompt, undefined);

    const view = state.viewQueries.at(-1);
    assert.equal(view?.get('filename'), 'image-test-01.png');
    assert.equal(view?.get('subfolder'), 'freevideo-image');
    assert.equal(view?.get('type'), 'input');
  });

  it('sizes H3 on FreeVideo\'s 4 MP grid for a 9:16 canvas', async () => {
    const { baseUrl, state } = await startPageService();

    await generateLocalImage({
      baseUrl,
      notes: 'engine=freevideo',
      model: 'local/minimax-h3-image',
      prompt: 'A rainy neon rooftop',
      aspectRatio: '9:16',
      resolution: '4K',
    });

    const job = state.imageJobs[0] ?? {};
    assert.equal(job.width, 1536);
    assert.equal(job.height, 2752);
    const area = Number(job.width) * Number(job.height);
    assert.ok(area >= 2048 * 2048 && area <= 4096 * 4096, `area=${area}`);
    assert.ok(Math.abs(Number(job.width) / Number(job.height) - 9 / 16) < 0.01);
  });

  it('reports FreeVideo runtime failures as generation failures', async () => {
    const { baseUrl } = await startPageService('worker_exit');

    await assert.rejects(generateLocalImage({
      baseUrl,
      notes: 'engine=freevideo',
      model: 'local/minimax-h3-image',
      prompt: 'A quiet harbour',
      aspectRatio: '9:16',
    }), error => {
      assert.equal((error as { code?: string }).code, 'local_image_generation_failed');
      assert.equal((error as Error).message, errors.generation_failed['en-US']);
      assert.equal(structuredTrackingError(error), 'runtime');
      return true;
    });
  });

  it('keeps FreeVideo parameter rejections as invalid requests', async () => {
    const { baseUrl } = await startPageService('invalid_dimensions');

    await assert.rejects(generateLocalImage({
      baseUrl,
      notes: 'engine=freevideo',
      model: 'local/minimax-h3-image',
      prompt: 'A quiet harbour',
      aspectRatio: '1:1',
    }), {
      code: 'local_image_invalid_request',
      message: errors.invalid_request['en-US'],
    });
  });

  it('routes Qwen-Image 2.1 to FreeVideo\'s model id', async () => {
    const { baseUrl, state } = await startPageService();
    const root = await mkdtemp(join(tmpdir(), 'freevideo-qwen-'));
    const service = new ProviderService(join(root, 'config.json'));
    try {
      await service.upsertProvider({
        id: 'local-minimax-h3', kind: 'local-video', name: 'Local MiniMax H3 (Free)', enabled: true,
        baseUrl, notes: 'engine=freevideo',
      });

      const result = await service.generateImage({
        providerId: 'local-minimax-h3',
        model: 'local/qwen-image-2.1',
        prompt: 'A harbour at dawn',
        aspectRatio: '16:9',
      });

      assert.equal(result.outputs[0]?.mimeType, 'image/png');
      assert.equal(state.imageJobs[0]?.model, 'qwen-image-2.1-turbo');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
