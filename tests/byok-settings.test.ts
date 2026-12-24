import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanEndpoint, endpointHint, probeHint, suggestedModel } from '../web/src/components/settings/byok.ts';
import { byok } from '../web/src/i18n/byok.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';

const kind = 'openai-compatible';

test('suggestions follow the actual official endpoint and leave custom gateways alone', () => {
  for (const [endpoint, id] of [
    ['https://api.openai.com/v1', 'gpt-4.1-mini'],
    ['https://api.deepseek.com/v1', 'deepseek-flash'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-3.8-flash'],
    ['https://openrouter.ai/api/v1', 'openai/gpt-4.1-mini'],
    ['https://openrouter.ai', 'openai/gpt-4.1-mini'],
  ]) {
    assert.equal(suggestedModel(kind, ' ' + endpoint + '/// '), id);
    assert.equal(endpointHint(kind, endpoint, 'en-US'), undefined);
    assert.equal(suggestedModel('fal', endpoint), undefined);
  }
  assert.equal(cleanEndpoint(' https://relay.invalid/prefix/v1/// '), 'https://relay.invalid/prefix/v1');
  assert.equal(cleanEndpoint('https://relay.invalid/v1?route=/'), 'https://relay.invalid/v1?route=/');
  assert.equal(suggestedModel(kind, 'https://api.openai.com.invalid/v1'), undefined);
  assert.equal(endpointHint(kind, 'http://localhost:8188', 'en-US'), undefined);
});

for (const locale of locales) {
  test('BYOK field and access diagnostics in ' + locale, () => {
    const copy = byok[locale];
    const url = 'https://api.openai.com';
    assert.equal(endpointHint(kind, url, locale)?.message, copy.version);
    assert.equal(endpointHint(kind, url + '/v1/chat/completions/', locale)?.message, copy.path);
    assert.equal(endpointHint('fal', url + '/v1', locale)?.message, copy.protocol);
    assert.equal(endpointHint(kind, 'ftp://example.invalid', locale)?.message, copy.invalid);
    const hint = (message: string) => probeHint(message, url + '/v1', kind, locale);
    assert.equal(hint('Catalog HTTP 401'), copy.key);
    assert.equal(hint('Catalog HTTP 403'), copy.denied);
    assert.equal(hint('Catalog HTTP 402'), copy.balance);
    assert.equal(hint('Catalog HTTP 405'), copy.unverified);
    assert.equal(hint('Invalid model catalog.'), copy.protocol);
    assert.equal(hint('model_not_found'), copy.missing);
    assert.equal(formatUserError('Compatible chat failed (HTTP 404): model_not_found', locale), copy.missing);
    assert.equal(formatUserError('Compatible chat failed (HTTP 403)', locale), copy.denied);
  });
}

test('403 preserves billing, moderation and throttling diagnoses before key permissions', () => {
  const show = (message: string) => formatUserError(message, 'en-US');
  for (const prefix of ['Compatible image failed', 'AtlasCloud', 'Ark video submission failed']) {
    for (const cause of ['content_policy_violation', 'OutputVideoSensitiveContentDetected', 'insufficient_balance', 'rate_limit_exceeded']) {
      const expected = show(prefix + ': ' + cause);
      assert.notEqual(expected, byok['en-US'].denied);
      assert.equal(show(prefix + ' (HTTP 403): ' + cause), expected);
    }
  }
  assert.equal(show('Compatible chat failed (HTTP 403): insufficient_quota'), byok['en-US'].balance);
  const hint = (cause: string) => probeHint('Catalog HTTP 403: ' + cause, '', kind, 'en-US');
  assert.equal(hint('insufficient_balance'), byok['en-US'].balance);
  assert.equal(hint('rate_limit_exceeded'), show('rate_limit_exceeded'));
  assert.equal(hint('content_policy_violation'), show('content_policy_violation'));
  for (const model of ['openai/gpt-image-1', 'ark/model']) {
    assert.equal(show('OpenDesign image submit HTTP 403: ' + model), show('OpenDesign image submit HTTP 403'));
    assert.equal(show('OpenDesign image submit HTTP 403: ' + model + ' content_policy_violation'), show('content_policy_violation'));
  }
});

test('DeepSeek beta and case-insensitive official hosts remain valid', () => {
  assert.equal(endpointHint(kind, 'https://api.deepseek.com/beta', 'en-US'), undefined);
  assert.equal(suggestedModel(kind, 'HTTPS://API.OPENAI.COM/v1/'), 'gpt-4.1-mini');
  assert.equal(suggestedModel(kind, 'https://api.openai.com/V1'), undefined);
});

test('Gemini catalog comparisons accept resource names only on the official compatible endpoint', async () => {
  const { matchesCatalogId } = await import('../web/src/components/settings/byok.ts');
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/openai/';
  const id = 'gemini-3.8-flash';
  assert.equal(matchesCatalogId(endpoint, id, 'models/' + id), true);
  assert.equal(matchesCatalogId(endpoint, 'models/' + id, id), true);
  assert.equal(matchesCatalogId(endpoint, id, id), true);
  assert.equal(matchesCatalogId(endpoint, id, 'models/' + id + '-lite'), false);
  assert.equal(matchesCatalogId('https://relay.invalid/v1', id, 'models/' + id), false);
});

test('a root URL with trailing slashes still suggests /v1 on 404', () => {
  const copy = byok['en-US'];
  assert.equal(probeHint('Catalog HTTP 404', 'https://relay.invalid///', kind, 'en-US'), copy.version + ' ' + copy.unverified);
});

for (const locale of locales) {
  test('root 404 guidance uses the official compatible base URL in ' + locale, () => {
    const copy = byok[locale];
    const hint = (url: string) => probeHint('Catalog HTTP 404', url, kind, locale);
    for (const [host, path] of [
      ['generativelanguage.googleapis.com', '/v1beta/openai'],
      ['api.openai.com', '/v1'],
      ['openrouter.ai', '/api/v1'],
      ['api.deepseek.com', '/v1'],
    ]) {
      const base = 'https://' + host + path;
      const message = hint('https://' + host.toUpperCase() + '///');
      assert.ok(message && message.includes(base), message);
      assert.ok(!message.includes(copy.version));
      assert.ok(message.endsWith(copy.unverified));
      assert.equal(hint(base), copy.unverified);
    }
    assert.equal(hint('https://generativelanguage.googleapis.com.invalid'), copy.version + ' ' + copy.unverified);
  });
}
