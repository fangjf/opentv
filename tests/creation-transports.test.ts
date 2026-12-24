import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CliClient } from '../cli/client.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createOpenTvAgentTools } from '../server/agents/pi-tools.ts';
import { createServer } from './fixtures/server.ts';
import { loadUi } from './helpers/agent-context-fixture.ts';
import { creationCases, mockSystemLanguage } from './helpers/creation-locales.ts';

async function setup(t: TestContext, preference?: string) {
  const root = await mkdtemp(join(tmpdir(), 'creation-transports-'));
  const configPath = join(root, 'config.json');
  const projectsDir = join(root, 'projects');
  await writeFile(configPath, JSON.stringify({ settings: { locale: preference } }));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, configPath, projectsDir };
}

for (const { id, preference, system, locale, canvas, session: title, director } of creationCases) {
  test('creation transports ' + id, async t => {
    mockSystemLanguage(t, system);
    const { root, configPath, projectsDir } = await setup(t, preference);
    const server = await createServer({ configPath, projectsDir, enableWatcher: false, writeRuntimeState: false,
      templatesPath: join(root, 'templates.json'), prismCatalog: { env: 'off' } });
    t.after(() => server.close());
    const { project, canvas: first } = await server.store.createProject({ name: 'Local' });
    const projectId = project.id;
    await t.test('local CLI', async () => {
      const cli = await CliClient.connect({ forceLocal: true, configPath, projectsRoot: projectsDir });
      try {
        const result = await cli.callTool<{ canvas: { name: string } }>('opentv_create_project', { name: 'CLI' });
        assert.equal(result.canvas.name, canvas + ' 1');
      } finally { await cli.close(); }
    });
    await t.test('CLI over HTTP', async () => {
      const { url } = await server.listen(0, '127.0.0.1');
      const cli = await CliClient.connect({ serverUrl: url, configPath, projectsRoot: projectsDir });
      try {
        assert.equal(cli.mode, 'http');
        const result = await cli.callTool<{ canvas: { name: string } }>('opentv_create_project', { name: 'CLI HTTP' });
        assert.equal(result.canvas.name, canvas + ' 1');
      } finally { await cli.close(); }
    });
    await t.test('HTTP MCP without a language header', async () => {
      const res = await server.app.request('/mcp', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'opentv_create_project', arguments: { name: 'HTTP' } } }),
      });
      const data = await res.json();
      assert.equal(data.result?.structuredContent?.canvas?.name, canvas + ' 1', JSON.stringify(data));
    });
    await t.test('stdio MCP', async () => {
      const client = new Client({ name: 'locale', version: '1' });
      const bootstrap = 'Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ locale: ' + JSON.stringify(system) + ' })';
      try {
        await client.connect(new StdioClientTransport({
          command: process.execPath, cwd: root,
          args: ['--experimental-strip-types', '--import', 'data:text/javascript,' + encodeURIComponent(bootstrap), resolve('mcp/index.ts')],
          env: { HOME: root, USERPROFILE: root, OPENTV_HOME: root, AMR_HOME: root, OPENTV_TELEMETRY: '0',
            OPENTV_CONFIG_PATH: configPath, OPENTV_PROJECTS_DIR: join(root, 'stdio') },
        }));
        const result = await client.callTool({ name: 'opentv_create_project', arguments: { name: 'Stdio' } });
        assert.equal((result.structuredContent as { canvas: { name: string } }).canvas.name, canvas + ' 1', JSON.stringify(result.content));
      } finally { await client.close(); }
    });
    await t.test('HTTP MCP honors a concrete language header', async () => {
      const res = await server.app.request('/mcp', {
        method: 'POST', headers: { 'content-type': 'application/json', 'accept-language': 'ja;q=1, en;q=0.8' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'opentv_create_project', arguments: { name: 'Header' } } }),
      });
      const data = await res.json();
      assert.equal(data.result?.structuredContent?.canvas?.name, 'キャンバス 1', JSON.stringify(data));
    });
    await t.test('embedded director', async () => {
      const tools = createOpenTvAgentTools({ projectStore: server.store, providers: server.providers, executor: server.executor, locale });
      const tool = tools.find(tool => tool.name === 'opentv_add_node')!;
      const result = await tool.execute({ type: 'director' }, { projectId, canvasId: first.id, mode: 'auto', confirm: async () => true });
      assert.ok(!result.isError, JSON.stringify(result.content));
      assert.equal((await server.store.getCanvas(projectId, first.id)).nodes.at(-1)?.data.label, director);
    });
    await t.test('renderer and mounted host', async t => {
      const { store, api, mount, vite } = await loadUi(t);
      const { initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
      t.mock.getter(navigator, 'languages', () => [system]);
      const seen: string[] = [];
      api.createAgentSession = async (_: string, input: { locale: string }) => {
        seen.push(input.locale);
        return server.agentRuntime.createSession(projectId, input);
      };
      store.getState().setLocale(preference ?? 'system', { persist: false });
      assert.equal((await store.getState().createSession(projectId)).title, title);
      await mount.dispose();
      await server.providers.updateUserSettings({ locale: 'ja-JP' });
      const host = initializeStore({ get: () => null, set() {} }, { locale, setLocale() {} });
      try {
        assert.equal((await store.getState().createSession(projectId)).title, title);
        assert.deepEqual(seen, [locale, locale]);
      } finally { await host.dispose(); }
    });
  });
}

test('hosted creation never inherits server ICU and unsupported local languages fall back to English', async t => {
  const { root } = await setup(t);
  mockSystemLanguage(t, 'zh-TW');
  for (const saved of ['system', undefined]) {
    const hosted = new ProjectStore(root, { hosted: true, settingsLocale: async () => saved });
    assert.equal((await hosted.creationNames()).locale, 'en-US');
    assert.equal((await hosted.creationNames('ja')).locale, 'ja-JP');
  }
  const local = new ProjectStore(root);
  assert.equal((await local.creationNames()).locale, 'zh-CN');
  const saved = new ProjectStore(root, { settingsLocale: async () => 'ko-KR' });
  assert.equal((await saved.creationNames('system')).locale, 'ko-KR');
  assert.equal((await saved.creationNames('ja-JP')).locale, 'ja-JP');
  t.mock.restoreAll();
  mockSystemLanguage(t, 'de-DE');
  assert.equal((await new ProjectStore(root).creationNames('system')).locale, 'en-US');
});
