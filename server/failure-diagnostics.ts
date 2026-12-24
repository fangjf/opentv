import type { GenerationFinished, WorkflowRunFinished } from './tracking-inputs.ts';

const nodeTypes = new Set(['text', 'script', 'director', 'image', 'video', 'audio', 'editor', 'stage3d']);
const workflowStages = new Set(['preflight', 'prepare', 'queue', 'submit', 'generate', 'save']);

function failureReason(error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'SCULTA_INPUT': return 'missing_input';
    case 'SCULTA_UNAVAILABLE': return 'engine_unavailable';
    case 'SCULTA_UNSUPPORTED': return 'unsupported';
    case 'SCULTA_PROCESS': case 'process': return 'process';
    case 'LOCAL_OUTPUT_INVALID': return 'invalid_output';
    case 'ENOSPC': case 'EDQUOT': return 'disk_full';
    case 'EPERM': case 'EACCES': case 'EROFS': return 'permission';
    case 'ENOENT': return 'missing_file';
    case 'local_video_engine_not_ready': case 'local_image_engine_not_ready': return 'engine_not_ready';
    case 'local_video_endpoint_unsupported': case 'local_image_endpoint_unsupported': return 'endpoint_unsupported';
    case 'local_video_invalid_request': case 'local_image_invalid_request': return 'invalid_request';
    case 'local_image_generation_failed': return 'generation_failed';
    case 'local_video_connection_failed': case 'local_image_connection_failed': return 'connection_failed';
    default: return 'other';
  }
}

const taskCodes = new Set([
  'insufficient_balance', 'insufficient_credits', 'tier_limit_exceeded', 'plan_required', 'forbidden', 'not_entitled',
  'unauthorized', 'auth_expired', 'invalid_token', 'token_expired', 'rate_limited', 'rate_limit_exceeded',
  'too_many_requests', 'video_concurrency_limit_exceeded', 'request_state_unknown',
  'content_policy_violation', 'input_image_rejected', 'inputimagesensitivecontentdetected',
]);

export function platformTaskCode(value: unknown) {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return taskCodes.has(code) ? code : 'other';
}

export function generationDiagnostics(input: GenerationFinished) {
  const requested = input.requestedCount ?? 1;
  const succeeded = input.succeededCount ?? (input.outcome === 'success' ? requested : 0);
  const counts = {
    requested_count: requested,
    succeeded_count: succeeded,
    failed_count: requested - succeeded,
    ...(input.nodeDigest && /^[a-f0-9]{64}$/.test(input.nodeDigest) ? { node_id: input.nodeDigest } : {}),
  };
  if (input.nodeType === 'stage3d') return { ...counts, ...scultaFailure(input) };
  const { videoFrames, failureStage, upstreamErrorCode } = input;
  const failure = input.outcome === 'failure';
  return {
    ...counts,
    ...(input.nodeType === 'video' && videoFrames && typeof videoFrames.first === 'boolean' && typeof videoFrames.last === 'boolean'
      ? { has_first_frame: videoFrames.first, has_last_frame: videoFrames.last } : {}),
    ...(failure && failureStage && (workflowStages.has(failureStage) || ['read', 'upload', 'quote', 'poll', 'download'].includes(failureStage))
      ? { failure_stage: failureStage } : {}),
    ...(failure && failureStage === 'poll' && upstreamErrorCode !== undefined
      ? { upstream_error_code: platformTaskCode(upstreamErrorCode) } : {}),
  };
}

function scultaFailure(input: GenerationFinished) {
  const stage = input.scultaStage;
  if (input.outcome !== 'failure' || input.nodeType !== 'stage3d' || input.modelProvider !== 'sculta' ||
    !(stage === 'build' || stage === 'render' || stage === 'save')) return {};
  return { failure_stage: stage, failure_reason: failureReason(input.error) };
}

export function workflowFailure(input: WorkflowRunFinished) {
  if (input.outcome !== 'failure') return {};
  const { failureStage, failedNodeType, failedGenerationId } = input;
  return {
    failure_stage: failureStage && workflowStages.has(failureStage) ? failureStage : 'workflow',
    failure_reason: failureReason(input.error),
    ...(failedGenerationId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(failedGenerationId)
      ? { failed_generation_id: failedGenerationId } : {}),
    ...(failedNodeType && nodeTypes.has(failedNodeType) ? { failed_node_type: failedNodeType } : {}),
  };
}
