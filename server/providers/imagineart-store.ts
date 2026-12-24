import imagineArtCopy from '../../shared/imagineart-copy.json' with { type: 'json' };
import type { CanvasNode, ModelDescriptor, ModelModality, ProviderConfig, ProviderKind, VideoOrder } from '../../shared/types.ts';
import type { NodeModelValidationContext } from '../workflows/execution-provider.ts';
import { buildProviderConnectionFailure } from '../../shared/provider-errors.ts';
import { checkSavedKey } from './desktop-secrets.ts';
import { MissingProviderCredentialsError, ModelUnavailableError, VideoRecoveryAccessError } from './errors.ts';
import { DEFAULT_IMAGINEART_BASE_URL, imagineArtBaseUrl } from './imagineart-config.ts';
import type { ImagineArtMediaOptions } from './imagineart.ts';
import type { VideoOrderUpdate, VideoReceipt } from './media-recovery.ts';
import { forgetFailedVideo, videoChannelHash, type VideoSubmissions } from './video-submission.ts';

// ImagineArt wiring for ProviderService, kept out of store.ts so the store
// stays inside its size budget. The client itself lives in imagineart.ts.

export function imagineArtDefaultProvider(env: NodeJS.ProcessEnv, now: string): ProviderConfig {
  const apiKey = env.IMAGINE_API_KEY?.trim() || '';
  return {
    id: 'imagineart',
    kind: 'imagineart',
    name: 'ImagineArt',
    enabled: Boolean(apiKey),
    baseUrl: DEFAULT_IMAGINEART_BASE_URL,
    ...(apiKey ? { apiKey } : {}),
    defaultImageModel: 'imagineart:imagineart-2.0',
    notes: 'ImagineArt image and video models, plus partner models (Kling, Seedance, Nano Banana) through one key.',
    updatedAt: now,
  };
}

export async function testImagineArtConnection(apiKey: string | undefined, baseUrl: string | undefined, started: number) {
  let catalogError: unknown;
  const models = await (await import('./imagineart.ts')).listImagineArtModels({
    apiKey,
    baseUrl,
    preview: true,
    onCatalogError: (error) => { catalogError = error; },
  });
  const failure = catalogError !== undefined
    ? buildProviderConnectionFailure(catalogError, {
        providerKind: 'imagineart',
        baseUrl,
        apiKey,
        latencyMs: Date.now() - started,
      })
    : undefined;
  return { models, failure };
}

export function resolveImagineArtModel(
  providers: ProviderConfig[],
  pinned: ProviderConfig | undefined,
  pickProvider: (id: string, kind: ProviderKind) => ProviderConfig | undefined,
  resolvedId: string,
  modality: ModelModality,
): { model: ModelDescriptor; provider: ProviderConfig } {
  if (pinned?.kind !== 'imagineart') checkSavedKey(providers, 'imagineart');
  const provider = pinned?.kind === 'imagineart' ? pinned : pickProvider('imagineart', 'imagineart');
  if (!provider?.apiKey?.trim()) throw new MissingProviderCredentialsError('ImagineArt API key is missing.');
  return {
    model: {
      id: resolvedId,
      name: resolvedId,
      displayName: resolvedId,
      providerId: provider.id,
      providerKind: 'imagineart',
      modality,
      categories: [],
      costTier: 'standard',
    },
    provider,
  };
}

interface ImagineArtMediaRequest {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  signal?: AbortSignal;
  idempotencyKey?: string;
  beforeDispatch?: () => Promise<void>;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onProgress?: (status: string) => void | Promise<void>;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
}

type SaveOutputs<T> = (outputs: T[], saveToPath?: string) => Promise<T[]>;

async function finishImagineArt<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  res: {
    urls: string[];
    predictionId?: string;
    outputs?: Array<{ buffer: Buffer; mimeType: string; sourceUrl?: string }>;
  },
  req: ImagineArtMediaRequest,
  save: SaveOutputs<T>,
  modality: 'image' | 'video',
) {
  const { downloadImagineArtOutput } = await import('./imagineart.ts');
  const downloaded = res.outputs?.length ? res.outputs : await Promise.all(res.urls.map((u) =>
    downloadImagineArtOutput(u, { apiKey: provider.apiKey, modality, signal: req.signal })));
  return {
    modelId: model.id,
    providerId: provider.id,
    predictionId: res.predictionId,
    estimatedCostUsd: 0,
    outputs: await save(downloaded as T[], req.saveToPath),
  };
}

