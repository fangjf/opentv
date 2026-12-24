import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { reviewKeyframes, type FrameReviewRequest } from '../server/remake/keyframe-review.ts';
import type { CanvasNode, ScriptShot } from '../shared/types.ts';

const hold = JSON.stringify({ cuts: [{
  left: 1, right: 2, status: 'hold', target: 2, before: '角色戴着红帽', after: '同一角色穿着完全不同的制服',
  correction: '沿用原有服装和红帽',
}] });

async function fixture(t: TestContext, batches = false) {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) return t.skip('requires FFmpeg');
  const dir = await mkdtemp(path.join(tmpdir(), 'otv-keyframes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir, {}, { OPENTV_MEDIA_BATCHES: batches ? "1" : "0" });
  const { project, canvas } = await store.createProject({
    name: 'test', tags: ['adaptation'], adaptationMeta: { sourceAnalysisId: 'test', sourceTitle: 'test', runId: 'test' },
  });
  const nodes: CanvasNode[] = [];
  const shots: ScriptShot[] = [];
  for (const [i, color] of ['red', 'blue', 'green'].entries()) {
    const { stdout } = await promisify(execFile)(ffmpeg, [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=96x54', '-frames:v', '1',
      '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
    ], { encoding: 'buffer' });
    const img = 'adapt-shot-' + (i + 1) + '-img', vid = 'adapt-shot-' + (i + 1) + '-vid';
    const asset = await store.saveAssetBuffer(project.id, {
      buffer: stdout, filename: color + '.png', kind: 'image', source: 'generated', nodeId: img,
    });
    shots.push({ index: i + 1, id: 's' + i, title: color, scene: i === 2 ? 'street' : 'room', visualPrompt: color,
      imageNodeId: img, videoNodeId: vid, durationSec: 5 });
    nodes.push({
      id: img, type: 'image', position: { x: 0, y: i * 200 },
      data: { label: img, status: 'completed', nodeType: 'image', model: 'opendesign:nano-banana-2',
        prompt: color, outputAssets: [asset] },
    }, {
      id: vid, type: 'video', position: { x: 300, y: i * 200 },
      data: { label: vid, status: 'idle', nodeType: 'video', model: 'opendesign:magi-2', prompt: 'Keep walking.' },
    });
  }
  nodes.push({
    id: 'adapt-script', type: 'script', position: { x: 0, y: -200 },
    data: { label: 'script', status: 'completed', nodeType: 'script', scriptShots: shots, outputText: 'story' },
  });
  const graph = await store.updateCanvas(project.id, canvas.id, {
    nodes, edges: shots.map(s => ({ id: s.id, source: s.imageNodeId!, target: s.videoNodeId! })),
  });
  const resolve = (name: string) => store.resolveAssetAbsolutePath(project.id, name);
  return { store, projectId: project.id, graph, videos: shots.map(s => s.videoNodeId!), resolve };
}

test('group actual same-scene thumbnails, hold only high-confidence mismatches, cache retries and allow explicit keep', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { graph, store, projectId, videos } = f;
  const calls: FrameReviewRequest[] = [];
  const produced: string[] = [];
  const gateway: ProviderGatewayLike = {
    async reviewFrames(req) { calls.push(req); return hold; },
    async generateVideo(input) {
      produced.push(input.firstFramePath ?? input.referenceImagePaths?.[0] ?? '');
      return { outputs: [{ buffer: Buffer.from('mock'), mimeType: 'video/mp4' }], model: input.model! };
    },
    async generateImage() { throw new Error('should not redraw automatically'); },
    async generateAudio() { throw new Error('unexpected'); },
    async generateText() { throw new Error('unexpected'); },
  };
  const executor = new WorkflowExecutor(store, gateway);
  const first = await executor.runWorkflow(projectId, graph.id, { nodeIds: videos, expectedRevision: graph.revision });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].images.length, 2);
  assert.match(calls[0].images[0], /^data:image\/jpeg;base64,\/9j/);
  assert.notEqual(calls[0].images[0], calls[0].images[1]);
  assert.deepEqual(JSON.parse(calls[0].prompt).cuts, [{ left: 1, right: 2, targets: [1, 2] }]);
  assert.ok(!calls[0].prompt.includes('assets/'));
  assert.equal(first.job.status, 'error');
  const paused = first.canvas.nodes.find(n => n.id === videos[1])!;
  assert.equal(paused.data.status, 'error');
  assert.equal(paused.data.adaptFrameReview?.status, 'hold');
  assert.match(paused.data.errorMessage!, /角色戴着红帽/);
  assert.equal(produced.length, 2);
  assert.ok(!produced.some(p => p.includes('blue-')));
  const again = await executor.runWorkflow(projectId, graph.id, { nodeIds: [videos[1]], expectedRevision: first.canvas.revision });
  assert.equal(again.job.status, 'error');
  assert.equal(calls.length, 1);
  assert.equal(produced.length, 2);
  const kept = await executor.runNode(projectId, graph.id, videos[1], { expectedRevision: again.canvas.revision });
  assert.equal(kept.node.data.status, 'completed');
  assert.equal(kept.node.data.adaptFrameReview, undefined);
  assert.equal(calls.length, 1);
  assert.equal(produced.length, 3);
});

