import assert from 'node:assert/strict';
import { callOpenTvMcpTool } from '../../server/mcp/tools.ts';
import type { WorkflowJob } from '../../shared/types.ts';
import { once } from 'node:events';
import { mediaAction } from './media-actions.ts';
import { createServer } from './server.ts';
import { MediaNodeBusyError } from '../../server/workflows/video-reservation.ts';

const [projectId, canvasId, nodeId, phase, route] = process.argv.slice(2);
const studio = await createServer({ enableWatcher: false });
const { store, executor } = studio;
if (!store.mediaBatches) throw new Error('Missing video batch environment');
await studio.providers.getAccountStatus(true);
await executor.reconcileCanvasExecutionState(await store.getCanvas(projectId, canvasId));

const write = store.addProjectCost.bind(store);
store.addProjectCost = async (...args) => {
  const order = args[2];
  if (phase === 'before-second' && order?.batch?.index === 1) process.exit(42);
  if (phase === 'posted' && order?.taskId) process.exit(42);
  const project = await write(...args);
  if (order?.taskId) {
    if (phase === 'accepted' && order.status === 'pending') process.exit(42);
    if (phase === 'succeeded' && order.status === 'succeeded') process.exit(42);
    if (phase === 'saved' && order.status === 'saved') process.exit(42);
    if (phase === 'hold' && order.status === 'pending') {
      const release = once(process, 'message');
      process.send!('submitted');
      await release;
    }
  }
  return project;
};

const save = store.saveAssetBuffer.bind(store);
store.saveAssetBuffer = async (...args) => {
  const result = await save(...args);
  if (phase === 'file') process.exit(42);
  return result;
};

const setStatus = Reflect.get(executor, 'setNodeStatus').bind(executor);
Reflect.set(executor, 'setNodeStatus', async (...args: unknown[]) => {
  const canvas = await setStatus(...args);
  if (phase === 'canvas' && canvas.nodes[0].data.takeHistory?.length) process.exit(42);
  return canvas;
});

try {
  const idempotencyKey = phase === 'fresh' ? 'another' : 'original';
  let job: WorkflowJob;
  if (phase === 'recover' || phase === 'all' || phase === 'fill') {
    const ids = [projectId, canvasId, nodeId] as const;
    job = (await executor.runNode(...ids, await mediaAction(store, ids, phase))).job;
  } else if (route === 'mcp') {
    const result = await callOpenTvMcpTool('opentv_run_node', { projectId, canvasId, nodeId, idempotencyKey },
      { projectStore: store, providers: studio.providers, executor });
    if (phase === 'check') assert.equal(result.isError, true);
    else assert.ok(!result.isError, JSON.stringify(result.content));
    job = result.structuredContent?.job as WorkflowJob;
  } else if (route === 'workflow') {
    const workflow = executor.runWorkflow(projectId, canvasId, { nodeIds: [nodeId], guarded: true, idempotencyKey });
    if (phase === 'check') {
      await workflow.then(result => assert.notEqual(result.job.status, 'completed'), error => assert.ok(error));
      process.exit(0);
    }
    job = (await workflow).job;
  } else job = (await executor.runNode(projectId, canvasId, nodeId, route === 'replace' ? { confirmedVideoOrderId: 'job-legacy' } : {})).job;
  if (phase === 'resume') {
    assert.equal(job.status, 'completed');
    assert.equal(job.totalCostUsd, 0.24);
    if (route !== 'workflow') assert.equal(job.videoTask?.status, 'saved');
  }
} catch (error) {
  if (phase !== 'contender' || !(error instanceof MediaNodeBusyError)) throw error;
  process.exitCode = 43;
} finally {
  await studio.close();
}
