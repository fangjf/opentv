import { localFailure } from './local-diagnostics.ts';

function emptyVideoError() {
  const error = Object.assign(new Error('Local H3 returned an empty video file.'), { code: 'LOCAL_OUTPUT_INVALID' });
  return localFailure(error, 'output');
}

export function requireVideoBytes(buffer: Buffer) {
  if (!buffer.length) throw emptyVideoError();
  return buffer;
}

export function readVideoItems(data?: Array<{ b64_json?: string; url?: string } | null>) {
  const items: Array<string | { buffer: Buffer; mimeType: string }> = [];
  if (!Array.isArray(data)) return items;
  for (const item of data) {
    if (typeof item?.b64_json === 'string' && item.b64_json) {
      items.push({ buffer: requireVideoBytes(Buffer.from(item.b64_json, 'base64')), mimeType: 'video/mp4' });
    } else if (typeof item?.url === 'string' && item.url.trim()) {
      items.push(item.url);
    }
  }
  // All placeholders can still be waiting for polling or a separate download.
  // Once a result is present, skipping any slot would shift later files.
  if (items.length && items.length !== data.length) throw emptyVideoError();
  return items;
}

export async function readLocalVideoDownload(response: Response, sourceUrl: string) {
  return {
    buffer: requireVideoBytes(Buffer.from(await response.arrayBuffer())),
    mimeType: response.headers.get('content-type')?.split(';')[0]?.trim() || 'video/mp4',
    sourceUrl,
  };
}
