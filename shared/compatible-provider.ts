import { videoUpscaleBase, videoUpscaleProtocol } from './video-upscale.ts';
import { isSyncHost, syncEndpoint } from './sync-lipsync.ts';
import { compatibleApiBase, referenceBase, referenceProtocol } from './video-references.ts';
import type { CompatibleProtocol, ModelDescriptor, ModelModality, ProviderConfig } from './types.ts';

export const KEY_REQUIRED_PRESETS = new Set(['openrouter', 'openai', 'gemini', 'deepseek', 'new-api', 'volcengine-ark']);

// Older hand-written entries predate compatible metadata. All other stored
// descriptors are snapshots unless the user explicitly declared them.
export function isManualCompatibleModel(model: ModelDescriptor): boolean {
  return !model.compatible || model.compatible.source === 'manual';
}

export { sameCompatibleGateway, runwayFrameCapabilities, unsupportedRunwayRatio } from './compatible-declarations.ts';

const seedanceId = /^(?:(?:doubao|dreamina)-)?seedance(?:[-.]|$)/i;

export function isSeedanceModel(model: string): boolean {
  return model.trim().replace(/^opendesign:/i, '').split('/').some(part => seedanceId.test(part));
}

export function isArkProvider(providerId: string, baseUrl: string): boolean {
  const endpoint = URL.parse(baseUrl);
  return /^(?:volcengine-)?ark(?:-|$)/i.test(providerId) ||
    Boolean(endpoint && /^ark\.[\w-]+\.(?:volces|bytepluses)\.com$/i.test(endpoint.hostname));
}

export function requiresCompatibleKey(id: string, baseUrl = ''): boolean {
  return KEY_REQUIRED_PRESETS.has(id) || isArkProvider(id, baseUrl) || isAgnesEndpoint(baseUrl) || isRunwayEndpoint(baseUrl) || isSyncHost(baseUrl);
}

export function isRunwayEndpoint(baseUrl: string) {
  const url = URL.parse(compatibleApiBase(baseUrl));
  return Boolean(url && url.origin === 'https://api.dev.runwayml.com' && !url.username && !url.password &&
    !url.href.includes('?') && !url.href.includes('#') && url.pathname.replace(/\/+$/, '') === '/v1');
}

function isAgnesEndpoint(baseUrl: string): boolean {
  const url = URL.parse(baseUrl);
  return Boolean(url && !url.username && !url.password && !url.search && !url.hash &&
    (url.origin === 'https://api.agnes-ai.cn' || url.origin === 'https://apihub.agnes-ai.com') &&
    url.pathname.replace(/\/+$/, '') === '/v1');
}

export function agnesVideoResolutions(model: string, ratio?: string) {
  if (model === 'agnes-video-3.0-preview') return ['1080p'];
  if (model === 'agnes-video-2.5-flash') return ['720p'];
  return ratio === '1:1' ? ['720p', '1080p', '1K', '2K'] : ['720p', '1080p', '2K'];
}

export function agnesVideoFeatures(baseUrl: string, model: string) {
  const preview = model === 'agnes-video-3.0-preview';
  const flash = model === 'agnes-video-2.5-flash';
  if ((!preview && !flash && model !== 'agnes-video-2.5') || !isAgnesEndpoint(baseUrl)) return;
  // The frame and reference modes require public media URLs. Canvas files are local.
  // For 3.0 Preview, offer the documented five-second landscape example.
  return {
    supportedModes: ['text-to-video'],
    capabilities: {
      aspectRatios: preview ? ['16:9'] : ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      resolutions: agnesVideoResolutions(model),
      durations: preview ? [5] : [4, 5, 6, 7, 8, 9, 10, 11, 12],
      defaultDuration: 5,
      defaultResolution: preview ? '1080p' : '720p',
    },
  };
}

export function compatibleVideoResolution(model?: ModelDescriptor, provider?: ProviderConfig, modelId?: string) {
  if (model) return model.providerKind === 'openai-compatible' ? model.capabilities?.defaultResolution : undefined;
  // Pinned videos can run before discovery, or while this provider's catalog is down.
  if (provider?.kind !== 'openai-compatible' || !provider.baseUrl) return;
  const raw = modelId?.trim() || provider.defaultVideoModel?.trim();
  if (!raw) return;
  const id = raw.startsWith(provider.id + '/') ? raw.slice(provider.id.length + 1) : raw;
  const manual = provider.customModels?.find(m => m.id === id || m.aliases?.some(a => a.toLowerCase() === id.toLowerCase()));
  return agnesVideoFeatures(provider.baseUrl, manual?.id ?? id)?.capabilities.defaultResolution ??
    (manual && isManualCompatibleModel(manual) ? manual.capabilities?.defaultResolution : undefined);
}

export function permitsOpenAIVideo(id: string, declared?: CompatibleProtocol) {
  return declared ? declared === 'openai-videos' : !isSeedanceModel(id) && !/^agnes-video-/i.test(id);
}

