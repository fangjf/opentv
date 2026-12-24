import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from './fixtures/server.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import JSZip from 'jszip';
import { importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';

for (const [locale, canvas, director] of [
  ['en-US', 'Canvas', 'AI Director'], ['zh-CN', '画布', 'AI 导演台'],
  ['ja-JP', 'キャンバス', 'AI監督'], ['ko-KR', '캔버스', 'AI 감독'],
]) {
  test(`new content follows ${locale} without rewriting previous names`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'creation-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root, { settingsLocale: async () => 'ko-KR' });
    const templates = new TemplateStore(join(root, 'templates.json'), { env: 'off' });
    const result = await templates.instantiateProject(store, 'tpl-short-drama-9x16', { locale });
    assert.equal(result.canvas.name, canvas + ' 1');
    assert.equal(result.canvas.nodes.find(n => n.type === 'director')?.data.label, director);
    const { project } = await store.createProject({ name: 'Test', initialCanvasName: '画布 2' });
    const archive = new JSZip().file('project.json', JSON.stringify({ ...project, canvases: [] }));
    const imported = await importProjectZip(store, await archive.generateAsync({ type: 'nodebuffer' }), { locale });
    assert.equal(imported.canvas.name, canvas + ' 1');
    assert.equal(imported.project.canvases[0].name, imported.canvas.name);
    const next = await store.createCanvas(project.id, { locale });
    assert.equal(next.name, canvas + ' 3');
    assert.equal((await store.getProject(project.id)).canvases[0].name, '画布 2');
    assert.equal((await store.createCanvas(project.id)).name, '캔버스 4');
    assert.equal((await new ProjectStore(root, { hosted: true }).creationNames()).canvasName(), 'Canvas 1');
  });
}

test('HTTP uses the active UI language and headless callers read the current settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'language-'));
  const configPath = join(root, 'config.json');
  const templatesPath = join(root, 'templates.json');
  const projectsDir = join(root, 'projects');
  await writeFile(configPath, JSON.stringify({ settings: { locale: 'ja-JP' } }));
  const server = await createServer({
    configPath, templatesPath, projectsDir, enableWatcher: false, writeRuntimeState: false, prismCatalog: { env: 'off' },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = async (locale?: string) => {
    const response = await server.app.request('/api/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Example', initialPrompt: 'Night train', locale }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).canvas;
  };
  assert.equal((await post('en-US')).nodes[0].data.label, 'AI Director');
  assert.equal((await post()).nodes[0].data.label, 'AI監督');
  const deps = createDefaultMcpDeps({ configPath, templatesPath, projectsRoot: projectsDir, transport: 'stdio' });
  const { projectStore } = deps;
  const { project, canvas } = await projectStore.createProject({ name: 'Example' });
  const args = { projectId: project.id, canvasId: canvas.id };
  await callOpenTvMcpTool('opentv_add_node', { ...args, type: 'director' }, deps);
  await callOpenTvMcpTool('opentv_batch_build_workflow', {
    ...args, nodes: [{ type: 'director' }, { type: 'text', label: '用户原文' }], edges: [],
  }, { ...deps, locale: 'en-US' });
  await callOpenTvMcpTool('opentv_stage_update', args, { ...deps, locale: 'en-US' });
  const { nodes } = await projectStore.getCanvas(project.id, canvas.id);
  assert.deepEqual(nodes.map(node => node.data.label), ['AI監督', 'AI Director', '用户原文', '3D Director Stage']);
  assert.equal(nodes[3].data.stage3d?.cameras[0].label, 'Cam 1 Wide');
  assert.equal(canvas.name, 'キャンバス 1');
  await writeFile(configPath, JSON.stringify({ settings: { locale: 'ko-KR' } }));
  assert.equal((await projectStore.createCanvas(project.id)).name, '캔버스 2');
});

test('HTTP defaults for projects, sessions and standalone canvas copies use the request locale', async t => {
  const root = await mkdtemp(join(tmpdir(), 'http-language-'));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ settings: { locale: 'ja-JP' } }));
  const server = await createServer({
    configPath, templatesPath: join(root, 'templates.json'), projectsDir: join(root, 'projects'),
    enableWatcher: false, writeRuntimeState: false, prismCatalog: { env: 'off' },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const post = async (path: string, body: { locale?: string; name?: string }) => {
    const response = await server.app.request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  for (const [locale, name, title, suffix, sessionTitle] of [
    ['en-US', '', 'Untitled Project', 'Copy', 'New Session'],
    ['zh-CN', undefined, '未命名创作项目', '副本', '新导演对话'],
    ['ko-KR', '   ', '제목 없는 프로젝트', '복사본', '새 세션'],
    [undefined, undefined, '無題のプロジェクト', 'コピー', '新しいセッション'],
  ]) {
    const { project, canvas } = await post('/api/projects', { locale, name });
    assert.equal(project.name, title);
    const { session } = await post(`/api/projects/${project.id}/agent/sessions`, { locale });
    assert.equal(session.title, sessionTitle);
    assert.equal((await server.agentRuntime.listSessions(project.id))[0].title, sessionTitle);
    const duplicate = `/api/projects/${project.id}/canvases/${canvas.id}/duplicate`;
    assert.equal((await post(duplicate, { locale })).canvas.name, canvas.name + ' ' + suffix);
    assert.equal((await post(duplicate, { locale, name: 'Custom' })).canvas.name, 'Custom');
  }
});
