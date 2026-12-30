import { isIP } from 'node:net';
import { Agent, buildConnector, Dispatcher1Wrapper, EnvHttpProxyAgent } from 'undici';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeValidationError, validationMessage } from '../../shared/node-validation.ts';
import { videoDownloadAdaptRecoveryMessage } from '../../shared/video-download-error.ts';
import { compatibleVideoProtocol } from '../../shared/compatible-provider.ts';
import { referenceCounts, referenceImageIssue, referenceIssue, referenceProtocol, unsupportedReferenceOptions, type ReferenceReview, type VideoReferences } from '../../shared/video-references.ts';
import type { ResolveModelContext } from './store.ts';
import type { CanvasNodeData, ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { probeMedia, remakeFormats, resolveMediaBinaries } from '../media/ffmpeg.ts';
import { hasValidId3Mp3Header, validateMediaFile, validateProviderMediaInput } from '../media/validate-media.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { proxyOptions } from './compatible-proxy.ts';
import { compatibleFetch, readCompatibleImage } from './compatible.ts';
import { videoChannelHash } from './video-submission.ts';

function invalid(code: 'FFMPEG_UNAVAILABLE' | ReturnType<typeof referenceImageIssue> | 'UNSAFE_URL' | 'DOWNLOAD_FAILED' | 'video_ref_unsupported' | 'video_ref_invalid' | 'video_ref_https' | 'video_ref_local' = 'video_ref_invalid'): never {
  throw new NodeValidationError(validationMessage(code, 'en-US'), code);
}

export function referenceReview(model: ModelDescriptor, provider: ProviderConfig, images: number, refs: VideoReferences): ReferenceReview {
  const issue = referenceIssue(model, images, refs);
  if (issue) invalid(issue);
  const protocol = model.compatible?.protocol;
  const { id, baseUrl, apiKey } = provider;
  if (!referenceProtocol(protocol) || !provider.enabled || !baseUrl || !apiKey?.trim() || provider.kind !== 'openai-compatible' ||
      model.providerId !== id || compatibleVideoProtocol(id, baseUrl, model.id, model.compatible?.declared?.protocol) !== protocol) {
    invalid('video_ref_unsupported');
  }
  const counts = referenceCounts(images, refs);
  const binding = createHash('sha256').update(JSON.stringify([
    videoChannelHash(id, protocol, baseUrl, apiKey), model.id, counts, refs.links,
  ])).digest('hex');
  return { protocol, channel: provider.name, host: new URL(baseUrl).host, binding, ...counts };
}

export function checkReferenceReview(model: ModelDescriptor, provider: ProviderConfig, images: number,
  refs?: VideoReferences, reviewed?: ReferenceReview) {
  if (!refs || !reviewed || reviewed.binding !== referenceReview(model, provider, images, refs).binding) {
    throw new NodeValidationError('Review the references and destination before running.');
  }
}

export async function preflightReferences(model: ModelDescriptor, provider: ProviderConfig, data: CanvasNodeData,
  context: ResolveModelContext, workflow: boolean, signal?: AbortSignal) {
  const { referenceImages = [], references } = context.videoInputs ?? {};
  // Too many images is worth reporting before asking for a review that could never pass.
  const issue = referenceImages.length && referenceImageIssue(data, model, referenceImages.length);
  if (issue) invalid(issue);
  checkReferenceReview(model, provider, referenceImages.length, references, context.referenceReview);
  const aspect = data.aspectRatio ?? context.aspectRatio;
  if (!references || unsupportedReferenceOptions(data) ||
      (aspect && !model.capabilities?.aspectRatios?.includes(aspect))) invalid('video_ref_unsupported');
  if (workflow) await prepareReferences(referenceImages, references, signal, true);
}

// Undici calls the connector only on DIRECT routes, including NO_PROXY matches.
// Resolve and pin the destination here so a CONNECT tunnel can still use proxy DNS.
async function downloadResult(url: URL, limit: number, signal: AbortSignal, proxy: typeof proxyOptions,
  resolve: typeof import('../remake/url-ingest.ts').resolvePublicUrl) {
  const connect = buildConnector({
    autoSelectFamily: false,
    lookup(_host, _options, done) {
      resolve(url.href).then(({ address }) => done(null, address, isIP(address)),
        error => done(error, '', 0));
    },
  });
  const dispatcher = new Dispatcher1Wrapper(proxy?.httpsProxy?.trim()
    ? new EnvHttpProxyAgent({ ...proxy, noProxy: proxy.noProxy?.replaceAll(';', ','), connect })
    : new Agent({ connect }));
  try {
    const init = { signal, redirect: 'error' as const, dispatcher };
    const res = await compatibleFetch(url.href, init);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error();
    }
    return await readBoundedResponse(res, limit);
  } finally {
    void dispatcher.close().catch(() => console.warn('Media proxy close failed.'));
  }
}

