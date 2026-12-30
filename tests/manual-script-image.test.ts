import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { buildTextNodeDataFromContent } from '../shared/asset-drop.ts';
import type { CanvasNodeData, ScriptShot } from '../shared/types.ts';
import { upstreamTextParts } from '../shared/canvas-inputs.ts';
import { validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { resolveNodeModeSwitchPatch } from '../web/src/components/canvas/nodeModeSelection.ts';
import { editShot, manualScript } from '../web/src/components/canvas/nodes/scriptShotEdit.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const original = 'A conductor in a copper coat. A red tram at dusk.';
const revised = 'A pilot in a silver jacket. A snowy mountain airfield.';
const frame = 'Close-up of the ticket.';
const shots: ScriptShot[] = ['Arrival', 'Departure', 'Return'].map((title, index) => ({
  id: String(index), index: index + 1, title, durationSec: 5,
  scene: 'Platform ' + index, dialogue: 'Caption ' + index, visualPrompt: 'A distinct angle ' + index,
}));

async function manualProject(store: ProjectStore, imagePrompt: string, storyIdea?: string) {
  const { project, canvas } = await store.createProject({ name: 'Night train' });
  const ids = [project.id, canvas.id] as const;
  const { node: script } = await store.addNode(...ids, {
    type: 'script', data: { mode: 'manual', prompt: original, scriptShots: shots, storyIdea },
  });
  const { node: image } = await store.addNode(...ids, { type: 'image', data: { prompt: imagePrompt } });
  await store.connectNodes(...ids, { source: script.id, sourceHandle: 'out_text', target: image.id, targetHandle: 'prompt' });
  return { project, canvas: await store.getCanvas(...ids) };
}

// Without storyIdea the storyboard is like those saved before the field existed.
async function storyboard(t: TestContext, { imagePrompt = '', generate = false, storyIdea, templateId }: {
  imagePrompt?: string; generate?: boolean; storyIdea?: string; templateId?: string;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manual-script-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let store = new ProjectStore(dir);
  const { project, canvas } = templateId
    ? await new TemplateStore(join(dir, 'templates.json'), { env: 'off' }).instantiateProject(store, templateId)
    : await manualProject(store, imagePrompt, storyIdea);
  let ids: [string, string] = [project.id, canvas.id];
  const script = canvas.nodes.find(n => n.type === 'script')!;
  const image = canvas.nodes.find(n => n.type === 'image' && canvas.edges.some(e => e.source === script.id && e.target === n.id))!;
  const prompts: string[] = [];
  const unexpected = async () => assert.fail('Only the image provider should be called');
  const executor = () => new WorkflowExecutor(store, {
    generateText: generate ? async () => ({ model: 'text', text: JSON.stringify({ shots }) }) : unexpected,
    generateAudio: unexpected, generateVideo: unexpected,
    async generateImage(input) {
      prompts.push(input.prompt);
      return { model: 'image', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
    },
  });
  return {
    script, image,
    update: (data: Partial<typeof script.data>) => store.updateNode(...ids, script.id, { data }),
    runScript: () => executor().runNode(...ids, script.id),
    async transfer() {
      const { buffer } = await exportProjectZip(store, ids[0], { mode: 'lightweight' });
      const imported = await importProjectZip(store, buffer);
      ids = [imported.project.id, imported.canvas.id];
      assert.equal(imported.canvas.nodes.find(n => n.id === script.id)!.data.takeHistory, undefined);
    },
    async connectText() {
      const { node } = await store.addNode(...ids, { type: 'text', data: { prompt: 'Blue coat' } });
      await store.connectNodes(...ids, { source: node.id, sourceHandle: 'out_text', target: script.id, targetHandle: 'prompt' });
    },
    async render() {
      store = new ProjectStore(dir);
      const saved = await store.getCanvas(...ids);
      assert.equal(validateCanvasNodeInputs(saved, saved.nodes.find(n => n.id === image.id)!), null);
      const count = prompts.length;
      await executor().runNode(...ids, image.id);
      assert.equal(prompts.length, count + 1);
      return prompts[count];
    },
  };
}

const toManual = (nodeData: CanvasNodeData) => resolveNodeModeSwitchPatch({
  nodeType: 'script', nodeData, modeId: 'manual', models: [], providers: [], accountStatus: null,
});

function edited(rows: ScriptShot[], fields: Partial<ScriptShot>) {
  return manualScript(rows.with(0, editShot(rows[0], { ...rows[0], ...fields })!));
}

test('editing or clearing a caption keeps the visual brief of a template', async t => {
  const { update, render } = await storyboard(t, { imagePrompt: frame, storyIdea: '' });
  assert.equal(await render(), frame + '\n\n' + original);
  for (const dialogue of ['Updated caption', '']) {
    const patch = edited(shots, { dialogue });
    const { node: source } = await update(patch);
    assert.deepEqual(upstreamTextParts([{ source }]), [patch.outputText]);
    assert.equal(await render(), frame + '\n\n' + original);
  }
});

test('an image uses the saved visual brief after the storyboard ran', async t => {
  const { update, runScript, render } = await storyboard(t, { imagePrompt: frame });
  await runScript();
  assert.equal(await render(), frame + '\n\n' + original);
  await update({ prompt: revised });
  assert.equal(await render(), frame + '\n\n' + revised);
  await runScript();
  assert.equal(await render(), frame + '\n\n' + revised);
  await update({ prompt: '' });
  assert.equal(await render(), frame + '\n\n' + manualScript(shots).outputText);
});

test('an older storyboard sends its summary until the brief is edited', async t => {
  const { update, runScript, render } = await storyboard(t);
  await runScript();
  const patch = edited(shots, { dialogue: 'Hello' });
  await update(patch);
  assert.equal(await render(), patch.outputText);
  await update({ prompt: revised });
  assert.equal(await render(), revised);
  await update(edited(patch.scriptShots, { dialogue: 'Goodbye' }));
  assert.equal(await render(), revised);
  await update(edited(patch.scriptShots, { dialogue: '' }));
  assert.equal(await render(), revised);
});

for (const mode of ['chat', 'director']) {
  for (const idea of ['Old idea', '', '  ']) {
    test(`edits to generated shots reach the image (${mode}, idea=${JSON.stringify(idea)})`, async t => {
      const { update, runScript, transfer, connectText, render } = await storyboard(t, { generate: true });
      await connectText();
      await update({ mode, prompt: idea, scriptShots: [] });
      const { node } = await runScript();
      await update(toManual(node.data));
      const patch = edited(node.data.scriptShots!, { scene: 'Edited pier' });
      await update(patch);
      assert.equal(await render(), patch.outputText);
      await runScript();
      assert.equal(await render(), patch.outputText);
      await transfer();
      assert.equal(await render(), patch.outputText);
      // Without a brief the image still gets the shots, whether the idea is deleted at once or by keystroke.
      for (const prompt of ['O', '']) await update({ prompt });
      assert.equal(await render(), patch.outputText + '\n\nBlue coat');
    });
  }
}

test('generating again ends the earlier visual brief', async t => {
  const { update, runScript, render } = await storyboard(t, { generate: true, storyIdea: '' });
  await update({ mode: 'chat' });
  await update({ prompt: 'Old idea' });
  const { node } = await runScript();
  await update(toManual(node.data));
  const patch = edited(node.data.scriptShots!, { scene: 'Edited pier' });
  await update(patch);
  assert.equal(await render(), patch.outputText);
});

test('an imported shot list cannot override edits to those shots', async t => {
  const { update, render } = await storyboard(t);
  const { prompt, scriptShots } = buildTextNodeDataFromContent(JSON.stringify(shots), 'shots.json');
  const patch = edited(scriptShots!, { scene: 'Edited pier', dialogue: '' });
  await update({ prompt, ...patch });
  assert.equal(await render(), patch.outputText);
  await update({ prompt: '' });
  assert.equal(await render(), patch.outputText);
});

for (const source of ['generated', 'imported']) {
  test(`reverting the prompt of ${source} shots restores the edited shots`, async t => {
    const { update, runScript, transfer, render } = await storyboard(t, { generate: true });
    let { prompt, scriptShots } = buildTextNodeDataFromContent(JSON.stringify(shots), 'shots.json');
    if (source === 'generated') {
      prompt = '\u3000Old idea \n';
      await update({ mode: 'chat', prompt, scriptShots: [] });
      const { node } = await runScript();
      scriptShots = node.data.scriptShots;
      await update(toManual(node.data));
    }
    await update({ prompt, ...manualScript(scriptShots!) });
    const patch = edited(scriptShots!, { scene: 'Edited pier' });
    await update(patch);
    await update({ prompt: 'Optimized' });
    assert.equal(await render(), 'Optimized');
    await runScript();
    // The dock restores the trimmed prompt.
    await update({ prompt: prompt!.trim() });
    assert.equal(await render(), patch.outputText);
    const again = edited(scriptShots!, { scene: 'Edited harbor' });
    await update(again);
    await transfer();
    assert.equal(await render(), again.outputText);
  });
}

test('reverting a separate brief sends that brief again', async t => {
  const { update, runScript, render } = await storyboard(t, { storyIdea: '' });
  await update({ prompt: 'Optimized' });
  await runScript();
  await update({ prompt: original });
  assert.equal(await render(), original);
});

for (const id of ['tpl-borrowed-moon', 'tpl-page-light', 'tpl-deciding-vote-9x16']) {
  test(`${id} keeps its current visual brief across caption edits and reopens`, async t => {
    const { script, image, update, runScript, render } = await storyboard(t, { templateId: id });
    const expected = (brief: string) => image.data.prompt + '\n\n' + brief;
    const brief = script.data.prompt!;
    assert.ok(brief.trim());
    assert.equal(await render(), expected(brief));
    const captioned = edited(script.data.scriptShots!, { dialogue: 'New caption' });
    await update(captioned);
    assert.equal(await render(), expected(brief));
    await runScript();
    await update({ prompt: revised });
    assert.equal(await render(), expected(revised));
    await update(edited(captioned.scriptShots, { dialogue: '' }));
    assert.equal(await render(), expected(revised));
  });
}

test('a visual brief and its connected text survive a lightweight transfer', async t => {
  const { update, runScript, connectText, transfer, render } = await storyboard(t, { storyIdea: '' });
  await connectText();
  await runScript();
  await transfer();
  await update(edited(shots, { dialogue: 'Hello' }));
  assert.equal(await render(), original + '\n\nBlue coat');
  await update({ prompt: 'Foggy station' });
  assert.equal(await render(), 'Foggy station\n\nBlue coat');
  await runScript();
  await update({ prompt: '' });
  await transfer();
  assert.equal(await render(), manualScript(edited(shots, { dialogue: 'Hello' }).scriptShots).outputText + '\n\nBlue coat');
});

test('other consumers of a storyboard still read its output', async t => {
  const { update } = await storyboard(t, { storyIdea: '' });
  const { node: source } = await update({ outputText: 'Selected take' });
  for (const target of ['text', 'video', 'audio', 'editor'] as const) {
    assert.deepEqual(upstreamTextParts([{ source }], undefined, target), ['Selected take']);
  }
});

test('typing a brief on the canvas records the idea, and undo restores the generated storyboard', async t => {
  const { useAppStore, api } = await loadCanvasStore(t);
  api.saveCanvas = async (_: string, saved: unknown) => saved;
  const data = { label: 'Script', nodeType: 'script', prompt: 'Old idea', ...manualScript(shots) } as CanvasNodeData;
  const canvas = { id: 'c', projectId: 'p', name: 'C', edges: [], nodes: [{ id: 's', type: 'script', position: { x: 0, y: 0 }, data }] };
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'c', canvases: { 'p:c': canvas } });
  const current = () => Object.values(useAppStore.getState().canvases as Record<string, typeof canvas>)[0].nodes[0].data;
  useAppStore.getState().updateNode('s', edited(shots, { dialogue: 'Hello' }), false);
  assert.equal(current().storyIdea, undefined);
  useAppStore.getState().updateNode('s', { prompt: 'Foggy station' }, false, true);
  assert.equal(current().storyIdea, 'Old idea');
  useAppStore.getState().undo();
  assert.equal(current().storyIdea, undefined);
});
