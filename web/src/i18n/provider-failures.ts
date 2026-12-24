import { isArkProvider } from '../../../shared/compatible-provider.ts';
import { compatibleFailure, compatibleFailureMessage, isCompatibleKeyDisable } from '../../../shared/compatible-failure.ts';
import type { ModelAdvice } from '../../../shared/model-alternatives.ts';
import { formatModelAdvice } from '../../../shared/model-advice-copy.ts';
import { getTranslations } from './index.ts';
import type { ProviderConfig } from '../../../shared/types.ts';

export function resolveProviderDisplayName(
  providerId: string,
  provider: ProviderConfig | undefined,
  isZh: boolean,
): string {
  const rawName = provider?.name?.trim();
  if (isArkProvider(providerId, provider?.baseUrl ?? '')) {
    if (!rawName || rawName === 'Volcengine Ark') {
      return isZh ? '火山方舟（Volcengine Ark）' : 'Volcengine Ark';
    }
    return rawName;
  }
  if (rawName) return rawName;
  if (providerId === 'atlascloud') return 'AtlasCloud';
  if (providerId === 'fal') return 'fal.ai';
  if (providerId === 'wavespeed') return 'WaveSpeedAI';
  if (providerId === 'imagineart') return 'ImagineArt';
  if (providerId === 'openai') return 'OpenAI';
  if (providerId === 'openrouter') return 'OpenRouter';
  if (providerId === 'gemini') return 'Gemini';
  if (providerId === 'deepseek') return 'DeepSeek';
  if (providerId === 'new-api') return 'New API';
  return providerId;
}

// Called only after the canvas has decided to block. Never use copy to decide readiness.
export function compatibleBlockReason(input: Parameters<typeof compatibleFailure>[0], isZh: boolean) {
  const { provider, model } = input;
  const failure = compatibleFailure(input) ??
    (model?.available === false && isCompatibleKeyDisable(model.disabledReason) ? { code: 'stale_catalog' as const } : undefined);
  if (!failure) return;
  const messages = getTranslations(isZh ? 'zh-CN' : 'en-US').compatibleFailure;
  return compatibleFailureMessage(failure, messages, resolveProviderDisplayName(provider.id, provider, isZh));
}

export function describeCompatibleFailure(advice: ModelAdvice, provider: ProviderConfig, isZh: boolean) {
  const messages = getTranslations(isZh ? 'zh-CN' : 'en-US');
  const reason = compatibleFailureMessage(advice.failure, messages.compatibleFailure, resolveProviderDisplayName(provider.id, provider, isZh));
  return formatModelAdvice(messages.modelAdvice, advice, provider.id, reason);
}
