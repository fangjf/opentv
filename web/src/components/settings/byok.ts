import { formatUserError, isContentSafetyError } from '../../utils/errorDisplay.ts';
import { compatibleApiBase } from '../../../../shared/video-references.ts';
import type { ProviderKind } from '../../../../shared/types.ts';
import { byok } from '../../i18n/byok.ts';
import type { Locale } from '../../i18n/locale.ts';

const geminiEndpoint = 'https://generativelanguage.googleapis.com/v1beta/openai';
const models = new Map([
  ['https://api.openai.com/v1', 'gpt-4.1-mini'],
  ['https://openrouter.ai/api/v1', 'openai/gpt-4.1-mini'],
  [geminiEndpoint, 'gemini-3.8-flash'],
  ['https://api.deepseek.com/v1', 'deepseek-flash'],
  ['https://api.deepseek.com', 'deepseek-flash'],
]);

// Root aliases are accepted inputs. Recommend the explicit API path on a 404.
const presetBases = new Map<string, string>();
for (const base of models.keys()) {
  const url = new URL(base);
  if (url.pathname !== '/') presetBases.set(url.hostname, base);
}

export function cleanEndpoint(raw: string) {
  const trimmed = raw.trim();
  return /^https?:\/\/[^/?#]+[^?#]*$/i.test(trimmed) ? trimmed.replace(/\/+$/, '') : trimmed;
}

export function suggestedModel(kind: ProviderKind, raw: string) {
  const url = kind === 'openai-compatible' && URL.parse(compatibleApiBase(cleanEndpoint(raw)));
  return url ? models.get(cleanEndpoint(url.href)) : undefined;
}

export function matchesCatalogId(endpoint: string, a: string, b: string) {
  if (a === b) return true;
  if (a !== 'models/' + b && b !== 'models/' + a) return false;
  return URL.parse(cleanEndpoint(endpoint))?.href === geminiEndpoint;
}

export function endpointHint(kind: ProviderKind, raw: string, locale: Locale) {
  if (!raw.trim() || kind === 'local-video') return;
  const t = byok[locale];
  const url = URL.parse(compatibleApiBase(cleanEndpoint(raw)));
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return { message: t.invalid, blocking: true };
  const { hostname, pathname } = url;
  if (/\/(?:models|chat\/completions|completions|images\/generations|responses|audio\/speech|v1\/v1)$/i.test(pathname)) return { message: t.path, blocking: presetBases.has(hostname) };
  const compatible = kind === 'openai-compatible';
  if (hostname === 'api.openai.com' && compatible && pathname === '/') return { message: t.version, blocking: true };
  if (presetBases.has(hostname)) {
    if (!compatible) return { message: t.protocol, blocking: true };
    if (hostname === 'api.deepseek.com' && pathname === '/beta') return;
    if (!models.has(cleanEndpoint(url.href))) return { message: t.protocol, blocking: false };
  }
  if ((hostname === 'api.atlascloud.ai' && kind !== 'atlascloud') ||
      (hostname === 'api.wavespeed.ai' && kind !== 'wavespeed') ||
      (hostname === 'queue.fal.run' && kind !== 'fal')) return { message: t.protocol, blocking: true };
}

export function probeHint(message: string, raw: string, kind: ProviderKind, locale: Locale) {
  const t = byok[locale];
  if (/HTTP 401|API key is required|Invalid API key/i.test(message)) return t.key;
  if (/HTTP 402|insufficient[_ ](?:balance|quota|credits)/i.test(message)) return t.balance;
  if (/rate[_ ]limit|too[_ ]many[_ ]requests|HTTP 429/i.test(message) || isContentSafetyError(message)) {
    return formatUserError(message, locale);
  }
  if (/model_not_found/i.test(message)) return t.missing;
  if (/HTTP 403/.test(message)) return t.denied;
  if (kind === 'openai-compatible' && /HTTP 404/.test(message)) {
    const url = URL.parse(cleanEndpoint(raw));
    if (url?.pathname === '/') {
      const base = presetBases.get(url.hostname);
      return (base ? t.useBase.replace('{url}', base) : t.version) + ' ' + t.unverified;
    }
  }
  if (/HTTP (404|405|501)|returned 0 models|Failed to fetch the model catalog/.test(message)) return t.unverified;
  if (/Invalid model catalog|HTTP (400|415|422)/.test(message)) return t.protocol;
}
