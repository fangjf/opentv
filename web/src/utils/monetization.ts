import { localVideoHttpFailure, localMediaMessage } from '../i18n/local-media.ts';
import { imagineArtFailure } from '../../../shared/imagineart-failure.ts';
import type { CanvasNodeData, ProjectMetadata, ProviderConfig } from '../../../shared/types.ts';
import {
  isOpenDesignVideoDownloadAuthExpiredMessage,
  isOpenDesignVideoDownloadError,
} from '../../../shared/video-download-error.ts';

export type NodeMonetizationErrorCode = NonNullable<CanvasNodeData['errorCode']>;

export function nodeErrorHookId(
  errorCode: CanvasNodeData['errorCode'],
  isVideoDownloadFailure: boolean,
): 'node_402_topup' | 'node_403_upgrade' | 'session_expired_401' | null {
  if (errorCode === 'insufficient_balance' && !isVideoDownloadFailure) return 'node_402_topup';
  if (errorCode === 'tier_limit_exceeded' && !isVideoDownloadFailure) return 'node_403_upgrade';
  if (errorCode === 'auth_expired') return 'session_expired_401';
  return null;
}

function nestedErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (!error || typeof error !== 'object') return '';
  const record = error as { message?: unknown; body?: unknown };
  if (typeof record.message === 'string') return record.message;
  return nestedErrorMessage(record.body);
}

function nestedStatus(error: unknown, expected: number): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; body?: unknown };
  return record.status === expected || nestedStatus(record.body, expected);
}

function nestedAuthExpired(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { authExpired?: unknown; body?: unknown };
  return record.authExpired === true || nestedAuthExpired(record.body);
}

export function classifyNodeError(error: unknown): NodeMonetizationErrorCode | undefined {
  const message = nestedErrorMessage(error);
  const body = (error as { body?: Record<string, unknown> } | null)?.body;
  if (typeof body?.code === 'string' && /^local_(?:image|video)_/.test(body.code)) return undefined;
  if (localMediaMessage(message, 'en-US') || localVideoHttpFailure(message)) return undefined;
  if (imagineArtFailure(message)) return undefined;
  if (isOpenDesignVideoDownloadError(error)) {
    if (isOpenDesignVideoDownloadAuthExpiredMessage(message) || nestedStatus(error, 401) || nestedAuthExpired(error)) {
      return 'auth_expired';
    }
    return undefined;
  }
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown }).status;
    if (status === 429) {
      const code = body?.code;
      return code === 'video_concurrency_limit_exceeded' || code === 'tier_limit_exceeded' ? code : 'rate_limited';
    }
    if (typeof status === 'number' && status >= 500) return undefined;
    if (body?.code === 'input_image_rejected') return body.code;
    if (body?.code === 'link_forbidden') return undefined;
    const billingCode = (body?.billing as { code?: unknown } | undefined)?.code;
    if (billingCode === 'insufficient_balance') return 'insufficient_balance';
    if (billingCode === 'tier_limit_exceeded') return 'tier_limit_exceeded';
    if (body?.authExpired === true) return 'auth_expired';

    if (status === 402) return 'insufficient_balance';
    if (status === 403) return 'tier_limit_exceeded';
    if (status === 401) return 'auth_expired';
  }

  if (!message) return undefined;

  if (/\bHTTP\s*5\d\d\b|service\s*unavailable/i.test(message)) return undefined;
  const limitMatch =
    /(video[_\s]*concurrency[_\s]*limit[_\s]*exceeded)|(tier[_\s]*limit[_\s]*exceeded)|\bHTTP\s*429\b|rate\s*limit/i.exec(
      message,
    );
  if (limitMatch) {
    if (limitMatch[1]) return 'video_concurrency_limit_exceeded';
    if (limitMatch[2]) return 'tier_limit_exceeded';
    return 'rate_limited';
  }
  if (/\bHTTP\s*402\b|insufficient[_\s]*(balance|credits?)/i.test(message)) {
    return 'insufficient_balance';
  }
  if (/\bHTTP\s*403\b|tier[_\s]*limit[_\s]*exceeded/i.test(message)) {
    return 'tier_limit_exceeded';
  }
  if (/\bHTTP\s*401\b|session[_\s]*expired|sign in to opendesign again/i.test(message)) {
    return 'auth_expired';
  }
  return undefined;
}

export function isPaidMultimodalPlan(plan?: string | null): boolean {
  if (!plan) return false;
  const normalized = plan.trim().toLowerCase();
  return /(?:^|[^a-z])(plus|pro|max|ultra|team|enterprise|business)(?:$|[^a-z])/.test(normalized);
}

export function hasConfiguredByokProvider(providers: readonly ProviderConfig[]): boolean {
  return providers.some((provider) => {
    if (!provider.enabled) return false;
    if (provider.kind === 'opendesign-account' || provider.kind === 'local-video') return false;
    if (provider.id === 'comfyui') return true;
    return Boolean(provider.hasApiKey || provider.apiKey?.trim());
  });
}

export function resolveTemplatePlacementId(
  project?: Pick<ProjectMetadata, 'sourceTemplateId' | 'tags'> | null,
): string | undefined {
  const raw = project?.sourceTemplateId?.trim();
  if (raw) {
    const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 120);
    if (cleaned) return /^tpl[-_]/i.test(cleaned) ? cleaned : `tpl_${cleaned}`;
  }
  const tplTag = project?.tags?.find((tag) => /^tpl[-_]/i.test(tag.trim()));
  if (tplTag) {
    const cleaned = tplTag.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 120);
    if (cleaned) return cleaned;
  }
  return undefined;
}