export function referenceDownloadError(code: 'UNSAFE_URL' | 'DOWNLOAD_FAILED' = 'DOWNLOAD_FAILED') {
  return Object.assign(new Error(videoDownloadAdaptRecoveryMessage('en-US')), { code });
}

// User links always use a pinned public address. Only signed result downloads may use the configured proxy.
export async function publicMedia(raw: string, limit: number, parent: AbortSignal, result = false) {
  const proxy = proxyOptions;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(120_000)]);
  try {
    const { publicMediaTarget, resolvePublicUrl, requestMedia } = await import('../remake/url-ingest.ts');
    const { url } = publicMediaTarget(raw);
    if (url.protocol !== 'https:' || url.port || url.href.includes('#')) invalid('UNSAFE_URL');
    if (result) return await downloadResult(url, limit, signal, proxy, resolvePublicUrl);
    const { address } = await resolvePublicUrl(raw);
    const response = await requestMedia(url, address, signal);
    try {
      if (response.statusCode !== 200) throw new Error();
      if (Number(response.headers['content-length']) > limit) invalid();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > limit) invalid();
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } finally {
      response.destroy();
    }
  } catch (error) {
    parent.throwIfAborted();
    const reason = error instanceof TypeError && error.cause ? error.cause : error;
    const code = reason instanceof Error && 'code' in reason && reason.code === 'UNSAFE_URL' ? 'UNSAFE_URL' : 'DOWNLOAD_FAILED';
    if (result) throw referenceDownloadError(code);
    if (error instanceof NodeValidationError) throw error;
    invalid(code);
  }
}

function dataUri(mime: string, bytes: Buffer) {
  const prefix = 'data:' + mime + ';base64,';
  if (prefix.length + Math.ceil(bytes.length / 3) * 4 > 5_000_000) invalid();
  return prefix + bytes.toString('base64');
}

async function localFile(path: string, signal: AbortSignal) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > 3_750_000) invalid();
    return await file.readFile({ signal });
  } finally {
    await file.close();
  }
}

function format(bytes: Buffer, kind: 'audio' | 'video') {
  if (kind === 'video') {
    if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
    if (bytes.readUInt32BE(0) === 0x1a45dfa3 && bytes.subarray(0, 64).includes('webm')) return 'webm';
  } else {
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'wav';
    if (hasValidId3Mp3Header(bytes, bytes.length) || (bytes.readUInt16BE(0) & 0xffe6) === 0xffe2) return 'mp3';
  }
  return invalid();
}

export async function referenceBinaries() {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) invalid('FFMPEG_UNAVAILABLE');
  return ffmpeg;
}

export async function prepareReferences(images: (string | Buffer)[], refs: VideoReferences,
  signal = new AbortController().signal, planned = false) {
  const media: { type: 'image' | 'audio' | 'video'; uri: string }[] = [];
  signal.throwIfAborted();
  await referenceBinaries();
  const totals = { audio: 0, video: 0 };
  const temp = await mkdtemp(join(tmpdir(), 'opentv-refs-')).catch(() => invalid());
  try {
    for (const ref of images) {
      if (planned && typeof ref === 'string' && ref.startsWith('__planned_image__:')) continue;
      const image = await readCompatibleImage(ref);
      if (typeof image === 'string' || !['png', 'jpeg', 'webp'].includes(image.format)) invalid();
      const uri = dataUri('image/' + image.format, image.bytes);
      await validateProviderMediaInput(image.bytes, 'image', { signal, selfContained: true });
      media.push({ type: 'image', uri });
    }
    const append = async (type: 'audio' | 'video', source: string, remote: boolean) => {
      if (planned && !remote && source.startsWith('__planned_' + type + '__:')) return;
      const bytes = remote ? await publicMedia(source, (type === 'video' ? 50 : 15) * 1024 * 1024, signal)
        : await localFile(source, signal);
      const ext = format(bytes, type);
      const file = join(temp, 'clip-' + media.length + '.' + ext);
      await writeFile(file, bytes, { signal });
      const check = await validateMediaFile(file, type, { signal, selfContained: true });
      if (!check.ok) invalid();
      const probe = await probeMedia(file, signal, remakeFormats[type]);
      const duration = Math.max(probe.videoDurationSec ?? 0, probe.durationSec);
      if (!(duration > 0) || (totals[type] += Math.round(duration * 1000)) > 15_000) invalid();
      media.push({ type, uri: remote ? source : dataUri(ext === 'mp3' ? 'audio/mpeg' : type + '/' + ext, bytes) });
    };
    for (const path of refs.videos) await append('video', path, false);
    for (const path of refs.audio) await append('audio', path, false);
    for (const { kind, url } of refs.links) await append(kind, url, true);
    return media;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof NodeValidationError) throw error;
    return invalid();
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
