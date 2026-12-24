import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DesktopLogger } from '../desktop/src/logger.ts';
import { sidecarFailure } from '../desktop/src/sidecar-failure.ts';
import { startupLog } from '../desktop/src/startup-log.ts';
import { sidecarStartupLog } from '../server/startup-log.ts';
import { startupSpans, type StartupSpan } from '../shared/startup-spans.ts';

test('startup spans measure overlapping work and event loop lateness, then stop', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 15;
  const spans: StartupSpan[] = [];
  const trace = startupSpans(span => spans.push(span), () => now);
  const read = trace.begin('html_read');
  now += 50;
  const check = trace.begin('file_check');
  now += 2400;
  check();
  read();
  t.mock.timers.tick(200);
  assert.deepEqual(spans.map(s => [s.stage, s.durationMs]), [
    ['file_check', 2400], ['html_read', 2450], ['loop_lag', 2250],
  ]);
  assert.equal(spans[0].startedAtMs - spans[1].startedAtMs, 50);
  now += 90_000;
  t.mock.timers.tick(200);
  const count = spans.length;
  now += 5000;
  trace.record('asset');
  t.mock.timers.tick(5000);
  assert.equal(spans.length, count);
});

test('desktop timing accepts only fixed IPC fields and bounds batches in the existing logs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-startup-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const boot = startupLog(new DesktopLogger(dir, 'info'));
  const privateText = '/private/project?account=user@example.invalid';
  const valid = { type: 'opentv:startup-timing', stage: 'document', startedAtMs: 10, durationMs: 12, extra: privateText };
  for (const invalid of [{ type: 'fault' }, { stage: privateText }, { startedAtMs: -1 },
    { durationMs: NaN }, { durationMs: 600_001 }, { durationMs: privateText }, { stage: 'window_created' }]) {
    boot.message({ ...valid, ...invalid });
  }
  for (let i = 0; i < 100; i++) boot.message(valid);
  boot.failed(sidecarFailure('spawn', new Error('ENOENT ' + privateText)));
  boot.close();
  assert.deepEqual(readdirSync(dir).sort(), ['main.log', 'sidecar.log']);
  const main = readFileSync(join(dir, 'main.log'), 'utf8');
  const sidecar = readFileSync(join(dir, 'sidecar.log'), 'utf8').trim().split('\n');
  assert.match(main, /"sidecar_failure":"spawn"/);
  assert.match(main, /"category":"not_found"/);
  assert.doesNotMatch(main + sidecar.join(''), /private|account|project|example|extra/);
  assert.equal(sidecar.length, 4);
  for (const line of sidecar) {
    const { spans } = JSON.parse(line.slice(line.indexOf('{')));
    assert.deepEqual(spans, Array(16).fill({ stage: 'document', startedAtMs: 10, durationMs: 12 }));
  }
});

test('without usage consent first-frame timing stays local and does not hold launch delivery', async () => {
  const records: string[] = [];
  const boot = startupLog({ log: (_, __, event, fields) => records.push(event + JSON.stringify(fields)) });
  const view = Promise.withResolvers<boolean>();
  const tracker = { isActive: () => false, capture: assert.fail };
  let delivered = false;
  boot.navigating();
  boot.loaded({ webContents: { executeJavaScript: async () => view.promise } }, Promise.resolve(),
    { loaded(observe) { assert.equal(observe, undefined); delivered = true; } }, tracker, tracker, false, () => true);
  assert.ok(delivered);
  view.resolve(true);
  await import('../desktop/src/firstFrame.ts');
  await new Promise(resolve => setImmediate(resolve));
  boot.close();
  assert.match(records.join(''), /"stage":"first_frame"/);
  assert.match(records.join(''), /"stage":"navigation"/);
});

test('first-frame observation and cache warming still run without session health', async () => {
  const records: string[] = [];
  const boot = startupLog({ log: (_, __, event, fields) => records.push(event + JSON.stringify(fields)) });
  const tracker = { isActive: () => true, capture: assert.fail };
  let warmed = 0;
  boot.loaded({ webContents: { executeJavaScript: async () => true } }, Promise.resolve(),
    undefined, tracker, tracker, false, () => true, () => { warmed++; });
  await import('../desktop/src/firstFrame.ts');
  await new Promise(resolve => setImmediate(resolve));
  boot.close();
  assert.equal(warmed, 1);
  assert.match(records.join(''), /"stage":"first_frame"/);
});

test('only desktop IPC emits coarse local request phases, and observation ends on close', () => {
  const sent: StartupSpan[] = [];
  const parent = { env: { OPENTV_DESKTOP_APP: '1' }, connected: true, send: (value: StartupSpan) => sent.push(value) };
  assert.equal(sidecarStartupLog({ ...parent, env: {} } as unknown as NodeJS.Process), undefined);
  assert.equal(sidecarStartupLog({ ...parent, connected: false } as unknown as NodeJS.Process), undefined);
  const trace = sidecarStartupLog(parent as unknown as NodeJS.Process)!;
  const server = new EventEmitter();
  trace.watch(server as Server);
  for (const url of ['/?private', '/assets/private.js?private', '/api/health?private', '/api/projects/private']) {
    const res = new EventEmitter();
    server.emit('request', { url }, res);
    res.emit('finish');
  }
  assert.deepEqual(sent.map(span => span.stage), ['modules', 'document', 'asset', 'health']);
  assert.doesNotMatch(JSON.stringify(sent), /private|[?/]/);
  server.emit('close');
  assert.equal(server.listenerCount('request'), 0);
});
