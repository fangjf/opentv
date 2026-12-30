import { lockedReferenceImages } from '../../shared/canvas-inputs.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, StoryEntity } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_ref_slot_limit', 'video_frame_reference_conflict']);
const compatibleFrameError = 'Check video inputs. Supply one first frame or a separate set of reference images.';

function isImageLimit(error: unknown): error is Error {
  return error instanceof ImageLimitError || (error instanceof NodeValidationError && limitCodes.has(error.code ?? ''));
}

/**
 * Preflights a video node under continue-on-error so a missing, corrupt, or
 * rejected input cannot mask a permanent image limit while retaining the
 * specific media error for OpenDesign frame-limit conflicts.
 */
export class BranchPreflight {
  private mediaError?: NodeValidationError;

  /**
   * Reserves a synthetic slot for any unavailable direct image (explicit frame
   * ports, local `inputAssets`, legacy `in` edges, or `ref_image`) so frame
   * resolution and catalog limit checks still see every intended input slot.
   */
  reserveMissingImage<T extends { ref: AssetRef; targetHandle?: string; orderIdx: number }>(
    entry: T,
    planned: Array<T & { path: string }>,
  ) {
    planned.push({ ...entry, path: `__planned_missing_image__:${planned.length}` });
  }

  /**
   * Captures a `media_input_*` validation error so downstream model and catalog
   * limit checks can still determine whether the planned batch is unusable.
   */
  deferMediaError(error: unknown) {
    if (!(error instanceof NodeValidationError) || !error.code?.startsWith('media_input_')) throw error;
    this.mediaError = error;
  }

  async check(checkInputs: () => Promise<void>): Promise<Error | undefined> {
    try {
      await checkInputs();
    } catch (error) {
      if (!isImageLimit(error)) return undefined;
      // Preserve the specific media diagnostic when an OpenDesign / HappyWan
      // frame-limit conflict fires after a missing, corrupt, or rejected input.
      // Keep compatible-provider and reference-to-video limit errors intact (#1068).
      if (this.mediaError && error instanceof NodeValidationError &&
          error.code === 'video_frame_reference_conflict' && error.message !== compatibleFrameError) {
        return this.mediaError;
      }
      return error;
    }
    return undefined;
  }
}

/**
 * Work can be skipped only when wires are the only dependencies. Locked character images reach other nodes
 * without a wire, so what those nodes receive depends on timing, which skipping work would change.
 */
export function canSkipWork(levels: CanvasNode[][], canvas: CanvasDocument, entities: readonly StoryEntity[] | undefined) {
  const scheduled = new Set(levels.flat().map(node => node.id));
  return levels.some(level => level.some(node => node.type === 'image')) &&
    !lockedReferenceImages(canvas, entities).some(sheet => scheduled.has(sheet.id));
}

/** Drops blocked videos and the work that only they would use. */
export function withoutBlockedBranches(levels: CanvasNode[][], { edges }: Pick<CanvasDocument, 'edges'>,
  blocked: ReadonlyMap<string, Error>, recovering: (node: CanvasNode) => unknown) {
  const nodes = levels.flat();
  const scheduled = new Set(nodes.map(node => node.id));
  const consumed = new Set(edges.filter(edge => scheduled.has(edge.target)).map(edge => edge.source));
  // An order that is already paid for only needs collecting, not its inputs.
  const kept = new Set(nodes.filter(recovering).map(node => node.id));
  const pending = nodes.filter(node => !consumed.has(node.id)).map(node => node.id);
  while (pending.length) {
    const id = pending.pop()!;
    if (kept.has(id) || blocked.has(id) || !scheduled.has(id)) continue;
    kept.add(id);
    for (const edge of edges) if (edge.target === id) pending.push(edge.source);
  }
  return {
    levels: levels.map(level => level.filter(node => kept.has(node.id))).filter(level => level.length),
    unused: nodes.filter(node => !kept.has(node.id) && !blocked.has(node.id)),
  };
}
