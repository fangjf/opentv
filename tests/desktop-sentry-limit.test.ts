import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createReporter } from '../desktop/src/sentry.ts';

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 22, 23) });
  const dir = await mkdtemp(join(tmpdir(), 'error-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events: { level: string; extra?: { suppressed_since_last_event: number } }[] = [];
  const sessions: { status: string; errors: number }[] = [];
  let status = 200;
  let offline = false;
  let version = '1.0.0';
  const order: string[] = [];
  const start = () => createReporter({
    dir, channel: 'stable', version, ids: {}, dsn: new URL('/1', 'https://example.invalid').href.replace('//', '//test@'),
    allowed: () => true, hasDump: () => false,
    transport: async (_, init) => {
      const item = JSON.parse(String(init.body).split('\n')[2]);
      if (offline) throw new Error('offline');
      order.push(item.level ?? item.status);
      if (item.event_id) events.push(item);
      else sessions.push(item);
      return new Response(null, { status: item.level === 'error' ? status : 200 });
    },
  });
  let reporter = start();
  return {
    events, sessions, order, file: join(dir, 'stable', 'error-limit.json'),
    offline(value: boolean) { offline = value; },
    response(code: number) { status = code; },
    async restart(next = version) {
      version = next;
      reporter.end();
      reporter = start();
      reporter.sync();
      await reporter.flush();
    },
    async capture(line: number, fatal = false, localOnly = false, boundary = false) {
      const fault = { name: 'Error', locations: [{ file: 'main.js', line, column: 1 }] };
      reporter.capture(boundary ? 'renderer' : 'main', boundary ? 'route_boundary' : 'unhandled_rejection', fault, 'ABCD-EFGH', fatal, localOnly);
      await reporter.flush();
    },
  };
}

test('daily fingerprints survive a restart while release health counts all errors and crashes', async t => {
  const f = await fixture(t);
  await f.capture(1);
  assert.equal(f.events.length, 1);
  await f.capture(1);
  await f.capture(2, false, true);
  await f.restart();
  await f.capture(1);
  assert.equal(f.events.length, 1);
  await f.capture(2);
  assert.equal(f.events[1].extra?.suppressed_since_last_event, 2);
  for (let i = 3; i <= 14; i++) await f.capture(i);
  assert.equal(f.events.length, 12);
  await f.capture(1, true);
  await f.capture(1, true);
  assert.deepEqual(f.events.slice(12).map(e => e.level), ['fatal', 'fatal']);
  await f.restart();
  assert.deepEqual(f.sessions.map(s => [s.status, s.errors]), [
    ['ok', 0], ['exited', 3], ['ok', 0], ['crashed', 16], ['ok', 0],
  ]);
  await f.capture(1);
  assert.equal(f.events.length, 14);
  t.mock.timers.tick(3_600_000);
  await f.capture(1);
  assert.equal(f.events.length, 15);
  assert.equal(f.events.at(-1)?.extra?.suppressed_since_last_event, 3);
});

test('invalid limit records recover to a bounded day', async t => {
  const f = await fixture(t);
  await f.restart();
  for (const record of ['{', '{"day":"bad","attempts":-3,"suppressed":"private"}',
    JSON.stringify({ day: Math.floor(Date.now() / 86400000), release: 'opendesign-tv-desktop@1.0.0', ordinary: { seen: [null], attempts: 'bad' }, suppressed: -1 })]) {
    await writeFile(f.file, record);
    await f.restart();
    const before = f.events.length;
    for (let i = 0; i < 16; i++) {
      t.mock.timers.tick(61_000);
      await f.capture(i);
      await f.capture(i);
    }
    assert.equal(f.events.length - before, 12);
    assert.equal(f.events[before].extra, undefined);
  }
});

test('a rate-limited error does not replay ahead of a crash or session', async t => {
  const f = await fixture(t);
  f.response(429);
  await f.capture(1);
  await f.restart();
  await f.capture(1, true);
  assert.deepEqual(f.events.map(e => e.level), ['error', 'fatal']);
  assert.equal(f.sessions.length, 3);
});

test('transient error replay is bounded across launches without dropping session envelopes', async t => {
  const f = await fixture(t);
  f.response(503);
  await f.capture(1);
  for (let i = 0; i < 26; i++) {
    t.mock.timers.tick(61_000);
    if (i === 10) await f.restart();
    else await f.capture(1, true);
  }
  assert.equal(f.events.filter(e => e.level === 'error').length, 24);
  assert.equal(f.events.filter(e => e.level === 'fatal').length, 25);
  assert.equal(f.sessions.length, 3);
});

async function exhaustOrdinary(t: TestContext) {
  const f = await fixture(t);
  f.response(503);
  for (let i = 1; i <= 12; i++) {
    await f.capture(i);
    t.mock.timers.tick(61_000);
  }
  f.response(200);
  await f.capture(1, true);
  assert.equal(f.events.filter(e => e.level === 'error').length, 24);
  t.mock.timers.tick(61_000);
  await f.capture(13);
  assert.equal(f.events.length, 25);
  return f;
}

test('upgrading resets both exhausted budgets and keeps the skipped count', async t => {
  const f = await exhaustOrdinary(t);
  await f.restart('1.0.1');
  await f.capture(1);
  assert.equal(f.events[25]?.extra?.suppressed_since_last_event, 1);
  await f.capture(13);
  assert.deepEqual(f.order.slice(-2), ['error', 'error']);
  assert.equal(f.events.length, 27);
});

test('route boundaries have their own bounded daily fingerprints and attempts', async t => {
  const f = await exhaustOrdinary(t);
  const boundary = (line: number) => f.capture(line, false, false, true);
  await boundary(1);
  assert.equal(f.events.length, 26);
  await f.restart();
  await boundary(1);
  assert.equal(f.events.length, 26);
  await boundary(2);
  await boundary(3);
  await boundary(4);
  assert.equal(f.events.length, 28);
  t.mock.timers.tick(86_400_000);
  f.response(503);
  await boundary(1);
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(61_000);
    await f.capture(1, true);
  }
  assert.equal(f.events.slice(28).filter(e => e.level === 'error').length, 6);
});

test('one retained 503 cannot spend the shared minute on retries ahead of 15 crashes', async t => {
  const f = await fixture(t);
  f.response(503);
  await f.capture(1);
  for (let i = 0; i < 15; i++) await f.capture(i, true);
  assert.deepEqual(f.order, ['ok', 'error', ...Array(15).fill('fatal')]);
});

test('recovery sends sessions and crashes in order before one 429 from twelve pending errors', async t => {
  const f = await fixture(t);
  f.offline(true);
  for (let i = 0; i < 12; i++) await f.capture(i);
  await f.capture(1, true);
  t.mock.timers.tick(61_000);
  f.offline(false);
  f.response(429);
  await f.restart();
  assert.deepEqual(f.order, ['ok', 'fatal', 'crashed', 'ok', 'error']);
});
