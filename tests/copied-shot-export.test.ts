import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { CanvasDocument, CanvasNode, ScriptShot } from '../shared/types.ts';
import { canvasSources, resolveStitchShots } from '../shared/stitch-sources.ts';
import { createServer } from './fixtures/server.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const exec = promisify(execFile);

async function inspectExport(file: string) {
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-']);
  const { stdout: pcm } = await exec('ffmpeg', [
    '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-',
  ], { encoding: 'buffer' });
  return { srt, pcm };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'copied-shot-export-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { store, app, executor } = server;
  const { project, canvas } = await store.createProject({ name: 'Copied shot' });
  const node = (id: string, type: CanvasNode['type']): CanvasNode => ({
    id, type, position: { x: 0, y: 0 }, data: { label: id, nodeType: type, status: 'completed' },
  });
  const shot: ScriptShot = {
    id: 'shot', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1, dialogue: 'Original',
    imageNodeId: 'old-panel', videoNodeId: 'old-video', audioNodeId: 'voice',
  };
  const script = node('script', 'script');
  script.data.scriptShots = [shot];
  const video = node('video', 'video');
  const voice = node('voice', 'audio');
  const clip = 'assets/videos/clip.mp4';
  const tone = 'assets/audio/tone.wav';
  await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(project.rootDir, clip)]);
  await exec('ffmpeg', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', path.join(project.rootDir, tone)]);
  video.data.outputAssets = [await store.registerExistingAsset(project.id, clip, {
    kind: 'video', category: 'video', name: 'clip.mp4', durationSec: 1, source: 'uploaded',
  })];
  voice.data.outputAssets = [await store.registerExistingAsset(project.id, tone, {
    kind: 'audio', category: 'audio', role: 'voiceover', name: 'tone.wav', durationSec: 0.5, source: 'uploaded',
  })];

  async function stitch(nodes: CanvasNode[], clipPaths = [clip], audioPaths?: string[], edges: CanvasDocument['edges'] = []) {
    await store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const res = await app.request('/api/projects/' + project.id + '/canvases/' + canvas.id + '/stitch?wait=1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clipPaths, audioPaths, generateSrt: true, resolution: '720p' }),
    });
    const result = await res.json() as { asset: { relativePath: string } };
    assert.equal(res.status, 200, JSON.stringify(result));
    return path.join(project.rootDir, result.asset.relativePath);
  }
  return { node, script, video, voice, shot, canvas, project, executor, stitch };
}

for (const target of ['existing panel', 'new panel', 'direct editor']) {
  test('standalone script copy preserves captions and voice timing via ' + target, async t => {
    const { node, script, video, voice, canvas, project, executor, shot } = await fixture(t);
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    script.data.scriptShots = [
      { ...shot, id: 'silent', dialogue: '', videoNodeId: 'old-intro', audioNodeId: undefined },
      { ...shot, index: 2 },
    ];
    const intro = { ...video, id: 'intro', position: { x: 0, y: -200 } };
    const nodes = [script, node('panel', 'image'), intro, video, voice, node('editor', 'editor')];
    const edges = [intro, video, voice].map(n => ({ id: n.id, source: n.id, target: 'editor' }));
    const doc = { ...canvas, nodes, edges };
    useAppStore.setState({ activeProjectId: project.id, activeCanvasId: canvas.id,
      canvases: { [project.id + ':' + canvas.id]: doc } });
    api.saveCanvas = async (_id: string, value: CanvasDocument) => value;
    const { duplicateNode, addNode, connectNodes, getActiveCanvas } = useAppStore.getState();
    const copy = duplicateNode(script.id);
    assert.equal(copy.data.scriptShots[1].audioNodeId, undefined);
    if (target !== 'direct editor') {
      const panel = target === 'new panel' ? addNode('image', { connectFromId: copy.id }).id : 'panel';
      if (target === 'existing panel') connectNodes(copy.id, panel);
      connectNodes(panel, intro.id);
      connectNodes(panel, video.id);
    }
    await canvasSaves.flushAll();
    const saved: CanvasDocument = structuredClone(getActiveCanvas());
    // Existing projects and API callers can supply an explicit script → editor edge.
    if (target === 'direct editor') saved.edges.push({ id: 'direct', source: copy.id, target: 'editor' });
    const pasted = saved.nodes.find(n => n.id === copy.id)!;
    pasted.data.scriptShots![1].audioNodeId = voice.id;
    const inputs = await executor.resolveEditorStitchInputs(project, saved, 'editor');
    assert.deepEqual(inputs.shots.map(s => s.dialogue), ['', 'Original']);
    assert.equal(inputs.audioTracks[0].startSec, 1);
  });
}

