import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import type { ScriptShot } from '../shared/types.ts';
import { buildTextNodeDataFromContent } from '../shared/asset-drop.ts';
import { upstreamTextParts } from '../shared/canvas-inputs.ts';
import { editShot, manualScript, scriptShotPatch, shotDialogue, shotDurationBounds, shotScene } from '../web/src/components/canvas/nodes/scriptShotEdit.ts';
import { resolveNodeModeSwitchPatch, showTakeSelector, textModeOptions } from '../web/src/components/canvas/nodeModeSelection.ts';
import { scriptShots } from '../web/src/i18n/script-shots.ts';

const shot: ScriptShot = { id: 'a', index: 1, title: 'Sunrise', scene: '', visualPrompt: '', durationSec: 5 };

test('manual shots keep distinct content and supply the edited text to connected nodes', () => {
  const first = editShot(shot, { ...shot, scene: 'Sun over water', camera: 'Wide', durationSec: 3.5 })!;
  const second = { ...shot, id: 'b', index: 2, title: 'Beach', scene: 'Sand', dialogue: 'Look!' };
  const updated = editShot(first, { ...first, scene: 'Golden light', dialogue: 'Dawn.' })!;
  assert.equal(first.visualPrompt, 'Sun over water');
  assert.equal(updated.visualPrompt, 'Golden light');
  const patch = manualScript([updated, second]);
  assert.equal(patch.mode, 'manual');
  assert.deepEqual(patch.scriptShots, [updated, second]);
  const [output] = upstreamTextParts([{ source: {
    id: 'script', type: 'script', position: { x: 0, y: 0 },
    data: { label: 'Script', nodeType: 'script', status: 'idle', prompt: 'Original story', ...patch },
  } }]);
  assert.match(output, /3\.5s.*Wide.*Golden light.*Dawn\.\n.*Sand.*Look!/);
  assert.doesNotMatch(output, /Sun over water/);
});

test('editing one imported shot preserves other rows with the same ID and index', () => {
  const { scriptShots: shots } = buildTextNodeDataFromContent(JSON.stringify([
    { id: 'same', index: 1, scene: 'Beach' },
    { id: 'same', index: 1, scene: 'Harbor' },
  ]), 'shots.json');
  assert.ok(shots);
  const updated = editShot(shots[1], { ...shots[1], scene: 'Pier' })!;
  const patch = scriptShotPatch(shots, { shot: shots[1], position: 1 }, updated);
  assert.deepEqual(patch?.scriptShots.map(s => s.scene), ['Beach', 'Pier']);
  assert.equal(patch?.scriptShots[0], shots[0]);
  assert.equal(shots[1].scene, 'Harbor');
});

test('saving after a canvas reload keeps the draft and unrelated remote changes', () => {
  const original = { ...shot, scene: 'Beach', lines: [{ speakerName: 'Ali', text: 'Hi', startSec: 1, endSec: 2 }] };
  const shots = [original, { ...shot, id: 'b', index: 2, scene: 'Hill' }];
  const editor = { shot: original, position: 0 };
  const edited = editShot(original, { ...original, scene: 'Pier', dialogue: shotDialogue(original) })!;
  const reloaded = structuredClone(shots);
  reloaded[1].scene = 'Valley';
  const saved = scriptShotPatch(reloaded, editor, edited);
  assert.deepEqual(saved?.scriptShots, [edited, reloaded[1]]);
  assert.match(saved!.outputText, /Pier.*\n.*Valley/);
  assert.equal(scriptShotPatch(reloaded, editor, original), undefined);
  const { scene, ...rest } = structuredClone(original);
  const reordered = { scene, ...rest };
  assert.equal(scriptShotPatch([reordered], editor, edited)?.scriptShots[0], edited);
});

test('a stale editor cannot overwrite a regenerated shot with the same ID and position', () => {
  const original = { ...shot, scene: 'Beach' };
  const generated = { ...original, scene: 'Harbor', imageNodeId: 'new-image' };
  const edited = editShot(original, { ...original, scene: 'Pier' })!;
  assert.equal(scriptShotPatch([generated], { shot: original, position: 0 }, edited), undefined);
});

