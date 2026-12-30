import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import JSZip from 'jszip';
import { createDesktopArchive } from '../desktop/src/diagnostic-archive.ts';
import { gpuContext, gpuSnapshot } from '../desktop/src/gpu-snapshot.ts';
import { incidentId } from '../desktop/src/diagnostics.ts';
import { sidecarArchive } from '../desktop/src/sidecar-network.ts';
import { createSessionHealth } from '../desktop/src/sessionHealth.ts';
import { DesktopLogger, logFiles, redactDesktopText } from '../desktop/src/logger.ts';
import { faultSummary, validatedFault } from '../shared/desktop-fault.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-logs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('all streams retain the previous launch and bound noisy output without persisting user content', t => {
  const dir = fixture(t);
  const first = new DesktopLogger(dir, 'info', 80);
  for (const stream of ['main', 'updater', 'renderer', 'sidecar'] as const) {
    first.log(stream, 'info', 'before_rotation');
    first.log(stream, 'info', 'old');
  }
  const log = new DesktopLogger(dir, 'info', 170);
  log.log('main', 'debug', 'hidden');
  log.output('sidecar', 'warn', 'ENOSPC /Users/private/secret.mp4');
  log.output('sidecar', 'warn', 'prompt: private\nprivate user content and Cookie: private');
  log.updater.error('Bearer private sk-private eyJprivate.a.b https://private/?token=private');
  log.log('main', 'error', 'secret path C:\\Users\\private\\some path');
  log.log('renderer', 'error', 'window_error', { name: 'TypeError' });
  assert.match(readFileSync(join(dir, 'sidecar.log'), 'utf8'), /ENOSPC/);
  for (let i = 0; i < 50; i++) log.log('sidecar', 'info', 'spawn', { i });
  for (const name of logFiles) {
    const text = readFileSync(join(dir, name), 'utf8');
    assert.doesNotMatch(text, /private|hidden/);
    if (name.includes('previous')) assert.match(text, /old/);
    assert.ok(text.length <= 170);
  }
  const failed = new DesktopLogger(join(dir, 'main.log'));
  assert.doesNotThrow(() => failed.log('main', 'info', 'event'));
  assert.doesNotThrow(() => failed.state('crash-marker.json', {}));
});