test('/stitch without nodeId skips a partial copy bound only to an image', async t => {
  const { node, script, video, shot, stitch } = await fixture(t);
  script.data.scriptShots = [{ ...shot, videoNodeId: undefined, audioNodeId: undefined, imageNodeId: 'panel' }];
  // Without the original branch an image-only copy is indistinguishable from an ordinary script.
  const original = node('original', 'director');
  original.data.scriptShots = [{ ...shot, videoNodeId: video.id, dialogue: 'Selected', audioNodeId: undefined }];
  const file = await stitch([script, node('panel', 'image'), original, video]);
  const { srt } = await inspectExport(file);
  assert.match(srt, /Selected/);
  assert.doesNotMatch(srt, /Original/);
});

test('path-only exports keep unbound slots and match image bindings by ID', () => {
  const line = { id: 'line', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1 };
  const image = { id: 'panel', name: 'panel', kind: 'image', relativePath: 'panel.png', createdAt: '' } as const;
  const nodes: CanvasNode[] = [
    { id: 'panel', type: 'image', position: { x: 0, y: 0 },
      data: { nodeType: 'image', status: 'completed', label: 'Panel', outputAssets: [image] } },
    { id: 'script', type: 'script', position: { x: 0, y: 0 },
      data: { nodeType: 'script', status: 'completed', label: 'Script', scriptShots: [
        { ...line, dialogue: 'Panel', imageNodeId: 'panel', audioNodeId: 'panel-voice' },
        { ...line, id: 'second', index: 2, dialogue: 'Unbound', audioNodeId: 'second-voice' },
        { ...line, id: 'third', index: 3, visualBindingDetached: true, audioNodeId: 'detached-voice' },
      ] } },
  ];
  const result = resolveStitchShots(nodes, ['a.mp4', 'b.mp4', 'c.mp4', image.relativePath]);
  assert.deepEqual(result.shots.map(s => s.dialogue), [undefined, 'Unbound', undefined, 'Panel']);
  assert.deepEqual(result.audioNodeIdToClipIndex, new Map([['panel-voice', 3], ['second-voice', 1]]));
  assert.deepEqual([...result.omittedAudio], ['detached-voice']);
  nodes[0].data.inputAssets = [image];
  delete nodes[0].data.outputAssets;
  assert.equal(resolveStitchShots(nodes, [image.relativePath]).shots[0].dialogue, 'Panel');
});

test('/stitch without nodeId excludes the other branch voice from the rendered clip', async t => {
  const { node, script, video, voice, shot, stitch } = await fixture(t);
  const selected = node('selected', 'director');
  selected.data.scriptShots = [{ ...shot, id: 'selected-shot', dialogue: 'Selected',
    videoNodeId: video.id, imageNodeId: undefined, audioNodeId: undefined }];
  const file = await stitch([script, node('old-video', 'video'), voice, selected, video]);
  const { srt, pcm } = await inspectExport(file);
  assert.match(srt, /Selected/);
  assert.doesNotMatch(srt, /Original/);
  assert.ok(pcm.length > 0 && pcm.every(byte => byte === 0), 'Expected a silent clip');
});

