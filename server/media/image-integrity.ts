import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createInflate } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { assertActiveLibrary } from '../projects/library-scope.ts';
import { createWriteStream, mkdtemp, rm } from '../projects/project-files.ts';
import { renameWithRetry } from '../rename-with-retry.ts';
import { withTempDirectory } from '../temp-directory.ts';

export const MEDIA_WINDOW_BYTES = 64 * 1024;

export type StillImageDemuxer = 'jpeg_pipe' | 'png_pipe' | 'bmp_pipe' | 'gif' | 'webp_pipe';

export async function readMediaWindow(handle: FileHandle, size: number, position: number): Promise<Buffer> {
  const len = Math.min(size - position, MEDIA_WINDOW_BYTES);
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const { bytesRead } = await handle.read(buf, offset, len - offset, position + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset);
}

export async function hasCompleteJpeg(
  readAt: (position: number) => Promise<Buffer>,
  size: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (size < 4) return false;
  let cacheStart = -1;
  let cache: Buffer = Buffer.alloc(0);
  const load = async (position: number): Promise<Buffer> => {
    if (position >= cacheStart && position < cacheStart + cache.length) {
      return cache.subarray(position - cacheStart);
    }
    signal?.throwIfAborted();
    cacheStart = position;
    cache = await readAt(position);
    return cache;
  };
  const byteAt = async (position: number): Promise<number | undefined> => {
    if (position < 0 || position >= size) return undefined;
    const slice = await load(position);
    return slice.length > 0 ? slice[0] : undefined;
  };
  let jpegLs = false;
  const scanEntropy = async (start: number): Promise<number | undefined> => {
    let position = start;
    while (position < size) {
      const slice = await load(position);
      if (slice.length === 0) return undefined;
      const ff = slice.indexOf(0xff);
      if (ff < 0) {
        position += slice.length;
        continue;
      }
      const markerStart = position + ff;
      let after = markerStart + 1;
      while (true) {
        const next = await byteAt(after);
        if (next === undefined) return undefined;
        if (next !== 0xff) {
          const stuffed = jpegLs ? next < 0x80 : next === 0x00;
          if (stuffed || next === 0x01 || (next >= 0xd0 && next <= 0xd7)) {
            position = after + 1;
            break;
          }
          return markerStart;
        }
        after += 1;
      }
    }
    return undefined;
  };

  let position = 2;
  let sawSos = false;
  while (position < size) {
    if (await byteAt(position) !== 0xff) return false;
    let codePosition = position + 1;
    let code = await byteAt(codePosition);
    while (code === 0xff) {
      codePosition += 1;
      code = await byteAt(codePosition);
    }
    if (code === undefined || code === 0x00 || code === 0xd8) return false;
    position = codePosition + 1;
    if (code === 0xd9) return sawSos;
    if (code === 0x01 || (code >= 0xd0 && code <= 0xd7)) continue;
    const hi = await byteAt(position);
    const lo = await byteAt(position + 1);
    if (hi === undefined || lo === undefined) return false;
    const segmentLength = (hi << 8) | lo;
    if (segmentLength < 2 || position + segmentLength > size) return false;
    if (code === 0xf7) jpegLs = true;
    if (code === 0xda) {
      sawSos = true;
      position += segmentLength;
      const markerPosition = await scanEntropy(position);
      if (markerPosition === undefined) return false;
      position = markerPosition;
      continue;
    }
    position += segmentLength;
  }
  return false;
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

// Follow chunk lengths so neither padding after IEND nor marker bytes inside
// an earlier payload affect completeness. The decoder validates image data.
async function* pngChunks(
  readAt: (position: number) => Promise<Buffer>,
  size: number,
  signal?: AbortSignal,
  header?: Buffer,
) {
  let start = 0;
  let window = header ?? await readAt(start);
  if (!window.subarray(0, pngSignature.length).equals(pngSignature)) return;
  let position = pngSignature.length;
  let sawData = false;
  while (position <= size - 12) {
    signal?.throwIfAborted();
    // Read enough for the length, type and a complete zero-length chunk.
    if (position + 12 > start + window.length) {
      start = position;
      window = await readAt(start);
      if (window.length < 12) return;
    }
    const offset = position - start;
    const length = window.readUInt32BE(offset);
    if (length > 0x7fffffff || length > size - position - 12) return;
    const type = window.toString('latin1', offset + 4, offset + 8);
    if (type === 'IEND') {
      if (sawData && window.subarray(offset, offset + 12).equals(pngEnd)) yield { type, position, length };
      return;
    }
    if (type === 'IDAT') {
      sawData = true;
      yield { type, position, length };
    }
    position += length + 12;
  }
}

export async function pngStreamEnd(
  readAt: (position: number) => Promise<Buffer>,
  size: number,
  signal?: AbortSignal,
  header?: Buffer,
): Promise<number> {
  for await (const chunk of pngChunks(readAt, size, signal, header)) {
    if (chunk.type === 'IEND') return chunk.position + 12;
  }
  return 0;
}

// Each nonempty scanline starts with a filter byte. In Adam7 each pass
// rounds its own packed rows up to whole bytes (PNG sections 7 and 8).
function pngScanlineBytes(header: Buffer): number {
  if (header.length < 33 || header.readUInt32BE(8) !== 13 || header.toString('latin1', 12, 16) !== 'IHDR') return 0;
  const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
  const channels = [1, 0, 3, 1, 2, 0, 4][header[25]];
  const depth = header[24];
  if (!width || !height || width * height > 50_000_000 || !channels ||
      ![1, 2, 4, 8, 16].includes(depth) || header[28] > 1) return 0;
  // Starting column and row, then column and row stride.
  const passes = header[28] === 0 ? [[0, 0, 1, 1]] : [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ];
  let bytes = 0;
  for (const [x, y, dx, dy] of passes) {
    if (x >= width || y >= height) continue;
    const columns = Math.ceil((width - x) / dx);
    bytes += Math.ceil((height - y) / dy) * (1 + Math.ceil(columns * channels * depth / 8));
  }
  return bytes;
}

// Some decoders silently fill missing pixels. Stream all IDAT chunks
// through one inflater and require both the zlib trailer and every row.
async function portraitPngEnd(handle: FileHandle, size: number) {
  const readAt = (position: number) => readMediaWindow(handle, size, position);
  const header = await readAt(0);
  let remaining = pngScanlineBytes(header);
  if (!remaining) return 0;
  let end = 0;
  async function* compressed() {
    for await (const chunk of pngChunks(readAt, size, undefined, header)) {
      if (chunk.type === 'IEND') {
        end = chunk.position + 12;
        return;
      }
      const limit = chunk.position + 8 + chunk.length;
      for (let pos = chunk.position + 8; pos < limit;) {
        const data = await readMediaWindow(handle, limit, pos);
        if (!data.length) throw new Error('Truncated PNG chunk');
        yield data;
        pos += data.length;
      }
    }
  }
  // Unused bytes after the zlib trailer can end the readable side early.
  // Keep feeding the writable side until the chunk walk verifies IEND.
  await pipeline(compressed(), createInflate(), new Writable({
    write(data, _encoding, callback) {
      remaining -= data.length;
      callback(remaining < 0 ? new Error('Excess PNG image data') : null);
    },
  }));
  return remaining === 0 ? end : 0;
}

// png_pipe treats padding as another frame. Only stage the verified PNG
// range, leaving strict decoding enabled and the original file untouched.
export async function withPngPayload<T>(
  file: string | FileHandle, end: number, consume: (input: string) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  return withTempDirectory('opentv-png-', async dir => {
    const input = path.join(dir, 'frame.png');
    const range = { start: 0, end: end - 1 };
    const stream = typeof file === 'string' ? createReadStream(file, range) : file.createReadStream({ ...range, autoClose: false });
    await pipeline(stream, createWriteStream(input, { flags: 'wx', mode: 0o600 }), { signal });
    return consume(input);
  });
}

// FFmpeg may write a partial frame and exit successfully after logging a
// decoder error. Publish the portrait only after checking both outcomes.
export async function writePortrait(
  input: string, output: string, demuxer: StillImageDemuxer | undefined,
  convert: (file: string, staged: string) => Promise<{ stderr: string }>,
) {
  const dir = await mkdtemp(path.join(path.dirname(output), '.opentv-portrait-'));
  try {
    const staged = path.join(dir, 'frame' + path.extname(output));
    const { stderr } = await withPortraitSource(input, demuxer, file => convert(file, staged));
    if (/\[(?:error|fatal|panic)\]/i.test(stderr)) throw new Error('Incomplete or corrupt image data');
    await renameWithRetry(staged, output, { assertLocked: assertActiveLibrary });
  } finally {
    // Cleanup must neither undo a published portrait nor mask a decoder failure.
    await rm(dir, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
      console.warn('Could not remove portrait staging directory', error.code ?? 'unknown');
    });
  }
}