// Dedicated hosts never fall through to the generic Videos API.
export function compatibleVideoProtocol(providerId: string, baseUrl: string, model: string, declared?: CompatibleProtocol) {
  const direct = isSyncHost(baseUrl);
  if (direct || declared === 'sync-lipsync') {
    if (!syncEndpoint(baseUrl) || isArkProvider(providerId, baseUrl) || isAgnesEndpoint(baseUrl) ||
        URL.parse(baseUrl)?.hostname === 'api.dev.runwayml.com') return 'unsupported';
    if (direct && !['sync-3', 'lipsync-2', 'lipsync-2-pro', 'lipsync-1.9.0-beta'].includes(model)) return 'unsupported';
    return 'sync-lipsync';
  }
  if (!baseUrl.trim()) return 'unsupported';
  const upscale = videoUpscaleProtocol(model);
  if (upscale) return !isArkProvider(providerId, baseUrl) && !isAgnesEndpoint(baseUrl) && videoUpscaleBase(baseUrl, upscale)
    ? upscale : 'unsupported';
  const url = URL.parse(baseUrl);
  const runway = url?.hostname === 'api.dev.runwayml.com';
  const router = url?.hostname === 'openrouter.ai';
  const native = runway && model === 'seedance2' ? 'runway-reference'
    : router && model === 'bytedance/seedance-2.0' ? 'openrouter-reference' : undefined;
  if (native || referenceProtocol(declared)) {
    const protocol = native ?? declared;
    if (!referenceProtocol(protocol) || (declared && declared !== protocol) ||
        isArkProvider(providerId, baseUrl) || isAgnesEndpoint(baseUrl) ||
        model !== (protocol === 'runway-reference' ? 'seedance2' : 'bytedance/seedance-2.0')) return 'unsupported';
    const base = referenceBase(baseUrl, protocol);
    if (!base || (runway && (!native || !isRunwayEndpoint(base))) ||
        (router && (!native || base !== 'https://openrouter.ai/api/v1'))) return 'unsupported';
    return protocol;
  }
  if (model === 'seedance2' || model === 'bytedance/seedance-2.0') return 'unsupported';
  if (runway) {
    return isRunwayEndpoint(baseUrl) && !isArkProvider(providerId, baseUrl) &&
      (model === 'veo3.1' || model === 'veo3.1_fast') ? 'runway-video' : 'unsupported';
  }
  if (isArkProvider(providerId, baseUrl)) {
    return isArkVideoModel(providerId, baseUrl, model) && !isAgnesEndpoint(baseUrl) ? 'ark-video' : 'unsupported';
  }
  if (isAgnesEndpoint(baseUrl)) return agnesVideoFeatures(baseUrl, model) ? 'agnes-video' : 'unsupported';
  return 'openai-videos';
}

export function isArkMediaModel(type: string, model: string): boolean {
  return (type === 'video' && /^(?:doubao|dreamina)-seedance-/i.test(model)) ||
    (type === 'image' && /^doubao-seedream-/i.test(model));
}

export function missingArkKey(
  providers: readonly ProviderConfig[], type: string, model: string, providerId?: string,
): boolean {
  const pinned = providers.find(provider => provider.id === providerId);
  if (providerId && !isArkProvider(providerId, pinned?.baseUrl ?? '')) return false;
  if (!isArkMediaModel(type, model) && !(providerId && (type === 'image' || type === 'video'))) return false;
  return !providers.some(provider => provider.kind === 'openai-compatible' && provider.enabled &&
    (!providerId || provider.id === providerId) && provider.baseUrl?.trim() &&
    isArkProvider(provider.id, provider.baseUrl) && (provider.hasApiKey || provider.apiKey?.trim()));
}

export function isArkVideoModel(providerId: string, baseUrl: string, model: string): boolean {
  // A catalog prefix or a provider path identifies the family for canvas
  // validation, but does not make that ID a native Ark model.
  return seedanceId.test(model) && isArkProvider(providerId, baseUrl);
}

// Never send an explicit account or explicitly pinned provider+model request to a different endpoint.
export function compatibleMediaFallback(
  providers: readonly ProviderConfig[],
  modality: ModelModality,
  model?: string,
  providerId?: string,
): ProviderConfig | undefined {
  if (modality !== 'image' && modality !== 'audio') return;
  if (model?.startsWith('opendesign:')) return;
  if (providerId && (providerId !== 'atlascloud' || Boolean(model?.trim()))) return;
  return providers.find(p => {
    if (p.kind !== 'openai-compatible' || !p.enabled || !p.baseUrl?.trim()) return false;
    if (requiresCompatibleKey(p.id, p.baseUrl) && !p.hasApiKey && !p.apiKey?.trim()) return false;
    if (modality === 'audio' && isArkProvider(p.id, p.baseUrl)) return false;
    return Boolean((modality === 'image' ? p.defaultImageModel : p.defaultAudioModel)?.trim());
  });
}

export function arkVideoModes(model: string): string[] {
  if (/-t2v-/i.test(model)) return ['text-to-video'];
  const modes = ['image-to-video'];
  if (!/-i2v-/i.test(model)) modes.push('text-to-video');
  if (!/-1-0-pro/i.test(model)) modes.push('first-last-frame');
  if (!/-1-[05]-/.test(model) || /-1-0-lite-i2v-/i.test(model)) modes.push('reference-to-video');
  return modes;
}
