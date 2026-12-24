import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { localResponseError } from './local-diagnostics.ts';
import { LocalImageError, localImageFetch } from './local-image.ts';
import { buildAuthHeaders, probeFreeVideoService } from './local-probe.ts';
import type { LocalGenerationResult, LocalMediaOutput } from './local-video.ts';

const REF_FOLDER = 'freevideo-image-ref';
const RESULT_FOLDER = 'freevideo-image';
const POLL_DEADLINE_MS = 15 * 60_000;
const H3_MIN_AREA = 2048 * 2048;
const H3_MAX_AREA = 4096 * 4096;
const H3_MIN_SIDE = 256;
const H3_MAX_SIDE = 65472;
const H3_STEP = 32;

interface FreeVideoImageRow {
  id: string;
  label: string;
  ready: boolean;
  available: boolean;
  maxImages: number;
}

export interface FreeVideoImageInfo {
  ready: boolean;
  token: string;
  models: FreeVideoImageRow[];
}

export interface FreeVideoMediaInput {
  buffer: Buffer;
  filename: string;
  mimeType: string;
}

export interface FreeVideoImageOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  referenceImages?: Array<string | Buffer>;
  resolveMedia: (input: string | Buffer, fallbackName: string, signal?: AbortSignal) => Promise<FreeVideoMediaInput>;
  signal?: AbortSignal;
  onProgress?: (status: string) => void | Promise<void>;
}

