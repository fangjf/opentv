import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProviderService } from '../server/providers/store.ts';

test('BYOK tests and previews read metadata only and never echo upstream errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'byok-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const kinds = ['atlascloud', 'fal', 'wavespeed', 'openai-compatible'];
  await writeFile(config, JSON.stringify({ providers: kinds.map(kind => ({
    id: kind, kind, baseUrl: 'https://catalog.invalid', enabled: true, apiKey: 'fixture-saved',
  })) }));
  const service = new ProviderService(config);
  let status = 200;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + new URL(url).pathname);
    if (status !== 200) return Response.json({ error: { message: 'private upstream detail' } }, { status });
    return Response.json({ data: [{ id: 'chat' }] });
  });
  for (const input of [{}, { apiKey: 'fixture-draft' }, { catalogOnly: true }]) {
    assert.equal((await service.testProvider('atlascloud', input)).ok, true);
  }
  assert.deepEqual(calls, Array(3).fill('GET /api/v1/models'));
  for (status of [401, 402, 403, 404]) {
    for (const kind of kinds) {
      for (const catalogOnly of [true, false]) {
        const result = await service.testProvider(kind, { catalogOnly });
        assert.equal(result.ok, false);
        assert.match(result.message, new RegExp('HTTP ' + status));
        assert.doesNotMatch(JSON.stringify(result), /fixture-|private upstream/);
      }
    }
  }
  assert.ok(calls.every(call => /^GET .*\/models$/.test(call)));
  let response = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(response));
  for (response of ['<html>private portal</html>', '{"private":broken}', '{"status":"ok"}', 'null']) {
    for (const kind of kinds) {
      for (const catalogOnly of [true, false]) {
        const result = await service.testProvider(kind, { catalogOnly });
        assert.equal(result.ok, false);
        assert.equal(result.message, 'Invalid model catalog.', kind);
        assert.doesNotMatch(JSON.stringify(result), /private|html|SyntaxError|Unexpected token/);
      }
    }
  }
});

test('compatible probes retain only recognized error codes, even if the provider echoes private values', async t => {
  const { testCompatibleConnection, generateCompatibleText } = await import('../server/providers/compatible.ts');
  const baseUrl = 'https://relay.invalid/v1';
  const apiKey = 'fixture-private';
  let code = 'model_not_found';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code, message: apiKey } }, { status: 400 }));
  for (code of ['model_not_found', 'insufficient_quota', 'insufficient_balance', 'rate_limit_exceeded', 'content_policy_violation', 'untrusted']) {
    const result = await testCompatibleConnection({ baseUrl, apiKey });
    assert.equal(result.message, code === 'untrusted' ? 'Catalog HTTP 400' : code);
  }
  code = 'model_not_found';
  await assert.rejects(generateCompatibleText({ baseUrl, apiKey, model: 'fixture-model', messages: [] }),
    (error: Error) => error.message.includes(code) && !error.message.includes(apiKey));
});

test('plain and truncated chat errors retain a bounded, redacted diagnostic', async () => {
  const { generateCompatibleText } = await import('../server/providers/compatible.ts');
  const apiKey = 'fixture-private';
  for (const body of [
    'model_not_found ' + apiKey + ' Bearer private-value',
    '{"error":{"code":"model_not_found","message":"' + apiKey + 'x'.repeat(5000),
  ]) {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        if (body.length < 4096) controller.close();
      },
      cancel() { cancelled = true; },
    });
    await assert.rejects(generateCompatibleText({ baseUrl: 'https://relay.invalid/v1', apiKey, model: 'fixture', messages: [] },
      async () => new Response(stream, { status: 404 })), (error: Error) => {
      assert.match(error.message, /model_not_found/);
      assert.doesNotMatch(error.message, /fixture-private|private-value/);
      return error.message.length < 460;
    });
    if (body.length > 4096) assert.ok(cancelled);
  }
});

test('failed catalog reads release response bodies across all four providers', async t => {
  const { listCompatibleModels } = await import('../server/providers/compatible.ts');
  const { fetchAtlasCloudModels } = await import('../server/providers/atlascloud.ts');
  const { listFalModels } = await import('../server/providers/fal.ts');
  const { listWaveSpeedModels } = await import('../server/providers/wavespeed.ts');
  let cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 403 }));
  const opts = { baseUrl: 'https://release.invalid/v1', apiKey: 'fixture', forceRefresh: true };
  await listCompatibleModels({ ...opts, providerId: 'release' });
  await assert.rejects(fetchAtlasCloudModels(opts), /HTTP 403/);
  await listFalModels(opts);
  await listWaveSpeedModels(opts);
  assert.equal(cancelled, 4);
});

test('a probe joining a pending background catalog retains the approved error code', async t => {
  const { listCompatibleModels, testCompatibleConnection } = await import('../server/providers/compatible.ts');
  const opts = { providerId: 'joined', baseUrl: 'https://joined.invalid/v1' };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'insufficient_balance', message: 'private' } }, { status: 403 }));
  const [, result] = await Promise.all([listCompatibleModels(opts), testCompatibleConnection(opts)]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.message, 'insufficient_balance');
});