function imagineArtImageOptions(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ImagineArtMediaRequest & { referenceImages?: Array<string | Buffer> },
): ImagineArtMediaOptions {
  if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('ImagineArt API key is missing.');
  return {
    apiKey: provider.apiKey,
    model: model.id,
    modality: 'image',
    prompt: req.prompt,
    images: req.referenceImages,
    aspectRatio: req.aspectRatio,
    resolution: req.resolution,
    extraParams: req.extraParams,
    baseUrl: provider.baseUrl,
    signal: req.signal,
    providerId: provider.id,
    idempotencyKey: req.idempotencyKey,
    beforeDispatch: req.beforeDispatch,
    onDispatchRejected: req.onDispatchRejected,
    onProgress: req.onProgress,
  };
}

export async function validateImagineArtImage(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ImagineArtMediaRequest & { referenceImages?: Array<string | Buffer> },
) {
  await (await import('./imagineart.ts')).prepareImagineArtInput(imagineArtImageOptions(provider, model, req));
}

export async function generateImagineArtImage<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ImagineArtMediaRequest & { referenceImages?: Array<string | Buffer> },
  save: SaveOutputs<T>,
) {
  const res = await (await import('./imagineart.ts')).generateImagineArtMedia(imagineArtImageOptions(provider, model, req));
  return finishImagineArt(provider, model, res, req, save, 'image');
}

type ImagineArtVideoRequest = ImagineArtMediaRequest & {
  referenceImages?: Array<string | Buffer>;
  lastImage?: string | Buffer;
  audio?: string | Buffer;
  video?: string | Buffer;
  duration?: number;
  generateAudio?: boolean;
};

function imagineArtVideoOptions(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ImagineArtVideoRequest,
  image: string | Buffer | undefined,
): ImagineArtMediaOptions {
  if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('ImagineArt API key is missing.');
  // The workflow passes the first/last frames in `referenceImages` as well
  // as `image`/`lastImage`; drop those copies so a frame is never counted
  // again as an extra reference, and keep any remaining references.
  const references = req.referenceImages ?? [];
  const withoutFirst = image && references[0] === image ? references.slice(1) : references;
  const lastAt = req.lastImage ? withoutFirst.indexOf(req.lastImage) : -1;
  const extraReferences = lastAt >= 0 ? withoutFirst.filter((_, i) => i !== lastAt) : withoutFirst;
  return {
    apiKey: provider.apiKey,
    model: model.id,
    modality: 'video',
    prompt: req.prompt,
    image,
    images: extraReferences,
    lastImage: req.lastImage,
    audio: req.audio,
    video: req.video,
    aspectRatio: req.aspectRatio,
    resolution: req.resolution,
    duration: req.duration,
    generateAudio: req.generateAudio,
    extraParams: req.extraParams,
    baseUrl: provider.baseUrl,
    signal: req.signal,
    providerId: provider.id,
    idempotencyKey: req.idempotencyKey,
    beforeDispatch: req.beforeDispatch,
    onDispatchRejected: req.onDispatchRejected,
    onTerminalError: req.onTerminalError,
    onProgress: req.onProgress,
    onReceipt: req.onReceipt,
  };
}

export async function validateImagineArtVideo(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ImagineArtVideoRequest,
  image: string | Buffer | undefined,
) {
  await (await import('./imagineart.ts')).prepareImagineArtInput(imagineArtVideoOptions(provider, model, req, image));
}

export async function generateImagineArtVideo<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ImagineArtVideoRequest,
  image: string | Buffer | undefined,
  save: SaveOutputs<T>,
  tasks: VideoSubmissions,
) {
  const res = await (await import('./imagineart.ts')).generateImagineArtMedia(imagineArtVideoOptions(provider, model, req, image), tasks);
  return finishImagineArt(provider, model, res, req, save, 'video');
}

