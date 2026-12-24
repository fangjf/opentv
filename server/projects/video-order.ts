import { expiredVideoSubmission } from '../../shared/video-order-inputs.ts';
import { FailedVideoOrderReplayError } from '../providers/errors.ts';
import type { ProjectMetadata, VideoOrder } from '../../shared/types.ts';

// The project lock covers the provisional order, task ID and first settlement.
export function settleVideoOrder(project: ProjectMetadata, order: VideoOrder, deltaUsd: number, conflictMessage: string) {
  const orders = (project.videoOrders ??= []);
  let index = orders.findIndex(o => order.taskId && o.taskId === order.taskId && o.accountHash === order.accountHash
    && o.workspaceId === order.workspaceId);
  if (order.batch && index < 0) {
    index = orders.findIndex(o => o.id === order.id && o.batch?.key === order.batch?.key);
    if (index < 0 && (order.taskId || order.status !== 'pending')) throw new Error('Video reservation changed.');
  }
  const previous = orders[index];
  if (previous && previous.id !== order.id) {
    const Conflict = previous.compatible && previous.status === 'failed' ? FailedVideoOrderReplayError : Error;
    throw new Conflict(conflictMessage);
  }
  if (previous?.batch && order.batch && (previous.batch.key !== order.batch.key ||
      previous.workspaceId !== order.workspaceId || previous.accountHash !== order.accountHash ||
      (previous.taskId && previous.taskId !== order.taskId))) throw new Error('Video task already recorded.');
  if (previous?.status === 'saved' && previous.batch?.awaitingDelivery && order.status === 'saved') {
    delete previous.batch.awaitingDelivery;
    return 0;
  }
  if (previous?.status === 'saved' || previous?.status === 'failed' || (previous?.status === 'succeeded' && order.status === 'pending')) return;
  if (previous?.status === 'succeeded' || order.status !== 'succeeded') deltaUsd = 0;
  if ((order.taskId || order.supersededBy) && order.batch?.replaces) {
    // An unconfirmed replacement may itself be replaced before it has a task ID.
    const visited = new Set([order.id]);
    let id: string | undefined = order.batch.replaces;
    while (id && !visited.has(id)) {
      visited.add(id);
      const ancestor = orders.find(o => o.id === id && o.canvasId === order.canvasId && o.nodeId === order.nodeId);
      if (!ancestor) break;
      ancestor.supersededBy ??= order.supersededBy ?? order.jobId ?? order.id;
      id = ancestor.batch?.replaces;
    }
  }
  if (previous) orders[index] = { ...order, supersededBy: order.supersededBy ?? previous.supersededBy };
  else orders.push(order);
  return deltaUsd;
}

export function visibleVideoOrder(order: VideoOrder) {
  return !(order.batch && !order.taskId && order.status === 'failed');
}

// Recovery identity and guarded execution state stay on the server.
export function clientProject(project: ProjectMetadata) {
  return studioProject(project, false);
}

export function studioProject(project: ProjectMetadata, mediaBatches: boolean) {
  if (!project.videoOrders) return project;
  return {
    ...project,
    videoOrders: project.videoOrders
      .filter(visibleVideoOrder)
      .map(order => {
        const { id, jobId, taskId, workspaceId, canvasId, nodeId, status, actualCostUsd, inputKey, supersededBy, take, compatible } = order;
        const waitTimedOut = expiredVideoSubmission(order) ? 'needs_reconciliation' as const : order.waitTimedOut;
        return {
          id, jobId, taskId, workspaceId, canvasId, nodeId, status, waitTimedOut, actualCostUsd, inputKey, supersededBy,
          ...(mediaBatches && !compatible && order.batch?.inputFingerprint && Number.isInteger(order.batch.total) &&
            order.batch.total >= 2 && order.batch.total <= 4 && { multiOutput: true }),
          take: { modelId: take?.modelId, ...(compatible?.protocol === 'openai-videos' && take?.mode === 'video-to-video' && { mode: take.mode }) },
          compatible: compatible && { providerId: compatible.providerId, protocol: compatible.protocol },
        };
      }),
  };
}
