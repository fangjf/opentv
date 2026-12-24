import type { CheckFailure } from '../../shared/tracking-error.ts';
import type { UpdateErrorCategory } from './updateTracking.ts';

export function checkFailure(error: unknown, category: UpdateErrorCategory, loading: boolean): CheckFailure {
  const { code, statusCode, message, name } = (error ?? {}) as NodeJS.ErrnoException & { statusCode?: number };
  // Updater errors can embed the entire response, including unrelated network and disk keywords.
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || statusCode === 404) return 'manifest_404';
  if (code === 'ERR_UPDATER_INVALID_UPDATE_INFO' || code === 'ERR_UPDATER_INVALID_VERSION' || error instanceof SyntaxError) return 'manifest_invalid';
  if (code === 'ERR_UPDATER_INVALID_FILES') return 'invalid_files';
  if (code === 'ERR_UPDATER_INVALID_PUBLISHER' || code === 'ERR_UPDATER_INVALID_SIGNATURE') return 'publisher';
  if (loading && (code === 'ENOENT' || code === 'ENOTDIR')) return 'config_missing';
  if (loading && name === 'YAMLException') return 'config_invalid';
  if (statusCode === 407) return 'proxy';
  if (statusCode) return 'network';
  const signal = typeof error === 'string' ? error : message;
  for (const value of [code, signal]) {
    if (typeof value !== 'string') continue;
    const text = value.replace(/^net::/, '');
    if (/^(?:ERR_(?:CERT_|SSL_|TLS_)|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT)/.test(text)) return 'certificate';
    if (/^ERR_(?:PROXY_|TUNNEL_|NO_SUPPORTED_PROXIES)/.test(text)) return 'proxy';
    if (/^(?:ETIMEDOUT|ERR_(?:CONNECTION_)?TIMED_OUT|Request timed out)\b/i.test(text)) return 'timeout';
    if (/^(?:ERR_ABORTED|ABORT_ERR|ERR_CANCELLED|cancelled|canceled|Request has been aborted)\b/i.test(text)) return 'aborted';
    if (/^(?:ENOENT|ENOTDIR|EBUSY|EMFILE|ENFILE)\b/.test(text)) return 'disk';
  }
  return category === 'network' || category === 'disk' ? category : 'unknown';
}
