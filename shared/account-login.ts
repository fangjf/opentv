import { isOpenDesignWebUrl } from './api-environment.ts';

export const LOGIN_TIMEOUT_MS = 5 * 60_000;

export const LOGIN_ERRORS = [
  'cancelled', 'timeout', 'network_error', 'browser_open_error', 'credential_persist_error',
  'vela_binary_missing', 'invalid_authorization_url', 'invalid_state', 'runtime',
] as const;
export type LoginError = typeof LOGIN_ERRORS[number];

export interface AccountLoginStatus {
  loginPending?: boolean;
  loginCreateFailed?: boolean;
  loginId?: string;
  loginRemainingMs?: number;
  loginError?: LoginError;
  browserOpenFailed?: boolean;
  reauthRequired?: boolean;
  authUrl?: string;
}

export const AUTH_STAGES = [
  'attempt_started', 'device_auth_create_result', 'activation_ready', 'browser_open_result',
  'device_authorization_result', 'token_exchange_result', 'credential_persist_result',
] as const;
export type AuthStage = typeof AUTH_STAGES[number];

// Validate both connector output and local API responses before navigation.
// Source-only AMR profile overrides can pin a narrower login origin on the server.
export function safeAuthorizationUrl(value: unknown, profileOrigin?: string): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  const trusted = profileOrigin ? url.origin === profileOrigin : isOpenDesignWebUrl(url);
  if (url.protocol !== 'https:' || !trusted || url.port || url.username || url.password || url.hash ||
      [...url.searchParams.keys()].some(key => /token|cookie|secret|password|authorization|(?:control|runtime|api)[_-]?key/i.test(key))) return;
  return url.href;
}

export const LOGIN_DIAGNOSTICS = {
  auth_browser_result: ['unknown', 'success', 'failed'],
  auth_stop_source: ['connector', 'cancel', 'url_deadline', 'login_deadline', 'local'],
  auth_network_phase: ['create', 'poll'],
  auth_network_reason: ['dns', 'refused', 'unreachable', 'timeout', 'tls', 'reset'],
} as const;

export type LoginDiagnostics = {
  [K in keyof typeof LOGIN_DIAGNOSTICS]?: typeof LOGIN_DIAGNOSTICS[K][number]
} & { auth_url_ready?: boolean };

export function safeLoginDiagnostics(input?: LoginDiagnostics) {
  const fields: Record<string, string | boolean> = {};
  if (typeof input?.auth_url_ready === 'boolean') fields.auth_url_ready = input.auth_url_ready;
  for (const key of Object.keys(LOGIN_DIAGNOSTICS) as Array<keyof typeof LOGIN_DIAGNOSTICS>) {
    const value = input?.[key];
    const allowed: readonly string[] = LOGIN_DIAGNOSTICS[key];
    if (value && allowed.includes(value)) fields[key] = value;
  }
  return fields;
}
