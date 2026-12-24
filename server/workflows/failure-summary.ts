import { classifyTrackingError } from '../../shared/tracking-config.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { structuredTrackingError } from '../../shared/tracking-error.ts';
import type { CanvasNode, VideoOrder, WorkflowJob } from '../../shared/types.ts';
import type { NodeFailure } from '../../shared/workflow-scope.ts';
import { FailedVideoOrderReplayError, VideoPendingError, VideoRecoveryAccessError } from '../providers/errors.ts';
import { OpenDesignMediaError, VideoSubmissionUnknownError } from '../providers/opendesign.ts';

function reason(error: unknown, taskId?: string): NodeFailure['reason'] {
  if (taskId || error instanceof VideoPendingError || error instanceof VideoSubmissionUnknownError ||
      error instanceof FailedVideoOrderReplayError || error instanceof VideoRecoveryAccessError ||
      (error instanceof OpenDesignMediaError && error.status === 409)) return 'order';
  if (error instanceof NodeValidationError) {
    return error.code?.includes('_missing_') || error.code === 'media_input_missing' ? 'input' : 'other';
  }
  if (structuredTrackingError(error) === 'insufficient_balance') return 'balance';
  switch (classifyTrackingError(error)) {
    case 'network': case 'timeout': return 'network';
    case 'input_policy_rejected': case 'output_policy_rejected': case 'content_policy': return 'policy';
    default: return 'other';
  }
}

// Keep the exact receipt that triggered confirmation. The workflow's initial
// project snapshot may contain an unrelated, already resolved timeout.
export class VideoOrderConfirmationError extends NodeValidationError {
  readonly taskId: string;

  constructor(message: string, taskId: string) {
    super(message);
    this.taskId = taskId;
  }
}

export function nodeFailure(node: CanvasNode, error: unknown, child?: WorkflowJob): NodeFailure {
  const taskId = error instanceof VideoOrderConfirmationError ? error.taskId : child?.videoTask?.taskId;
  const settled = child?.videoTask?.status === 'failed' && !(error instanceof VideoOrderConfirmationError);
  return { nodeId: node.id, jobId: child?.id, reason: reason(error, settled ? undefined : taskId), taskId, batchWarning: child?.batchWarning };
}

export function recoveryWarning(order: VideoOrder | undefined, orders: VideoOrder[] | undefined,
  refused: boolean, data: CanvasNode['data'], count = Math.min(4, Math.round(data.batchCount ?? 1))) {
  if (refused && order?.jobId) {
    const job = order.jobId;
    if (order.id === `${job}-b0`) return 0;
    // A final receipt also uses the job ID. Earlier takes may have been saved without a receipt.
    if (order.id === job && orders && !orders.some(other => other.jobId === job && other.id !== job) &&
        !data.takeHistory?.some(take => take.createdAt >= order.take.createdAt)) return 0;
  }
  return data.batchWarning || (count > 1 ? count : 0);
}
