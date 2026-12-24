import type { ModelAdvice } from '../../shared/model-alternatives.ts';

export class ModelUnavailableError extends Error {
  readonly modelId: string;
  readonly alternatives: string[];
  readonly advice?: ModelAdvice;
  constructor(modelId: string, message: string, alternatives: string[] = [], advice?: ModelAdvice) {
    super(message);
    this.name = 'ModelUnavailableError';
    this.modelId = modelId;
    this.alternatives = alternatives;
    this.advice = advice;
  }
}

export class MissingProviderCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingProviderCredentialsError';
  }
}

export class FailedVideoOrderReplayError extends Error {}

export class VideoRecoveryAccessError extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403) {
    super(status === 401
      ? 'Sign in to recover the video / 请登录后取回视频'
      : 'Switch to the original account and workspace / 请切回原账号和工作区');
    this.name = 'VideoRecoveryAccessError';
    this.status = status;
  }
}

export class VideoPendingError extends Error {
  readonly taskId: string;
  /** `needs_reconciliation`: the platform has not confirmed the submission result yet. */
  readonly timedOut: boolean | 'needs_reconciliation';
  /** The node now requests other settings. Nothing was submitted for them. */
  readonly inputsChanged: boolean;
  readonly orderId?: string;
  readonly nodeId?: string;

  constructor(taskId: string, timedOut: boolean | 'needs_reconciliation', changed?: { orderId: string; nodeId: string }) {
    super(changed && !taskId
      ? 'No task ID received. Check the original workspace orders before confirming a new order. Another charge may apply.'
      : changed
      ? `Current model not submitted. Checking original task ${taskId}, which is still unconfirmed. ` +
        'Check it again, or confirm one new order on the video node. Another charge may apply.'
      : timedOut === 'needs_reconciliation'
      ? `Submission result for cloud video task ${taskId} is pending confirmation. Do not submit another order. Check the original task in Jobs later.`
      : (timedOut ? 'Local wait timed out. ' : '') +
      `Cloud video task ${taskId} may still be processing and may incur charges. Check the original task in Jobs. Do not submit another order. ` +
      (timedOut ? '本地等待超时。' : '') +
      `云端视频任务（${taskId}）可能仍在处理中，仍可能扣费。请在任务队列继续查询原任务，请勿重复下单。`,
    );
    this.name = 'VideoPendingError';
    this.taskId = taskId;
    this.timedOut = timedOut;
    this.inputsChanged = Boolean(changed);
    this.orderId = changed?.orderId;
    this.nodeId = changed?.nodeId;
  }
}

// A pending video order pauses the workflow queue. The exception is an unconfirmed
// submission outside adaptation: the order is kept for recovery, its downstream
// nodes are skipped, and the released slot goes to the other shots.
export function pendingVideoStopsQueue(error: unknown, isAdaptation: boolean | undefined): boolean {
  return error instanceof VideoPendingError && (Boolean(isAdaptation) || error.timedOut !== 'needs_reconciliation');
}

export class MediaNodeBusyError extends Error {
  readonly needsChoice: boolean;
  constructor(cause?: unknown, needsChoice = false) {
    super(needsChoice ? 'Check completed items and costs on the node before generating again.'
      : 'Media node busy. Check the current run before retrying.', { cause });
    this.needsChoice = needsChoice;
  }
}
