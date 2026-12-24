import assert from 'node:assert/strict';
import { ChildProcess, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs, { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cacheController, cachePlan, pruneOldCaches } from '../src/compile-cache.ts';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'compile cache-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dist = join(root, 'dist');
  const writer = join(dist, 'cache-writer.mjs');
  const version = '1.2.3';
  for (const dir of [dist, join(root, 'server'), join(root, 'chunks')]) await mkdir(dir);
  await copyFile(new URL('../src/cache-writer.mjs', import.meta.url), writer);
  await writeFile(join(dist, 'cache-id'), 'build');
  const marker = join(root, 'evaluated');
  for (const file of ['dist/main.mjs', 'server/index.mjs', 'chunks/dep.mjs']) {
    await writeFile(join(root, file), "import { createRequire } from 'node:module';\n" +
      "import {writeFileSync} from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'ran');");
  }
  const plan = () => cachePlan(root, version, dist, {});
  const run = () => promisify(execFile)(process.execPath, [writer, root, plan().target],
    { env: { HOME: root, USERPROFILE: root }, timeout: 5000 });
  return { plan, run, root, dist, marker, version };
}

test('only a fully populated cache is visible and no bundled code runs', async t => {
  const { plan, run, dist, marker, root, version } = await setup(t);
  assert.equal(plan().ready, false);
  assert.equal(cacheController(root, version, dist, root, {}, assert.fail, assert.fail).sidecar, undefined);
  await run();
  assert.equal(existsSync(marker), false);
  assert.equal(plan().ready, true);
  assert.equal(cacheController(root, version, dist, root, {}, assert.fail, assert.fail).sidecar, plan().target);
  const files = await readdir(plan().target, { recursive: true, withFileTypes: true });
  assert.equal(files.filter(entry => entry.isFile()).length, 3);
  await writeFile(join(dist, 'cache-id'), 'other build');
  assert.equal(plan().ready, false);
});

test('an interrupted, invalid or unwritable cache stays cold and can be retried', async t => {
  const { plan, run, dist, marker } = await setup(t);
  const entry = join(dist, 'main.mjs');
  const body = await readFile(entry);
  await mkdir(plan().target + '.building-123456', { recursive: true });
  assert.equal(plan().ready, false);
  await writeFile(entry, 'throw new Error("not a bundle")');
  await assert.rejects(run);
  assert.equal(plan().ready, false);
  await writeFile(entry, body);
  await rm(plan().directory, { recursive: true });
  await writeFile(plan().directory, 'unwritable');
  await assert.rejects(run);
  assert.equal(plan().ready, false);
  await rm(plan().directory);
  await run();
  assert.equal(plan().ready, true);
  assert.equal(existsSync(marker), false);
});

test('portable launchers never read or populate path-dependent caches', async t => {
  const { plan, root, version, dist } = await setup(t);
  await mkdir(plan().target, { recursive: true });
  for (const name of ['PORTABLE_EXECUTABLE_FILE', 'PORTABLE_EXECUTABLE_DIR']) {
    const env = { [name]: 'portable' };
    assert.equal(cachePlan(root, version, dist, env), undefined);
    assert.equal(cacheController(root, version, dist, root, env, assert.fail, assert.fail).sidecar, undefined);
  }
});

for (const value of ['1', '0', 'true', '']) {
  test(`NODE_DISABLE_COMPILE_CACHE=${value} skips cold writes and warm reads`, async t => {
    const { root, dist, version, plan } = await setup(t);
    const env = { NODE_DISABLE_COMPILE_CACHE: value };
    const spawn = t.mock.method(ChildProcess.prototype, 'spawn', () => assert.fail('unexpected writer'));
    const controller = () => cacheController(root, version, dist, root, env, assert.fail, assert.fail);
    await controller().warm();
    assert.equal(spawn.mock.callCount(), 0);
    await mkdir(plan().target, { recursive: true });
    assert.equal(controller().sidecar, undefined);
    assert.equal(cachePlan(root, version, dist, env), undefined);
  });
}

test('development skips planning even with a previously populated cache', async t => {
  const { root, dist, version, plan } = await setup(t);
  await mkdir(plan().target, { recursive: true });
  await rm(join(root, 'server/index.mjs'));
  await rm(join(root, 'chunks'), { recursive: true });
  assert.equal(cachePlan(root, version, dist, {}, false), undefined);
  assert.equal(cacheController(root, version, dist, root, {}, assert.fail, assert.fail, false).sidecar, undefined);
});

test('shutdown without a writer has nothing to await', async t => {
  const { root, dist, version } = await setup(t);
  const cache = cacheController(root, version, dist, root, {}, assert.fail, assert.fail);
  assert.equal(cache.stop(), undefined);
  assert.equal(cache.warm(), undefined);
});