test('storyboard excludes the copied voice even when it shares the original file', async t => {
  const { script, voice, video, shot, node } = await fixture(t);
  shot.videoNodeId = video.id;
  const copy = node('copy', 'script');
  copy.data.scriptShots = [{ ...shot, videoNodeId: undefined, imageNodeId: undefined,
    visualBindingDetached: true, audioNodeId: 'copy-voice' }];
  const nodes = [script, video, voice, copy, { ...voice, id: 'copy-voice' }];
  assert.deepEqual(canvasSources(nodes, true).audioAssets, voice.data.outputAssets);
});

test('only the shot selected for a clip supplies its automatic voice', async t => {
  const { script, video, shot, node } = await fixture(t);
  shot.videoNodeId = video.id;
  const draft = node('draft', 'script');
  draft.data.scriptShots = [{ ...shot, videoNodeId: undefined, imageNodeId: undefined,
    dialogue: 'Draft', audioNodeId: 'draft-voice' }];
  const result = resolveStitchShots([draft, script, video], [video.data.outputAssets![0].relativePath]);
  assert.equal(result.shots[0].dialogue, 'Original');
  assert.deepEqual([...result.audioNodeIdToClipIndex], [['voice', 0]]);
  assert.ok(result.omittedAudio.has('draft-voice'));
});

test('exporting both copies of a video keeps each branch caption and voice', async t => {
  const { script, voice, video, shot, node, stitch } = await fixture(t);
  shot.videoNodeId = video.id;
  const copy = node('copy', 'script');
  copy.data.scriptShots = [{ ...shot, dialogue: 'Copy', videoNodeId: 'copy-video', audioNodeId: 'copy-voice' }];
  const editor = node('editor', 'editor');
  editor.data.inputAssets = video.data.outputAssets;
  const nodes = [script, video, voice, editor, copy, { ...video, id: 'copy-video' }, { ...voice, id: 'copy-voice' }];
  const plan = canvasSources(nodes, true);
  const file = await stitch(nodes, plan.sources.map(a => a.relativePath), plan.audioAssets.map(a => a.relativePath));
  const { srt, pcm } = await inspectExport(file);
  assert.match(srt, /Original[\s\S]*00:00:01,000 --> .*\r?\nCopy/);
  // The half-second tone should start at each cut, leaving a silent gap in between.
  for (const start of [0.1, 0.7, 1.1]) {
    const offset = start * 16000;
    const audible = pcm.subarray(offset, offset + 1600).some(byte => byte !== 0);
    assert.equal(audible, start !== 0.7, 'Audio at ' + start);
  }
});

for (const shared of [true, false]) {
  const scenario = shared ? 'only the copy of a shared audio file is selected' : 'the original video was deleted';
  test('/stitch keeps the second clip voice aligned when ' + scenario, async t => {
    const { script, voice, video, shot, node, project, stitch } = await fixture(t);
    const intro = node('intro', 'video');
    const clip = video.data.outputAssets![0];
    const introPath = 'assets/videos/intro.mp4';
    await copyFile(path.join(project.rootDir, clip.relativePath), path.join(project.rootDir, introPath));
    intro.data.outputAssets = [{ ...clip, id: 'intro-asset', relativePath: introPath }];
    const selected = node('selected', 'script');
    selected.data.scriptShots = [
      { ...shot, id: 'intro-shot', videoNodeId: intro.id, audioNodeId: undefined, dialogue: 'Opening' },
      { ...shot, index: 2, videoNodeId: shared ? video.id : 'deleted-video', audioNodeId: 'selected-voice' },
    ];
    const nodes = [selected, intro, video, { ...voice, id: 'selected-voice' }];
    if (shared) {
      nodes.unshift(script, node('old-video', 'video'), { ...voice, data: { ...voice.data, audioTrackKind: 'bgm' } });
    }
    const file = await stitch(nodes, [introPath, clip.relativePath],
      shared ? [voice.data.outputAssets![0].relativePath] : undefined);
    const { pcm, srt } = await inspectExport(file);
    assert.equal(srt.includes('Original'), shared);
    const audible = (start: number) => pcm.subarray(start * 16000, start * 16000 + 1600).some(byte => byte !== 0);
    assert.equal(audible(0.1), false, 'The first clip must stay silent');
    assert.equal(audible(1.1), true, 'The voice must start on the second clip');
  });
}

