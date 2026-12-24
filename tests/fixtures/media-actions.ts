import assert from 'node:assert/strict';
import type { ProjectStore } from '../../server/projects/store.ts';
import { mediaOwner, mediaRetry } from '../../server/workflows/media-retry.ts';
import type { MediaChoice } from '../../shared/media-retry.ts';

// Model an explicit choice made from the latest single-node preview.
export async function mediaAction(store: ProjectStore, ids: readonly [string, string, string], action?: MediaChoice['action']) {
  const current = await mediaRetry(store, ...ids, mediaOwner);
  assert.ok(current);
  const { state, version } = current.view;
  assert.notEqual(state, 'check');
  return { mediaChoice: { version, action: action ?? (state === 'partial' ? 'fill' : state === 'changed' ? 'all' : 'recover') } } as const;
}
