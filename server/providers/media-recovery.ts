import { videoSubmission } from './opendesign-video-options.ts';
import { hasInputImageMarker, inputImageCode, isInputImageRejection, policyFields } from '../../shared/content-policy.ts';
import { isUnconfirmedVideoTask, NEEDS_RECONCILIATION } from './media-status.ts';
import { amrFetch } from './link.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { currentGeneration } from '../generation-tracking.ts';
import type { VideoOrder } from '../../shared/types.ts';

export type VideoReceipt = Pick<VideoOrder, 'taskId' | 'taskUrl' | 'compatible' | 'waitTimedOut' | 'workspaceId' | 'accountHash' | 'status' | 'actualCostUsd'> & {
  modelId: string;
  estimatedCostUsd?: number;
};
export type VideoOrderUpdate = (status: 'succeeded' | 'failed' | 'pending', cost?: number, upscaleNeedsReview?: true, failureMessage?: string) => Promise<void>;

const ACTIVE_VIDEO_TASK_STATUSES = new Set(['running', 'processing', 'downloading', 'uploading']);

export function isActiveVideoTaskStatus(status: unknown): boolean {
  return ACTIVE_VIDEO_TASK_STATUSES.has(String(status ?? '').toLowerCase());
}

export { isUnconfirmedVideoTask, NEEDS_RECONCILIATION };

// Consecutive unconfirmed polls before the local wait stops and the video slot is released.
export const UNCONFIRMED_VIDEO_TASK_POLLS = 3;

export interface VideoPollState { lastRunningMs?: number; unconfirmedPolls?: number }

// Count consecutive unconfirmed polls. Callers with a recoverable order stop on them
// (see mediaPollDelay); callers without one keep the original running-based wait.
export function videoPollState(previous: VideoPollState, task: Record<string, unknown>, elapsedMs: number): VideoPollState {
  const unconfirmedPolls = isUnconfirmedVideoTask(task) ? (previous.unconfirmedPolls ?? 0) + 1 : undefined;
  return { ...(isActiveVideoTaskStatus(task.status) ? { lastRunningMs: elapsedMs } : {}), ...(unconfirmedPolls ? { unconfirmedPolls } : {}) };
}

// Keep the original order when recovery finds it still pending. Record only
// whether its submission result is unconfirmed; never re-submit the generation.
export async function markPendingVideoOrder(
  order: { waitTimedOut?: boolean | typeof NEEDS_RECONCILIATION }, task: Record<string, unknown>,
  update: (status: 'pending') => Promise<void>,
): Promise<undefined> {
  const unconfirmed = isUnconfirmedVideoTask(task);
  if (unconfirmed === (order.waitTimedOut === NEEDS_RECONCILIATION)) return;
  order.waitTimedOut = unconfirmed ? NEEDS_RECONCILIATION : true;
  await update('pending');
}

// Only a recent, explicit running state can extend the wait for a video.
// Do not spend the extra time on an ambiguous submission or a dead connection.
// An unconfirmed task stops the local wait after a short confirmation.
export function mediaPollDelay(elapsedMs: number, timeoutMs: number, lastRunningMs?: number, unconfirmedPolls = 0) {
  if (unconfirmedPolls >= UNCONFIRMED_VIDEO_TASK_POLLS) return 0;
  if (elapsedMs < timeoutMs) return 2500;
  if (lastRunningMs === undefined || elapsedMs - lastRunningMs >= 90_000 || elapsedMs >= 30 * 60_000) return 0;
  return 15_000;
}

