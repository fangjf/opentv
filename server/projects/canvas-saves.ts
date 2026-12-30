import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { CanvasDocument, ProjectMetadata } from '../../shared/types.ts';
import type { writeJsonAtomic } from './project-files.ts';

export function canvasSaves(write: typeof writeJsonAtomic) {
  // Keep the replacement local to the invoking tool. A read after failure
  // could already include another editor's changes.
  const pendingMetadata = new AsyncLocalStorage<{ canvas?: CanvasDocument }>();

  async function withPartialCanvasSave<T>(run: () => Promise<T>, onPartial: (canvas: CanvasDocument) => void): Promise<T> {
    const pending: { canvas?: CanvasDocument } = {};
    try {
      return await pendingMetadata.run(pending, run);
    } catch (error) {
      if (pending.canvas) onPartial(pending.canvas);
      throw error;
    }
  }

  async function save(project: ProjectMetadata, absPath: string, updated: CanvasDocument, onCanvasCommit?: () => void) {
    const nextCanvases = project.canvases.map((item) =>
      item.id === updated.id
        ? {
            ...item,
            name: updated.name,
            nodeCount: updated.nodes.length,
            updatedAt: updated.updatedAt,
          }
        : item,
    );

    const pending = pendingMetadata.getStore();
    await write(absPath, updated, () => {
      if (pending) pending.canvas = updated;
      onCanvasCommit?.();
    });
    await write(path.join(project.rootDir, 'project.json'), {
      ...project,
      canvases: nextCanvases,
      updatedAt: updated.updatedAt,
    });
    if (pending) pending.canvas = undefined;
  }

  return { save, withPartialCanvasSave };
}