test('saving cannot restore a deleted shot or overwrite changed timing or bindings', () => {
  const original = { ...shot, scene: 'Beach', lines: [{ speakerName: 'Ali', text: 'Hi', startSec: 1, endSec: 2 }] };
  const editor = { shot: original, position: 0 };
  const edited = editShot(original, { ...original, scene: 'Pier', dialogue: shotDialogue(original) })!;
  const retimed = structuredClone(original);
  retimed.lines[0].endSec = 3;
  assert.equal(scriptShotPatch([retimed], editor, edited), undefined);
  assert.equal(scriptShotPatch([{ ...original, imageNodeId: 'new' }], editor, edited), undefined);
  assert.equal(scriptShotPatch([], editor, edited), undefined);
});

test('editing a legacy shot without a scene updates its image prompt', () => {
  const legacy = { ...shot, visualPrompt: 'Beach' };
  Reflect.deleteProperty(legacy, 'scene');
  const edited = editShot(legacy, { title: legacy.title, durationSec: 5, scene: 'Pier' })!;
  assert.equal(edited.visualPrompt, 'Pier');
  assert.equal(edited.scene, 'Pier');
});

test('saving untouched fields does not switch mode or rewrite the script output', () => {
  const original = { ...shot, visualPrompt: 'Beach', dialogue: 'Hello' };
  const editor = { shot: original, position: 0 };
  const fields = { title: original.title, scene: '', camera: '', durationSec: 5, dialogue: 'Hello' };
  const unchanged = editShot(original, fields)!;
  assert.equal(scriptShotPatch([original], editor, unchanged), undefined);
  const changed = editShot(original, { ...fields, camera: 'Wide' })!;
  assert.equal(scriptShotPatch([original], editor, changed)?.mode, 'manual');
});

test('clearing a scene keeps the separate image prompt out of the editor and script output', () => {
  const original = { ...shot, scene: 'Sea', visualPrompt: 'Cinematic coastline', dialogue: 'Hello' };
  const cleared = editShot(original, { ...original, scene: '' })!;
  const saved = manualScript([cleared]);
  assert.equal(shotScene(cleared), '');
  assert.equal(cleared.visualPrompt, original.visualPrompt);
  assert.match(saved.outputText, /Hello/);
  assert.doesNotMatch(saved.outputText, /Sea|Cinematic coastline/);

  const imported = buildTextNodeDataFromContent(JSON.stringify(saved.scriptShots), 'shots.json');
  const reopened = imported.scriptShots![0];
  assert.equal(reopened.scene, '');
  assert.equal(reopened.visualPrompt, original.visualPrompt);
  assert.doesNotMatch(imported.outputText, /Cinematic coastline/);
  assert.equal(shotScene({ visualPrompt: 'Legacy scene' }), 'Legacy scene');
});

test('an empty imported scene still falls back to a description', () => {
  const imported = buildTextNodeDataFromContent(JSON.stringify([
    { scene: '', description: 'Beach', visualPrompt: 'Golden sand' },
  ]), 'shots.json');
  assert.equal(imported.scriptShots?.[0].scene, 'Beach');
  assert.equal(imported.scriptShots?.[0].visualPrompt, 'Golden sand');
});

test('clearing and re-entering timed dialogue rebuilds the timeline', () => {
  const original = { ...shot, scene: 'Beach', lines: [{ speakerName: 'Ali', text: 'Sun', startSec: 1, endSec: 3 }] };
  const cleared = editShot(original, { ...original, dialogue: '' })!;
  assert.deepEqual(cleared.lines, []);
  const restored = editShot(cleared, { ...cleared, dialogue: 'Ali: Look!' })!;
  assert.equal(restored.lines?.length, 1);
  const line = restored.lines![0];
  assert.equal(line.speakerName, 'Ali');
  assert.equal(line.text, 'Look!');
  assert.ok(line.startSec >= 0 && line.startSec < line.endSec && line.endSec <= restored.durationSec);
  assert.equal(restored.dialogue, shotDialogue(restored));
});