async function withPortraitSource<T>(
  file: string, demuxer: StillImageDemuxer | undefined, convert: (input: string) => Promise<T>,
): Promise<T> {
  if (demuxer !== 'png_pipe') return convert(file);
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const end = await portraitPngEnd(handle, size);
    if (!end) throw new Error('Incomplete or truncated image container');
    if (end < size) return await withPngPayload(handle, end, convert);
    return convert(file);
  } finally {
    await handle.close();
  }
}

export async function hasCompleteStillImage(
  filePath: string,
  demuxer: StillImageDemuxer,
  size: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (size <= 0) return false;
  if (demuxer === 'bmp_pipe') return true;
  signal?.throwIfAborted();
  const handle = await open(filePath, 'r');
  try {
    const readAt = (position: number) => readMediaWindow(handle, size, position);
    if (demuxer === 'jpeg_pipe') {
      return await hasCompleteJpeg(readAt, size, signal);
    }
    if (demuxer === 'webp_pipe') {
      const header = await readAt(0);
      if (header.length < 12) return false;
      const length = header.readUInt32LE(4);
      return length === 0xffffffff || (length >= 4 && length <= size - 8);
    }
    if (demuxer === 'png_pipe') {
      return (await pngStreamEnd(readAt, size, signal)) > 0;
    }
    const tail = await readAt(Math.max(0, size - MEDIA_WINDOW_BYTES));
    return tail.at(-1) === 0x3b;
  } finally {
    await handle.close();
  }
}
