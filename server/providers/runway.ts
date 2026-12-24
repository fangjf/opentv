import { compatibleFetch } from './compatible.ts';
import { generationStep } from '../generation-tracking.ts';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { runwayModel, runwayVideoModel, runwayProviderId, runwayUpscaler, runwayUrl, type UpscaleReview } from '../../shared/runway.ts';
import type { ProviderConfig } from '../../shared/types.ts';
import { probeImageBufferDimensions } from '../media/image-dimensions.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { receiptPath, RejectedSubmission, updateRunwayTask, reviewRetry, submitOnce, unknownOrder } from './runway-orders.ts';
import type { ImageGenerationRequest } from './store.ts';

const limit = 5 * 1024 * 1024;
const tooLarge = 'Compress the image to fit the 5 MiB encoded data URI limit.';
const check = 'Review the Runway channel, scale and one source image.';
const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function runwayProvider(providers: ProviderConfig[], model?: string, providerId?: string) {
  const p = providers.find(item => item.id === runwayProviderId);
  if (model !== runwayModel.id || providerId !== runwayProviderId || p?.kind !== 'runway' || !p.enabled ||
      p.baseUrl !== runwayUrl || !(p.apiKey?.trim() || p.hasApiKey)) {
    throw new NodeValidationError('Configure and enable Runway with its own API key.');
  }
  return p;
}

function mime(buffer: Buffer) {
  if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new NodeValidationError('Use a PNG, JPEG or WebP image.');
}

export async function runwayInput(provider: ProviderConfig, files: (string | Buffer)[] | undefined,
  scale = 2, signal?: AbortSignal) {
  const file = files?.[0];
  if (files?.length !== 1 || typeof file !== 'string' || !path.isAbsolute(file) ||
      !runwayModel.capabilities?.outscales?.includes(scale)) throw new NodeValidationError(check);
  const missing = (): never => {
    signal?.throwIfAborted();
    throw new NodeValidationError('Check the source file before running.', 'media_input_missing');
  };
  if ((await stat(file).catch(missing)).size > limit * 3 / 4) throw new NodeValidationError(tooLarge, 'upscale_invalid_spec');
  const bytes = await readFile(file, { signal }).catch(missing);
  const prefix = 'data:' + mime(bytes) + ';base64,';
  if (prefix.length + Math.ceil(bytes.length / 3) * 4 > limit) throw new NodeValidationError(tooLarge, 'upscale_invalid_spec');
  const dims = probeImageBufferDimensions(bytes);
  const swapped = dims?.width !== probeImageBufferDimensions(bytes, false)?.width;
  if (!dims || Math.min(dims.width, dims.height) < 300 || Math.max(dims.width, dims.height) > 8000 ||
      dims.width * dims.height * scale ** 2 > 25_300_000) {
    throw new NodeValidationError('Use 300–8000 px per side and at most 25.3 MP after scaling.', 'upscale_invalid_spec');
  }
  await validateProviderMediaInput(bytes, 'image', { signal });
  const source = createHash('sha256').update(bytes).digest('hex');
  const binding = hash([provider.name, provider.updatedAt, provider.baseUrl, source, scale]);
  return { bytes, prefix, swapped, source, review: { binding, channel: provider.name, host: new URL(runwayUrl).host,
    scale, width: dims.width * scale, height: dims.height * scale } };
}

export function runwayOrder(ids: string[], source: string, scale: number) {
  return hash([...ids, source, scale]);
}

export async function reviewRunway(config: string, provider: ProviderConfig, ids: string[], file: string, scale?: number) {
  const { review, source } = await runwayInput(provider, [file], scale);
  const order = runwayOrder(ids, source, review.scale);
  if (!provider.apiKey) throw new NodeValidationError(check);
  return { ...review, order, ...await reviewRetry(receiptPath(config, order, provider.apiKey)) };
}

class ExpiredTask extends Error {}

async function request(key: string, route: string, signal?: AbortSignal, body?: string) {
  let response;
  try {
    response = await compatibleFetch(runwayUrl + route, {
      method: body ? 'POST' : 'GET', body, redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'X-Runway-Version': '2024-11-06', 'Content-Type': 'application/json' },
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
    });
  } catch (cause) {
    signal?.throwIfAborted();
    if (route === '/organization') throw new Error('Runway connection failed.', { cause });
    throw new Error(body ? unknownOrder : 'Check the Runway task or channel settings.');
  }
  if (!response.ok) {
    const message = 'Runway HTTP ' + response.status;
    if (route.startsWith('/tasks/') && [404, 410].includes(response.status)) throw new ExpiredTask(message);
    if (body && [400, 401, 402, 403, 413, 415, 422, 429].includes(response.status)) throw new RejectedSubmission(message);
    throw new Error(body ? unknownOrder : message);
  }
  try {
    return await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new Error(body ? unknownOrder : 'Invalid Runway response.');
  }
}