const KNOWN_IMAGE_MODELS: Record<string, { id: string; aliases: string[]; name: string; description: string }> = {
  'minimax-h3-image': {
    id: 'local/minimax-h3-image',
    aliases: ['local-h3-image', 'local/h3-image', 'minimax-h3-image'],
    name: 'MiniMax H3 Image',
    description: 'Locally hosted MiniMax H3 still image generation via FreeVideo. $0 cloud cost.',
  },
  'qwen-image-2.1-turbo': {
    id: 'local/qwen-image-2.1',
    aliases: ['qwen-image-2.1', 'qwen-image-2.1-turbo', 'local/qwen-image'],
    name: 'Qwen-Image 2.1',
    description: 'Locally hosted Qwen-Image 2.1 still image generation and reference editing via FreeVideo. $0 cloud cost.',
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseImageInfo(value: unknown, token: string): FreeVideoImageInfo | undefined {
  if (!isRecord(value) || typeof value.ready !== 'boolean' || !Array.isArray(value.models)) return;
  const models: FreeVideoImageRow[] = [];
  for (const row of value.models) {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id) continue;
    models.push({
      id: row.id,
      label: typeof row.label === 'string' && row.label ? row.label : row.id,
      ready: row.ready === true,
      available: row.available !== false,
      maxImages: typeof row.max_images === 'number' && row.max_images > 0 ? row.max_images : 4,
    });
  }
  return { ready: value.ready, token, models };
}

// FreeVideo 0.7+'s page service hands its image token to any local caller on GET /freevideo/image-gen.
export async function readFreeVideoImageInfo(
  baseUrl: string, headers: Record<string, string>, signal?: AbortSignal,
): Promise<FreeVideoImageInfo | undefined> {
  const response = await localImageFetch(`${baseUrl}/freevideo/image-gen`, {
    method: 'GET',
    headers,
    signal: withTimeout(signal, 5_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  try {
    const value: unknown = await response.json();
    const token = isRecord(value) && typeof value.token === 'string' ? value.token : '';
    return token ? parseImageInfo(value, token) : undefined;
  } catch {
    // fail-open: a body that is not FreeVideo's image info payload is treated as no image service.
    return undefined;
  }
}

export function freeVideoImageId(model: string): string | undefined {
  const raw = model.trim().toLowerCase();
  if (!raw) return;
  if (raw === 'local/minimax-h3-image' || raw === 'minimax-h3-image' || raw === 'local-h3-image' || raw === 'local/h3-image') {
    return 'minimax-h3-image';
  }
  if (raw.includes('qwen')) return 'qwen-image-2.1-turbo';
  return raw.startsWith('local/') ? raw.slice('local/'.length) : undefined;
}

function imageDescriptor(row: FreeVideoImageRow, providerId: string): ModelDescriptor {
  const known = KNOWN_IMAGE_MODELS[row.id];
  const name = known?.name ?? row.label;
  return {
    id: known?.id ?? `local/${row.id}`,
    name,
    displayName: `${name} \u00b7 Local Free`,
    providerId,
    providerKind: 'local-video',
    modality: 'image',
    categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE', 'LOCAL'],
    description: known?.description ?? `Locally hosted ${row.label} via FreeVideo. $0 cloud cost.`,
    costTier: 'budget-10x',
    priceUsd: 0,
    priceUnit: 'image',
    priceLabel: 'Local \u00b7 Free',
    supportedModes: ['text-to-image', 'image-to-image'],
    aliases: known?.aliases ?? [row.id],
  };
}

export async function listFreeVideoImageModels(
  provider: ProviderConfig, signal?: AbortSignal,
): Promise<ModelDescriptor[] | null> {
  const baseUrl = (provider.baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) return null;
  try {
    const headers = buildAuthHeaders(provider.apiKey, { Accept: 'application/json' });
    const info = await readFreeVideoImageInfo(baseUrl, headers, signal);
    if (!info) return null;
    const ready = info.models.filter((row) => row.ready && row.available);
    return ready.length ? ready.map((row) => imageDescriptor(row, provider.id || 'local-minimax-h3')) : null;
  } catch {
    // fail-open: a stopped or non-FreeVideo endpoint keeps the curated local models.
    return null;
  }
}

export async function detectFreeVideoImageService(
  baseUrl: string, headers: Record<string, string>, signal?: AbortSignal,
): Promise<boolean> {
  const service = await probeFreeVideoService(baseUrl, headers, signal);
  if (!service) return false;
  const info = await readFreeVideoImageInfo(baseUrl, headers, signal);
  if (!info) throw new LocalImageError('endpoint_unsupported');
  if (!info.ready || !info.models.some((row) => row.ready && row.available)) throw new LocalImageError('engine_not_ready');
  return true;
}

function failureCode(body?: string): string | undefined {
  if (!body) return;
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && typeof value.error === 'string' ? value.error : undefined;
  } catch {
    // fail-open: a non-JSON failure keeps the status-only mapping.
    return undefined;
  }
}

function failureSource(code: string | undefined): 'engine_not_ready' | 'invalid_request' | 'generation_failed' {
  switch (code) {
    case 'pack_missing':
    case 'model_unavailable':
    case 'model_unreadable':
    case 'small_memory':
    case 'no_memory':
    case 'device_unavailable':
    case 'busy':
    case 'busy_video':
    case 'closed':
    case 'reload':
      return 'engine_not_ready';
    case 'invalid_request':
    case 'invalid_prompt':
    case 'invalid_dimensions':
    case 'invalid_seed':
    case 'too_many_images':
    case 'invalid_media':
    case 'invalid_points':
      return 'invalid_request';
    default:
      return 'generation_failed';
  }
}

function alignSide(value: number): number {
  return Math.max(256, Math.floor(value / 32) * 32);
}

// FreeVideo's H3 worker requires at least 4 MP and rounds the canvas again to 32 pixels. Asking
// for a smaller shape makes the engine raise it twice and then reject its own output size.
function h3Size(width: number, height: number): { width: number; height: number } {
  const ratio = width / height;
  const long = Math.max(ratio, 1 / ratio);
  const mostSide = Math.min(H3_MAX_SIDE, Math.floor(H3_MAX_AREA / H3_MIN_SIDE / H3_STEP) * H3_STEP);
  const least = Math.max(H3_MIN_AREA, H3_MIN_SIDE ** 2 * long);
  const most = Math.min(H3_MAX_AREA, mostSide ** 2 / long);
  const target = Math.min(most, Math.max(least, H3_MIN_AREA));
  const exactWidth = Math.sqrt(target * ratio);
  const exactHeight = exactWidth / ratio;
  const stepped = (round: (value: number) => number): [number, number] => [
    Math.min(mostSide, Math.max(H3_MIN_SIDE, round(exactWidth / H3_STEP) * H3_STEP)),
    Math.min(mostSide, Math.max(H3_MIN_SIDE, round(exactHeight / H3_STEP) * H3_STEP)),
  ];
  let [outWidth, outHeight] = stepped(Math.round);
  if (outWidth * outHeight < least) [outWidth, outHeight] = stepped(Math.ceil);
  if (outWidth * outHeight > most) [outWidth, outHeight] = stepped(Math.floor);
  return { width: outWidth, height: outHeight };
}

function alignedImageSize(modelId: string, width: number, height: number): { width: number; height: number } {
  return modelId === 'minimax-h3-image'
    ? h3Size(width, height)
    : { width: alignSide(width), height: alignSide(height) };
}

function extensionFor(mimeType: string): string {
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'jpg';
  if (mimeType.includes('webp')) return 'webp';
  return 'png';
}

function imageMime(header: string | null, filename: string): string {
  const declared = header?.split(';')[0]?.trim().toLowerCase();
  if (declared && declared.startsWith('image/') && declared !== 'image/svg+xml') return declared;
  if (/\.png$/i.test(filename)) return 'image/png';
  if (/\.webp$/i.test(filename)) return 'image/webp';
  return 'image/jpeg';
}

async function uploadReference(
  baseUrl: string, apiKey: string | undefined, media: FreeVideoMediaInput, signal?: AbortSignal,
): Promise<string> {
  const form = new FormData();
  const filename = `${randomUUID()}.${extensionFor(media.mimeType)}`;
  form.append('image', new Blob([new Uint8Array(media.buffer)], { type: media.mimeType }), filename);
  form.append('type', 'input');
  form.append('subfolder', REF_FOLDER);
  form.append('overwrite', 'true');
  const response = await localImageFetch(`${baseUrl}/upload/image`, {
    method: 'POST',
    headers: buildAuthHeaders(apiKey),
    body: form,
    signal: withTimeout(signal, 60_000),
  });
  let registered: { name?: string; subfolder?: string } | null = null;
  try {
    registered = (await response.json()) as { name?: string; subfolder?: string } | null;
  } catch {
    // fail-open: an unreadable upload reply is reported below as a missing filename.
  }
  if (!registered?.name) throw new Error('FreeVideo /upload/image returned no filename');
  return registered.subfolder ? `${registered.subfolder}/${registered.name}` : registered.name;
}

async function cancelFreeVideoImage(baseUrl: string, headers: Record<string, string>, token: string, job: string) {
  try {
    const response = await localImageFetch(`${baseUrl}/freevideo/image-gen/cancel`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'X-FreeVideo-Image': token },
      body: JSON.stringify({ job }),
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
  } catch {
    // fail-open: cancellation is best-effort and never changes the caller's abort outcome.
  }
}

function abortError(): Error {
  return Object.assign(new Error('FreeVideo image generation cancelled'), { name: 'AbortError' });
}

export async function generateFreeVideoImage(opts: FreeVideoImageOptions): Promise<LocalGenerationResult> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const headers = buildAuthHeaders(opts.apiKey, { Accept: 'application/json' });
  const info = await readFreeVideoImageInfo(baseUrl, headers, opts.signal);
  if (!info) throw new LocalImageError('endpoint_unsupported');
  if (!info.ready) throw new LocalImageError('engine_not_ready');
  const wanted = freeVideoImageId(opts.model);
  const row = wanted ? info.models.find((model) => model.id === wanted) : undefined;
  if (!row) throw new LocalImageError('invalid_request');
  if (!row.ready || !row.available) throw new LocalImageError('engine_not_ready');

  const references = opts.referenceImages ?? [];
  if (references.length > row.maxImages) throw new LocalImageError('invalid_request');
  const images: string[] = [];
  for (let index = 0; index < references.length; index++) {
    await opts.onProgress?.(`Uploading reference image ${index + 1} to FreeVideo...`);
    const media = await opts.resolveMedia(references[index], `ref_${index + 1}.png`, opts.signal);
    images.push(await uploadReference(baseUrl, opts.apiKey, media, opts.signal));
  }

  const size = alignedImageSize(row.id, opts.width, opts.height);
  const payload: Record<string, unknown> = {
    prompt: opts.prompt,
    width: size.width,
    height: size.height,
    model: row.id,
    ...(opts.seed !== undefined ? { seed: Math.trunc(opts.seed) } : {}),
    ...(images.length ? { images } : {}),
  };
  const jobHeaders = { ...headers, 'Content-Type': 'application/json', 'X-FreeVideo-Image': info.token };
  await opts.onProgress?.(`Generating image with ${row.label}...`);
  const failure: { body?: string } = {};
  let job = '';
  try {
    const response = await localImageFetch(`${baseUrl}/freevideo/image-gen/generate`, {
      method: 'POST',
      headers: jobHeaders,
      body: JSON.stringify(payload),
      signal: withTimeout(opts.signal, 60_000),
    }, undefined, failure);
    const started = (await response.json()) as { job?: unknown };
    job = typeof started.job === 'string' ? started.job : '';
  } catch (error) {
    if (error instanceof LocalImageError && error.status === 400 && failure.body) {
      const code = failureCode(failure.body);
      if (code === 'cancelled') throw abortError();
      throw new LocalImageError(failureSource(code), 400);
    }
    throw error;
  }
  if (!job) throw new Error('FreeVideo image service returned no job');

  const deadline = Date.now() + POLL_DEADLINE_MS;
  let pollDelayMs = 400;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      await cancelFreeVideoImage(baseUrl, headers, info.token, job);
      opts.signal.throwIfAborted();
    }
    const statusResponse = await localImageFetch(`${baseUrl}/freevideo/image-gen/status`, {
      method: 'POST',
      headers: jobHeaders,
      body: JSON.stringify({ job }),
      signal: withTimeout(opts.signal, 15_000),
    });
    const state = (await statusResponse.json()) as Record<string, unknown>;
    const phase = typeof state.phase === 'string' ? state.phase : '';
    if (phase === 'complete') {
      const file = typeof state.file === 'string' ? state.file : '';
      const slash = file.lastIndexOf('/');
      const filename = slash >= 0 ? file.slice(slash + 1) : file;
      const subfolder = slash >= 0 ? file.slice(0, slash) : RESULT_FOLDER;
      if (!filename) throw new Error('FreeVideo image job completed without a file');
      const query = new URLSearchParams({ filename, subfolder, type: 'input' });
      const viewUrl = `${baseUrl}/view?${query.toString()}`;
      const download = await localImageFetch(viewUrl, {
        method: 'GET',
        headers,
        signal: withTimeout(opts.signal, 120_000),
      });
      if (!download.ok) {
        const status = download.status;
        await download.body?.cancel();
        throw localResponseError(status, `Failed to download FreeVideo image (HTTP ${status})`, 'output');
      }
      const output: LocalMediaOutput = {
        buffer: Buffer.from(await download.arrayBuffer()),
        mimeType: imageMime(download.headers.get('content-type'), filename),
        sourceUrl: viewUrl,
      };
      await opts.onProgress?.('Local generation complete');
      return { outputs: [output], predictionId: job };
    }
    if (phase === 'failed' || phase === 'cancelled') {
      const code = typeof state.error === 'string' ? state.error : undefined;
      if (phase === 'cancelled' || code === 'cancelled') throw abortError();
      throw new LocalImageError(failureSource(code));
    }
    await opts.onProgress?.(`Generating image locally (${phase || 'queued'})...`);
    try {
      await delay(pollDelayMs, undefined, { signal: opts.signal });
    } catch (error) {
      if (opts.signal?.aborted) await cancelFreeVideoImage(baseUrl, headers, info.token, job);
      throw error;
    }
    pollDelayMs = Math.min(1500, Math.round(pollDelayMs * 1.5));
  }
  await cancelFreeVideoImage(baseUrl, headers, info.token, job);
  throw new Error(`FreeVideo image generation timed out waiting for job ${job}`);
}
