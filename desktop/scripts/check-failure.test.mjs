import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js';
import { createDesktopUpdates } from '../src/updates.ts';
import { verifyUpdatePublisher } from '../src/updatePublisher.ts';
import { updateTempDir } from './update-fixtures.mjs';

const require = createRequire(import.meta.url);
// GenericProvider uses instanceof against its own copy of HttpError.
const { HttpExecutor, createHttpError } = createRequire(require.resolve('electron-updater'))('builder-util-runtime/out/httpExecutor.js');

async function check(load, env = {}) {
  const events = [];
  const updates = createDesktopUpdates({
    packaged: true, platform: 'win32', env, load, report: e => events.push(e),
  });
  await updates.check('scheduled');
  assert.deepEqual(events.map(e => e.type), ['check_started', 'check_finished']);
  assert.equal(events[1].outcome, 'failure');
  assert.doesNotMatch(JSON.stringify(events), /private|alice|https:|Users|rawData/i);
  return events[1];
}

test('feed failures preserve the original category even when untrusted text contains other signals', async t => {
  const userDataPath = await updateTempDir(t, 'check-feed-');
  const responses = [
    [createHttpError({ statusCode: 404, statusMessage: 'Not Found', headers: {} }), 'other', 'manifest_404'],
    [createHttpError({ statusCode: 407, statusMessage: 'Proxy', headers: {} }), 'network', 'proxy'],
    [createHttpError({ statusCode: 503, statusMessage: 'Unavailable', headers: {} }), 'network', 'network'],
    ['[checksum signature ENOSPC net::ERR_PROXY_CONNECTION_FAILED /Users/alice', 'checksum', 'manifest_invalid'],
    ['version: private', 'other', 'manifest_invalid'],
    ['version: 9.0.0\nfiles: []', 'other', 'invalid_files'],
    ['version: 9.0.0\nfiles: [null]', 'other', 'invalid_files'],
    [null, 'other', 'manifest_invalid'],
  ];
  for (const [data, category, reason] of responses) {
    const updater = new NsisUpdater(null, { version: '1.0.0', isPackaged: true, userDataPath, whenReady: async () => {} });
    updater.logger = null;
    updater.httpExecutor = { request: async () => {
      if (data instanceof Error) throw data;
      return data;
    } };
    updater.setFeedURL('https://private.invalid/');
    const event = await check(async () => updater);
    assert.deepEqual([event.error_category, event.check_failure], [category, reason]);
  }
});

test('malformed JSON in an HTTP error response is a parse failure', async () => {
  const event = await check(async () => Object.assign(new EventEmitter(), {
    checkForUpdates: () => new Promise((resolve, reject) => {
      const response = Object.assign(new EventEmitter(), {
        statusCode: 503, headers: { 'content-type': 'application/json' }, setEncoding() {},
      });
      new HttpExecutor().handleResponse(response, {}, null, resolve, reject, 0);
      response.emit('data', '{private');
      response.emit('end');
    }),
  }));
  assert.equal(event.check_failure, 'manifest_invalid');
});

test('update checks distinguish local setup, transport and missing results without forwarding error details', async () => {
  const local = await check(async () => { throw Object.assign(new Error('/Users/alice'), { code: 'ENOENT' }); });
  assert.equal(local.check_failure, 'config_missing');
  assert.equal((await check(async () => verifyUpdatePublisher('publisherName: "*"'))).check_failure, 'publisher');
  assert.equal((await check(async () => verifyUpdatePublisher('publisherName: ['))).check_failure, 'config_invalid');
  for (const [message, reason] of [
    ['ERR_CERT_AUTHORITY_INVALID', 'certificate'], ['net::ERR_SSL_PROTOCOL_ERROR', 'certificate'],
    ['ERR_PROXY_CONNECTION_FAILED', 'proxy'], ['net::ERR_TUNNEL_CONNECTION_FAILED', 'proxy'],
    ['ERR_TIMED_OUT', 'timeout'], ['net::ERR_CONNECTION_TIMED_OUT', 'timeout'],
    ['Request has been aborted by the server', 'aborted'], ['net::ERR_ABORTED', 'aborted'],
    ['ECONNRESET', 'network'], ['ENOSPC', 'disk'], ['private', 'unknown'],
    [null, 'empty_result'], [false, 'manifest_invalid'],
  ]) {
    const event = await check(async () => Object.assign(new EventEmitter(), {
      async checkForUpdates() {
        if (message === null) return null;
        if (!message) return { isUpdateAvailable: true, updateInfo: { version: 'private' } };
        throw new Error(message);
      },
    }), message === false ? { PORTABLE_EXECUTABLE_DIR: 'portable' } : {});
    assert.equal(event.check_failure, reason, message);
  }
});
