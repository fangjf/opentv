import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { createPackage, extractAll } from '@electron/asar';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tempDirectory } from './lifecycle.mjs';
import { alive, expect, test } from './fixture.mjs';

// Only the Linux unpacked smoke has an unsigned, replaceable ASAR.
// Instrument all three processes without shipping a delay switch.
const slow = test.extend({
  runtimeFiles: [async ({ runtimeFiles }, provide) => {
    const dir = await tempDirectory('opentv-slow-cache-');
    try {
      const resources = join(dir, 'resources');
      const asar = join(resources, 'app.asar');
      const app = join(dir, 'unpacked');
      await cp(dirname(runtimeFiles.executable), dir, { recursive: true });
      extractAll(asar, app);
      const hook = `
        import slowModule, { syncBuiltinESMExports as syncSlow } from 'node:module';
        import { writeFileSync as markSlow } from 'node:fs';
        const flushSlow = slowModule.flushCompileCache;
        slowModule.flushCompileCache = () => {
          markSlow(process.env.HOME + '/flushing', String(process.pid));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
          flushSlow();
        };
        syncSlow();
      `;
      const dist = join(app, 'dist');
      for (const file of [join(resources, 'app-server/server/index.mjs'), join(dist, 'main.mjs'), join(dist, 'cache-writer.mjs')]) {
        if (!existsSync(file)) continue;
        // Retain the bundle banner used for compile-only validation.
        const source = await readFile(file, 'utf8');
        const line = source.indexOf('\n') + 1;
        await writeFile(file, source.slice(0, line) + hook + source.slice(line));
      }
      await rm(asar);
      await createPackage(app, asar);
      await provide({ executable: join(dir, 'opentv') });
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }, { scope: 'worker' }],
});

export function testSlowCache() {
  if (process.platform !== 'linux') return;
  slow('a 20 s compile-cache flush cannot hold home, health or quit', async ({ desktop }) => {
    const { page, origin, stop } = await desktop.start({ measure: 'slow-cache' });
    const marker = join(desktop.home, 'flushing');
    await expect.poll(() => existsSync(marker)).toBe(true);
    const response = await page.request.get(origin + standaloneApiPrefix + '/health?media=0', { timeout: 2000 });
    expect((await response.json()).ok).toBe(true);
    const writer = Number(await readFile(marker, 'utf8'));
    expect(Number.isSafeInteger(writer)).toBe(true);
    expect(writer).toBeGreaterThan(1);
    expect(alive(writer)).toBe(true);
    const start = performance.now();
    await stop();
    expect(alive(writer)).toBe(false);
    expect(performance.now() - start).toBeLessThan(5000);
  });
}
