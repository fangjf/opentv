import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { ProjectStore } from '../../server/projects/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { mediaOwner, mediaRetry } from '../../server/workflows/media-retry.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './media.ts';

const [root, projectId, canvasId, nodeId, mode] = process.argv.slice(2);
const store = new ProjectStore(root, {}, { OPENTV_MEDIA_BATCHES: '1' });
const args = [projectId, canvasId, nodeId] as const;
const current = await mediaRetry(store, ...args, mediaOwner);
if (mode === 'restart') assert.equal(current, undefined);
else assert.equal(current?.view.state, 'changed');
const unexpected = async (): Promise<never> => { throw new Error('Wrong provider'); };
const dispatch = async (request: { idempotencyKey?: string; beforeDispatch?: () => Promise<void> }, video: boolean) => {
  await request.beforeDispatch?.();
  appendFileSync(path.join(root, mode), request.idempotencyKey + '\n');
  if (mode === 'crash' && request.idempotencyKey?.endsWith('-b1')) process.exit(42);
  const output = video ? { buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' } : { buffer: VALID_PNG_BUFFER, mimeType: 'image/png' };
  return { model: 'mock', providerId: 'atlascloud', outputs: [output] };
};
const executor = new WorkflowExecutor(store, {
  generateImage: input => dispatch(input, false), generateVideo: input => dispatch(input, true),
  generateText: unexpected, generateAudio: unexpected,
});
await executor.runNode(...args, current ? { mediaChoice: { action: 'all', version: current.view.version } } : {});