for (const scenario of ['unselected branch', 'linked copy', 'appended replacement']) {
  test('/stitch replacement voice timing: ' + scenario, async t => {
    const { script, video, voice, shot, node, stitch } = await fixture(t);
    const selected = scenario === 'appended replacement' ? script : node('selected', 'director');
    const opening = { ...video, id: 'opening' };
    const anchor = { ...shot, id: 'anchor', videoNodeId: opening.id, imageNodeId: undefined,
      audioNodeId: undefined, dialogue: 'Opening' };
    const replacement = { ...shot, id: 'replacement', imageNodeId: 'panel', videoNodeId: 'deleted' };
    const scripts = selected === script ? [script] : [script, selected];
    const clips = scenario === 'unselected branch' ? [video, opening] : [opening, video];
    const nodes = [...scripts, voice, ...clips];
    const edges: CanvasDocument['edges'] = [];
    if (scenario === 'unselected branch') {
      // The first clip is unrelated to the deleted visual in the other branch.
      selected.data.scriptShots = [anchor];
    } else if (scenario === 'linked copy') {
      script.data.scriptShots = [{ ...shot, audioNodeId: undefined }];
      selected.data.scriptShots = [anchor, { ...replacement, index: 2 },
        { ...replacement, index: 3, id: 'other', imageNodeId: 'other-panel', audioNodeId: undefined }];
      nodes.push(node('panel', 'image'));
      edges.push({ id: 'link', source: 'panel', target: video.id });
    } else {
      selected.data.scriptShots = [replacement, { ...anchor, index: 2 }];
    }
    const path = video.data.outputAssets![0].relativePath;
    const { pcm, srt } = await inspectExport(await stitch(nodes, [path, path], undefined, edges));
    assert.match(srt, /Opening/);
    assert.doesNotMatch(srt, /Original/);
    const audible = [0.1, 1.1].map(start => pcm.subarray(start * 16000, start * 16000 + 1600)
      .some(byte => byte !== 0));
    assert.deepEqual(audible, [false, scenario !== 'unselected branch']);
  });
}

test('storyboard retains the selected replacement voice despite unrelated or ambiguous links', async t => {
  const { script, video, voice, shot, node } = await fixture(t);
  const opening = { ...video, id: 'opening' };
  const copy = node('copy', 'director');
  copy.data.scriptShots = [
    { ...shot, videoNodeId: opening.id, imageNodeId: undefined, audioNodeId: undefined },
    { ...shot, id: 'missing', imageNodeId: 'panel', videoNodeId: 'deleted' },
  ];
  script.data.scriptShots = [{ ...shot, audioNodeId: undefined }];
  const nodes = [script, copy, opening, video, voice, node('old-panel', 'image'), node('panel', 'image')];
  const link = { id: 'link', source: 'old-panel', target: video.id };
  assert.deepEqual(canvasSources(nodes, true, [link]).audioAssets, voice.data.outputAssets);
  link.source = 'panel';
  assert.deepEqual(canvasSources(nodes, true, [link]).audioAssets, voice.data.outputAssets);
  const extra = { ...video, id: 'extra' };
  assert.deepEqual(canvasSources([...nodes, extra], true, [link, { ...link, id: 'second', target: extra.id }]).audioAssets, voice.data.outputAssets);
  assert.deepEqual(canvasSources([...nodes, extra], true).audioAssets, voice.data.outputAssets);
});
