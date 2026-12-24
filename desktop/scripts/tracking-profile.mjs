import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { resolveIsolatedDesktopHome, resolveOpenTvConfigPath } from '../../server/config-path.ts';
import { closeBeforeCleanup, updateTempDir } from './update-fixtures.mjs';

export function testTrackingProfile(desktopFixture) {
  test('desktop tracking IPC uses the selected profile identity and consent on the prod API', async t => {
    const stopped = [];
    t.after(() => assert.deepEqual(stopped.sort(), ['stable', 'test']));
    const home = await updateTempDir(t, 'opentv profile ');
    // The desktop fixture's module mocks do not reach the server tracker.
    // Bind its API at build time too, even when the preview job selects Test API.
    const outfile = join(home, 'tracking.mjs');
    await build({
      entryPoints: [fileURLToPath(new URL('../../server/tracking.ts', import.meta.url))],
      outfile, bundle: true, platform: 'node', format: 'esm',
      define: { __OPENTV_DESKTOP_ENV__: JSON.stringify({ environment: 'prod' }) },
    });
    const { OpenTvTrackingClient } = await import(pathToFileURL(outfile).href);
    const stable = join(home, '.opentv');
    const isolated = join(stable, 'desktop-candidate', 'prod');
    await mkdir(isolated, { recursive: true });
    const consent = (dir, enabled) => writeFile(join(dir, 'config.json'),
      JSON.stringify({ settings: { telemetryEnabled: enabled } }));
    const ids = { stable: randomUUID().toUpperCase(), test: randomUUID() };
    for (const [dir, installation_id] of [[stable, ids.stable], [isolated, ids.test]]) {
      await writeFile(join(dir, 'tracking-identity.json'), JSON.stringify({ installation_id }));
    }
    for (const channel of ['stable', 'test']) {
      await consent(stable, true);
      await consent(isolated, false);
      const mocks = {
        '../../shared/api-environment.ts': {
          API_ENV: 'prod', desktopEnvironment: { environment: 'prod', testChannel: channel === 'test' },
        },
        '../../server/config-path.ts': { resolveIsolatedDesktopHome: env => resolveIsolatedDesktopHome(env, home) },
        './desktopTracking.ts': {
          createDesktopTracker(_root, _version, candidateHome) {
            const configFilePath = resolveOpenTvConfigPath({ candidateHome, homedir: home, apiEnv: 'prod', env: {} });
            const tracker = new OpenTvTrackingClient({
              configFilePath, env: {}, forceAllowInTests: true, environment: 'test', endpoint: 'http://127.0.0.1:1',
            });
            closeBeforeCleanup(t, async () => {
              await tracker.shutdown();
              stopped.push(channel);
            });
            return tracker;
          },
        },
      };
      const { bridge, handlers, event } = await desktopFixture(t, 'linux', false, 'silent', {}, 'system', { channel, mocks });
      assert.equal(handlers.get('opentv:tracking-context')({ ...event, senderFrame: {} }), undefined);
      assert.equal((await bridge.getTrackingContext())?.install_id, channel === 'stable' ? ids.stable : undefined);
      await consent(stable, false);
      await consent(isolated, true);
      assert.equal((await bridge.getTrackingContext())?.install_id, channel === 'test' ? ids.test : undefined);
    }
  });
}