test('packaged launches without a bundled server never spawn the cache writer', async t => {
  const { root, dist, version } = await setup(t);
  await rm(join(root, 'server/index.mjs'));
  await writeFile(join(root, 'server/index.ts'), '');
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn', () => assert.fail('unexpected writer'));
  const cache = cacheController(root, version, dist, root, {}, assert.fail, assert.fail);
  await cache.warm();
  await import('../src/cache-process.ts');
  await cache.stop();
  assert.equal(spawn.mock.callCount(), 0);
});

test('a locked old version is retried and does not stop cleanup of other versions', async t => {
  const { plan, root } = await setup(t);
  const { directory } = plan();
  const old = ['1.0.0', '1.1.0'].map(name => join(root, 'compile-cache', name));
  for (const dir of [directory, ...old]) await mkdir(dir, { recursive: true });
  const original = fs.rm;
  let locked;
  const remove = t.mock.method(fs, 'rm', async (dir, options) => {
    locked ??= dir;
    if (dir === locked) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    await original(dir, options);
  });
  syncBuiltinESMExports();
  try {
    await pruneOldCaches(directory);
    assert.ok(remove.mock.calls.every(call => call.arguments[1].maxRetries > 0));
    assert.deepEqual(old.filter(existsSync), [locked]);
    assert.ok(existsSync(directory));
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a ready generation prunes only obsolete keys and abandoned staging directories', async t => {
  const { plan, root, dist, version } = await setup(t);
  const { directory, target } = plan();
  const old = join(directory, 'a'.repeat(20));
  for (const dir of [target, old, old + '.building-abcdef', target + '.building-123456', join(directory, 'other')]) {
    await mkdir(dir, { recursive: true });
  }
  await cacheController(root, version, dist, root, {}, assert.fail, assert.fail).prune();
  assert.deepEqual((await readdir(directory)).sort(), [target.slice(-20), 'other']);
});

test('stopping during a pending import cancels the writer without waiting', async t => {
  const { plan, root, dist, version } = await setup(t);
  const cache = cacheController(root, version, dist, root, {}, assert.fail, assert.fail);
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn', () => assert.fail('unexpected writer'));
  const pending = cache.warm();
  assert.ok(pending instanceof Promise);
  assert.equal(cache.stop(), undefined);
  await pending;
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(plan().ready, false);
});

test('a locked abandoned directory does not block publication after transient rename errors', async t => {
  const { plan, dist, run } = await setup(t);
  const locked = plan().target + '.building-locked';
  const other = plan().target + '.building-abcdef';
  for (const folder of [locked, other]) await mkdir(folder, { recursive: true });
  const writer = join(dist, 'cache-writer.mjs');
  await writeFile(writer, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const remove = fs.rmSync, publish = fs.renameSync;
    let attempts = 0;
    fs.rmSync = (p, options) => {
      if (p.endsWith('building-locked')) {
        attempts++;
        throw Object.assign(new Error(), { code: 'EBUSY' });
      }
      return remove(p, options);
    };
    const locks = ['EPERM', 'EACCES', 'EBUSY'];
    fs.renameSync = (from, to) => {
      if (attempts < 2) throw new Error('cleanup was not retried');
      if (locks.length) throw Object.assign(new Error(), { code: locks.shift() });
      return publish(from, to);
    };
    syncBuiltinESMExports();
  ` + await readFile(writer, 'utf8'));
  await run();
  assert.ok(plan().ready);
  assert.ok(existsSync(locked));
  assert.ok(!existsSync(other));
});

test('cache retries are bounded and permanent errors are not retried', async () => {
  const { retryLocked } = await import('../src/cache-writer.mjs');
  for (const code of ['EBUSY', 'ENOSPC']) {
    let count = 0;
    await assert.rejects(retryLocked(() => {
      count++;
      throw Object.assign(new Error(), { code });
    }, [1, 1]), { code });
    assert.equal(count, code === 'EBUSY' ? 3 : 1);
  }
});

test('abnormal writer exits expose only the code or signal and shutdown has a hard deadline', async t => {
  const { watchWriter } = await import('../src/cache-process.ts');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failures = [];
  const watch = () => {
    const child = Object.assign(new EventEmitter(), {
      unref() {}, kill: t.mock.fn(), pid: 42, exitCode: null, signalCode: null,
    });
    const stop = watchWriter(child, assert.fail, event => failures.push(event));
    return { child, stop };
  };
  const crash = watch();
  crash.child.emit('error', new Error('/private/test'));
  crash.child.emit('close', 7, null);
  watch().child.emit('close', null, 'SIGTERM');
  const { child, stop } = watch();
  let done = false;
  const wait = stop().then(() => { done = true; });
  void stop();
  assert.equal(child.kill.mock.callCount(), 1);
  t.mock.timers.tick(1499);
  await Promise.resolve();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await wait;
  child.emit('close', null, 'SIGKILL');
  assert.deepEqual(failures, [{ code: 7 }, { signal: 'SIGTERM' }]);
});
