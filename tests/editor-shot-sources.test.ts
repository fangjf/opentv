import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import type { CanvasNode, ScriptShot } from '../shared/types.ts';

const exec = promisify(execFile);

function shot(dialogue: string, videoNodeId?: string): ScriptShot {
  return { id: dialogue, index: 1, title: dialogue, scene: '', visualPrompt: '', durationSec: 1, dialogue, videoNodeId };
}

test('OPEND-7224: only selected script lines and shots bound to the rendered clips enter the MP4', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-shot-sources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Editor shot sources' });
  const unexpected = () => assert.fail('Stitching must not call a model');
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected, generateImage: unexpected, generateVideo: unexpected, generateAudio: unexpected,
  });

  const media = 'assets/videos/clip.mp4';
  await exec('ffmpeg', [
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24', '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p', path.join(project.rootDir, media),
  ]);
  const asset = await store.registerExistingAsset(project.id, media, {
    kind: 'video', category: 'video', name: 'clip.mp4', durationSec: 1, source: 'uploaded',
  });
  const nodes: CanvasNode[] = ['first', 'second'].map((id, i) => ({
    id, type: 'video', position: { x: 0, y: i * 150 },
    data: { label: id, nodeType: 'video', status: 'completed', outputAssets: [asset] },
  }));
  const draft: CanvasNode = {
    id: 'draft', type: 'script', position: { x: 0, y: 400 },
    data: { label: 'Draft', nodeType: 'script', status: 'completed', scriptShots: [shot('Private draft')] },
  };
  nodes.push(draft, {
    id: 'editor', type: 'editor', position: { x: 400, y: 0 },
    data: { label: 'Edit', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' },
  });
  const edges = ['second', 'first'].map(source => ({ id: source, source, target: 'editor' }));
  const save = () => store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const resolve = async () => executor.resolveEditorStitchInputs(project, await save(), 'editor');
  const render = async () => {
    const { node } = await executor.runNode(project.id, canvas.id, 'editor');
    return path.join(project.rootDir, node.data.outputAssets![0].relativePath);
  };

  await save();
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', await render(),
  ]);
  assert.equal(stdout.trim(), '', 'An unrelated script must not create a subtitle track');
  assert.deepEqual((await resolve()).shots, []);

  // The built-in comic template connects script → image → video → editor.
  // Only the dependent video should get this line, even with a draft on the same canvas.
  nodes.push({
    id: 'script', type: 'script', position: { x: -500, y: 0 },
    data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: [shot('Comic line')] },
  }, {
    id: 'panel', type: 'image', position: { x: -200, y: 0 },
    data: { label: 'Panel', nodeType: 'image', status: 'completed' },
  });
  edges.push(
    { id: 'script-panel', source: 'script', target: 'panel' },
    { id: 'panel-video', source: 'panel', target: 'second' },
  );
  assert.deepEqual((await resolve()).shots.map(s => s.dialogue), [undefined, 'Comic line']);
  const script = nodes.find(n => n.id === 'script')!;
  script.data.scriptShots = [{ ...shot('Line from another branch'), visualBindingDetached: true }];
  assert.deepEqual((await resolve()).shots, [], 'A copied shot missing its visual must not follow an old branch');
  script.data.scriptShots = [shot('Comic line')];
  edges.push({ id: 'draft-panel', source: draft.id, target: 'panel' });
  assert.deepEqual((await resolve()).shots, [], 'A clip with two unbound source scripts is ambiguous');
  edges.pop();
  edges.pop();
  assert.deepEqual((await resolve()).shots, []);

  // Auto-wired director branches bind individual shots, without a director → editor edge.
  nodes.push({
    id: 'director', type: 'director', position: { x: -200, y: 100 },
    data: {
      label: 'Director', nodeType: 'director', status: 'completed',
      scriptShots: [shot('Other branch', 'other'), shot('Second line', 'second'), shot('Unbound')],
    },
  });
  const resolved = await resolve();
  assert.deepEqual(resolved.shots.map(s => s.dialogue), [undefined, 'Second line']);
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', await render(), '-map', '0:s:0', '-f', 'srt', '-']);
  assert.match(srt, /00:00:01,000 --> .*\r?\nSecond line/);
  assert.doesNotMatch(srt, /Private draft|Other branch|Unbound/);

  edges.push({ id: 'script', source: draft.id, target: 'editor' });
  assert.equal((await resolve()).shots[0].dialogue, 'Private draft');
  draft.data.scriptShots = [shot('B', 'second'), shot('A', 'first')];
  assert.deepEqual((await resolve()).shots.map(s => s.dialogue), ['A', 'B']);

  // A partial adaptation preview must leave silent scenes blank and omit the
  // absent shot's voice, even when an unrelated script refers to the same clip.
  const missing = { ...shot('Missing', 'third'), index: 3, audioNodeId: 'third-voice' };
  const edit: CanvasNode = {
    id: 'adapt-editor', type: 'editor', position: { x: 800, y: 0 },
    data: { label: 'Adapt', nodeType: 'editor', status: 'idle', width: 160, height: 90 },
  };
  const third: CanvasNode = {
    id: 'third', type: 'video', position: { x: 0, y: 300 },
    data: { label: 'Third', nodeType: 'video', status: 'idle' },
  };
  nodes.push(edit, third, {
    id: 'adapt-script', type: 'script', position: { x: -400, y: 300 },
    data: { label: 'Adapt script', nodeType: 'script', status: 'completed', scriptShots: [
      shot('Adapted line', 'second'), { ...shot('', 'first'), scene: 'Silent scene' }, missing,
    ] },
  }, {
    id: 'third-voice', type: 'audio', position: { x: 0, y: 600 },
    data: { label: 'Voice', nodeType: 'audio', status: 'completed', outputAssets: [
      { ...asset, kind: 'audio', relativePath: 'assets/audio/omitted.wav' },
    ] },
  });
  for (const source of ['second', 'first', 'third-voice']) {
    edges.push({ id: 'adapt-' + source, source, target: edit.id });
  }
  const preview = async () => executor.resolveEditorStitchInputs(project, await save(), edit.id);
  const partial = await preview();
  assert.deepEqual(partial.audioTracks, []);
  assert.deepEqual(partial.shots.map(s => s.dialogue), ['', 'Adapted line']);
  assert.equal(partial.shots[0].scene, undefined);
  edit.data.burnSubtitles = false;
  assert.deepEqual((await preview()).shots, []);
  third.data.status = 'completed';
  await assert.rejects(preview(), /第 3 段的视频文件或合成连线缺失/);
});
