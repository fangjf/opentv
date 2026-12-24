import {
  formatMediaInputDiagnostics, NodeValidationError,
  type MediaInputDiagnostic, type NodeValidationLocale,
} from '../../shared/node-validation.ts';

// Keep the original rejection and API response. The formatted validation code
// alone cannot distinguish unreadable files from corrupt media.
const accessFailures = new WeakSet<object>();

export function mediaInputError(diagnostics: MediaInputDiagnostic[], locale: NodeValidationLocale) {
  const { code, message } = formatMediaInputDiagnostics(diagnostics, locale);
  const error = new NodeValidationError(message, code);
  if (diagnostics.some(d => d.reason === 'missing' || d.reason === 'unreadable')) accessFailures.add(error);
  return error;
}

export function markAssetAccessFailure<T extends Error>(error: T, failed = true): T {
  if (failed) accessFailures.add(error);
  return error;
}

export function isAssetAccessFailure(error: unknown) {
  return error instanceof Error && accessFailures.has(error);
}

export async function resolveStitchAsset(resolve: () => Promise<string>) {
  try {
    return await resolve();
  } catch (error) {
    if (error instanceof Error) accessFailures.add(error);
    throw error;
  }
}
