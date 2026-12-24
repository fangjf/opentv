import type { WriterFailure } from './cache-process.ts';
import { createHash } from 'node:crypto';
import { cachedDataVersionTag } from 'node:v8';
import { existsSync, readFileSync } from 'node:fs';
import { access, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

export function cacheDirectory(profile: string, version: string, appImage = process.env.APPIMAGE, execPath = process.execPath) {
  // FUSE mounts and Gatekeeper translocation can assign a different path on every launch.
  if (appImage || execPath.includes('/AppTranslocation/') || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return;
  return path.join(profile, 'compile-cache', version);
}

function removeCache(directory: string) {
  return rm(directory, { recursive: true, force: true, maxRetries: 2 })
    .catch(() => { /* fail-open: a locked cache must not prevent other cleanup. */ });
}

export async function pruneOldCaches(directory: string, active?: string) {
  if (active) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === path.basename(active) ||
          !/^[a-f0-9]{20}(?:\.building-[a-zA-Z0-9]{6})?$/.test(entry.name)) continue;
      await removeCache(path.join(directory, entry.name));
    }
  }
  const root = path.dirname(directory);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== path.basename(directory) && /^\d+\.\d+\.\d+[\w.+-]*$/.test(entry.name)) {
      await removeCache(path.join(root, entry.name));
    }
  }
}

// Node keys entries by absolute module URL and runtime. A relocated install
// must never treat a different installation's files as a warm cache.
export function cachePlan(profile: string, version: string, dist: string, env = process.env, packaged = true) {
  // Development has no bundled graph. Node checks presence, even for an empty value.
  if (!packaged || env.NODE_DISABLE_COMPILE_CACHE !== undefined) return;
  // Portable Windows packages extract the application to a fresh path on every run.
  if (env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR) return;
  const directory = cacheDirectory(profile, version, env.APPIMAGE);
  if (!directory) return;
  let build: string;
  try { build = readFileSync(path.join(dist, 'cache-id'), 'utf8'); }
  catch { /* fail-open: missing build metadata disables the optional cache. */ return undefined; }
  const key = createHash('sha256').update(JSON.stringify([build, dist, process.versions.node, cachedDataVersionTag()]))
    .digest('hex').slice(0, 20);
  const target = path.join(directory, key);
  return { directory, target, ready: existsSync(target) };
}

export function cacheController(profile: string, version: string, dist: string, root: string, env: NodeJS.ProcessEnv,
  record: (stage: 'compile_cache', started: number) => void,
  failed: (exit: WriterFailure) => void, packaged = true) {
  const plan = cachePlan(profile, version, dist, env, packaged);
  let stop: (() => Promise<void>) | undefined;
  let stopped = false;
  async function prune() {
    if (plan) await pruneOldCaches(plan.directory, plan.ready ? plan.target : undefined)
      .catch(() => { /* fail-open: retry cleanup at the next launch */ });
  }
  return {
    sidecar: plan?.ready && !env.OPENTV_NODE_BINARY?.trim() ? plan.target : undefined,
    warm() {
      if (!plan || plan.ready || stopped || stop) return;
      return access(path.join(root, 'server', 'index.mjs')).then(() => import('./cache-process.ts')).then(({ startWriter }) => {
        if (stopped || stop) return;
        const started = performance.now();
        stop = startWriter(dist, root, plan.target, env, () => {
          record('compile_cache', started);
          plan.ready = true;
          void prune();
        }, failed);
      }).catch(() => { /* fail-open: a cache miss only costs compilation on the next launch. */ });
    },
    stop() { stopped = true; return stop?.(); },
    prune,
  };
}
