import { createHash } from 'node:crypto';
import type { VideoSpec } from '../../shared/workflow-scope.ts';
import type { VideoReceipt } from './opendesign.ts';
import type { OpenDesignVideoQueue } from './opendesign-video-queue.ts';

export type BeforeVideoDispatch = (
  submission?: { workspaceId?: string },
  spec?: Partial<VideoSpec>,
) => Promise<void>;

export interface VideoQueueStateEvent {
  status: 'queued' | 'running';
  queueAhead?: number;
  queueReason?: 'video_slot' | 'workflow';
  reason?: 'slot_wait' | 'rate_limited_requeue' | 'accepted' | 'direct';
}

export interface OpenDesignVideoOptions {
  beforeDispatch?: BeforeVideoDispatch;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onQueueState?: (state: VideoQueueStateEvent) => Promise<void> | void;
  videoBatch?: import('../workflows/video-batch.ts').VideoBatchItem;
  onReceipt?: (receipt: VideoReceipt, spec: Partial<VideoSpec>) => Promise<void>;
  recoverableOrder?: boolean; // Only persisted receipts with account identity support recovery.
  onProgress?: (progress: number, message?: string) => void;
  model: string;
  mode?: string;
  prompt: string;
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: Array<string | Buffer>;
  video?: string | Buffer;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  generateAudio?: boolean;
  idempotencyKey?: string;
  workspaceId?: string;
  workspaceByUser?: Record<string, string>;
  queueTicket?: number;
  queueMaxConcurrency?: number;
  queueAbortSignal?: AbortSignal;
  onQueueEntered?: () => void;
  videoQueue?: OpenDesignVideoQueue;
  signal?: AbortSignal;
}

export function buildRetryIdempotencyKey(baseKey: string, attempt: number): string {
  if (attempt <= 0) return baseKey;
  const suffix = `:q${attempt}`;
  if (baseKey.length + suffix.length <= 128) return `${baseKey}${suffix}`;
  const digest = createHash('sha256').update(baseKey).digest('hex').slice(0, 16);
  const maxPrefix = Math.max(1, 128 - suffix.length - digest.length - 1);
  return `${baseKey.slice(0, maxPrefix)}-${digest}${suffix}`;
}

export function dedupeOpenDesignVideoReferenceImages(opts: {
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: Array<string | Buffer>;
}): Array<string | Buffer> {
  if (!opts.referenceImages?.length) return [];
  const sameInput = (a: string | Buffer | undefined, b: string | Buffer): boolean => {
    if (a === undefined) return false;
    if (typeof a === 'string' && typeof b === 'string') return a === b;
    if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
    return false;
  };
  const deduped: Array<string | Buffer> = [];
  for (const ref of opts.referenceImages) {
    if (sameInput(opts.image, ref) || sameInput(opts.lastImage, ref)) continue;
    if (deduped.some((existing) => sameInput(existing, ref))) continue;
    deduped.push(ref);
  }
  return deduped;
}

export function videoSubmission(text: string, status: number,
  parse: (text: string, modality: 'video', status: number) => { isUnknownState: boolean; taskId?: string }) {
  const { taskId, isUnknownState } = parse(text, 'video', status);
  if (taskId && /^[A-Za-z0-9_-]+$/.test(taskId)) return { taskId };
  if (!isUnknownState && !taskId && [400, 402, 413, 415, 422].includes(status)) {
    try {
      const payload = JSON.parse(text);
      if (payload?.error || payload?.code) return { refused: true };
    } catch {
      // fail-open: unreadable gateway errors must leave the original order pending.
      return undefined;
    }
  }
}