test('export is local without a sidecar and raw memory requires consent', async t => {
  const logs = fixture(t);
  const crashDumps = join(logs, 'Crashpad');
  mkdirSync(join(crashDumps, 'reports'), { recursive: true });
  writeFileSync(join(crashDumps, 'reports', 'private.dmp'), 'MDMPsecret');
  writeFileSync(join(logs, 'main.log'), 'launch\nCookie: private\nBearer private\n/path/private\n');
  writeFileSync(join(logs, 'sentry-outbox.json'), 'private');
  const options = {
    logs, crashDumps, incidentId: incidentId(), channel: 'stable', version: '1.0.0',
    gpu: gpuSnapshot({ gpu_compositing: 'enabled' }, { gpuDevice: [{ vendorId: 42, path: 'private' }] }),
  };
  assert.match(options.incidentId, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  const zip = await JSZip.loadAsync(await createDesktopArchive({ ...options, includeMemory: false }));
  for (const file of Object.values(zip.files)) assert.doesNotMatch(await file.async('string'), /private|secret/);
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  assert.equal(manifest.incidentId, options.incidentId);
  assert.deepEqual(manifest.errors, ['sidecar_unavailable']);
  assert.equal(manifest.includesMemory, false);
  assert.equal(JSON.parse(await zip.file('desktop-runtime.json')!.async('string')).gpu.devices[0].vendorId, 42);
  const remote = new JSZip().file('health.json', '{}').file('extra.json', 'private');
  const withMemory = await JSZip.loadAsync(await createDesktopArchive({
    ...options, includeMemory: true, sidecar: await remote.generateAsync({ type: 'nodebuffer' }),
  }));
  assert.equal(await withMemory.file('health.json')?.async('string'), '{}');
  assert.equal(withMemory.file('extra.json'), null);
  assert.equal(await withMemory.file('crashes/1.dmp')?.async('string'), 'MDMPsecret');
  assert.ok(!existsSync(join(logs, 'renderer.log')));
});

test('archive IPC correlates requests and cleans up on process death', async () => {
  const child = Object.assign(new EventEmitter(), { connected: true, send({ id }: { id: string }) {
    child.emit('message', { type: 'archive', id: 'wrong', data: 'bad' });
    child.emit('message', { type: 'archive', id, data: Buffer.from('zip').toString('base64') });
  } });
  assert.equal((await sidecarArchive(child as unknown as ChildProcess))?.toString(), 'zip');
  child.send = () => { child.emit('exit'); };
  assert.equal(await sidecarArchive(child as unknown as ChildProcess), undefined);
  assert.equal(child.listenerCount('exit'), 0);
  assert.equal(child.listenerCount('message'), 0);
});

test('only known packaged locations survive the fault boundary', () => {
  const error = new TypeError('private');
  error.stack = 'TypeError: private\n    at private (file:///private/main.mjs:13:5)\n    at /private/secret.js:8:1';
  const summary = validatedFault(faultSummary(error), { 'main.mjs': 'id' });
  assert.deepEqual(summary, { name: 'TypeError', locations: [{ file: 'main.mjs', line: 13, column: 5 }] });
  assert.deepEqual(validatedFault({ name: 'private', locations: [null, { file: 'constructor' }] }, {}), { name: 'Error', locations: [] });
});

test('fallback redaction covers prefixed credentials on disk and in archived legacy logs', async t => {
  const logs = fixture(t);
  const lines = [
    'access_token=private', '"openai_api_key": "private"', 'client_secret=private',
    "client-secret: private", 'secret=private', 'Basic private', 'sk_live_private', 'AKIAprivate',
    'Authorization: Bearer private', 'api-key=private', 'set-cookie: private',
  ];
  for (const line of lines) assert.doesNotMatch(redactDesktopText(line), /private/);
  writeFileSync(join(logs, 'sidecar.previous.log'), ['listening', ...lines].join('\n'));
  const zip = await JSZip.loadAsync(await createDesktopArchive({
    logs, crashDumps: logs, incidentId: incidentId(), channel: 'stable', version: '1.0.0', includeMemory: false,
  }));
  const text = await zip.file('logs/sidecar.previous.log')!.async('string');
  assert.match(text, /listening/);
  assert.doesNotMatch(text, /private/);
});

test('output keeps only known Error codes and detects the listening line inside a chunk', t => {
  const logs = fixture(t);
  const logger = new DesktopLogger(logs);
  logger.updater.error(Object.assign(new Error('private'), { code: 'ENOSPC' }));
  logger.updater.error(new Error('EACCES private'));
  logger.output('sidecar', 'info', 'private\nOpenTV server listening on http://127.0.0.1:41730\n');
  const updater = readFileSync(join(logs, 'updater.log'), 'utf8');
  assert.match(updater, /ENOSPC/);
  assert.match(updater, /EACCES/);
  assert.doesNotMatch(updater, /private/);
  const sidecar = readFileSync(join(logs, 'sidecar.log'), 'utf8');
  assert.match(sidecar, /listening/);
  assert.doesNotMatch(sidecar, /private|41730/);
});

test('a candidate session closes against its original prerelease version', async t => {
  const { sessionHealth } = await import('../desktop/src/sentry-session.ts');
  const dir = fixture(t);
  const release = 'opendesign-tv-desktop@0.1.3-rc.1';
  const first = sessionHealth(dir, release, 'candidate-prod', () => {});
  first.start(() => false);
  first.end();
  const events: object[] = [];
  sessionHealth(dir, 'opendesign-tv-desktop@0.1.3', 'candidate-prod', item => events.push(item)).start(() => false);
  assert.equal(events.length, 2);
  assert.partialDeepStrictEqual(events[0], { status: 'exited', attrs: { release } });
});

test('release health reports the saved session duration in seconds, including after upgrade', async t => {
  const { sessionHealth } = await import('../desktop/src/sentry-session.ts');
  const dir = fixture(t);
  const release = 'opendesign-tv-desktop@0.1.3-test.3';
  const file = join(dir, 'session.json');
  for (const [end, duration] of [[1250, 1.25], [-100, 0]]) {
    writeFileSync(file, JSON.stringify({
      sid: '00000000-0000-4000-8000-000000000000', started: new Date(1000), end: new Date(1000 + end),
      release, channel: 'candidate-prod',
    }));
    const events: object[] = [];
    sessionHealth(dir, release, 'candidate-prod', event => events.push(event)).start(() => false);
    assert.partialDeepStrictEqual(events[0], { status: 'exited', duration });
  }
});

test('stable update targets still reject candidate and arbitrary labels', async () => {
  const { releaseVersion } = await import('../desktop/src/desktopTracking.ts');
  for (const suffix of ['test', 'test.1234567', 'test.1+private', 'private.1', 'test.1/secret']) {
    assert.equal(releaseVersion('0.1.3-' + suffix), undefined);
  }
});

test('attributes test channel launches and completed sessions without accepting arbitrary labels', async t => {
  const { desktopVersion } = await import('../desktop/src/desktopTracking.ts');
  for (const digits of ['1', '1234567', '123456789']) {
    assert.equal(desktopVersion('v0.1.3-test.' + digits), '0.1.3-test.' + digits);
  }
  for (const suffix of ['test', 'test.', 'test.1234567890', 'test.1+private', 'private.1', 'test.1/secret']) {
    assert.equal(desktopVersion('0.1.3-' + suffix), undefined);
  }
  const dir = fixture(t);
  const events: unknown[] = [];
  const tracker = {
    isActive: () => true, flush: async () => null,
    capture: (name: string, props?: Record<string, unknown>) => events.push([name, props?.current_version, props?.status]),
  };
  const session = createSessionHealth(tracker, dir, 'v0.1.3-test.3', 'candidate');
  session.loaded();
  session.windowRevealed();
  session.end();
  const next = createSessionHealth(tracker, dir, '0.1.4-test.1', 'candidate');
  await next.recovered;
  next.end();
  assert.deepEqual(events, [
    ['desktop_launch_finished', '0.1.3-test.3', undefined],
    ['desktop_session_ended', '0.1.3-test.3', 'exited'],
  ]);
});

test('Sentry events include bounded OS and active GPU fields without machine or user identity', async t => {
  const { createReporter } = await import('../desktop/src/sentry.ts');
  const events: string[] = [];
  let gpu: ReturnType<typeof gpuSnapshot> | undefined;
  const reporter = createReporter({
    dir: fixture(t), version: '0.1.4', channel: 'stable', ids: {}, dsn: 'https://public@example.invalid/1',
    allowed: () => true, hasDump: () => false, gpu: () => gpuContext(gpu),
    transport: async (_, init) => {
      events.push(String(init?.body));
      return new Response(null, { status: 200 });
    },
  });
  const capture = (name: string) => reporter.capture('gpu', 'crashed', { name, locations: [] }, 'ABCD-EFGH', true);
  capture('Error');
  gpu = gpuSnapshot({ private: 'private' }, { gpuDevice: [
    { active: false, vendorId: 1, deviceId: 2 }, { active: true, vendorId: 4318, deviceId: 123, driverVersion: '32.1', name: 'private' },
  ] });
  capture('TypeError');
  gpu = gpuSnapshot({}, { gpuDevice: [{ active: true, vendorId: -1, deviceId: Infinity, driverVersion: 'private' }] });
  capture('RangeError');
  await reporter.flush();
  const payloads = events.map(body => JSON.parse(body.split('\n')[2])).filter(event => event.event_id);
  assert.equal(payloads.length, 3);
  for (const event of payloads) {
    assert.equal(event.user, undefined);
    assert.match(event.contexts.os.name, /^(Linux|macOS|Windows)$/);
    assert.match(event.contexts.os.version, /^\d+(?:\.\d+)*$/);
    assert.doesNotMatch(JSON.stringify(event), /private/);
  }
  assert.equal(payloads[0].contexts.gpu, undefined);
  assert.deepEqual(payloads[1].contexts.gpu, { vendor_id: '4318', id: '123', driver_version: '32.1' });
  assert.equal(payloads[2].contexts.gpu, undefined);
});

test('recovery never borrows the new incident or forwards untrusted duration and identity fields', async t => {
  const dir = fixture(t);
  const file = join(dir, 'desktop-session.json');
  const events: Record<string, unknown>[] = [];
  const tracker = {
    isActive: () => true, flush: async () => null,
    capture: (_: string, props?: Record<string, unknown>) => { if (props) events.push(props); },
  };
  for (const extra of [{}, { incidentId: 'private', durationMs: -1, process_role: 'secret', endReason: '/private/path' },
    { incidentId: ['ABCD-EFGH'], durationMs: 'private', endReason: 'renderer_oom' }]) {
    writeFileSync(file, JSON.stringify({
      sessionId: '00000000-0000-4000-8000-000000000000', startedAt: 1, current_version: '0.1.3',
      release_channel: 'stable', arch: 'x64', state: 'exited', ...extra,
    }));
    const session = createSessionHealth(tracker, dir, '0.1.4', 'stable', { elapsed: () => 0, incidentId: 'ABCD-EFGH' });
    await session.recovered;
    session.end();
  }
  assert.equal(events.length, 3);
  for (const event of events) {
    assert.equal(event.status, 'exited');
    assert.equal(event.process_role, 'main');
    assert.equal(event.end_reason, 'unknown');
    assert.equal(event.session_duration_ms, null);
    assert.equal(event.incident_id, undefined);
  }
});

test('duplicate shutdown callbacks preserve the first end time and renderer evidence', async t => {
  const dir = fixture(t);
  let elapsed = 80;
  const tracker = { isActive: () => true, capture() {}, flush: async () => null };
  const session = createSessionHealth(tracker, dir, '0.1.4', 'stable', { elapsed: () => elapsed });
  session.loaded();
  session.windowRevealed();
  session.rendererGone('oom');
  elapsed = 90;
  session.end('windows_session_end');
  elapsed = 120;
  session.end();
  session.rendererGone('crashed');
  const marker = JSON.parse(readFileSync(join(dir, 'desktop-session.json'), 'utf8'));
  assert.equal(marker.durationMs, 90);
  assert.equal(marker.state, 'crashed');
  assert.equal(marker.endReason, 'renderer_oom');
});

test('unclean exit after a recovered renderer crash uses the last observed crash duration', async t => {
  const dir = fixture(t);
  let elapsed = 10;
  const events: Record<string, unknown>[] = [];
  const tracker = {
    isActive: () => true, flush: async () => null,
    capture: (event: string, props?: Record<string, unknown>) => {
      if (event === 'desktop_session_ended' && props) events.push(props);
    },
  };
  const launch = () => createSessionHealth(tracker, dir, '0.1.4', 'stable', { elapsed: () => elapsed });
  const session = launch();
  session.windowRevealed();
  session.loaded();
  session.rendererGone('crashed');
  elapsed = 750;
  session.rendererGone('oom');
  elapsed = 900;
  session.rendererGone('killed');
  await launch().recovered;
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0], { status: 'crashed', process_role: 'renderer', end_reason: 'renderer_oom', session_duration_ms: 750 });
});

