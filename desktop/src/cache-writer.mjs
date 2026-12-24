// Run in a disposable Electron-as-Node process. Node 24 flushes synchronously,
// including at exit, and a worker cannot flush another isolate's cache.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { constants, enableCompileCache, flushCompileCache, getCompileCacheDir, registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function bundles(dir) {
  return readdirSync(dir).filter(file => file.endsWith('.mjs') && file !== 'cache-writer.mjs')
    .map(file => join(dir, file));
}

// The installer or a scanner can hold a just-written file briefly on Windows.
export async function retryLocked(operation, waits = [50, 100, 200, 400, 600]) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (attempt >= waits.length || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(waits[attempt]);
    }
  }
}

export async function populate(dist, root, target) {
  const files = [...bundles(dist), join(root, 'server/index.mjs'), ...bundles(join(root, 'chunks'))];
  mkdirSync(dirname(target), { recursive: true });
  // Only remove this build's abandoned staging directories, never the published cache.
  for (const file of readdirSync(dirname(target))) {
    const path = join(dirname(target), file);
    if (!path.startsWith(target + '.building-')) continue;
    await retryLocked(() => rmSync(path, { recursive: true, force: true }), [50, 100])
      .catch(() => { /* fail-open: leave locked staging for the next cleanup. */ });
  }
  const staging = mkdtempSync(target + '.building-');
  if (enableCompileCache(staging).status !== constants.compileCacheStatus.ENABLED) return false;

  // Both esbuild banners import node:module first. Stop at dependency
  // resolution, after compilation but before any application code executes.
  const linked = new Error('compile only');
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:module') throw linked;
      return next(specifier, context);
    },
    load(url) {
      const source = readFileSync(new URL(url), 'utf8');
      if (!/^import \{ createRequire(?: as createSidecarRequire)? \} from 'node:module';/.test(source)) {
        throw new Error('Unexpected bundle banner');
      }
      return { shortCircuit: true, format: 'module', source };
    },
  });
  try {
    for (const file of files) {
      try { await import(pathToFileURL(file).href); return false; }
      catch (error) { if (error !== linked) throw error; }
    }
  } finally {
    hooks.deregister();
  }
  flushCompileCache();
  // Node silently ignores write failures. Publish only a complete generation.
  const entries = readdirSync(getCompileCacheDir(), { withFileTypes: true });
  if (entries.length !== files.length || entries.some(entry => !entry.isFile() || entry.name.includes('.'))) return false;
  await retryLocked(() => renameSync(staging, target));
  return true;
}

if (import.meta.main) {
  try {
    if (!await populate(import.meta.dirname, process.argv[2], process.argv[3])) process.exitCode = 1;
  } catch { process.exitCode = 1; }
}
