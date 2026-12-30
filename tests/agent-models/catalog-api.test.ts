import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { enable, preview } from '../../server/agent-models/engine/index.ts';
import { clearAgentDiscoveryCache } from '../../server/agents/discovery.ts';
import { createServer } from '../fixtures/server.ts';
import type { LocalAgentInfo } from '../../shared/types.ts';

test('list and inspect agree on switched CLI models and legacy DSH settings', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-agent-catalog-'));
  t.mock.method(os, 'homedir', () => home);
  const configPath = path.join(home, 'config.json');
  const original = process.env;
  process.env = {
    TEMP: home, TMP: home, TMPDIR: home,
    HOME: home, USERPROFILE: home, OPENTV_HOME: home, PATH: home, OPENTV_CONFIG_PATH: configPath,
    OPENTV_TELEMETRY: '0', SystemRoot: original.SystemRoot, NODE_TEST_CONTEXT: original.NODE_TEST_CONTEXT,
  };
  t.after(async () => {
    clearAgentDiscoveryCache();
    process.env = original;
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(configPath, JSON.stringify({ settings: { customAgentModels: {
    dsh: ['custom/current'], 'deepseek-harness': ['custom/current', 'custom/legacy'],
  } } }));
  if (process.platform !== 'win32') {
    await writeFile(path.join(home, 'dsh'), `#!${process.execPath}
if (process.argv.slice(2).join(' ') === '--profile headless --help') console.error('MISSING_CREDENTIAL');
`, { mode: 0o700 });
  }
  const ids = ['hermes', 'codex', 'claude', 'agy'] as const;
  for (const id of ids) {
    const profile = id === 'agy' ? 'antigravity' : id;
    const file = path.join(home, id + '.json');
    const value = 'provider/' + id;
    const plan = async () => [{ file, format: 'json' as const, edits: [{ path: ['model'], value }] }];
    const { signature } = await preview(home, profile, plan, 'fixture');
    await enable(home, profile, value, plan, 'fixture', signature, async () => true);
  }

  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath,
    templatesPath: path.join(home, 'templates.json'), jobLimits: { tempRoot: home }, enableWatcher: false,
  });
  try {
    const response = await studio.app.request('/api/agents?refresh=true');
    assert.equal(response.status, 200);
    const { agents } = await response.json() as { agents: LocalAgentInfo[] };
    for (const id of [...ids, 'dsh']) {
      const listedBeforeInspect = agents.find(a => a.id === id);
      assert.ok(listedBeforeInspect, id);
      if (id === 'dsh' && process.platform !== 'win32') {
        assert.equal(listedBeforeInspect.installed, true);
        assert.equal(listedBeforeInspect.probeState, 'unchecked');
        assert.equal(listedBeforeInspect.auth, 'unknown');
      }
      const inspected = await studio.app.request('/api/agents/' + id + '/inspect', { method: 'POST' });
      assert.equal(inspected.status, 200);
      const { agent } = await inspected.json() as { agent: LocalAgentInfo };
      for (const entry of [listedBeforeInspect, agent]) {
        if (id === 'dsh') {
          if (process.platform !== 'win32') {
            assert.equal(entry.installed, true);
            if (entry === agent) {
              assert.equal(entry.auth, 'missing');
              assert.equal(entry.probeState, 'auth_required');
            }
          }
          assert.match(entry.loginHint!, /DEEPSEEK_API_KEY/);
          for (const model of ['default', 'deepseek-flash', 'deepseek-v4-pro', 'custom/current', 'custom/legacy']) {
            assert.deepEqual(entry.models.filter(m => m === model), [model]);
            assert.equal(entry.modelItems?.filter(m => m.id === model).length, 1, model);
          }
        } else {
          const model = 'provider/' + id;
          assert.deepEqual(entry.models, [model]);
          assert.deepEqual(entry.modelItems, [{ id: model, label: model, source: 'cli' }]);
        }
      }
    }
    if (process.platform !== 'win32') {
      const afterRes = await studio.app.request('/api/agents?refresh=true');
      assert.equal(afterRes.status, 200);
      const { agents: afterAgents } = await afterRes.json() as { agents: LocalAgentInfo[] };
      const cachedDsh = afterAgents.find(a => a.id === 'dsh');
      assert.equal(cachedDsh?.auth, 'missing');
      assert.equal(cachedDsh?.probeState, 'auth_required');
    }
  } finally {
    await studio.close();
  }
});
