import path from 'node:path';

export function isExcerptTextFile(mimeType?: string, filename?: string): boolean {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (
    /^application\/(?:json|javascript|typescript|xml|yaml|x-yaml|x-subrip|x-shellscript|x-python)$/i.test(
      mime,
    )
  ) {
    return true;
  }
  const ext = path.extname(filename || '').toLowerCase();
  return [
    '.txt',
    '.md',
    '.markdown',
    '.csv',
    '.fountain',
    '.srt',
    '.vtt',
    '.lrc',
    '.ass',
    '.ssa',
    '.json',
    '.yaml',
    '.yml',
    '.xml',
    '.toml',
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.py',
    '.sh',
    '.html',
    '.css',
    '.scss',
    '.sql',
    '.svg',
  ].includes(ext);
}

export function isCodexLocalImageFile(mimeType?: string, filename?: string): boolean {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/webp' || mime === 'image/gif') {
    return true;
  }
  const ext = path.extname(filename || '').toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
}

export function sliceUtf8Bytes(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end > 0 ? end : maxBytes);
}
