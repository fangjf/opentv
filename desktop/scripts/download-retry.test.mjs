import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createDesktopUpdates } from '../src/updates.ts';

function setup(t, message = 'socket hang up', next = Promise.resolve()) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  let checks = 0;
  const updater = Object.assign(new EventEmitter(), {
    logger: { info() {}, error() {}, warn() {} },
    async checkForUpdates() {
      checks++;
      if (checks === 1) {
        this.logger.info('Differential download: private');
        this.logger.error('Cannot download differentially, fallback to full download: private');
      } else this.logger.info('Unable to locate previous update.zip for differential download (is this first install?), falling back to full download');
      return { isUpdateAvailable: true, updateInfo: { version: '0.1.6' },
        downloadPromise: !this.autoDownload ? null : checks === 1 ? Promise.reject(new Error(message)) :
          checks === 2 ? next : Promise.resolve() };
    },
  });
  const updates = createDesktopUpdates({
    packaged: true, platform: 'darwin', signed: async () => true, load: async () => updater,
    report: event => events.push(event), showReady() {}, notify: async notice => assert.equal(notice, 'download'),
    restartAndInstall: assert.fail, confirmRestart: async () => false,
  });
  const stop = updates.start(new EventEmitter());
  t.after(stop);
  return { updates, updater, stop, count: () => checks, finished: () => events.filter(e => e.type === 'download_finished') };
}

async function advance(t) {
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
}

test('background retry rechecks once, preserves failure and resets mode', async t => {
  const f = setup(t);
  await f.updates.check('startup');
  assert.equal(f.count(), 1);
  await advance(t);
  assert.equal(f.count(), 2);
  assert.equal(f.updates.staged.target, '0.1.6');
  assert.deepEqual(f.finished().map(e => [e.outcome, e.download_mode, e.download_failure, e.download_retry]), [
    ['failure', 'fallback', 'connection', false], ['success', 'no_cache', undefined, true],
  ]);
  assert.doesNotMatch(JSON.stringify(f.finished()), /private/);
});

for (const retry of [false, true]) {
  test('a scheduled check downloads the same version after ' + (retry ? 'exhausting the retry' : 'a permanent failure'), async t => {
    const second = Promise.withResolvers();
    const f = setup(t, retry ? 'socket hang up' : 'checksum mismatch', retry ? second.promise : Promise.resolve());
    await f.updates.check('startup');
    await advance(t);
    if (retry) {
      second.reject(new Error('socket hang up'));
      await advance(t);
      await advance(t);
    }
    assert.equal(f.count(), retry ? 2 : 1);
    assert.equal(f.updates.staged, undefined);
    t.mock.timers.tick(255 * 60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.updates.staged.target, '0.1.6');
    assert.deepEqual(f.finished().map(e => [e.outcome, e.download_retry]), [
      ['failure', false], ...(retry ? [['failure', true]] : []), ['success', false],
    ]);
  });
}

test('a manual check joins the retry and a second failure cannot loop', async t => {
  const next = Promise.withResolvers();
  const f = setup(t, 'net::ERR_CONNECTION_RESET', next.promise);
  await f.updates.check('startup');
  await advance(t);
  assert.equal(f.count(), 2);
  const joined = f.updates.check('manual');
  next.reject(new Error('socket hang up'));
  await joined;
  await advance(t);
  assert.equal(f.count(), 2);
});

for (const reason of ['net::ERR_ABORTED', 'checksum mismatch', 'signature invalid', 'ENOSPC', 'Cannot download "https://private", status 403: Forbidden', 'stop', 'pause']) {
  test('no automatic retry after ' + reason, async t => {
    const f = setup(t, ['stop', 'pause'].includes(reason) ? 'socket hang up' : reason);
    await f.updates.check('scheduled');
    if (reason === 'stop') f.stop();
    if (reason === 'pause') f.updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: false } });
    await advance(t);
    assert.equal(f.count(), 1);
  });
}

for (const [message, detail] of [
  ['Cannot download "https://private", status 503: Service Unavailable', 'http_5xx'],
  ['Request timed out', 'timeout'],
]) {
  test('retry respects a withdrawn feed after ' + detail, async t => {
    const f = setup(t, message);
    await f.updates.check('scheduled');
    f.updater.checkForUpdates = t.mock.fn(async () => ({ isUpdateAvailable: false, updateInfo: { version: '0.1.4' } }));
    await advance(t);
    assert.equal(f.updater.checkForUpdates.mock.callCount(), 1);
    assert.equal(f.updates.staged, undefined);
    assert.deepEqual(f.finished().map(e => e.download_failure), [detail]);
    assert.doesNotMatch(JSON.stringify(f.finished()), /private/);
  });
}

test('stopping while retry waits for cache cleanup prevents another check', async t => {
  const f = setup(t);
  await f.updates.check('scheduled');
  const release = f.updates.reserveCache();
  await advance(t);
  f.stop();
  release();
  await advance(t);
  assert.equal(f.count(), 1);
});

test('a manual download failure does not schedule an invisible retry', async t => {
  const f = setup(t);
  await f.updates.check('manual');
  await advance(t);
  assert.equal(f.count(), 1);
});

test('a manual refresh after a cancelled automatic retry has its own attribution', async t => {
  const next = Promise.withResolvers();
  const f = setup(t, 'socket hang up', next.promise);
  await f.updates.check('startup');
  await advance(t);
  assert.equal(f.count(), 2);
  const joined = f.updates.check('manual');
  f.updates.applyRuntimeConfig({ killSwitches: { autoUpdateDownload: false } });
  f.updater.checkForUpdates = async () => ({
    isUpdateAvailable: true, updateInfo: { version: '0.1.6' }, downloadPromise: Promise.resolve(),
  });
  next.reject(new Error('net::ERR_ABORTED'));
  await joined;
  assert.equal(f.updates.staged.target, '0.1.6');
  assert.deepEqual(f.finished().map(e => [e.download_retry, e.download_failure]), [
    [false, 'connection'], [true, 'cancelled'], [false, undefined],
  ]);
});
