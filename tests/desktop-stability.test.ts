import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReporter } from '../desktop/src/sentry.ts';
import { monitorStability } from '../desktop/src/stability.ts';

const host = { platform: process.platform, arch: process.arch };

test('main and sidecar stalls and renderer hangs are independently throttled and stopped on quit', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1 });
  const events: unknown[] = [];
  const errors: unknown[] = [];
  const local: unknown[] = [];
  let active = true;
  const histogram = { max: 2e9, enable: () => true, disable: () => true, reset() { this.max = 0; } };
  const monitor = monitorStability({
    tracker: { isActive: () => active, capture: (...args) => events.push(args) },
    diagnosticsAllowed: () => true, report: (...args) => errors.push(args),
    log: (...args) => local.push(args),
  }, histogram);
  t.mock.timers.tick(30_000);
  for (const invalid of [2000, Infinity, NaN, -1]) monitor.stall('sidecar', invalid, 1);
  assert.deepEqual(events, []);
  histogram.max = 2.501e9;
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 2; i++) {
    monitor.stall('renderer', 10000, Date.now() - 10_000);
    monitor.stall('sidecar', 98000, 1);
  }
  assert.deepEqual(errors, [['main', 'event_loop_stall'], ['renderer', 'unresponsive'], ['sidecar', 'event_loop_stall']]);
  assert.deepEqual(events, ['main', 'renderer', 'sidecar'].map((process_role, i) => [
    'desktop_stall', {
      ...host, process_role, duration_ms: [2501, 10000, 60000][i],
      stall_reason: process_role === 'renderer' ? 'unresponsive' : 'event_loop_stall',
    }, { surface: 'desktop' },
  ]));
  active = false;
  t.mock.timers.tick(300_000);
  monitor.stall('renderer', 10000, Date.now() - 10_000);
  assert.equal(events.length, 3);
  assert.equal(errors.length, 4);
  monitor.resume();
  monitor.stall('sidecar', 4200, 1);
  assert.equal(errors.length, 4);
  monitor.stop();
  histogram.max = 3e9;
  t.mock.timers.tick(300_000);
  assert.equal(local.length, 6);
});

test('sidecar flapping counts separate outages only while analytics is permitted', () => {
  const events: unknown[] = [];
  let active = true;
  const monitor = monitorStability({
    tracker: { isActive: () => active, capture: (_, props) => events.push(props) },
    diagnosticsAllowed: () => false, report: assert.fail, log: assert.fail,
  });
  try {
    for (let i = 0; i < 3; i++) {
      monitor.health('down');
      monitor.health('recovered');
    }
    assert.deepEqual(events.at(-1), { ...host, state: 'recovered', outages_5m: 3, flapping: true });
    active = false;
    monitor.health('down');
    active = true;
    monitor.health('down');
    assert.equal(events.length, 7);
    assert.deepEqual(events.at(-1), { ...host, state: 'down', outages_5m: 1, flapping: false });
  } finally { monitor.stop(); }
});

test('sidecar recovery stays paired across window expiry, throttling and revoked consent', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const events: unknown[] = [];
  const monitor = monitorStability({
    tracker: { isActive: () => true, capture: (_, props) => events.push(props) },
    diagnosticsAllowed: () => false, report: assert.fail, log: assert.fail,
  });
  t.after(monitor.stop);
  monitor.health('down');
  t.mock.timers.tick(310_000);
  monitor.health('recovered');
  assert.deepEqual(events.at(-1), { ...host, state: 'recovered', outages_5m: 1, flapping: false });
  for (let i = 0; i < 5; i++) {
    monitor.health('down');
    monitor.health('recovered');
    t.mock.timers.tick(1000);
  }
  monitor.health('down');
  t.mock.timers.tick(296_000);
  monitor.health('recovered');
  assert.equal(events.length, 12);
  t.mock.timers.tick(310_000);
  monitor.health('down');
  monitor.forget();
  monitor.health('recovered');
  assert.equal(events.length, 13);
});

test('a new grant never releases a pending stall from an earlier sampling interval', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1 });
  let granted = false;
  const sent: string[] = [];
  const histogram = { max: 3e9, enable: () => true, disable: () => true, reset() { this.max = 0; } };
  const monitor = monitorStability({
    tracker: { isActive: () => granted, capture: event => sent.push(event) },
    diagnosticsAllowed: () => granted, report: role => sent.push(role), log() {},
  }, histogram);
  t.after(monitor.stop);
  t.mock.timers.tick(29_000);
  granted = true;
  t.mock.timers.tick(1000);
  monitor.stall('sidecar', 3100, Date.now() - 30_000);
  monitor.stall('renderer', 10000, Date.now() - 10_000);
  assert.deepEqual(sent, []);
  histogram.max = 3e9;
  t.mock.timers.tick(30_000);
  monitor.stall('sidecar', 3100, Date.now() - 30_000);
  assert.deepEqual(sent, ['main', 'desktop_stall', 'sidecar', 'desktop_stall']);
});

test('delayed IPC cannot release an old sidecar measurement after a grant', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  let granted = false;
  const events: unknown[] = [];
  const monitor = monitorStability({
    tracker: { isActive: () => granted, capture: event => events.push(event) },
    diagnosticsAllowed: () => granted, report: role => events.push(role), log() {},
  });
  t.after(monitor.stop);
  t.mock.timers.tick(20_000);
  granted = true;
  monitor.syncConsent();
  t.mock.timers.tick(60_000);
  monitor.stall('sidecar', 20000, 1);
  assert.deepEqual(events, []);
  monitor.stall('sidecar', 20000, 30_001);
  assert.deepEqual(events, ['sidecar', 'desktop_stall']);
});

test('only renderer hangs retain stall grouping and window errors require a location', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opentv-fingerprints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const groups: unknown[] = [];
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 23) });
  const start = () => createReporter({
    dir, dsn: 'https://public@example.invalid/1', channel: 'stable', version: '1.0.0', ids: {},
    allowed: () => true, hasDump: () => false,
    transport: async (_url, init) => {
      const event = JSON.parse(String(init?.body).split('\n')[2]);
      if (event.event_id) groups.push(event.fingerprint);
      return new Response(null, { status: 200 });
    },
  });
  const empty = { name: 'Error', locations: [] };
  for (const id of ['ABCD-EFGH', 'JKLM-NPQR']) {
    const reporter = start();
    reporter.capture('main', 'event_loop_stall', empty, id, false);
    reporter.capture('sidecar', 'event_loop_stall', empty, id, false);
    reporter.capture('renderer', 'window_error', empty, id, false);
    reporter.capture('renderer', 'window_error', {
      name: 'Error', locations: [{ file: 'main.js', line: 1, column: 2 }],
    }, id, false);
    reporter.capture('renderer', 'unresponsive', empty, id, false);
    await reporter.flush();
    reporter.end();
    t.mock.timers.tick(86_400_000);
  }
  const reporter = start();
  reporter.capture('main', 'unhandled_rejection', empty, 'JKLM-NPQR', false);
  reporter.capture('sidecar', 'unexpected_exit', empty, 'JKLM-NPQR', true);
  await reporter.flush();
  const expected = [undefined, ['renderer', 'unresponsive']];
  assert.deepEqual(groups, [...expected, ...expected, undefined, undefined]);
});