test('reject empty shots and invalid durations, allow dialogue without scenery', () => {
  assert.equal(editShot(shot, { ...shot, scene: '  ' }), undefined);
  for (const durationSec of [0, -1, NaN, Infinity, 0.001, 1.99, 12.01, 999999]) {
    assert.equal(editShot(shot, { ...shot, durationSec, scene: 'Sea' }), undefined);
  }
  for (const durationSec of [2, 3.5, 12]) {
    assert.equal(editShot(shot, { ...shot, durationSec, scene: 'Sea' })?.durationSec, durationSec);
  }
  assert.equal(editShot(shot, { ...shot, dialogue: 'Hello' })?.dialogue, 'Hello');
});

test('editing an adapted shot preserves its original duration and timed dialogue', () => {
  const original = { ...shot, scene: 'Pier', durationSec: 20,
    lines: [{ speakerName: 'Ali', text: 'Wait!', startSec: 14, endSec: 17 }] };
  const fields = { title: 'Harbor', scene: original.scene, dialogue: shotDialogue(original), durationSec: 20 };
  const edited = editShot(original, fields);
  assert.equal(edited?.title, 'Harbor');
  assert.equal(edited?.durationSec, 20);
  assert.equal(edited?.lines, original.lines);
  assert.equal(editShot(original, { ...fields, durationSec: 15 }), undefined);
  assert.equal(editShot(original, { ...fields, durationSec: 12 })?.durationSec, 12);
});

test('only valid existing durations may be kept outside the manual range', () => {
  assert.deepEqual(shotDurationBounds(20), { min: 2, max: 12 });
  assert.deepEqual(shotDurationBounds(20, 20), { min: 2, max: 20 });
  assert.deepEqual(shotDurationBounds(15, 20), { min: 2, max: 12 });
  for (const durationSec of [1, 60, 0.001, 61, 999999]) {
    const original = { ...shot, scene: 'Sea', durationSec };
    const edited = editShot(original, { ...original, title: 'Harbor' });
    assert.equal(edited?.durationSec, durationSec === 1 || durationSec === 60 ? durationSec : undefined);
  }
});

test('trim manual fields and omit blank text from script output', () => {
  const edited = editShot(shot, { title: '  Dawn ', scene: ' Sea ', camera: '  ', dialogue: '  ', durationSec: 5 })!;
  assert.equal(edited.visualPrompt, 'Sea');
  assert.equal(manualScript([edited]).outputText, '#1 Dawn (5s) · Sea');
  const spoken = editShot(edited, { title: ' ', scene: ' ', camera: ' Wide ', dialogue: ' Hello! ', durationSec: 5 })!;
  assert.equal(spoken.scene, '');
  assert.equal(spoken.dialogue, 'Hello!');
  assert.equal(manualScript([spoken]).outputText, '#1 Dawn (5s) · Wide · Hello!');
});

test('keep separate image prompts, bindings and timed dialogue in sync during edits', () => {
  const original = { ...shot, scene: 'Sea', visualPrompt: 'Cinematic coastline', imageNodeId: 'i', videoNodeId: 'v',
    audioNodeId: 'a', lines: [{ speakerName: 'Ali', text: 'Sun', startSec: 1, endSec: 3 }] };
  const next = editShot(original, { title: 'Sky', scene: 'Sky', durationSec: 4, dialogue: 'Ali: Light' })!;
  assert.equal(next.visualPrompt, original.visualPrompt);
  assert.deepEqual([next.imageNodeId, next.videoNodeId, next.audioNodeId], ['i', 'v', 'a']);
  assert.equal(next.lines?.[0].text, 'Light');
  assert.equal(shotDialogue(next), next.dialogue);
  assert.equal(original.lines[0].text, 'Sun');
  assert.throws(() => editShot(original, { ...shot, durationSec: 2, dialogue: 'Ali: This line needs much more time to finish' }));
});

