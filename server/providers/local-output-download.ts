import type { Dispatcher } from 'undici';
import { compatibleFetch } from './compatible.ts';

// Content-Range counts encoded bytes. Fetch transparently decompresses the body,
// so count each response before decoding, including transfers without Content-Length.
const transfers = new WeakMap<Response, { bytes: number }>();

export async function fetchLocalOutput(url: string, init: RequestInit, ...decoders: Dispatcher.DispatcherComposeInterceptor[]) {
  // Keep the download dispatcher out of the desktop sidecar's startup bundle.
  const { Dispatcher1Wrapper, getGlobalDispatcher } = (await import('undici')).default;
  let current: { bytes: number } | undefined;
  const dispatcher = new Dispatcher1Wrapper(getGlobalDispatcher().compose(dispatch => (opts, handler) => {
    // A redirect starts a new transfer. Only the final response's bytes count.
    const transfer = { bytes: 0 };
    current = transfer;
    const forward = handler.onResponseData?.bind(handler);
    handler.onResponseData = (controller, chunk) => {
      transfer.bytes += chunk.byteLength;
      forward?.(controller, chunk);
    };
    return dispatch(opts, handler);
  }, ...decoders));
  const options = { ...init, dispatcher };
  const response = await compatibleFetch(url, options);
  if (current && response.status === 206) transfers.set(response, current);
  return response;
}

export function hasCompleteRange(response: Response, decodedSize: number) {
  if (response.status !== 206) return true;
  const range = /^bytes 0+-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '');
  const total = Number(range?.[2]);
  if (!range || !Number.isSafeInteger(total) || Number(range[1]) !== total - 1) return false;
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) !== total)) return false;
  // A custom fetch implementation may bypass the dispatcher. Decoded bytes
  // are only comparable to Content-Range when no content coding was applied.
  const encoding = response.headers.get('content-encoding');
  const received = transfers.get(response)?.bytes;
  if (received !== undefined) return received === total;
  return (!encoding || encoding.toLowerCase() === 'identity') && decodedSize === total;
}
