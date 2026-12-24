import type { TestContext } from 'node:test';
import { OpenTvTracker } from '../../server/tracking.ts';
import { GenerationTrace } from '../../server/generation-tracking.ts';
import assert from 'node:assert/strict';
import { waitForCondition, type startMockCollector } from './tracking-collector.ts';

type Events = Awaited<ReturnType<typeof startMockCollector>>['events'];

export async function nodeAttempts(events: Events, nodeType: string, count: number) {
  const finished = () => events.filter(e => e.event === 'generation_finished');
  await waitForCondition(() => finished().length >= count);
  const attempts = finished();
  const starts = events.filter(e => e.event === 'generation_started');
  assert.equal(starts.length, count);
  assert.equal(attempts.length, count);
  assert.ok(attempts.every(e => e.properties?.node_type === nodeType));
  const ids = starts.map(e => e.properties?.generation_id);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, count);
  assert.deepEqual(attempts.map(e => e.properties?.generation_id).sort(), ids.sort());
  return attempts;
}

export function assertNoModelGeneration(p: Record<string, unknown>) {
  assert.equal(p.task_id, p.generation_id);
  assert.equal(p.model, 'unknown');
  assert.equal(p.model_provider, 'unknown');
  assert.equal(p.model_unknown_reason, 'no_model_required');
  assert.equal(p.model_provider_unknown_reason, 'no_model_required');
  assert.equal(p.estimated_cost_usd, 0);
  assert.equal(p.http_status, 0);
  assert.equal(p.requeue_429_count, 0);
  assert.equal([1, 2, 3, 4, 5].reduce((sum, i) => sum + Number(p['t' + i + '_ms']), 0), p.duration_ms);
}

export function assertExportPairs(events: Events, count: number, workId: string) {
  const starts = events.filter(e => e.event === 'export_started');
  const ends = events.filter(e => e.event === 'export_finished');
  assert.equal(starts.length, count);
  assert.equal(ends.length, count);
  assert.equal(new Set(starts.map(e => e.properties?.export_id)).size, count);
  for (const start of starts) {
    const id = start.properties?.export_id;
    assert.ok(id);
    assert.equal(start.properties?.work_id, workId);
    const end = ends.find(e => e.properties?.export_id === id);
    assert.ok(end);
    assert.equal(start.properties?.caller, end.properties?.caller);
  }
}

export function assertLocalDiagnostics(t: TestContext) {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  for (const nodeType of ['image', 'video', 'audio']) {
    for (const provider of ['local', 'local-agent', 'local-minimax-h3', 'local-h3', 'comfyui', 'sculta', 'atlascloud']) {
      for (const outcome of ['success', 'failure', 'cancelled'] as const) {
        const trace = new GenerationTrace(tracker, { nodeType });
        const localFrame = provider === 'local';
        trace.localEngine = 'private-path' as never;
        const error = Object.assign(new Error('ENOENT private-path'), { source: 'private-path' });
        trace.finish({ modelProvider: localFrame ? undefined : provider,
          model: localFrame ? 'local:previous-frame' : undefined, error, outcome });
        const props = capture.mock.calls.at(-1)!.arguments[1]!;
        const local = provider !== 'atlascloud';
        assert.equal(props.billing_route, local ? 'local' : 'byok');
        assert.equal(props.local_engine, undefined);
        assert.equal(props.local_failure_source, local && outcome === 'failure' ? 'unknown' : undefined);
        assert.ok(!JSON.stringify(props).includes('private-path'));
      }
    }
  }
}

export async function assertEmptyStitches(endpoint: string, workId: string, tracker: OpenTvTracker, events: Events) {
  const invalid = [
    { clipPaths: [] }, {}, { timeline: { clips: [] } },
    { timeline: { clips: [{ track: 'video', kind: 'audio', assetPath: 'voice.wav' }] } },
    { clipPaths: ['voice.wav'] }, { clipPaths: ['  '] },
  ];
  for (const body of invalid) {
    const empty = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(empty.status, 400);
    assert.equal((await empty.json() as { reason: string }).reason, 'editor_missing_media');
  }
  await tracker.flush();
  assertExportPairs(events, 4 + invalid.length, workId);
  const failures = events.filter(e => e.event === 'export_finished' &&
    e.properties?.export_kind === 'video_stitch' && e.properties.clip_count === 0 &&
    e.properties.error_category === 'validation');
  assert.equal(failures.length, invalid.length);
}

export async function assertAssetFailures(t: TestContext, store: import('../../server/projects/store.ts').ProjectStore,
  events: Events, endpoint: string, tracker: OpenTvTracker) {
  const original = store.resolveAssetAbsolutePath.bind(store);
  const resolver = t.mock.method(store, 'resolveAssetAbsolutePath', async (id: string, rel: string) => {
    if (rel.includes('denied')) throw Object.assign(new Error('private-location'), { code: 'EACCES' });
    return original(id, rel);
  });
  for (const clipPaths of [['assets/denied.mp4'], ['assets/first.mp4', 'assets/denied.mp4'], ['assets/videos']]) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clipPaths }),
    });
    assert.ok(response.status >= 400);
  }
  resolver.mock.restore();
  await tracker.flush();
  const ends = events.filter(e => e.event === 'export_finished').map(e => e.properties!);
  assert.deepEqual(ends.map(p => [p.error_category, p.clip_count]), [
    ['asset_read', 1], ['asset_read', undefined], ['asset_read', undefined], ['asset_read', 1],
  ]);
  assert.ok(ends.every(p => p.outcome === 'failure'));
  assert.doesNotMatch(JSON.stringify(ends), /private-location|denied|nonexistent-clip/);
}

export async function assertMissingAdaptClip(handle: Awaited<ReturnType<typeof import('../../server/index.ts').createServer>>,
  created: Awaited<ReturnType<typeof handle.store.createProject>>, endpoint: string, events: Events) {
  await handle.store.updateCanvas(created.project.id, created.canvas.id, {
    nodes: [
      { id: 'video', type: 'video', position: { x: 0, y: 0 }, data: {
    label: 'private-label', nodeType: 'video', status: 'completed', outputAssets: [{
      id: 'clip', name: 'private-video.mp4', kind: 'video', relativePath: 'assets/videos/private-video.mp4',
      createdAt: created.project.createdAt,
    }],
      } },
      { id: 'adapt-script', type: 'script', position: { x: 0, y: 100 }, data: {
    label: 'script', nodeType: 'script', status: 'completed', scriptShots: [{
      id: 'shot', index: 1, title: 'private-title', scene: '', visualPrompt: '', dialogue: '',
      durationSec: 2, videoNodeId: 'video',
    }],
      } },
      { id: 'adapt-editor', type: 'editor', position: { x: 100, y: 0 }, data: {
    label: 'editor', nodeType: 'editor', status: 'idle',
      } },
    ],
    edges: [{ id: 'edge', source: 'video', target: 'adapt-editor' }],
  });
  const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'adapt-editor' }) });
  assert.equal(response.status, 400);
  await handle.tracker.flush();
  const end = events.filter(e => e.event === 'export_finished').at(-1)!.properties!;
  assert.equal(end.error_category, 'asset_read');
  assert.equal(end.clip_count, undefined);
  assert.doesNotMatch(JSON.stringify(end), /private|assets\/videos/);
}
