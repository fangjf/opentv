export const DEFAULT_IMAGINEART_BASE_URL = 'https://api.imagine.art/v1';

export function imagineArtBaseUrl(baseUrl?: string): string {
  return (baseUrl || DEFAULT_IMAGINEART_BASE_URL).replace(/\/$/, '');
}
