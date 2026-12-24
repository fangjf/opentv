import { videoUpscaleProtocol } from '../../../../shared/video-upscale.ts';
import { syncDestination } from '../../../../shared/sync-lipsync.ts';
import { autoModelMessage, videoSwitchMessages } from '../../i18n/generation-modes.ts';
import { reconcileDockSelection } from './dockSpecChoices.ts';
import { manualScript } from './nodes/scriptShotEdit.ts';
import { atlasUpscaler } from '../../../../shared/atlas-upscaler.ts';
import {
  isModelAvailable,
  modelMatchesMediaMode,
  openDesignModelSupportsRequest,
  pickPreferredOpenDesignModel,
  reconcileNodeParamsForModel,
  selectMediaModel,
} from '../../../../shared/model-capabilities.ts';
import { DEFAULT_MODEL_BY_MODALITY } from '../../../../shared/model-defaults.ts';
import { getModelPresentation } from '../../../../shared/model-presentation.ts';
import {
  normalizeAudioMode,
  normalizeImageMode,
  normalizeVideoMode,
} from '../../../../shared/node-validation.ts';
import type {
  AccountStatus,
  AspectRatio, StoryEntity,
  CanvasDocument,
  CanvasNode,
  CanvasNodeData,
  ModelDescriptor,
  NodeType,
  ProviderConfig,
} from '../../../../shared/types.ts';

export interface ResolveNodeModeSwitchInput {
  nodeType: NodeType;
  nodeData: CanvasNodeData;
  nodeId?: string;
  canvas?: CanvasDocument;
  entities?: StoryEntity[];
  projectAspectRatio?: AspectRatio;
  modeId: string;
  models: readonly ModelDescriptor[];
  providers: readonly ProviderConfig[];
  accountStatus: AccountStatus | null | undefined;
  defaultModels?: Partial<Record<'text' | 'image' | 'video' | 'audio', string>>;
}

const VIDEO_FALLBACK_MODEL_BY_MODE: Record<string, string> = {
  'text-to-video': 'minimax/h3-developer/text-to-video',
  'image-to-video': DEFAULT_MODEL_BY_MODALITY.video,
  'first-last-frame': 'black-forest-labs/flux-3/first-last-frame-to-video',
  'reference-to-video': 'minimax/h3-fast/reference-to-video',
  'video-extend': 'alibaba/happywan/video-extend',
  lipsync: 'veed/lipsync',
  upscale: 'atlascloud/video-upscaler',
};

const IMAGE_FALLBACK_MODEL_BY_MODE: Record<string, string> = {
  'text-to-image': DEFAULT_MODEL_BY_MODALITY.image,
  'image-to-image': 'google/nano-banana-3/edit',
  upscale: 'atlascloud/image-upscaler',
};

function hasAtlasCloudApiKey(providers: readonly ProviderConfig[]): boolean {
  return providers.some(
    (p) => p.kind === 'atlascloud' && p.enabled && Boolean(p.hasApiKey || p.apiKey?.trim()),
  );
}

export function findCurrentModelForNode(
  modality: 'image' | 'video' | 'audio',
  nodeData: Pick<CanvasNodeData, 'model' | 'providerId'>,
  models: readonly ModelDescriptor[],
): ModelDescriptor | undefined {
  const modelId = nodeData.model?.trim();
  if (!modelId) return undefined;
  const modalityModels = models.filter((m) => m.modality === modality);
  const lowerId = modelId.toLowerCase();
  const matches = (m: ModelDescriptor) =>
    m.id === modelId || Boolean(m.aliases?.some((a) => a.toLowerCase() === lowerId));

  if (nodeData.providerId) {
    const scoped = modalityModels.find((m) => m.providerId === nodeData.providerId && matches(m));
    if (scoped) return scoped;
  }
  return modalityModels.find(matches);
}

export function modelSupportsMode(
  model: ModelDescriptor,
  modality: 'image' | 'video' | 'audio',
  normalizedMode: string,
): boolean {
  if (modality === 'image' || modality === 'video') {
    if (atlasUpscaler(model)) return normalizedMode === 'upscale';
    if (model.providerKind === 'opendesign-account') {
      return openDesignModelSupportsRequest(model, modality, { mode: normalizedMode });
    }
    return modelMatchesMediaMode(model, modality, normalizedMode);
  }
  return modelMatchesMediaMode(model, 'audio', normalizedMode);
}

export function isModelReadyForCurrentAccount(
  model: ModelDescriptor,
  providers: readonly ProviderConfig[],
  accountStatus: AccountStatus | null | undefined,
): boolean {
  if (!isModelAvailable(model)) return false;
  if (accountStatus?.signedIn && !hasAtlasCloudApiKey(providers) && model.providerKind === 'atlascloud') {
    return false;
  }
  return true;
}