test('review eligibility, scoped retakes, malformed verdicts, cancellation and changed frames', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { graph, videos, resolve } = f;
  const active = new Set([videos[1]]);
  const control = new AbortController();
  let requests = 0;
  const check = (answer: string) => reviewKeyframes(graph, active, resolve, async () => {
    requests++;
    return answer;
  }, control.signal, () => {});
  const left = graph.nodes[0], right = graph.nodes[2], video = graph.nodes[3];
  left.data.providerId = 'atlascloud';
  assert.equal((await check(hold)).size, 0);
  left.data.providerId = undefined;
  right.data.stale = true;
  assert.equal((await check(hold)).size, 0);
  right.data.stale = false;
  assert.equal(requests, 0);
  assert.equal((await check('not valid')).get(video.id)?.status, 'unavailable');
  assert.equal((await check(hold.replace('"target":2', '"target":1'))).get(video.id)?.status, 'unavailable');
  video.data.adaptFrameReview = (await check(hold)).get(video.id);
  right.data.outputAssets![0].id += '2';
  const after = await check('{"cuts":[{"left":1,"right":2,"status":"clear"}]}');
  assert.equal(after.get(video.id)?.status, 'clear');
  assert.equal(requests, 4);
  control.abort();
  await assert.rejects(check(hold), /aborted/i);
  assert.equal(requests, 4);
});

test('a held batch with a previous job does not warn about a repeat charge', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { graph, store, projectId, videos } = f;
  await store.updateNode(projectId, graph.id, videos[1], { data: { batchCount: 2, lastJobId: 'previous' } });
  const unexpected = async () => { throw new Error('Unexpected generation'); };
  const executor = new WorkflowExecutor(store, {
    reviewFrames: async () => hold, generateImage: unexpected, generateVideo: unexpected,
    generateAudio: unexpected, generateText: unexpected,
  });
  const { canvas } = await executor.runWorkflow(projectId, graph.id, { nodeIds: [videos[1]] });
  const data = canvas.nodes.find(n => n.id === videos[1])!.data;
  assert.equal(data.adaptFrameReview?.status, 'hold');
  assert.equal(data.batchWarning, 0);
});

test('a held video releases its reservation while a sibling is generating', async t => {
  const f = await fixture(t, true);
  if (!f) return;
  const { graph, store, projectId, videos } = f;
  const { reserveMediaNode } = await import('../server/workflows/video-reservation.ts');
  const root = (await store.getProject(projectId)).rootDir;
  const unexpected = async () => { throw new Error('Unexpected generation'); };
  let released = false;
  const executor = new WorkflowExecutor(store, {
    reviewFrames: async () => hold, generateImage: unexpected, generateAudio: unexpected, generateText: unexpected,
    async generateVideo(input) {
      reserveMediaNode(root, graph.id, videos[1])();
      released = true;
      return { outputs: [{ buffer: Buffer.from('mock'), mimeType: 'video/mp4' }], model: input.model! };
    },
  });
  await executor.runWorkflow(projectId, graph.id, { nodeIds: videos });
  assert.equal(released, true);
});