// A recovery is a single status check on the ordered video, never a new
// submission. The receipt's account hash binds it to the exact provider
// connection and key that ordered it.
export async function recoverImagineArtVideo(
  order: VideoOrder,
  provider: ProviderConfig | undefined,
  tasks: VideoSubmissions,
  update: VideoOrderUpdate,
  signal?: AbortSignal,
) {
  const { compatible, taskId, take } = order;
  const model = take.modelId;
  const baseUrl = imagineArtBaseUrl(provider?.baseUrl);
  const apiKey = provider?.apiKey;
  if (compatible?.protocol !== 'imagineart-video' || !provider?.enabled || provider.kind !== 'imagineart' ||
      provider.id !== compatible.providerId || !apiKey?.trim() || !model ||
      provider.id !== take.providerId ||
      videoChannelHash(provider.id, 'imagineart-video', baseUrl, apiKey) !== order.accountHash ||
      typeof taskId !== 'string' || !taskId.trim() || taskId === '.' || taskId === '..') {
    throw new VideoRecoveryAccessError(403);
  }
  signal?.throwIfAborted();
  return (await import('./imagineart.ts')).lookupImagineArtVideo({
    baseUrl,
    apiKey,
    model,
    signal: signal ?? new AbortController().signal,
    once: true,
    update: async (status, cost, upscaleNeedsReview, failureMessage) => {
      if (status === 'failed') forgetFailedVideo(tasks, order.accountHash, taskId);
      if (order.status !== status) await update(status, cost, upscaleNeedsReview, failureMessage);
    },
  }, taskId);
}

// Modality guard that runs before credential resolution, so a missing or
// disabled ImagineArt provider still reports the unsupported modality
// instead of a missing-provider error. Never invokes dispatch hooks.
export function checkImagineArtPreflight(modelId: string | undefined, providerId: string | undefined, modality: ModelModality) {
  if ((modality === 'text' || modality === 'audio') &&
    (providerId === 'imagineart' || modelId?.startsWith('imagineart:'))) {
    throw new MissingProviderCredentialsError(`Provider "imagineart" does not support ${modality} generation.`);
  }
}

// ImagineArt only accepts public HTTPS media URLs. Reject local canvas
// files during workflow preflight, before earlier paid nodes run, instead
// of failing when the run reaches this node.
export function checkImagineArtLocalMedia(
  modelId: string,
  label: string,
  media: Array<string | undefined>,
) {
  const local = media.find((value) => value !== undefined && value.trim() !== '' &&
    !/^https:\/\//i.test(value.trim()));
  if (local !== undefined) {
    throw new ModelUnavailableError(
      modelId || 'imagineart',
      `${label}: ${imagineArtCopy.publicMedia['en-US']}`,
    );
  }
}

// Workflow preflight for one node: reject ImagineArt text/audio nodes and
// local input media before any earlier paid node in the workflow runs.
export function checkImagineArtWorkflowNode(
  providers: ProviderConfig[],
  node: Pick<CanvasNode, 'id' | 'type' | 'data'>,
  context: NodeModelValidationContext,
  modality: ModelModality,
) {
  const { id, type, data } = node;
  const rawModel = data.model?.trim() || '';
  const boundProvider = providers.find((provider) => provider.id === data.providerId);
  checkImagineArtPreflight(rawModel, boundProvider?.kind === 'imagineart' ? 'imagineart' : data.providerId, modality);
  if ((type === 'image' || type === 'video') &&
    (boundProvider?.kind === 'imagineart' || rawModel.startsWith('imagineart:'))) {
    checkImagineArtLocalMedia(rawModel, data.label || id, [
      ...(context.imagePaths ?? []),
      ...(context.consistencyImagePaths ?? []),
      context.resolvedMask?.path,
      context.videoInputs?.image,
      context.videoInputs?.lastImage,
      ...(context.videoInputs?.referenceImages ?? []),
      context.videoInputs?.video,
      ...(context.videoInputs?.references?.videos ?? []),
      ...(context.videoInputs?.references?.audio ?? []),
      ...(context.videoInputs?.references?.links.map((link) => link.url) ?? []),
      // Without a validation context, attached assets are the only
      // signal; with one, its paths are what generation will use.
      ...(!context.imagePaths && !context.videoInputs ? (data.inputAssets ?? [])
        .filter((asset) => asset.kind === 'image' || asset.kind === 'video' || asset.kind === 'audio')
        .map((asset) => asset.url && /^https:\/\//i.test(asset.url) ? asset.url : asset.relativePath) : []),
      ...(data.referenceLinks ?? []).map((link) => link.url),
    ]);
  }
}