const STRICT_VIDEO_TASK_MODES = new Set(['video-extend', 'lipsync', 'upscale']);

export function lipsyncModel(provider: ProviderConfig, data: Pick<CanvasNodeData, 'model' | 'providerId' | 'takeHistory'>, models: readonly ModelDescriptor[]) {
  if (!provider.enabled || !(provider.hasApiKey || provider.apiKey?.trim())) return;
  const options = models.filter(m => m.providerId === provider.id && m.modality === 'video' &&
    isModelAvailable(m) && modelSupportsMode(m, 'video', 'lipsync') &&
    (provider.kind === 'atlascloud' || syncDestination(provider, m)));
  const last = data.takeHistory?.findLast(take => take.providerId === provider.id && take.mode === 'lipsync');
  return options.find(m => m.id === data.model && data.providerId === provider.id) ??
    options.find(m => m.id === last?.modelId) ?? options[0];
}

export function isStrictVideoTaskMode(mode?: string): boolean {
  if (!mode) return false;
  return STRICT_VIDEO_TASK_MODES.has(normalizeVideoMode(mode));
}

export interface NodeMediaInputSummary {
  imageCount: number;
  videoCount: number;
  audioCount: number;
}

export function countNodeMediaInputs(
  canvas: CanvasDocument | undefined,
  node: CanvasNode,
): NodeMediaInputSummary {
  let imageCount = 0;
  let videoCount = 0;
  let audioCount = 0;

  for (const asset of node.data.inputAssets ?? []) {
    if (asset.kind === 'image') imageCount += 1;
    else if (asset.kind === 'video') videoCount += 1;
    else if (asset.kind === 'audio') audioCount += 1;
  }

  if (canvas) {
    const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
    for (const edge of canvas.edges) {
      if (edge.target !== node.id) continue;
      const source = byId.get(edge.source);
      if (!source) continue;
      if (source.type === 'image' || source.type === 'stage3d') imageCount += 1;
      else if (source.type === 'video' || source.type === 'editor') videoCount += 1;
      else if (source.type === 'audio') audioCount += 1;
    }
  }

  return { imageCount, videoCount, audioCount };
}

export { getGenerationModeLabel } from '../../i18n/generation-modes.ts';

export interface VideoModelSelectionPlan {
  compatible: boolean;
  currentMode: string;
  targetMode: string;
  modeChanged: boolean;
  incompatibilityNote?: string;
  switchActionLabel?: string;
  toastMessage?: string;
}

export function resolveVideoModelSelectionPlan({
  model,
  currentMode: rawCurrentMode,
  media,
  isZh,
}: {
  model: ModelDescriptor;
  currentMode: string;
  media: NodeMediaInputSummary;
  isZh: boolean;
}): VideoModelSelectionPlan {
  const currentMode = normalizeVideoMode(rawCurrentMode);
  if (modelSupportsMode(model, 'video', currentMode)) {
    return {
      compatible: true,
      currentMode,
      targetMode: currentMode,
      modeChanged: false,
    };
  }

  let priorities: string[];
  if (media.videoCount > 0) {
    priorities = [
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
      'reference-to-video',
      'image-to-video',
      'first-last-frame',
      'text-to-video',
    ];
  } else if (media.imageCount >= 2) {
    priorities = [
      'first-last-frame',
      'image-to-video',
      'reference-to-video',
      'text-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
    ];
  } else if (media.imageCount === 1) {
    priorities = [
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'text-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
    ];
  } else if (
    currentMode === 'reference-to-video' ||
    currentMode === 'first-last-frame' ||
    currentMode === 'image-to-video'
  ) {
    priorities = [
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'text-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
    ];
  } else if (currentMode === 'video-to-video') {
    priorities = [
      'video-extend',
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'text-to-video',
      'lipsync',
      'upscale',
    ];
  } else {
    priorities = [
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
      'text-to-video',
    ];
  }

  const targetMode =
    priorities.find(
      (candidate) => candidate !== currentMode && modelSupportsMode(model, 'video', candidate),
    ) ??
    (model.supportedModes?.[0] ? normalizeVideoMode(model.supportedModes[0]) : currentMode);

  const { incompatibilityNote, switchActionLabel, toastMessage } = videoSwitchMessages(
    currentMode, targetMode, model.displayName, media, isZh,
  );

  return {
    compatible: false,
    currentMode,
    targetMode,
    modeChanged: targetMode !== currentMode,
    incompatibilityNote,
    switchActionLabel,
    toastMessage,
  };
}

