import { digest } from './media-guard.ts';
import { randomUUID } from 'node:crypto';
import { VIDEO_REPLAY_WINDOW_MS } from '../../shared/video-order-inputs.ts';
import type { VideoOrder } from '../../shared/types.ts';

type Scope = Pick<VideoOrder, 'workspaceId' | 'accountHash'>;
type Batch = NonNullable<VideoOrder['batch']>;
type Draft = Pick<VideoOrder, 'canvasId' | 'nodeId' | 'inputKey' | 'imageInputs' | 'id' | 'jobId' | 'completionDigest'>;
const sameScope = (a: Scope, b: Scope) => a.accountHash === b.accountHash && a.workspaceId === b.workspaceId;

export function videoBatchRun(last: VideoOrder | undefined, total: number, inputFingerprint: string, replaces?: string, resume?: VideoOrder) {
  if (last?.supersededBy) last = undefined;
  const prior = resume ?? last;
  if (prior?.batch && prior.status === 'failed' && prior.actualCostUsd) throw new Error('Check the charge on the node.');
  let id = resume?.batch?.id ?? String(randomUUID());
  let owner: Scope | undefined = resume;
  return (index: number, draft: Draft, take: (modelId: string) => VideoOrder['take'], save: (order: VideoOrder) => Promise<void>) => {
    let attempt = resume?.status === 'failed' && resume.batch?.index === index ? resume.batch.attempt + 1 : 0;
    let pending: VideoOrder | undefined;
    return {
      async reserve(scope: Scope, modelId: string, body: string) {
        if (owner && !sameScope(scope, owner)) throw new Error('Video account changed.');
        if (!owner && last?.status === 'failed' && last.batch?.index === index && last.batch.total === total &&
            last.batch.inputFingerprint === inputFingerprint && last.batch.replaces === replaces && sameScope(last, scope)) {
          if (!/^[a-zA-Z0-9-]{1,80}$/.test(last.batch.id) || !Number.isSafeInteger(last.batch.attempt) || last.batch.attempt < 0) {
            throw new Error('Invalid prior video attempt.');
          }
          id = last.batch.id;
          attempt = last.batch.attempt + 1;
        }
        if (resume && (resume.batch?.inputFingerprint !== inputFingerprint || resume.batch.total !== total ||
            !/^[a-zA-Z0-9-]{1,80}$/.test(id) || !Number.isSafeInteger(attempt))) throw new Error('Video order changed.');
        owner = scope;
        const key = id + '-b' + index + '-r' + attempt;
        const batch: Batch = {
          id, index, total, attempt, key, replaces, inputFingerprint,
          firstSubmittedAt: Date.now(), requestFingerprint: digest(body), requestBody: body,
        };
        const orderTake = take(modelId);
        const orderId = pending ? draft.id + '-r' + attempt : draft.id;
        pending = { ...draft, ...scope, id: orderId, take: { ...orderTake, id: 'take-' + orderId }, batch, status: 'pending', taskId: '' };
        await save(pending);
        return key;
      },
      async rejected() {
        if (!pending?.batch) throw new Error('Missing video reservation.');
        await save({ ...pending, status: 'failed', batch: { ...pending.batch, requestBody: undefined } });
        attempt++;
      },
      receipt(order: VideoOrder): VideoOrder {
        if (!pending?.batch) return order;
        return { ...order, id: pending.id, take: { ...order.take, id: pending.take.id }, batch: { ...pending.batch, requestBody: undefined } };
      },
    };
  };
}

export type VideoBatchItem = ReturnType<ReturnType<typeof videoBatchRun>>;

export function originalVideoRequest(batch: Batch, now = Date.now()) {
  const age = now - batch.firstSubmittedAt;
  if (!batch.requestBody || digest(batch.requestBody) !== batch.requestFingerprint || !(age >= 0 && age < VIDEO_REPLAY_WINDOW_MS) ||
      batch.key.length > 128 || batch.key !== batch.id + '-b' + batch.index + '-r' + batch.attempt) {
    throw new Error('Video submission not confirmed. Check the original order before retrying.');
  }
  return { key: batch.key, body: batch.requestBody };
}