test('only manual scripts with shots hide the selector for multiple text takes', () => {
  assert.equal(showTakeSelector(2, true, 'manual'), false);
  assert.equal(showTakeSelector(2, true, 'chat'), true);
  assert.equal(showTakeSelector(2, true, 'director'), true);
  assert.equal(showTakeSelector(2, false, 'manual'), true);
  assert.equal(showTakeSelector(1, false, 'chat'), false);
});

test('returning to manual mode after selecting an old text take restores the current shots downstream', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'script-take-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Script takes' });
  const first = manualScript([{ ...shot, scene: 'Beach sunrise' }]);
  const latest = manualScript([{ ...shot, scene: 'City sunset' }]);
  const { node } = await store.addNode(project.id, canvas.id, { type: 'script', data: first });
  const ids = [project.id, canvas.id, node.id] as const;
  const unexpected = async () => assert.fail('Manual shots must not call a model');
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected, generateVideo: unexpected, generateAudio: unexpected, generateImage: unexpected,
  });
  const switchMode = async (modeId: string) => {
    const current = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
    const data = resolveNodeModeSwitchPatch({
      nodeType: 'script', nodeData: current.data, modeId, models: [], providers: [], accountStatus: null,
    });
    return (await store.updateNode(...ids, { data })).node;
  };

  await executor.runNode(...ids);
  await store.updateNode(...ids, { data: latest });
  await executor.runNode(...ids);
  await switchMode('chat');
  const selected = await executor.selectNodeTake(...ids, 0);
  assert.equal(selected.node.data.outputText, first.outputText);
  const restored = await switchMode('manual');
  assert.equal(restored.data.mode, 'manual');
  assert.deepEqual(restored.data.scriptShots, latest.scriptShots);
  assert.deepEqual(upstreamTextParts([{ source: restored }]), [latest.outputText]);
  await executor.runNode(...ids);
  const saved = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
  assert.equal(saved.data.status, 'completed');
  assert.equal(saved.data.outputText, latest.outputText);
});

test('manual mode remains switchable only for scripts with shots in all locales', () => {
  for (const copy of Object.values(scriptShots)) {
    assert.deepEqual(textModeOptions(copy, true).map(m => m.id), ['chat', 'director', 'manual']);
    assert.deepEqual(textModeOptions(copy, false).map(m => m.id), ['chat', 'director']);
  }
});

test('a manual script with no initial story survives execution and reopening without contacting a model', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'script-shot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Seaside' });
  const data = manualScript([{ ...shot, scene: 'Dawn', visualPrompt: 'Golden sky', camera: 'Wide', dialogue: 'Look!' }]);
  const { node } = await store.addNode(project.id, canvas.id, { type: 'script', data });
  const unexpected = async () => assert.fail('Manual shots must not call a model');
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected, generateVideo: unexpected, generateAudio: unexpected, generateImage: unexpected,
  });
  await executor.runNode(project.id, canvas.id, node.id);
  const saved = await new ProjectStore(dir).getCanvas(project.id, canvas.id);
  const result = saved.nodes.find(n => n.id === node.id)!.data;
  assert.equal(result.status, 'completed');
  assert.equal(result.lastCostUsd, 0);
  assert.deepEqual(result.scriptShots, data.scriptShots);
  assert.equal(result.outputText, data.outputText);

  const first = data.scriptShots[0];
  const cleared = editShot(first, { ...first, scene: '' })!;
  await store.updateNode(project.id, canvas.id, node.id, { data: manualScript([cleared]) });
  await executor.runNode(project.id, canvas.id, node.id);
  const reopened = await new ProjectStore(dir).getCanvas(project.id, canvas.id);
  const latest = reopened.nodes.find(n => n.id === node.id)!.data;
  assert.equal(shotScene(latest.scriptShots![0]), '');
  assert.equal(latest.scriptShots![0].visualPrompt, 'Golden sky');
  assert.equal(latest.outputText, '#1 Sunrise (5s) · Wide · Look!');
  assert.equal(latest.takeHistory?.length, 2);
  assert.equal(showTakeSelector(latest.takeHistory.length, !!latest.scriptShots?.length, latest.mode), false);
});