test('revocation while loading session recovery discards both sessions even after re-enabling', async t => {
  const dir = fixture(t);
  let enabled = true;
  const events: string[] = [];
  const tracker = {
    isActive: () => enabled, flush: async () => null,
    capture: (event: string) => events.push(event),
  };
  const launch = () => createSessionHealth(tracker, dir, '0.1.4', 'stable');
  const first = launch();
  first.windowRevealed();
  first.loaded();
  first.end();
  const next = launch();
  enabled = false;
  next.electronReady();
  enabled = true;
  await next.recovered;
  assert.deepEqual(events, ['desktop_launch_finished']);
  assert.equal(existsSync(join(dir, 'desktop-session.json')), false);
});

test('structured output correlates streams and retains bounded phases and HTTP statuses only', t => {
  const dir = fixture(t);
  const log = new DesktopLogger(dir, 'debug', undefined, 'ABCD-EFGH');
  log.log('main', 'info', 'launch');
  log.updater.error('Cannot download differentially: HTTP 502 https://private/download?secret=private');
  log.updater.error('Cannot download differentially: HTTP 503 Bearer private');
  log.output('sidecar', 'warn', 'request failed status=504 ETIMEDOUT C:\\Users\\private 中文\\file');
  log.output('sidecar', 'warn', 'status=9999 access_token=private');
  const read = (stream: string) => readFileSync(join(dir, stream + '.log'), 'utf8');
  assert.match(read('main'), /info main ABCD-EFGH launch/);
  assert.match(read('updater'), /error updater ABCD-EFGH output .*"phase":"full_fallback".*"status":502/);
  assert.match(read('updater'), /"status":503/);
  assert.match(read('sidecar'), /warn sidecar ABCD-EFGH output .*"code":"ETIMEDOUT".*"status":504/);
  // A timestamp ending in .999Z is valid even though status 999 is not.
  const output = (read('sidecar') + read('updater')).replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /gm, '');
  assert.doesNotMatch(output, /private|999|Bearer|Users/);
});

test('rotation renames full logs without replacing the previous launch', t => {
  const dir = fixture(t);
  const first = new DesktopLogger(dir);
  first.log('main', 'warn', 'prior_launch');
  const log = new DesktopLogger(dir, 'info', 80);
  log.log('main', 'info', 'before_rotation');
  log.log('main', 'info', 'after_rotation');
  assert.match(readFileSync(join(dir, 'main.1.log'), 'utf8'), /before_rotation/);
  assert.match(readFileSync(join(dir, 'main.previous.log'), 'utf8'), /prior_launch/);
  assert.match(readFileSync(join(dir, 'main.log'), 'utf8'), /after_rotation/);
});
