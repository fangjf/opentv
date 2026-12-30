import type { Dispatcher } from 'undici';
import { localFailure, localResponseError } from './local-diagnostics.ts';
import { fetchLocalOutput, hasCompleteRange } from './local-output-download.ts';
import { localImageMime } from './local-image-format.ts';
import type { LocalMediaOutput } from './local-video.ts';

// A successful HTTP response and even an image MIME type can describe a proxy error.
export function localOutputImageMime(buffer: Buffer) {
  const common = localImageMime(buffer);
  if (common) return common;
  const head = buffer.toString('latin1', 0, 12);
  if (buffer[0] === 0 && head.slice(4, 8) === 'ftyp') {
    const brand = head.slice(8);
    if (/^avi[fs]$/.test(brand)) return 'image/avif';
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs)$/.test(brand)) return 'image/heic';
    if (/^(mif1|msf1|heif)$/.test(brand)) return 'image/heif';
  }
  if (head.startsWith('BM') && buffer.length >= 14 && buffer.readUInt32LE(6) === 0) return 'image/bmp';
  if (/^(II[*+]\0|MM\0[*+])/.test(head)) return 'image/tiff';
  if (/^(\xff\x0a|\0\0\0\x0cJXL \r\n\x87\n)/.test(head)) return 'image/jxl';
  if (head.startsWith('v/1\x01')) return 'image/exr';

  // SVG is text. Require the document element, never a nested icon on an HTML page.
  if (!/^(?:[<\s]|\xef\xbb\xbf|\xff\xfe|\xfe\xff|\0[<\s])/.test(head)) return;
  const encoding = head.startsWith('\xfe\xff') || buffer[0] === 0 ? 'utf-16be'
    : head.startsWith('\xff\xfe') || buffer[1] === 0 ? 'utf-16le' : 'utf-8';
  const decoder = new TextDecoder(encoding);
  const prolog = /\s*(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg\b[^>[]*(?:\[[\s\S]*?\]\s*)?>)/y;
  // An editor's leading comments can span several KiB. Grow only for an unfinished prolog.
  for (let size = 8192; ; size *= 2) {
    const xml = decoder.decode(buffer.subarray(0, size));
    let start = 0;
    while (prolog.test(xml)) start = prolog.lastIndex;
    const root = xml.slice(start).trimStart();
    if (/^<(?:[\w.-]+:)?svg(?=[\s/>])/.test(root)) return 'image/svg+xml';
    if (size >= buffer.length || (root.length > 16 && !/^<[!?]/.test(root))) return;
  }
}

// Separates error pages from unlabelled sidecars, such as latents, in a batch of images.
export function invalidLocalImage(buffer: Buffer) {
  if (!buffer.length) return true;
  // A proxy can serve an error page with HTTP 200 and an image content type.
  // Check the prefix without requiring a specific codec or rejecting SVG markup.
  const prefix = buffer.toString('utf8', 0, 512).trimStart();
  if (prefix.includes('\0')) return false;
  let content = prefix.replace(/^<\?xml[^>]*>\s*/i, '');
  while (content.startsWith('<!--')) {
    const end = content.indexOf('-->', 4);
    if (end < 0) break;
    content = content.slice(end + 3).trimStart();
  }
  return /^(?:\{|\[|<!doctype\s+html\b|<(?:html|head|body|title|h[1-6]|error)\b)/i.test(content);
}

function invalidOutput(cause?: unknown) {
  return localFailure(Object.assign(new Error('Local generation completed without usable image output', { cause }), {
    code: 'LOCAL_OUTPUT_INVALID',
  }), 'output');
}

export async function readLocalImageOutputs(
  response: Response,
  download: (url: string) => Promise<LocalMediaOutput>,
): Promise<LocalMediaOutput[]> {
  const result = await response.json().catch(error => {
    if (error instanceof SyntaxError) throw invalidOutput();
    throw error;
  }) as { data?: Array<{ b64_json?: string; url?: string } | null> } | null;
  if (!Array.isArray(result?.data) || !result.data.length) throw invalidOutput();

  // Skipping a missing slot would shift later images onto the wrong saved paths.
  const outputs: LocalMediaOutput[] = [];
  for (const item of result.data) {
    let output: LocalMediaOutput;
    if (typeof item?.b64_json === 'string' && item.b64_json) {
      output = { buffer: Buffer.from(item.b64_json, 'base64'), mimeType: 'image/png' };
    } else if (typeof item?.url === 'string' && item.url.trim()) {
      output = await download(item.url);
    } else {
      throw invalidOutput();
    }
    const mimeType = localOutputImageMime(output.buffer);
    if (!mimeType) throw invalidOutput();
    outputs.push({ ...output, mimeType });
  }
  return outputs;
}

export async function localImageDownloadInit(headers: HeadersInit | undefined, signal?: AbortSignal | null) {
  const { DecoratorHandler, interceptors } = (await import('undici')).default;
  const unsupported = new AbortController();
  // Reject stacked encodings before decompression removes the headers. An inner
  // decoder can otherwise finish without validating its trailer.
  const singleEncoding: Dispatcher.DispatcherComposeInterceptor = dispatch => (opts, handler) => {
    const guard: Dispatcher.DispatchHandler = new DecoratorHandler(handler);
    guard.onResponseStart = (controller, status, headers, message) => {
      if (status >= 200 && status < 300 && String(headers['content-encoding']).includes(',')) {
        unsupported.abort(invalidOutput());
        return;
      }
      handler.onResponseStart?.(controller, status, headers, message);
    };
    return dispatch(opts, guard);
  };
  // Fetch alone flushes gzip at EOF even without a trailer.
  return {
    headers, signal: signal ? AbortSignal.any([signal, unsupported.signal]) : unsupported.signal,
    singleEncoding, decompress: interceptors.decompress(),
  };
}

export async function downloadLocalImage(sourceUrl: string, init: RequestInit, engine: 'Tela' | 'local'): Promise<LocalMediaOutput> {
  const { singleEncoding, decompress, ...options } = await localImageDownloadInit(init.headers, init.signal);
  const response = await fetchLocalOutput(sourceUrl, { ...init, ...options }, singleEncoding, decompress);
  if (!response.ok) {
    await response.body?.cancel();
    throw localResponseError(response.status, `Failed to download ${engine} image (${response.status})`, 'output');
  }
  const buffer = Buffer.from(await response.arrayBuffer().catch(cause => {
    options.signal.throwIfAborted();
    throw invalidOutput(cause);
  }));
  if (!hasCompleteRange(response, buffer.length)) throw invalidOutput();
  const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
  return { buffer, mimeType, sourceUrl };
}
