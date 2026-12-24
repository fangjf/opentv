import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CancellationToken } from 'builder-util-runtime';
import { AppUpdater } from 'electron-updater/out/AppUpdater.js';
import { createDesktopUpdates } from '../src/updates.ts';
import { MacUpdater } from 'electron-updater/out/MacUpdater.js';
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js';
import { closeBeforeCleanup, updateTempDir } from './update-fixtures.mjs';
import { observeDownloadMode } from '../src/updateDownloads.ts';

// Use the real Mac ZIP task, differential planner, full fallback and digest
// streams. Substitute the native host, network transport and final staging.
test('Mac single-range ZIP fallback still requires a valid full digest', async t => {
  t.mock.method(childProcess, 'execFileSync', () => '');
  const dir = await updateTempDir(t, 'zip-transfer-');
  const destination = path.join(dir, 'new.zip');
  await writeFile(path.join(dir, 'update.zip'), 'AAAABBBB');
  const info = { url: 'new.zip', size: 8, sha512: createHash('sha512').update('AAAACCCC').digest('base64') };
  const trace = [];
  let status, corrupt;
  const server = createServer((req, res) => {
    if (req.url.endsWith('.blockmap')) {
      const files = [{ name: 'file', offset: 0, sizes: [4, 4], checksums: ['a', req.url] }];
      return res.end(gzipSync(JSON.stringify({ version: '2', files })));
    }
    trace.push(req.headers.range ?? 'full');
    if (!req.headers.range) return res.end(corrupt ? 'BADBYTES' : 'AAAACCCC');
    if (status === 206) res.setHeader('Content-Range', 'bytes 4-7/8');
    res.writeHead(status).end(status === 206 ? 'CCCC' : status === 200 ? 'AAAACCCC' : '');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => assert.equal(server.listening, false));
  closeBeforeCleanup(t, () => server[Symbol.asyncDispose]());
  const url = new URL('http://127.0.0.1:' + server.address().port + '/new.zip');
  const provider = {
    resolveFiles: () => [{ url, info }], isUseMultipleRangeRequest: false,
    getBlockMapFiles: () => ['old', 'new'].map(name => new URL(name + '.blockmap', url)),
  };
  const httpExecutor = Object.assign(new ElectronHttpExecutor(), {
    createRequest: (options, callback) => request({ ...options, agent: false }, callback),
  });
  for (const [response, invalid] of [[206, false], [200, false], [416, false], [416, true]]) {
    status = response;
    corrupt = invalid;
    let mode;
    const cancellationToken = new CancellationToken();
    const updater = {
      _logger: observeDownloadMode({ info() {}, warn() {}, error() {} }, value => { mode = value; }),
      debug() {}, app: { version: '1' }, httpExecutor,
      downloadedUpdateHelper: { cacheDir: dir, cacheDirForPendingUpdate: path.join(dir, 'pending') },
      listenerCount: () => 1, emit() {},
      differentialDownloadInstaller: MacUpdater.prototype.differentialDownloadInstaller,
      executeDownload: ({ task }) => task(destination, { cancellationToken, sha512: info.sha512 }),
    };
    const transfer = MacUpdater.prototype.doDownloadUpdate.call(updater, {
      cancellationToken, updateInfoAndProvider: { provider, info: { version: '2' } },
    });
    if (invalid) await assert.rejects(transfer, /checksum mismatch/);
    else {
      await transfer;
      assert.equal(await readFile(destination, 'utf8'), 'AAAACCCC');
    }
    assert.deepEqual(trace.splice(0), response === 206 ? ['bytes=4-7'] : ['bytes=4-7', 'full']);
    assert.equal(mode, response === 206 ? 'delta' : 'fallback');
  }
});

test('a new updater validates a cached Mac ZIP and reports success without another transfer', async t => {
  t.mock.method(childProcess, 'execFileSync', () => '');
  const dir = await updateTempDir(t, 'cached-zip-');
  const sha512 = createHash('sha512').update('archive').digest('base64');
  const version = '1.0.1';
  const files = [{ url: version + '/fixture-mac-x64.zip', sha512 }];
  let transfers = 0;
  for (const launch of [1, 2]) {
    const updater = new AppUpdater(null, { isPackaged: true, version: '1.0.0', baseCachePath: dir, userDataPath: dir, whenReady: async () => {} });
    updater.logger = null;
    updater.disableDifferentialDownload = true;
    updater.loadUpdateConfig = async () => ({ updaterCacheDirName: 'cache' });
    updater.httpExecutor = {
      request: async () => JSON.stringify({ version, files }),
      download: async (_, dest) => { transfers++; await writeFile(dest, 'archive'); },
    };
    updater.setFeedURL('https://example.invalid/');
    updater.doDownloadUpdate = MacUpdater.prototype.doDownloadUpdate;
    updater.debug = () => {};
    updater.updateDownloaded = async () => [];
    const events = [];
    const updates = createDesktopUpdates({
      packaged: true, platform: 'darwin', signed: async () => true, load: async () => updater,
      report: e => events.push(e), showReady() {},
    });
    await updates.check('startup');
    assert.deepEqual(events.filter(e => e.type === 'download_finished').map(e => e.outcome), ['success']);
    assert.equal(updates.staged.target, version);
    assert.equal(transfers, 1, 'launch ' + launch);
  }
});