export function buildModeSwitchAutoModelToast({
  nodeType,
  modeId,
  previousModelId,
  previousModel,
  nextModelId,
  nextProviderId,
  models,
  isZh,
}: {
  nodeType: NodeType;
  modeId: string;
  previousModelId?: string;
  previousModel?: ModelDescriptor;
  nextModelId?: string;
  nextProviderId?: string;
  models: readonly ModelDescriptor[];
  isZh: boolean;
}): string | undefined {
  if (nodeType !== 'image' && nodeType !== 'video' && nodeType !== 'audio') return undefined;
  if (!nextModelId || !previousModelId || nextModelId === previousModelId) return undefined;

  const normalizedMode =
    nodeType === 'video'
      ? normalizeVideoMode(modeId)
      : nodeType === 'image'
        ? normalizeImageMode(modeId)
        : normalizeAudioMode(modeId);
  const nextModel = findCurrentModelForNode(
    nodeType,
    { model: nextModelId, providerId: nextProviderId },
    models,
  );
  const prevName = previousModel?.displayName ?? previousModelId;
  const nextName = nextModel?.displayName ?? nextModelId;
  const supported = !!previousModel && modelSupportsMode(previousModel, nodeType, normalizedMode);
  return autoModelMessage(normalizedMode, prevName, nextName, supported, isZh);
}