export async function testRunway(baseUrl?: string, key?: string) {
  if (baseUrl !== runwayUrl || !key) throw new NodeValidationError(check);
  await request(key, '/organization');
  return [runwayModel, runwayVideoModel];
}

async function download(url: unknown, expected: UpscaleReview, swapped: boolean, signal: AbortSignal) {
  try {
    if (typeof url !== 'string' || new URL(url).protocol !== 'https:') throw new Error();
    const response = await compatibleFetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    if (!response.body) throw new Error();
    const buffer = await readBoundedResponse(response, 128 * 1024 * 1024);
    const dims = probeImageBufferDimensions(buffer);
    // Some encoders align to an 8-pixel grid. Only rotated JPEGs have two valid axis orders.
    const matches = (w: number, h: number) => dims && Math.abs(dims.width - w) < 8 && Math.abs(dims.height - h) < 8;
    if (!matches(expected.width, expected.height) && !(swapped && matches(expected.height, expected.width))) throw new Error();
    await validateProviderMediaInput(buffer, 'image', { signal });
    return { buffer, mimeType: mime(buffer) };
  } catch {
    signal?.throwIfAborted();
    throw new Error('Check the Runway task again to retrieve the image.');
  }
}

export async function upscale(req: ImageGenerationRequest, provider: ProviderConfig, configPath: string) {
  const expected = req.upscaleReview;
  if (!expected || !/^[a-f0-9]{64}$/.test(expected.order) || !provider.apiKey ||
      req.mode !== 'upscale' || req.resolution !== undefined || req.consistencyImagePaths?.length) throw new NodeValidationError(check);
  const { bytes, prefix, review, swapped } = await generationStep('read', () => runwayInput(provider, req.referenceImages, req.outscale, req.signal));
  if (review.binding !== expected.binding) throw new NodeValidationError(check);
  const body = JSON.stringify({ model: runwayUpscaler, scaleFactor: review.scale, imageUri: prefix + bytes.toString('base64') });
  const key = provider.apiKey;
  const receipt = receiptPath(configPath, expected.order, key);
  const id = await submitOnce(receipt, expected, async () => {
    req.signal?.throwIfAborted();
    if (!req.beforeDispatch) throw new NodeValidationError(check);
    await req.beforeDispatch();
    req.signal?.throwIfAborted();
  }, async () => (await request(key, '/image_upscale', req.signal, body))?.id, async () => {
    req.signal?.throwIfAborted();
    await req.beforeResume?.();
    req.signal?.throwIfAborted();
  });
  const signal = AbortSignal.any([AbortSignal.timeout(15 * 60_000), ...(req.signal ? [req.signal] : [])]);
  for (;;) {
    const task = await request(key, '/tasks/' + id, signal).catch(async error => {
      if (error instanceof ExpiredTask) await updateRunwayTask(receipt, id, 'replaceable');
      throw error;
    });
    if (task?.id === id && task.status === 'SUCCEEDED') {
      await updateRunwayTask(receipt, id, 'replaceable');
      if (!Array.isArray(task.output) || task.output.length !== 1) throw new Error('Check the Runway task output.');
      const output = await download(task.output[0], expected, swapped, signal);
      return { modelId: runwayModel.id, providerId: provider.id, predictionId: id, estimatedCostUsd: 0, outputs: [output] };
    }
    if (task?.id === id && ['FAILED', 'CANCELED', 'CANCELLED'].includes(task.status)) {
      await updateRunwayTask(receipt, id, 'failed');
    }
    if (task?.id !== id || !['PENDING', 'THROTTLED', 'RUNNING'].includes(task.status)) {
      throw new Error('Check the Runway task status.');
    }
    // A transient 404 can be followed by a live task. Withdraw the replacement option.
    if (expected.resume && expected.retry) await updateRunwayTask(receipt, id, 'running');
    await req.onProgress?.(task.status);
    await delay(5000, undefined, { signal });
  }
}
