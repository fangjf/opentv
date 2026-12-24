import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { downloadImagineArtOutput, generateImagineArtMedia, listImagineArtModels, prepareImagineArtInput } from '../server/providers/imagineart.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('ImagineArt provider', () => {
  it('lists image and video models from the catalog', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      seen.push(String(url));
      assert.equal(init.headers.Authorization, 'Bearer test-key');
      return jsonResponse({
        status: 'success',
        data: [
          { id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }, { name: 'aspect_ratio' }] },
          { id: 'imagineart-frame-1.0', type: 'video', inputs: [{ name: 'image_url', required: true }, { name: 'audio_url', required: true }, { name: 'resolution', required: true }, { name: 'prompt' }] },
          { id: 'some-audio', type: 'audio', inputs: [] },
        ],
        pagination: { has_more: false, next_cursor: null },
      });
    }) as typeof fetch;
    const models = await listImagineArtModels({ apiKey: 'test-key', forceRefresh: true });
    assert.deepEqual(models.map((m) => [m.id, m.modality, m.providerKind]), [
      ['imagineart:imagineart-2.0', 'image', 'imagineart'],
      ['imagineart:imagineart-frame-1.0', 'video', 'imagineart'],
    ]);
    assert.match(seen[0], /^https:\/\/api\.imagine\.art\/v1\/models\?limit=100$/);
  });

  it('submits an image generation, filters unknown inputs, and polls to completion', async () => {
    const calls: Array<{ url: string; body?: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: String(url), body });
      if (String(url).endsWith('/models?limit=100')) {
        return jsonResponse({ data: [{ id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }, { name: 'aspect_ratio' }] }], pagination: { has_more: false } });
      }
      if (String(url).endsWith('/image/generate')) {
        return jsonResponse({ status: 'success', data: { id: 'gen-1', status: 'pending' } }, 202);
      }
      return jsonResponse({ status: 'success', data: { id: 'gen-1', status: 'completed', images: [{ url: 'https://cdn.example/a.png' }] } });
    }) as typeof fetch;
    await listImagineArtModels({ apiKey: 'test-key', forceRefresh: true });
    const result = await generateImagineArtMedia({
      apiKey: 'test-key', model: 'imagineart:imagineart-2.0', modality: 'image',
      prompt: 'a cat', extraParams: { aspect_ratio: '16:9', bogus: true }, pollMs: 1,
    });
    assert.deepEqual(result, { urls: ['https://cdn.example/a.png'], predictionId: 'gen-1' });
    const submit = calls.find((c) => c.url.endsWith('/image/generate'));
    assert.deepEqual(submit?.body, { model: 'imagineart-2.0', input: { prompt: 'a cat', aspect_ratio: '16:9' } });
  });

  it('fails closed when the catalog cannot load, and tells loaded-no-inputs apart', async () => {
    let posts = 0;
    const failing = (async (url: any) => {
      if (String(url).includes('/generate')) posts += 1;
      return jsonResponse({ message: 'boom' }, 500);
    }) as typeof fetch;
    await assert.rejects(
      generateImagineArtMedia({
        apiKey: 'fail-key', model: 'imagineart:partner-edit-1', modality: 'image',
        prompt: 'make it blue', image: 'https://cdn.example/ref.png', pollMs: 1, fetcher: failing,
      }),
      /catalog could not be loaded.*nothing was submitted/,
    );
    assert.equal(posts, 0);

    // Loaded catalog: a model with no inputs rejects media explicitly, and
    // a model missing from the catalog is not treated as unchecked.
    const bare = (async () => jsonResponse({
      data: [{ id: 'bare-1', type: 'image', inputs: [] }],
      pagination: { has_more: false },
    })) as typeof fetch;
    await listImagineArtModels({ apiKey: 'bare-key', fetcher: bare, forceRefresh: true });
    await assert.rejects(
      prepareImagineArtInput({
        apiKey: 'bare-key', model: 'bare-1', modality: 'image', prompt: 'x',
        image: 'https://cdn.example/ref.png', fetcher: bare,
      }),
      /does not accept reference images/,
    );
    assert.deepEqual(
      await prepareImagineArtInput({
        apiKey: 'bare-key', model: 'bare-1', modality: 'image', prompt: 'x', fetcher: bare,
      }),
      {},
    );
    await assert.rejects(
      prepareImagineArtInput({
        apiKey: 'bare-key', model: 'not-listed-1', modality: 'image', prompt: 'x', fetcher: bare,
      }),
      /not in the loaded catalog/,
    );
  });

  it('dedupes reference images and never overwrites an extraParams image_url', async () => {
    const fetcher = (async () => jsonResponse({
      data: [
        { id: 'edit-single', type: 'image', inputs: [
          { name: 'prompt', required: true }, { name: 'image_url', kind: 'url' }] },
        { id: 'edit-list', type: 'image', inputs: [
          { name: 'prompt', required: true }, { name: 'image_urls', kind: 'url_list' }] },
      ],
      pagination: { has_more: false },
    })) as typeof fetch;
    await listImagineArtModels({ apiKey: 'dedupe-key', fetcher, forceRefresh: true });
    const a = 'https://cdn.example/a.png';
    const b = 'https://cdn.example/b.png';
    // A distinct extraParams image plus a reference cannot fit image_url.
    await assert.rejects(
      prepareImagineArtInput({
        apiKey: 'dedupe-key', model: 'edit-single', modality: 'image', prompt: 'x',
        images: [a], extraParams: { image_url: b }, fetcher,
      }),
      /does not accept 2 reference images/,
    );
    // The same URL supplied three ways counts once.
    assert.deepEqual(
      await prepareImagineArtInput({
        apiKey: 'dedupe-key', model: 'edit-single', modality: 'image', prompt: 'x',
        images: [a, a], extraParams: { image_url: a }, fetcher,
      }),
      { prompt: 'x', image_url: a },
    );
    assert.deepEqual(
      await prepareImagineArtInput({
        apiKey: 'dedupe-key', model: 'edit-list', modality: 'image', prompt: 'x',
        images: [a, a, b], fetcher,
      }),
      { prompt: 'x', image_urls: [a, b] },
    );
  });

  it('expires and caps cached schemas, and previews do not write them', async () => {
    const catalog = (async () => jsonResponse({
      data: [{ id: 'edit-1', type: 'image', inputs: [
        { name: 'prompt', required: true }, { name: 'image_url', kind: 'url' }] }],
      pagination: { has_more: false },
    })) as typeof fetch;
    const offline = (async () => { throw new Error('offline'); }) as typeof fetch;
    const prepare = (apiKey: string) => prepareImagineArtInput({
      apiKey, model: 'edit-1', modality: 'image', prompt: 'x', fetcher: offline,
    });

    await listImagineArtModels({ apiKey: 'preview-key', fetcher: catalog, preview: true });
    await assert.rejects(prepare('preview-key'), /catalog could not be loaded/);

    for (let i = 0; i < 12; i++) {
      await listImagineArtModels({ apiKey: `cap-key-${i}`, fetcher: catalog, forceRefresh: true });
    }
    await assert.rejects(prepare('cap-key-0'), /catalog could not be loaded/);
    assert.deepEqual(await prepare('cap-key-11'), { prompt: 'x' });

    await listImagineArtModels({ apiKey: 'expiry-key', fetcher: catalog, forceRefresh: true });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 16 * 60_000;
      await assert.rejects(prepare('expiry-key'), /catalog could not be loaded/);
    } finally {
      Date.now = realNow;
    }
  });

  it('names missing required inputs for the avatar video model', async () => {
    globalThis.fetch = (async () => jsonResponse({
      data: [{ id: 'imagineart-frame-1.0', type: 'video', inputs: [{ name: 'image_url', required: true }, { name: 'audio_url', required: true }, { name: 'resolution', required: true }, { name: 'prompt' }] }],
      pagination: { has_more: false },
    })) as typeof fetch;
    await listImagineArtModels({ apiKey: 'test-key', forceRefresh: true });
    await assert.rejects(
      generateImagineArtMedia({ apiKey: 'test-key', model: 'imagineart-frame-1.0', modality: 'video', prompt: 'hi', pollMs: 1 }),
      /requires input\(s\): image_url, audio_url, resolution/,
    );
  });

  it('caches the catalog, honors forceRefresh and preview, and never returns a partial page', async () => {
    let calls = 0;
    const fetcher = (async (url: any) => {
      calls += 1;
      if (String(url).includes('cursor=next')) return jsonResponse({ message: 'boom' }, 500);
      return jsonResponse({
        data: [{ id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] }],
        pagination: { has_more: true, next_cursor: 'next' },
      });
    }) as typeof fetch;
    // Page 2 fails: no partial catalog, and nothing cached from it.
    assert.deepEqual(await listImagineArtModels({ apiKey: 'cache-key', fetcher }), []);
    assert.equal(calls, 2);

    const ok = (async () => {
      calls += 1;
      return jsonResponse({
        data: [{ id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] }],
        pagination: { has_more: false },
      });
    }) as typeof fetch;
    assert.equal((await listImagineArtModels({ apiKey: 'cache-key', fetcher: ok })).length, 1);
    const afterFirst = calls;
    assert.equal((await listImagineArtModels({ apiKey: 'cache-key', fetcher: ok })).length, 1);
    assert.equal(calls, afterFirst); // TTL cache hit
    await listImagineArtModels({ apiKey: 'cache-key', fetcher: ok, forceRefresh: true });
    assert.equal(calls, afterFirst + 1);
    await listImagineArtModels({ apiKey: 'cache-key', fetcher: ok, preview: true });
    assert.equal(calls, afterFirst + 2);
  });

  it('forwards canvas parameters in catalog form and maps edit models to image_urls', async () => {
    const calls: Array<{ url: string; body?: any }> = [];
    const fetcher = (async (url: any, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: String(url), body });
      if (String(url).endsWith('/models?limit=100')) {
        return jsonResponse({
          data: [
            { id: 'edit-1', type: 'image', inputs: [
              { name: 'prompt', required: true },
              { name: 'image_urls', kind: 'url_list', required: true },
              { name: 'aspect_ratio', kind: 'enum', values: ['16:9', '9:16'] },
              { name: 'resolution', kind: 'enum', values: ['1K', '2K'] },
            ] },
            { id: 'vid-1', type: 'video', inputs: [
              { name: 'prompt', required: true },
              { name: 'image_url', kind: 'url' },
              { name: 'end_image_url', kind: 'url' },
              { name: 'duration', kind: 'enum', values: ['5', '10'] },
              { name: 'resolution', kind: 'enum', values: ['720P', '1080P'] },
              { name: 'generate_audio', kind: 'bool' },
            ] },
          ],
          pagination: { has_more: false },
        });
      }
      if (String(url).includes('/generate')) {
        return jsonResponse({ data: { id: 'gen-3', status: 'pending' } }, 202);
      }
      return jsonResponse({ data: { id: 'gen-3', status: 'completed', images: [{ url: 'https://cdn.example/c.png' }], videos: [{ url: 'https://cdn.example/c.mp4' }] } });
    }) as typeof fetch;
    await listImagineArtModels({ apiKey: 'canvas-key', fetcher, forceRefresh: true });
    await generateImagineArtMedia({
      apiKey: 'canvas-key', model: 'edit-1', modality: 'image', prompt: 'edit',
      image: 'https://cdn.example/ref.png', aspectRatio: '16:9', resolution: '2k', pollMs: 1, fetcher,
    });
    await generateImagineArtMedia({
      apiKey: 'canvas-key', model: 'vid-1', modality: 'video', prompt: 'move',
      image: 'https://cdn.example/first.png', lastImage: 'https://cdn.example/last.png',
      duration: 5, resolution: '720p', generateAudio: true, pollMs: 1, fetcher,
    });
    const submits = calls.filter((c) => c.url.includes('/generate'));
    assert.deepEqual(submits[0].body.input, {
      prompt: 'edit', aspect_ratio: '16:9', resolution: '2K',
      image_urls: ['https://cdn.example/ref.png'],
    });
    assert.deepEqual(submits[1].body.input, {
      prompt: 'move', resolution: '720P', duration: '5', generate_audio: true,
      image_url: 'https://cdn.example/first.png', end_image_url: 'https://cdn.example/last.png',
    });
  });

  it('rejects local reference media instead of silently dropping it', async () => {
    for (const image of ['/tmp/ref.png', 'data:image/png;base64,AAAA', Buffer.from('x')]) {
      await assert.rejects(
        generateImagineArtMedia({ apiKey: 'k', model: 'imagineart-2.0-edit', modality: 'image', prompt: 'x', image }),
        /Local files and data: URIs are not supported/,
      );
    }
  });

  it('treats cancelled and expired as terminal and truncates upstream errors', async () => {
    const catalog = () => jsonResponse({
      data: [{ id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] }],
      pagination: { has_more: false },
    });
    for (const status of ['cancelled', 'canceled', 'error', 'expired']) {
      const fetcher = (async (url: any) => String(url).endsWith('/models?limit=100')
        ? catalog()
        : String(url).includes('/generate')
          ? jsonResponse({ data: { id: 'gen-4', status: 'pending' } }, 202)
          : jsonResponse({ data: { id: 'gen-4', status } })) as typeof fetch;
      await assert.rejects(
        generateImagineArtMedia({ apiKey: 'k', model: 'imagineart-2.0', modality: 'image', prompt: 'x', pollMs: 1, fetcher }),
        new RegExp(`generation ${status}`),
      );
    }
    const fetcher = (async (url: any) => String(url).endsWith('/models?limit=100')
      ? catalog()
      : new Response('x'.repeat(1000), { status: 400 })) as typeof fetch;
    await assert.rejects(
      generateImagineArtMedia({ apiKey: 'k', model: 'imagineart-2.0', modality: 'image', prompt: 'x', fetcher }),
      (error: Error) => error.message.length < 400,
    );
    const pollFetcher = (async (url: any) => String(url).endsWith('/models?limit=100')
      ? catalog()
      : String(url).includes('/generate')
        ? jsonResponse({ data: { id: 'gen-5', status: 'pending' } }, 202)
        : new Response('<html>nope</html>', { status: 200 })) as typeof fetch;
    await assert.rejects(
      generateImagineArtMedia({ apiKey: 'k', model: 'imagineart-2.0', modality: 'image', prompt: 'x', pollMs: 1, fetcher: pollFetcher }),
      /non-JSON/,
    );
  });

  it('ProviderService reads an older config without ImagineArt and rejects text/audio up front', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opentv-imagineart-'));
    try {
      const configPath = join(root, 'config.json');
      // Config written before ImagineArt existed.
      await writeFile(configPath, JSON.stringify({ providers: [
        { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: true, baseUrl: 'https://queue.fal.run' },
      ] }));
      const service = new ProviderService(configPath, null as any);
      const providers = await service.listProviders();
      const imagine = providers.find((p) => p.id === 'imagineart');
      assert.ok(imagine, 'default ImagineArt provider appears for older configs');
      assert.equal(imagine.defaultVideoModel, undefined);
      // Text/audio are rejected by preflight, before any dispatch hook runs.
      let dispatched = false;
      const beforeDispatch = async () => { dispatched = true; };
      await assert.rejects(
        service.generateAudio({ model: 'imagineart:imagineart-2.0', providerId: 'imagineart', prompt: 'hi', beforeDispatch }),
        /does not support audio/i,
      );
      await assert.rejects(
        service.generateText({
          model: 'imagineart:imagineart-2.0', providerId: 'imagineart',
          messages: [{ role: 'user', content: 'hi' }], beforeDispatch,
        }),
        /does not support text/i,
      );
      assert.equal(dispatched, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('forwards every reference, rejects unsupported media with zero POSTs, and validates before dispatch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opentv-imagineart-'));
    try {
      const configPath = join(root, 'config.json');
      await writeFile(configPath, JSON.stringify({ providers: [
        { id: 'imagineart', kind: 'imagineart', name: 'ImagineArt', enabled: true,
          baseUrl: 'https://api.imagine.art/v1', apiKey: 'svc-key' },
      ] }));
      const posts: Array<{ url: string; body: any }> = [];
      globalThis.fetch = (async (url: any, init: any) => {
        const href = String(url);
        if (href.endsWith('/models?limit=100')) {
          return jsonResponse({ data: [
            { id: 'edit-1', type: 'image', inputs: [
              { name: 'prompt', required: true }, { name: 'image_urls', kind: 'url_list', required: true }] },
            { id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] },
            { id: 'vid-1', type: 'video', inputs: [
              { name: 'prompt', required: true }, { name: 'image_url', kind: 'url' }] },
            { id: 'imagineart-frame-1.0', type: 'video', inputs: [
              { name: 'prompt' }, { name: 'image_url', required: true },
              { name: 'audio_url', required: true }, { name: 'resolution', required: true }] },
          ], pagination: { has_more: false } });
        }
        if (href.includes('/generate')) {
          posts.push({ url: href, body: JSON.parse(init.body) });
          return jsonResponse({ data: { id: 'gen-9', status: 'pending' } }, 202);
        }
        if (href.includes('/generations/')) {
          return jsonResponse({ data: { id: 'gen-9', status: 'completed',
            images: [{ url: 'https://cdn.example/out.png' }] } });
        }
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200, headers: { 'Content-Type': 'image/png' },
        });
      }) as typeof fetch;
      const service = new ProviderService(configPath, null as any);
      const refs = ['https://cdn.example/a.png', 'https://cdn.example/b.png'];
      await service.generateImage({
        model: 'imagineart:edit-1', providerId: 'imagineart', prompt: 'merge', referenceImages: refs,
      });
      assert.deepEqual(posts[0].body.input.image_urls, refs);

      // Prompt-only model with a reference, video last frame the model does
      // not accept, and the avatar model missing audio_url: all rejected
      // before the dispatch hook, with no generation POST.
      let dispatched = 0;
      const beforeDispatch = async () => { dispatched += 1; };
      await assert.rejects(service.generateImage({
        model: 'imagineart:imagineart-2.0', providerId: 'imagineart', prompt: 'x',
        referenceImages: [refs[0]], beforeDispatch,
      }), /does not accept reference images/);
      await assert.rejects(service.generateVideo({
        model: 'imagineart:vid-1', providerId: 'imagineart', prompt: 'x',
        image: refs[0], lastImage: refs[1], beforeDispatch,
      }), /does not accept a last frame/);
      await assert.rejects(service.generateVideo({
        model: 'imagineart:imagineart-frame-1.0', providerId: 'imagineart', prompt: 'x',
        image: refs[0], resolution: '720p', beforeDispatch,
      }), /requires input\(s\): audio_url/);
      assert.equal(dispatched, 0);
      assert.equal(posts.length, 1);

      // Workflow preflight rejects an ImagineArt text-to-speech node.
      const adapter = createWorkflowProviderAdapter(service);
      await assert.rejects(adapter.validateMediaBindings([{
        id: 'voice', type: 'audio', position: { x: 0, y: 0 },
        data: { label: 'Voice', nodeType: 'audio', status: 'idle',
          model: 'imagineart:imagineart-2.0', providerId: 'imagineart', mode: 'text-to-speech' },
      } as any]), /does not support audio/i);

      // Local canvas media is rejected in preflight, before earlier paid
      // nodes run; a public HTTPS reference passes.
      const imageNode = {
        id: 'img', type: 'image', position: { x: 0, y: 0 },
        data: { label: 'Edit', nodeType: 'image', status: 'idle',
          model: 'imagineart:edit-1', providerId: 'imagineart', mode: 'image-to-image' },
      } as any;
      await assert.rejects(adapter.validateMediaBindings([imageNode], undefined, new Map([
        ['img', { mode: 'image-to-image', hasReferenceImages: true, imagePaths: ['/tmp/ref.png'] }],
      ])), /public https:\/\/ URLs/);
      const videoNode = {
        id: 'vid', type: 'video', position: { x: 0, y: 0 },
        data: { label: 'Clip', nodeType: 'video', status: 'idle',
          model: 'imagineart:vid-1', providerId: 'imagineart', mode: 'image-to-video' },
      } as any;
      await assert.rejects(adapter.validateMediaBindings([videoNode], undefined, new Map([
        ['vid', { mode: 'image-to-video', videoInputs: {
          image: 'assets/first.png', referenceImages: [],
        } }],
      ])), /public https:\/\/ URLs/);
      await adapter.validateMediaBindings([imageNode], undefined, new Map([
        ['img', { mode: 'image-to-image', hasReferenceImages: true,
          imagePaths: ['https://cdn.example/ref.png'] }],
      ]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('never resubmits an image after a poll timeout or a non-https output', async () => {
    let posts = 0;
    let polls = 0;
    const fetcher = (async (url: any, init: any) => {
      const href = String(url);
      if (href.endsWith('/models?limit=100')) {
        assert.equal(init.redirect, 'manual');
        return jsonResponse({
          data: [{ id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] }],
          pagination: { has_more: false },
        });
      }
      if (href.endsWith('/image/generate')) {
        posts += 1;
        assert.equal(init.redirect, 'error');
        return jsonResponse({ data: { id: 'gen-timeout', status: 'pending' } }, 202);
      }
      polls += 1;
      if (polls <= 20) return jsonResponse({ data: { id: 'gen-timeout', status: 'pending' } });
      if (polls === 21) {
        return jsonResponse({ data: { id: 'gen-timeout', status: 'completed', images: [{ url: 'http://cdn.example/a.png' }] } });
      }
      return jsonResponse({ data: { id: 'gen-timeout', status: 'completed', images: [{ url: 'https://cdn.example/a.png' }] } });
    }) as typeof fetch;
    const opts = {
      apiKey: 'timeout-key', model: 'imagineart-2.0', modality: 'image' as const, prompt: 'x',
      providerId: 'imagineart', idempotencyKey: 'image-timeout-1', pollMs: 1, fetcher,
    };
    await assert.rejects(generateImagineArtMedia({ ...opts, timeoutMs: 5 }), /generation gen-timeout timed out.*may already have been charged.*check your ImagineArt account first/);
    assert.equal(posts, 1);
    // The retry polls the same generation; an http output is refused, and
    // the next retry still checks that generation instead of billing anew.
    await assert.rejects(generateImagineArtMedia(opts), /without a usable https output/);
    const result = await generateImagineArtMedia(opts);
    assert.deepEqual(result.urls, ['https://cdn.example/a.png']);
    assert.equal(posts, 1);
  });

  it('separates definite rejection from unknown submission results and sanitizes errors', async () => {
    const catalog = () => jsonResponse({
      data: [{ id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] }],
      pagination: { has_more: false },
    });
    // Definite 400: dispatch is released, the same key may submit again,
    // and the upstream detail reaches the user without key, URL or path.
    let posts = 0;
    let rejected = 0;
    const definite = (async (url: any) => {
      const href = String(url);
      if (href.endsWith('/models?limit=100')) return catalog();
      if (href.endsWith('/image/generate')) {
        posts += 1;
        return posts === 1
          ? jsonResponse({ message: 'bad input Bearer secret-key https://api.imagine.art/v1/image/generate?x=1 /home/me/file.png' }, 400)
          : jsonResponse({ data: { id: 'gen-retry', status: 'pending' } }, 202);
      }
      return jsonResponse({ data: { id: 'gen-retry', status: 'completed', images: [{ url: 'https://cdn.example/r.png' }] } });
    }) as typeof fetch;
    const definiteOpts = {
      apiKey: 'secret-key', model: 'imagineart-2.0', modality: 'image' as const, prompt: 'x',
      providerId: 'imagineart', idempotencyKey: 'image-definite-1', pollMs: 1, fetcher: definite,
      onDispatchRejected: () => { rejected += 1; },
    };
    await assert.rejects(generateImagineArtMedia(definiteOpts), (error: Error) => {
      assert.match(error.message, /submit error \(400\)/);
      assert.doesNotMatch(error.message, /secret-key|x=1|\/home\/me/);
      return true;
    });
    assert.equal(rejected, 1);
    await generateImagineArtMedia(definiteOpts);
    assert.equal(posts, 2);

    // 408/409/5xx, a dropped connection and a success without an ID may
    // already have billed a job: no dispatch release, no second POST.
    const unknowns: Array<(post: number) => Promise<Response>> = [
      async () => jsonResponse({ message: 'slow Bearer secret-key' }, 408),
      async () => jsonResponse({ message: 'conflict' }, 409),
      async () => jsonResponse({ message: 'upstream Bearer secret-key' }, 503),
      async () => { throw new Error('socket reset Bearer secret-key'); },
      async () => jsonResponse({ data: { status: 'pending' } }, 202),
    ];
    for (const [index, respond] of unknowns.entries()) {
      let unknownPosts = 0;
      let unknownRejected = 0;
      const fetcher = (async (url: any) => {
        const href = String(url);
        if (href.endsWith('/models?limit=100')) return catalog();
        unknownPosts += 1;
        return respond(unknownPosts);
      }) as typeof fetch;
      const opts = {
        apiKey: `unknown-key-${index}`, model: 'imagineart-2.0', modality: 'image' as const, prompt: 'x',
        providerId: 'imagineart', idempotencyKey: `image-unknown-${index}`, pollMs: 1, fetcher,
        onDispatchRejected: () => { unknownRejected += 1; },
      };
      await assert.rejects(generateImagineArtMedia(opts), (error: Error) => {
        assert.match(error.message, /submission result is unknown/);
        assert.doesNotMatch(error.message, /secret-key/);
        return true;
      });
      await assert.rejects(generateImagineArtMedia(opts), /outcome unknown/);
      assert.equal(unknownPosts, 1);
      assert.equal(unknownRejected, 0);
    }

    // Catalog failures are sanitized before they reach the user too.
    const catalogFail = (async () => jsonResponse(
      { message: 'down Bearer catalog-secret https://api.imagine.art/v1/models' }, 500,
    )) as typeof fetch;
    await assert.rejects(
      generateImagineArtMedia({
        apiKey: 'catalog-secret', model: 'imagineart-2.0', modality: 'image', prompt: 'x', fetcher: catalogFail,
      }),
      (error: Error) => {
        assert.match(error.message, /catalog could not be loaded/);
        assert.doesNotMatch(error.message, /catalog-secret|\/v1\/models/);
        return true;
      },
    );
  });

  it('counts one submission across failed downloads and recovers the ordered video', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opentv-imagineart-'));
    try {
      const configPath = join(root, 'config.json');
      await writeFile(configPath, JSON.stringify({ providers: [
        { id: 'imagineart', kind: 'imagineart', name: 'ImagineArt', enabled: true,
          baseUrl: 'https://api.imagine.art/v1', apiKey: 'svc-key-retry' },
      ] }));
      let imagePosts = 0;
      let videoPosts = 0;
      let imageDownloads = 0;
      let videoDownloads = 0;
      globalThis.fetch = (async (url: any, init: any) => {
        const href = String(url);
        if (href.endsWith('/models?limit=100')) {
          return jsonResponse({ data: [
            { id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] },
            { id: 'vid-1', type: 'video', inputs: [{ name: 'prompt', required: true }] },
          ], pagination: { has_more: false } });
        }
        if (href.endsWith('/image/generate')) {
          imagePosts += 1;
          assert.equal(init.redirect, 'error');
          return jsonResponse({ data: { id: 'gen-img', status: 'pending' } }, 202);
        }
        if (href.endsWith('/video/generate')) {
          videoPosts += 1;
          assert.equal(init.redirect, 'error');
          return jsonResponse({ data: { id: 'gen-vid', status: 'pending' } }, 202);
        }
        if (href.includes('/generations/gen-img/status')) {
          return jsonResponse({ data: { id: 'gen-img', status: 'completed', images: [{ url: 'https://cdn.example/out.png?sig=1' }] } });
        }
        if (href.includes('/generations/gen-vid/status')) {
          return jsonResponse({ data: { id: 'gen-vid', status: 'completed', videos: [{ url: 'https://cdn.example/out.mp4?sig=1' }] } });
        }
        assert.equal(init.redirect, 'error');
        if (href.startsWith('https://cdn.example/out.png')) {
          imageDownloads += 1;
          return imageDownloads === 1
            ? jsonResponse({ message: 'gone Bearer svc-key-retry https://cdn.example/out.png?sig=1' }, 500)
            : new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } });
        }
        videoDownloads += 1;
        return videoDownloads === 1
          ? jsonResponse({ message: 'gone Bearer svc-key-retry https://cdn.example/out.mp4?sig=1' }, 500)
          : new Response(new Uint8Array([0, 0, 0, 24]), { headers: { 'Content-Type': 'video/mp4' } });
      }) as typeof fetch;
      const service = new ProviderService(configPath, null as any);

      const imageReq = {
        model: 'imagineart:imagineart-2.0', providerId: 'imagineart', prompt: 'cat',
        idempotencyKey: 'svc-image-1',
      };
      await assert.rejects(service.generateImage(imageReq), (error: Error) => {
        assert.match(error.message, /download failed \(HTTP 500\)/);
        assert.doesNotMatch(error.message, /svc-key-retry|sig=1/);
        return true;
      });
      const image = await service.generateImage(imageReq);
      assert.equal(image.outputs.length, 1);
      assert.equal(imagePosts, 1);

      const receipts: any[] = [];
      let videoRejected = 0;
      const videoReq = {
        model: 'imagineart:vid-1', providerId: 'imagineart', prompt: 'move',
        idempotencyKey: 'svc-video-1',
        onReceipt: async (receipt: any) => { receipts.push(receipt); },
        onDispatchRejected: () => { videoRejected += 1; },
      };
      await assert.rejects(service.generateVideo(videoReq), /download failed \(HTTP 500\)/);
      const video = await service.generateVideo(videoReq);
      assert.equal(video.outputs.length, 1);
      assert.equal(videoPosts, 1);
      assert.equal(videoRejected, 0);
      assert.ok(receipts.some((r) => r.status === 'pending' && r.compatible?.protocol === 'imagineart-video'));
      assert.ok(receipts.some((r) => r.status === 'succeeded' && r.taskId === 'gen-vid'));

      // Recovery looks the ordered video up again for a fresh signed URL;
      // it never submits a new generation.
      const receipt = receipts.find((r) => r.status === 'succeeded');
      const updates: string[] = [];
      const recovered = await service.recoverVideo({
        id: 'order-1', taskId: receipt.taskId, accountHash: receipt.accountHash,
        compatible: receipt.compatible, status: 'pending', canvasId: 'canvas-1', nodeId: 'node-1',
        take: { modelId: 'imagineart:vid-1', providerId: 'imagineart' },
      } as any, async (status: string) => { updates.push(status); });
      assert.ok(recovered && recovered.length > 0);
      assert.deepEqual(updates, ['succeeded']);
      assert.equal(videoPosts, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('honors the selected ImagineArt connection regardless of provider order', () => {
    const builtIn = { id: 'imagineart', kind: 'imagineart', name: 'ImagineArt', enabled: false, hasApiKey: false };
    const custom = { id: 'custom-imagine', kind: 'imagineart', name: 'Custom ImagineArt', enabled: true, hasApiKey: true };
    const account = { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true };
    const node = { id: 'img', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Image', nodeType: 'image', status: 'idle',
        model: 'imagineart:imagineart-2.0', providerId: 'custom-imagine', mode: 'text-to-image' } } as any;
    for (const providers of [[account, builtIn, custom], [account, custom, builtIn]]) {
      const result = evaluateCanvasNodeAvailability({
        node, models: [], providers: providers as any,
        accountStatus: { signedIn: true } as any,
        modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
      });
      assert.equal(result.ready, true, result.ready ? 'ready' : result.reason);
    }
    // Selecting the disabled built-in stays blocked even when a configured
    // custom connection exists, in either order.
    const configuredBuiltIn = { ...builtIn, enabled: true, hasApiKey: true };
    const disabledCustom = { ...custom, enabled: false, hasApiKey: false };
    const selectedDisabled = { ...node, data: { ...node.data, providerId: 'custom-imagine' } };
    for (const providers of [
      [account, configuredBuiltIn, disabledCustom],
      [account, disabledCustom, configuredBuiltIn],
    ]) {
      const result = evaluateCanvasNodeAvailability({
        node: selectedDisabled, models: [], providers: providers as any,
        accountStatus: { signedIn: true } as any,
        modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
      });
      assert.equal(result.ready, false);
    }
  });

  it('does not recount first/last frames as references, and surfaces a 401 on test', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opentv-imagineart-'));
    try {
      const configPath = join(root, 'config.json');
      await writeFile(configPath, JSON.stringify({ providers: [
        { id: 'imagineart', kind: 'imagineart', name: 'ImagineArt', enabled: true,
          baseUrl: 'https://api.imagine.art/v1', apiKey: 'frame-key' },
      ] }));
      const posts: Array<{ url: string; body: any }> = [];
      globalThis.fetch = (async (url: any, init: any) => {
        const href = String(url);
        if (href.endsWith('/models?limit=100')) {
          return jsonResponse({ data: [{ id: 'vid-frame', type: 'video', inputs: [
            { name: 'prompt', required: true }, { name: 'image_url', kind: 'url' },
            { name: 'end_image_url', kind: 'url' }] }], pagination: { has_more: false } });
        }
        if (href.includes('/generate')) {
          posts.push({ url: href, body: JSON.parse(init.body) });
          return jsonResponse({ data: { id: 'gen-frame', status: 'pending' } }, 202);
        }
        if (href.includes('/generations/')) {
          return jsonResponse({ data: { id: 'gen-frame', status: 'completed',
            videos: [{ url: 'https://cdn.example/out.mp4' }] } });
        }
        return new Response(new Uint8Array([0, 1, 2]), {
          status: 200, headers: { 'Content-Type': 'video/mp4' },
        });
      }) as typeof fetch;
      const service = new ProviderService(configPath, null as any);
      const first = 'https://cdn.example/first.png';
      const last = 'https://cdn.example/last.png';
      let dispatched = 0;
      await service.generateVideo({
        model: 'imagineart:vid-frame', providerId: 'imagineart', prompt: 'move',
        image: first, lastImage: last, referenceImages: [first, last],
        beforeDispatch: async () => { dispatched += 1; },
      });
      assert.deepEqual(posts[0].body.input, { prompt: 'move', image_url: first, end_image_url: last });
      assert.equal(dispatched, 1);

      // A cancelled run submits nothing and is not marked dispatched.
      const cancelled = new AbortController();
      cancelled.abort();
      await assert.rejects(service.generateVideo({
        model: 'imagineart:vid-frame', providerId: 'imagineart', prompt: 'move',
        image: first, lastImage: last, referenceImages: [first, last], signal: cancelled.signal,
        beforeDispatch: async () => { dispatched += 1; },
      }));
      assert.equal(dispatched, 1);
      assert.equal(posts.length, 1);

      // A wrong key is a failed test with the HTTP error, not "0 models".
      globalThis.fetch = (async () => jsonResponse({ message: 'invalid api key' }, 401)) as typeof fetch;
      const tested = await service.testProvider('imagineart');
      assert.equal(tested.ok, false);
      assert.match(tested.message, /401/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('releases dispatch when cancelled during catalog load or inside beforeDispatch', async () => {
    for (const modality of ['video', 'image'] as const) {
      // Abort while GET /models is pending: no POST, dispatch released.
      let posts = 0; let rejected = 0; let dispatched = 0;
      const pending = (async (url: any, init: any) => {
        if (String(url).includes('/generate')) posts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      }) as typeof fetch;
      const controller = new AbortController();
      const cancelled = generateImagineArtMedia({
        apiKey: `cancel-${modality}-key`, model: modality === 'video' ? 'vid-1' : 'imagineart-2.0',
        modality, prompt: 'x', signal: controller.signal, fetcher: pending, pollMs: 1,
        beforeDispatch: async () => { dispatched += 1; },
        onDispatchRejected: () => { rejected += 1; },
      }, modality === 'video' ? new Map() : undefined);
      controller.abort();
      await assert.rejects(cancelled);
      assert.equal(posts, 0); assert.equal(dispatched, 0); assert.equal(rejected, 1);

      // Abort inside beforeDispatch: no POST, dispatch released.
      const catalog = (async (url: any) => {
        if (String(url).includes('/generate')) posts += 1;
        return jsonResponse({ data: [
          { id: 'imagineart-2.0', type: 'image', inputs: [{ name: 'prompt', required: true }] },
          { id: 'vid-1', type: 'video', inputs: [{ name: 'prompt', required: true }] },
        ], pagination: { has_more: false } });
      }) as typeof fetch;
      await listImagineArtModels({ apiKey: `dispatch-${modality}-key`, fetcher: catalog, forceRefresh: true });
      const inside = new AbortController();
      await assert.rejects(generateImagineArtMedia({
        apiKey: `dispatch-${modality}-key`, model: modality === 'video' ? 'vid-1' : 'imagineart-2.0',
        modality, prompt: 'x', signal: inside.signal, fetcher: catalog, pollMs: 1,
        idempotencyKey: `cancel-inside-${modality}`,
        beforeDispatch: async () => { dispatched += 1; inside.abort(); },
        onDispatchRejected: () => { rejected += 1; },
      }, modality === 'video' ? new Map() : undefined));
      assert.equal(posts, 0); assert.equal(dispatched, 1); assert.equal(rejected, 2);
    }
  });

  it('does not cache a non-array catalog and cleans signed URLs from download errors', async () => {
    let catalogError: unknown;
    const models = await listImagineArtModels({
      apiKey: 'shape-key', forceRefresh: true,
      fetcher: (async () => jsonResponse({ data: { id: 'x' }, pagination: { has_more: false } })) as any,
      onCatalogError: (error) => { catalogError = error; },
    });
    assert.deepEqual(models, []);
    assert.match(String(catalogError), /invalid model list/);
    await assert.rejects(
      downloadImagineArtOutput('https://cdn.example/out.mp4?signature=secret-sig', {
        modality: 'video',
        fetcher: (async () => { throw new Error('fetch https://cdn.example/out.mp4?signature=secret-sig failed'); }) as any,
      }),
      { message: /^ImagineArt output download failed: fetch cdn\.example failed$/ },
    );
  });
});

it('preserves the provider identity for a rejected insufficient-balance submission', async () => {
  const { formatUserError } = await import('../web/src/utils/errorDisplay.ts');
  const { classifyNodeError } = await import('../web/src/utils/monetization.ts');
  const fetcher = async (url: string) => url.includes('/models?')
    ? jsonResponse({ data: [{ id: 'balance-test', type: 'image', inputs: [{ name: 'prompt', required: true }] }], pagination: { has_more: false } })
    : jsonResponse({ message: 'insufficient balance test-secret' }, 402);
  await assert.rejects(generateImagineArtMedia({
    apiKey: 'test-secret', model: 'balance-test', modality: 'image', prompt: 'test', fetcher,
  }), (error: Error) => {
    assert.equal(classifyNodeError(error), undefined);
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const message = formatUserError(error, locale, { context: 'node' });
      assert.match(message, /ImagineArt/);
      assert.doesNotMatch(message, /test-secret|insufficient balance test-secret|OpenDesign/);
    }
    return true;
  });
});
