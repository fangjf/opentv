import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from '../../server/index.ts';
import { ADAPTERS } from '../../server/agent-models/adapters/index.ts';
import { parseConfig } from '../../server/agent-models/engine/patch.ts';
import type {
  AgentContext, AgentId, AgentModelsStatus, AgentStatus, FileFormat, PreviewResult, RestoreResult,
} from '../../server/agent-models/types.ts';
import { readSwitchedAgentModel } from '../../server/agents/runtime.ts';
import { cleanupServerHome } from '../fixtures/server.ts';
import { startFakeLink } from './fake-link.ts';

const fixtures: Record<AgentId, [string, FileFormat, string]> = {
  codex: ['.codex/config.toml', 'toml', '# keep\r\nmodel = "local"\r\ntheme = "before"\r\n'],
  claude: ['.claude/settings.json', 'json', '{ "theme": "before", "env": { "ANTHROPIC_MODEL": "local" } }\n'],
  antigravity: ['.gemini/config/config.json', 'json', '{ "theme": "before" }\n'],
  opencode: ['.config/opencode/opencode.jsonc', 'jsonc', '{\n  // keep\n  "theme": "before",\n}\n'],
  hermes: ['.hermes/config.yaml', 'yaml', '# keep\ntheme: before\n'],
};

test('all five adapters round trip over the local server and preserve independent edits', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv agent integration-'));
  t.mock.method(os, 'homedir', () => home);
  const bin = path.join(home, 'bin');
  const amr = path.join(home, '.amr');
  const originalEnv = process.env;
  const beforeRemove = cleanupServerHome(t, home, 5);
  t.after(() => { process.env = originalEnv; });
  // Use a private environment for this test process, including version-only CLI stubs.
  process.env = {
    OPENTV_AGENT_MODELS: '1',
    HOME: home, USERPROFILE: home, PATH: bin, AMR_HOME: amr, HERMES_HOME: path.join(home, '.hermes'),
    NO_PROXY: 'localhost,127.0.0.1,[::1]',
    OPENTV_TELEMETRY: '0', SystemRoot: originalEnv.SystemRoot, PATHEXT: originalEnv.PATHEXT,
    TEMP: home, TMP: home, TMPDIR: home, NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  };
  await mkdir(bin);
  for (const name of ['codex', 'claude']) {
    const win = process.platform === 'win32';
    await writeFile(path.join(bin, name + (win ? '.cmd' : '')),
      win ? '@echo 3.0.0\r\n' : '#!/bin/sh\n[ "$1" = --version ] || exit 1\necho 3.0.0\n', { mode: 0o700 });
  }
  const models = ['test/first', 'test/second'];
  const model = models[1];
  const link = await startFakeLink(models);
  beforeRemove(link.close);
  const runtimeKey = randomUUID();
  const controlKey = randomUUID();
  const previousKeys = { codex: randomUUID(), claude: randomUUID(), antigravity: randomUUID() };
  const secrets = [runtimeKey, controlKey, ...Object.values(previousKeys)];
  const existingConfigs: Partial<Record<AgentId, string>> = {
    codex: 'theme = "before"\n[model_providers.opendesign]\nname = "Custom"\n'
      + `experimental_bearer_token = "${previousKeys.codex}"\n`,
    claude: JSON.stringify({ theme: 'before', env: { ANTHROPIC_API_KEY: previousKeys.claude } }),
    antigravity: JSON.stringify({ theme: 'before', gateway: { customHeaders: { 'x-goog-api-key': previousKeys.antigravity } } }),
    hermes: 'theme: before\nproviders:\nmodel:\nextra: !custom example\n',
  };
  const prod = { controlKey, runtimeKey, linkUrl: link.baseUrl };
  await mkdir(amr);
  await writeFile(path.join(amr, 'config.json'), JSON.stringify({ profiles: { prod } }), { mode: 0o600 });
  for (const [relative, , original] of Object.values(fixtures)) {
    const file = path.join(home, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, original);
  }

  const context: AgentContext = {
    home, env: process.env, platform: process.platform as AgentContext['platform'],
    exists: async file => existsSync(file),
    readText: async file => existsSync(file) ? readFile(file, 'utf8') : null,
  };
  const server = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'settings.json'),
    jobLimits: { tempRoot: home }, enableWatcher: false, writeRuntimeState: false,
  });
  beforeRemove(() => server.close());
  const { url } = await server.listen(0);
  async function request<T>(endpoint: string, body?: object): Promise<T> {
    const response = await fetch(url + '/api/agent-models/' + endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { origin: url, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    assert.ok(!secrets.some(key => text.includes(key)));
    assert.equal(response.status, 200, endpoint + ' returned ' + response.status);
    return JSON.parse(text);
  }

  for (const [id, fixture] of Object.entries(fixtures)) {
    const [relative, format, baseline] = fixture;
    const file = path.join(home, relative);
    const adapter = ADAPTERS.find(a => a.id === id)!;
    const cli = id === 'antigravity' ? 'agy' : id;
    const cases = [
      { name: 'restores exact bytes', original: baseline, edited: false },
      { name: 'preserves a user edit and prunes new containers', original: baseline, edited: true },
    ];
    const existing = existingConfigs[adapter.id];
    if (existing) cases.push({
      name: id === 'hermes' ? 'restores null YAML mappings after a user edit' : 'restores previous credentials after a user edit',
      original: existing, edited: true,
    });
    for (const { name, original, edited } of cases) {
      await t.test(`${id} ${name}`, async () => {
        if (original !== baseline) await writeFile(file, original);
        const status = await request<AgentModelsStatus>('status');
        assert.equal(status.enabled, true);
        assert.ok(status.signedIn && status.keyReady);
        assert.equal(status.agents.length, 5);
        assert.equal(status.agents.find(a => a.id === id)?.state, 'original');
        const catalog = await request<{ models: { id: string }[] }>('models?agent=' + id);
        assert.deepEqual(catalog.models.map(m => m.id), models);
        const selection = { agent: id, model };
        const preview = await request<PreviewResult>('preview', selection);
        assert.deepEqual(preview.files.map(f => f.path), [file]);
        assert.ok((await readFile(file)).equals(Buffer.from(original)));
        const enabled = await request<AgentStatus>('enable', { ...selection, previewId: preview.previewId });
        assert.equal(enabled.state, 'switched');
        assert.equal(enabled.model, model);
        const verified = await adapter.verify(context, { apiKey: runtimeKey, linkBaseUrl: link.baseUrl, model, models });
        assert.ok(verified.ok);
        if (['codex', 'claude', 'agy'].includes(cli)) assert.equal(await readSwitchedAgentModel(cli, home), model);
        const output = await readFile(file, 'utf8');
        assert.ok(output.includes(runtimeKey) && !output.includes(controlKey));
        assert.ok(!Object.values(previousKeys).some(key => output.includes(key)));
        const state = await readFile(path.join(home, '.opentv', 'agent-models', 'state.json'), 'utf8');
        assert.ok(!secrets.some(key => state.includes(key)));
        if (edited) {
          const updated = output.replace('before', 'after');
          assert.ok(updated !== output);
          await writeFile(file, updated);
        }
        const restored = await request<RestoreResult>('restore', { agent: edited ? 'all' : id });
        assert.equal(restored.conflicts.length, 0);
        assert.equal(restored.agents.find(a => a.id === id)?.state, 'original');
        assert.equal(await readSwitchedAgentModel(cli, home), undefined);
        const bytes = await readFile(file);
        if (edited) {
          // Equality of the entire tree rules out stale keys and empty tables.
          const expected = parseConfig(format, original.replace('before', 'after'));
          assert.ok(isDeepStrictEqual(parseConfig(format, bytes.toString()), expected));
        } else {
          assert.ok(bytes.equals(Buffer.from(original)));
        }
      });
    }
  }
  assert.ok(link.requests.length > 0);
  assert.ok(link.requests.every(r => r.path === '/v1/models' && r.hasAuth));
});
