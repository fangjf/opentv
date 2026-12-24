import { isVideoEditOrder } from '@shared/video-order-inputs';
import type { CanvasDocument, CanvasNode, ProjectMetadata } from '@shared/types';
import type { AppState } from '@/store/useAppStore';
import { workflowTargets } from '@/store/workflowTargets';

// Match runNode: an older pending edit must never override a newer terminal order.
export function editRecoveryId(state: AppState, node: Pick<CanvasNode, 'type' | 'id'>) {
  if (node.type === 'video') return latestEdit(state.getActiveProject(), state.activeCanvasId, node.id);
}

function latestEdit(project: ProjectMetadata | undefined, canvasId: string | null, nodeId: string) {
  const order = project?.videoOrders?.findLast(o => o.canvasId === canvasId && o.nodeId === nodeId);
  if (order && !order.supersededBy && (order.status === 'pending' || order.status === 'succeeded') &&
      isVideoEditOrder(order)) return order.id;
}

export function allEditRecoveries(canvas: CanvasDocument | undefined, project: ProjectMetadata | undefined) {
  if (!canvas || !project?.videoOrders?.length) return;
  const { targets, plannedNodeIds } = workflowTargets(canvas, undefined, project.tags);
  const ids: string[] = [];
  for (const target of targets) {
    if (target.type !== 'video' || !plannedNodeIds.has(target.id)) return;
    const id = latestEdit(project, canvas.id, target.id);
    if (!id) return;
    ids.push(id);
  }
  return ids.length ? ids : undefined;
}
