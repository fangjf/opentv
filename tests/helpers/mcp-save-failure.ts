import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { TurnGuard } from '../../server/agents/turn-guard.ts';
import type { callOpenTvMcpTool } from '../../server/mcp/tools.ts';
import type { ProjectStore } from '../../server/projects/store.ts';
import type { CanvasDocument } from '../../shared/types.ts';

async function failCanvasWrite(t: TestContext, failedWrite: 'canvas' | 'project', store: ProjectStore, projectId: string) {
  const project = await store.getProject(projectId);
  const canvasFile = path.join(project.rootDir, project.canvases[0]!.file);
  const rename = fs.rename;
  let committed = false;
  return t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (failedWrite === 'canvas' ? to === canvasFile : committed && to === path.join(project.rootDir, 'project.json')) {
      throw Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    }
    await rename(from, to);
    if (to === canvasFile) committed = true;
  });
}

export async function checkMcpSaveFailure(
  t: TestContext, failedWrite: 'canvas' | 'project', store: ProjectStore, canvas: CanvasDocument,
  guard: TurnGuard, update: (prompt: string) => ReturnType<typeof callOpenTvMcpTool>,
) {
  const { projectId, id: canvasId } = canvas;
  const mock = await failCanvasWrite(t, failedWrite, store, projectId);
  const failed = await update('agent edit');
  mock.mock.restore();
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent?.error, 'write failed');
  const saved = await store.getCanvas(projectId, canvasId);
  assert.equal(saved.nodes[1].data.prompt, failedWrite === 'canvas' ? 'two' : 'agent edit');
  assert.equal(guard.revisionConflict, false);
  const position = { x: 830, y: 470 };
  if (failedWrite === 'canvas') {
    assert.equal(guard.binding.revision, canvas.revision);
    await store.updateNode(projectId, canvasId, 'two', { position });
    assert.ok(!(await update('retry')).isError);
  } else {
    await store.updateNode(projectId, canvasId, 'two', { position, data: { prompt: 'two' } });
    const stale = await update('stale');
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent?.code, 'CANVAS_REVISION_CONFLICT');
    assert.equal(stale.structuredContent?.expectedRevision, saved.revision);
    assert.equal(guard.revisionConflict, true);
  }
  const node = (await store.getCanvas(projectId, canvasId)).nodes[1];
  assert.equal(node.data.prompt, failedWrite === 'canvas' ? 'retry' : 'two');
  assert.deepEqual(node.position, position);
}

export async function checkNativeRecovery(
  t: TestContext, scenario: 'unchanged' | 'moved' | 'interrupted', store: ProjectStore, canvas: CanvasDocument,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
) {
  const { projectId, id } = canvas;
  const update = (prompt: string) => call('update_node', { nodeId: 'two', prompt });
  const read = () => call('get_canvas', {}) as Promise<{ id: string; revision: string }>;
  const prompt = scenario === 'unchanged' ? 'two' : 'agent edit';
  const mock = await failCanvasWrite(t, 'project', store, projectId);
  await assert.rejects(update(prompt), /write failed/);
  mock.mock.restore();
  const saved = await store.getCanvas(projectId, id);
  assert.equal(saved.nodes[1].data.prompt, prompt);
  assert.equal(saved.revision === canvas.revision, scenario === 'unchanged');
  await assert.rejects(update('blind retry'), { code: 'CANVAS_REVISION_CONFLICT' });

  const position = { x: 830, y: 470 };
  const move = () => store.updateNode(projectId, id, 'two', { position });
  if (scenario === 'moved') await move();
  if (scenario === 'interrupted') {
    const getCanvas = store.getCanvas.bind(store);
    t.mock.method(store, 'getCanvas', async (...args: Parameters<ProjectStore['getCanvas']>) => {
      const snapshot = await getCanvas(...args);
      await move();
      return snapshot;
    }, { times: 1 });
    assert.equal((await read()).revision, saved.revision);
    await assert.rejects(update('stale'), { code: 'CANVAS_REVISION_CONFLICT' });
  }
  const fresh = await read();
  assert.equal(fresh.id, id);
  assert.equal(fresh.revision, (await store.getCanvas(projectId, id)).revision);
  await update('continued');
  const node = (await store.getCanvas(projectId, id)).nodes[1];
  assert.equal(node.data.prompt, 'continued');
  assert.deepEqual(node.position, scenario === 'unchanged' ? saved.nodes[1].position : position);
}