// Retry only a temporary refusal before an image task was accepted. The caller
// keeps the original body, account, uploads and idempotency key for both attempts.
export async function submitImageWithRecovery(
  url: string, headers: Record<string, string>, body: string,
  check: () => Promise<void>, signal?: AbortSignal,
  onRetry?: () => void,
) {
  const send = async () => {
    signal?.throwIfAborted();
    await check();
    const deadline = AbortSignal.timeout(90_000);
    const response = await amrFetch(url, {
      method: 'POST', headers, body,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    currentGeneration()?.response(response.status);
    return response;
  };
  const res = await send();
  if (res.status !== 503 || !headers['Idempotency-Key'] || res.headers.has('Retry-After')) return res;
  const refusal = await res.clone().json().catch(() => null);
  if (refusal?.error !== 'service_unavailable' || refusal.task_id ||
      !/membership entitlement is temporarily unavailable/i.test(String(refusal.message))) return res;
  await res.body?.cancel().catch(() => {});
  onRetry?.();
  await delay(1500, undefined, { signal });
  return send();
}

// A paid task already exists. Never re-submit the generation to recover its bytes.
export async function downloadVideoContent(
  url: string, headers: Record<string, string>, signal?: AbortSignal,
  onRetry?: () => void, attemptMs = 120_000,
  onHttpError?: (res: Response) => Promise<void>,
): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(attemptMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let status: number | undefined;
    try {
      const res = await amrFetch(url, { headers, signal: combined });
      status = res.status;
      if (!res.ok) {
        if (onHttpError) await onHttpError(res);
        await res.body?.cancel().catch(() => {});
        throw new Error(`OpenDesign video download HTTP ${status}`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!bytes.length) throw new Error('OpenDesign video download empty');
      return bytes;
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt || (status !== undefined && status >= 300 && status < 500)) throw error;
      onRetry?.();
      await delay(500, undefined, { signal });
    }
  }
}

export function mediaTaskError(task: Record<string, unknown>) {
  const code = task.error && typeof task.error === 'object' && 'code' in task.error ? task.error.code : task.error;
  if (code === 'content_policy_violation' && hasInputImageMarker(task)) {
    return { code, target: 'input_image' };
  }
  return task.error;
}

export function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Closing an accepted order allows a new paid submission. Ignore policy words in
// diagnostics and echoed request data unless the response identifies a rejection.
export function confirmedPollRejection(status: number, text: string) {
  if (![400, 403, 422].includes(status)) return;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text.trim();
  }
  const body = policyFields(payload);
  const error = policyFields(body?.error) ?? body;
  const details = policyFields(error?.details);
  const code = error?.code ?? error?.type ?? error?.error ?? payload;
  const codes = [code, error?.provider_code, error?.upstream_code, error?.error_code, details?.code];
  if (codes.some(value => typeof value === 'string' && /^InputImageSensitiveContentDetected/i.test(value))) {
    return inputImageCode;
  }
  if (typeof code !== 'string') return;
  if (/^content_policy_violation$/i.test(code)) {
    return isInputImageRejection(text) ? inputImageCode : 'content_policy_violation';
  }
  const side = /^(input|output)(?:_policy(?:_rejected)?|(?:image|text|prompt|audio|video)?sensitivecontentdetected(?:\..*)?)$/i.exec(code);
  if (side?.[1].toLowerCase() === 'input' && isInputImageRejection(text)) return inputImageCode;
  if (side) return side[1].toLowerCase() + '_policy_rejected';
}

export async function pollMediaResponse(
  taskUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  onFailed: (() => Promise<void>) | undefined,
  mediaError: (status: number, text: string) => Error & { code?: string },
) {
  let res: Response;
  try {
    res = await amrFetch(taskUrl, { headers, signal: combinedSignal(30_000, signal) });
  } catch (err) {
    if (signal?.aborted) throw err;
    return; // Transient transport failures keep the accepted task pending.
  }
  currentGeneration()?.response(res.status);
  if (![400, 401, 402, 403, 422].includes(res.status)) return res;

  // fail-open: without a readable response the order remains pending.
  const text = await res.text().catch(() => '');
  if (confirmedPollRejection(res.status, text)) {
    await onFailed?.();
    throw mediaError(res.status, text);
  }
  if (res.status !== 400 && res.status !== 422) {
    const error = mediaError(res.status, text);
    if (!error.code) throw error;
  }
  throw new Error(`OpenDesign task poll HTTP ${res.status}`);
}

// An HTTP error may describe the replay itself, not the original request.
// A task ID always wins. Only an explicit business refusal can close the order.
export async function replayVideoRequest(batch: NonNullable<VideoOrder['batch']>, url: string, headers: Record<string, string>,
  parse: Parameters<typeof videoSubmission>[2], signal?: AbortSignal) {
  const { originalVideoRequest } = await import('../workflows/media-batches.ts');
  const { key, body } = originalVideoRequest(batch);
  try {
    const response = await amrFetch(url, {
      method: 'POST', body, signal: combinedSignal(90_000, signal),
      headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    });
    return videoSubmission(await response.text(), response.status, parse);
  } catch {
    signal?.throwIfAborted();
    // A network error or unreadable body is not evidence of rejection.
    return undefined;
  }
}
