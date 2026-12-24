import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { ProjectStore } from '../../server/projects/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { ImageBatch, ImageNodeBusyError } from '../../server/workflows/image-batches.ts';
import { mediaOwner, mediaRetry } from '../../server/workflows/media-retry.ts';
import { mediaAction } from './media-actions.ts';
import { makeValidPng } from './media.ts';

const [root, projectId, canvasId, nodeId, phase, route, idempotencyKey] = process.argv.slice(2);
const store = new ProjectStore(root, {}, { OPENTV_MEDIA_BATCHES: '1' });
const unexpected = async (): Promise<never> => { throw new Error('Unexpected provider'); };
const member = await mediaOwner();
assert.ok(member?.accountHash);
let slot = -1;
const controller = new AbortController();
const { signal } = controller;
const record = (file: string, value: unknown) => appendFileSync(path.join(root, file), JSON.stringify(value) + '\n');

function crash(point: string) {
  if ((phase === point && slot === 1) || (phase === point + '-first' && slot === 0)) process.exit(42);
}

const saveAsset = store.saveAssetBuffer.bind(store);
store.saveAssetBuffer = async (...args) => {
  const asset = await saveAsset(...args);
  crash('file');
  if (phase === 'cancel-final' && slot === 3) controller.abort();
  return asset;
};

const committed = ImageBatch.prototype.committed;
ImageBatch.prototype.committed = function (canvas) {
  crash('canvas');
  committed.call(this, canvas);
  crash('ledger');
};

const executor = new WorkflowExecutor(store, {
  async generateImage({ batchItem, beforeDispatch, imagePaths, prompt }) {
    if (prompt === 'downstream') {
      record('downstream', imagePaths);
      return { model: 'fixture', outputs: [{ buffer: makeValidPng(9), mimeType: 'image/png' }] };
    }
    assert.ok(batchItem);
    const key = batchItem.prepare({ accountHash: member.accountHash!, workspaceId: member.workspaceId }, 'fixture');
    slot = Number(/-b(\d+)-r\d+$/.exec(key)![1]);
    if (phase === 'cancel-before' && slot === 1) {
      controller.abort();
      signal.throwIfAborted();
    }
    if (!batchItem.taskId) {
      await beforeDispatch?.();
      batchItem.dispatch('generate', JSON.stringify({ slot }), []);
      appendFileSync(path.join(root, 'posts'), key + '\n');
      crash('posted');
      if (phase === 'hold' && !slot) {
        const release = once(process, 'message');
        process.send!('submitted');
        await release;
      }
      batchItem.accepted('task-' + slot);
      crash('accepted');
      if (phase === 'cancel' && slot === 1) {
        controller.abort();
        signal.throwIfAborted();
      }
    } else {
      assert.equal(batchItem.taskId, 'task-' + slot);
      record('lookups', key);
    }
    crash('remote');
    return { model: 'fixture', outputs: [{ buffer: makeValidPng(slot + 1), mimeType: 'image/png' }] };
  },
  generateVideo: unexpected, generateText: unexpected, generateAudio: unexpected,
});

const canvas = await executor.reconcileCanvasExecutionState(await store.getCanvas(projectId, canvasId));
const current = canvas.nodes.find(n => n.id === nodeId)!.data;
record('reconciled', [current.status, current.outputAssets?.length ?? 0, Boolean(current.stale)]);

async function runNode(id: string) {
  if (route !== 'mcp') {
    const ids = [projectId, canvasId, id] as const;
    const retry = id === nodeId && (phase === 'resume' || phase === 'continue') && await mediaRetry(store, ...ids, mediaOwner);
    return executor.runNode(...ids, { signal, ...retry ? await mediaAction(store, ids) : { idempotencyKey } });
  }
  const { callOpenTvMcpTool } = await import('../../server/mcp/tools.ts');
  const { ProviderService } = await import('../../server/providers/store.ts');
  let failure: unknown;
  const result = await callOpenTvMcpTool('opentv_run_node', {
    projectId, canvasId, nodeId: id, idempotencyKey, expectedRevision: (await store.getCanvas(projectId, canvasId)).revision,
  }, {
    projectStore: store, executor, signal, studioOrigin: 'http://127.0.0.1:41730',
    providers: new ProviderService(path.join(root, 'config.json')), onFailure: cause => { failure = cause; },
  });
  if (result.isError) throw failure ?? new Error(result.content[0].text);
}

try {
  if (route === 'workflow' || route === 'adaptation' || route === 'guarded-workflow') {
    const result = await executor.runWorkflow(projectId, canvasId, { all: true, guarded: route === 'guarded-workflow', idempotencyKey, signal });
    if (result.job.status === 'error') throw new Error(result.job.error);
  } else {
    await runNode(nodeId);
    const data = (await store.getCanvas(projectId, canvasId)).nodes.find(n => n.id === nodeId)!.data;
    // Single-node calls do not schedule dependents. Run the consumer explicitly after delivery.
    if (!data.stale && (phase === 'continue' || phase === 'resume')) await runNode('consumer');
  }
} catch (error) {
  if (phase.startsWith('cancel')) {
    assert.ok(signal.aborted);
    process.exit(46);
  }
  if (phase === 'duplicate') {
    assert.match(String(error), /already/);
    process.exit(47);
  }
  if (phase === 'blocked') {
    assert.match(String(error), /charged|unknown|on the node/);
    process.exit(44);
  }
  if (phase === 'resume') {
    assert.match(String(error), /Previous image restored/);
    process.exit(45);
  }
  if (phase !== 'contender' || !(error instanceof ImageNodeBusyError)) throw error;
  process.exitCode = 43;
}