export function resolveNodeModeSwitchPatch({
  nodeType,
  nodeData,
  nodeId, canvas, entities, projectAspectRatio,
  modeId,
  models,
  providers,
  accountStatus,
  defaultModels,
}: ResolveNodeModeSwitchInput): Partial<CanvasNodeData> {
  if (nodeType === 'audio') {
    const targetMode = normalizeAudioMode(modeId);
    const audioTrackKind: CanvasNodeData['audioTrackKind'] =
      targetMode === 'text-to-sfx'
        ? 'sfx'
        : targetMode === 'text-to-music'
          ? 'bgm'
          : 'voiceover';
    const patch: Partial<CanvasNodeData> = { mode: targetMode, audioTrackKind };

    const currentModel = findCurrentModelForNode('audio', nodeData, models);
    let targetModel =
      currentModel &&
      isModelReadyForCurrentAccount(currentModel, providers, accountStatus) &&
      modelSupportsMode(currentModel, 'audio', targetMode)
        ? currentModel
        : undefined;

    if (!targetModel) {
      const matching = models.filter(
        (m) => m.modality === 'audio' && modelSupportsMode(m, 'audio', targetMode),
      );
      const picked = selectMediaModel(
        matching,
        [...providers],
        accountStatus?.signedIn,
        'audio',
        defaultModels?.audio,
        targetMode,
      );
      patch.model = picked?.id;
      patch.providerId = picked?.providerId;
      targetModel = picked;
    }

    if (targetMode !== 'text-to-speech' || !targetModel) {
      patch.voiceId = undefined;
      patch.speakerVoice = undefined;
    } else {
      Object.assign(
        patch,
        reconcileNodeParamsForModel('audio', { ...nodeData, ...patch }, targetModel),
      );
    }

    return patch;
  }

  if (nodeType === 'image' || nodeType === 'video') {
    const modality = nodeType;
    const targetMode =
      nodeType === 'image' ? normalizeImageMode(modeId) : normalizeVideoMode(modeId);
    const patch: Partial<CanvasNodeData> = { mode: targetMode };
    let targetModel: ModelDescriptor | undefined;
    if (nodeType === 'video' && targetMode === 'lipsync' && nodeData.providerId) {
      const provider = providers.find(p => p.id === nodeData.providerId);
      targetModel = provider && lipsyncModel(provider, nodeData, models);
      if (targetModel) {
        patch.model = targetModel.id;
        patch.providerId = targetModel.providerId;
      }
    }

    const currentModel = findCurrentModelForNode(modality, nodeData, models);
    const modalityModels = models.filter((m) => m.modality === modality);
    let sameChannel: ModelDescriptor | undefined;
    const pinned = providers.find(p => p.id === (nodeData.providerId || currentModel?.providerId));
    if (nodeType === 'video' && pinned && (pinned.kind === 'openai-compatible' || pinned.kind === 'runway') &&
        (targetMode === 'upscale' || videoUpscaleProtocol(nodeData.model))) {
      const candidates = modalityModels.filter(m => m.providerId === pinned.id && pinned.enabled &&
        (pinned.hasApiKey || pinned.apiKey?.trim()) && isModelAvailable(m) && modelSupportsMode(m, 'video', targetMode));
      const prior = nodeData.takeHistory?.findLast(t => t.providerId === pinned.id && candidates.some(m => m.id === t.modelId));
      sameChannel = candidates.find(m => m.id === nodeData.model) ?? candidates.find(m => m.id === prior?.modelId) ?? candidates[0];
      if (!sameChannel && targetMode === 'upscale') return patch;
    }
    const atlasHasKey = hasAtlasCloudApiKey(providers);
    const odEnabled = Boolean(
      accountStatus?.signedIn &&
        providers.some((p) => p.kind === 'opendesign-account' && p.enabled),
    );
    const scoped = modality === 'video' && (targetMode === 'reference-to-video' ||
      normalizeVideoMode(nodeData.mode) === 'reference-to-video') && nodeData.providerId &&
      providers.find(p => p.id === nodeData.providerId && p.kind === 'openai-compatible');
    const preferOpenDesign =
      odEnabled && (!atlasHasKey || currentModel?.providerKind === 'opendesign-account');

    targetModel ??= sameChannel ?? (currentModel &&
      isModelReadyForCurrentAccount(currentModel, providers, accountStatus) &&
      modelSupportsMode(currentModel, modality, targetMode)
        ? currentModel
        : undefined);
    if (sameChannel && targetModel === sameChannel) Object.assign(patch, { model: sameChannel.id, providerId: sameChannel.providerId });

    if (scoped && (!targetModel || targetModel.providerId !== scoped.id)) {
      const candidates = modalityModels.filter(m => m.providerId === scoped.id && scoped.enabled && (scoped.hasApiKey || scoped.apiKey) &&
        isModelReadyForCurrentAccount(m, providers, accountStatus) && modelSupportsMode(m, modality, targetMode));
      const last = nodeData.takeHistory?.findLast(t => t.providerId === scoped.id && candidates.some(m => m.id === t.modelId));
      targetModel = candidates.find(m => m.id === last?.modelId) ?? candidates[0];
      if (!targetModel) return patch;
      patch.model = targetModel.id;
      patch.providerId = scoped.id;
    }
    if (!targetModel) {
      let picked: ModelDescriptor | undefined;
      if (preferOpenDesign) {
        picked = pickPreferredOpenDesignModel(
          modality,
          modalityModels.filter((m) => m.providerKind === 'opendesign-account'),
          {
            mode: targetMode,
            preferredModelId: defaultModels?.[modality],
          },
        );
      }
      if (!picked) {
        const modeMatching = modalityModels.filter((m) =>
          modelSupportsMode(m, modality, targetMode),
        );
        picked = selectMediaModel(
          modeMatching,
          [...providers],
          accountStatus?.signedIn,
          modality,
          defaultModels?.[modality],
          targetMode,
        );
      }

      if (picked) {
        patch.model = picked.id;
        patch.providerId = picked.providerId;
        targetModel = picked;
      } else {
        const fallbackId =
          nodeType === 'video'
            ? VIDEO_FALLBACK_MODEL_BY_MODE[targetMode]
            : IMAGE_FALLBACK_MODEL_BY_MODE[targetMode];
        if (fallbackId) {
          patch.model = fallbackId;
          patch.providerId = 'atlascloud';
          targetModel = modalityModels.find((m) => m.id === fallbackId);
        }
      }
    }

    if (targetModel?.compatible?.protocol === 'sync-lipsync') {
      return { ...patch, batchCount: 1, generateAudio: false };
    }
    if (targetModel) {
      const data = { ...nodeData, ...patch };
      Object.assign(patch, nodeType === 'image'
        ? reconcileDockSelection({ id: nodeId ?? '', type: nodeType, data: nodeData }, targetModel,
          currentModel, data, canvas, entities, projectAspectRatio)
        : reconcileNodeParamsForModel(nodeType, data, targetModel));
      if (nodeType === 'video') {
        const audioCap = getModelPresentation(targetModel).audioCapability;
        if (audioCap === 'always-on') {
          patch.generateAudio = true;
        } else if (audioCap === 'unsupported') {
          patch.generateAudio = false;
        }
      }
    }

    return patch;
  }

  if (nodeType === 'script' && modeId === 'manual' && nodeData.scriptShots?.length) {
    return manualScript(nodeData.scriptShots);
  }
  return { mode: modeId };
}

export function showTakeSelector(takeCount: number, hasScriptShots: boolean, mode?: string) {
  // Script takes restore text only, leaving manually edited shots unchanged.
  return takeCount > 1 && !(hasScriptShots && mode === 'manual');
}

export function textModeOptions(copy: { chat: string; director: string; manual: string }, hasScriptShots: boolean) {
  const options = [
    { id: 'chat' as const, label: copy.chat },
    { id: 'director' as const, label: copy.director },
  ];
  return hasScriptShots ? [...options, { id: 'manual' as const, label: copy.manual }] : options;
}
