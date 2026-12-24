import { safeRechargeUrl, type LinkBilling } from '../../../shared/link-billing.ts';
import { isOpenDesignVideoDownloadError } from '../../../shared/video-download-phase.ts';
import { ApiError } from '../api/job-poll.ts';

export function parseLinkBilling(raw: unknown): LinkBilling | undefined {
  if (!raw || typeof raw !== 'object') return;
  const billing = raw as Partial<LinkBilling>;
  if (billing.code !== 'insufficient_balance' && billing.code !== 'tier_limit_exceeded') return;
  return {
    code: billing.code,
    ...(typeof billing.resetAt === 'string' && billing.resetAt ? { resetAt: billing.resetAt } : {}),
    rechargeUrl: safeRechargeUrl(billing.rechargeUrl, ''),
  };
}

export function linkBilling(error: unknown): LinkBilling | undefined {
  if (!(error instanceof ApiError)) return;
  if (isOpenDesignVideoDownloadError(error)) return;
  return parseLinkBilling((error.body as { billing?: unknown } | undefined)?.billing);
}
