import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { buildTextNodeDataFromContent } from '../shared/asset-drop.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { loadUi, sessionFixture } from './helpers/agent-context-fixture.ts';

const languages = [
  ['en-US', 'New Session', 'Shot', 'Character Views', 'Text Asset', 'Final Edit'],
  ['zh-CN', '新导演对话', '镜头', '角色三视图', '文本素材', '成片剪辑合成'],
  ['ja-JP', '新しいセッション', 'カット', 'キャラクター三面図', 'テキスト素材', '最終編集'],
  ['ko-KR', '새 세션', '샷', '캐릭터 삼면도', '텍스트 자료', '최종 편집'],
] as const;

async function fixture(t: TestContext, mode: string) {
  const root = await mkdtemp(join(tmpdir(), 'locale-flow-'));
  const configPath = join(root, 'config.json');
  if (mode !== 'unset') await writeFile(configPath, JSON.stringify({ settings: { locale: mode === 'host' ? 'ko-KR' : mode } }));
  const server = await createServer({
    configPath, projectsDir: join(root, 'projects'), templatesPath: join(root, 'templates.json'),
    enableWatcher: false, writeRuntimeState: false, prismCatalog: { env: 'off' },
    ...(mode === 'host' ? { canAccessProject: () => true } : {}),
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  t.mock.method(server.providers, 'generateText', async () => ({
    modelId: 'mock', content: JSON.stringify({ shots: [{ scene: 'Rain', dialogue: 'Go' }], entities: [{ name: 'Kai', kind: 'character' }] }),
  }));
  const post = async (path: string, body: object) => {
    const res = await server.app.request('/api/projects/' + path + '?wait=1', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  return { server, post };
}

for (const mode of ['system', 'unset', 'host']) {
  test('resolved UI locale overrides ' + mode + ' settings', async t => {
    const { server, post } = await fixture(t, mode);
    for (const [locale, title, shot, views, asset, edit] of languages) {
      const { project, canvas } = await server.store.createProject({ name: locale, locale });
      const base = project.id + '/canvases/' + canvas.id;
      for (const type of ['director', 'script'] as const) {
        await server.store.addNode(project.id, canvas.id, { id: type, type, locale, data: { prompt: 'Rain' } });
      }
      await t.test(locale + ' session and empty text', async () => {
        assert.equal(buildTextNodeDataFromContent('', undefined, locale).label, asset);
        const { session } = await post(project.id + '/agent/sessions', { locale });
        assert.equal(session.title, title);
      });
      await t.test(locale + ' director graph', async () => {
        await post(base + '/nodes/director/run', { locale });
        const saved = await server.store.getCanvas(project.id, canvas.id);
        assert.equal(saved.nodes.find(n => n.id === 'director')?.data.scriptShots?.[0].title, shot + ' 1');
        assert.equal(saved.nodes.find(n => n.type === 'editor')?.data.label, edit);
      });
      await t.test(locale + ' workflow child', async () => {
        await post(base + '/run', { locale, nodeIds: ['script'] });
        const saved = await server.store.getCanvas(project.id, canvas.id);
        assert.equal(saved.nodes.find(n => n.id === 'script')?.data.scriptShots?.[0].title, shot + ' 1');
      });
      await t.test(locale + ' character', async () => {
        const result = await post(project.id + '/extract-entities', { locale, canvasId: canvas.id, text: 'Kai', createCharacterNodes: true });
        assert.equal(result.createdNodes[0].data.label, views + ' · Kai');
      });
    }
  });
}

test('invalid titles stay eligible for automatic naming', async t => {
  const { server, post } = await fixture(t, 'system');
  const { project } = await server.store.createProject({ name: 'Test' });
  for (const title of ['   ', 42, true, {}]) {
    const { session } = await post(project.id + '/agent/sessions', { title, locale: 'ja-JP' });
    assert.equal(session.title, '新しいセッション');
    assert.ok(!session.titleCustomized);
  }
});

test('explicit session locale wins over a mounted renderer locale', async t => {
  const { store, api, vite, mount } = await loadUi(t);
  await mount.dispose();
  const { initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const host = initializeStore({ get: () => null, set() {} }, { locale: 'ko-KR', setLocale() {} });
  t.after(() => host.dispose());
  const seen: string[] = [];
  api.createAgentSession = async (_: string, input: { locale: string }) => {
    seen.push(input.locale);
    return sessionFixture();
  };
  for (const [locale] of languages) {
    host.setLocale(locale);
    await store.getState().createSession('p');
  }
  await store.getState().createSession('p', { locale: 'ja-JP' });
  assert.deepEqual(seen, [...languages.map(row => row[0]), 'ja-JP']);
});

test('embedded MCP keeps the same locale across execution and entity tools', async t => {
  const { server } = await fixture(t, 'en-US');
  const { project, canvas } = await server.store.createProject({ name: 'Test' });
  const deps = { projectStore: server.store, providers: server.providers, executor: server.executor, locale: 'ja-JP' };
  const args = { projectId: project.id, canvasId: canvas.id };
  for (const id of ['single', 'batch']) {
    await server.store.addNode(project.id, canvas.id, { type: 'script', id, data: { prompt: 'Rain' } });
  }
  for (const [tool, input] of [
    ['opentv_run_node', { nodeId: 'single' }], ['opentv_run_workflow', { nodeIds: ['batch'] }],
    ['opentv_extract_entities', { text: 'Kai', createCharacterNodes: true }],
  ] as const) {
    const result = await callOpenTvMcpTool(tool, { ...args, ...input }, deps);
    assert.ok(!result.isError, JSON.stringify(result.content));
  }
  const { nodes } = await server.store.getCanvas(project.id, canvas.id);
  assert.deepEqual(nodes.slice(0, 2).map(n => n.data.scriptShots?.[0].title), ['カット 1', 'カット 1']);
  assert.equal(nodes.at(-1)?.data.label, 'キャラクター三面図 · Kai');
});
