import path from 'node:path';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { runCommand } from '../child-processes.ts';
import { localFileFailure } from './local-diagnostics.ts';
import { requireVideoBytes } from './local-video-output.ts';

/** Resolve path-bearing h3.c configuration while preserving PATH lookup for bare names. */
export function resolveH3cExecutable(bin: string, baseDir = process.cwd()): string {
  if (path.isAbsolute(bin) || path.basename(bin) === bin) return bin;
  return path.resolve(baseDir, bin);
}

// The canvas also includes the first frame in its ordered references. Keep
// those picture numbers intact, and prepend a separately supplied image only once.
export function h3ReferenceImages(image?: string | Buffer, references: Array<string | Buffer> = []) {
  return image && !references.includes(image) ? [image, ...references] : references;
}

// Different source directories can contain the same filename. Both CLIs read all inputs after staging.
export async function writeH3Input(
  dir: string, slot: 'first' | 'last' | `ref-${number}`, media: { filename: string; buffer: Buffer },
) {
  const file = path.join(dir, slot + path.extname(media.filename));
  await writeFile(file, media.buffer);
  return file;
}

// Unbundled installations may use their own layout. Let the selected CLI validate it.
export async function probeH3cWeights(
  bin: string,
  modelDir: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<boolean> {
  const executable = resolveH3cExecutable(bin, options.cwd);
  const cwd = path.isAbsolute(executable) || path.basename(executable) !== executable
    ? path.dirname(executable)
    : (options.cwd ?? '.');
  try {
    await runCommand(executable, ['--info', '-d', modelDir], {
      cwd,
      env: options.env,
      signal: options.signal,
      timeout: 30_000,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError') ||
        (error as NodeJS.ErrnoException).syscall === 'spawn' || String((error as NodeJS.ErrnoException).syscall ?? '').startsWith('spawn ')) {
      throw error;
    }
    // A normally-started CLI that rejects --info means its model directory is not usable.
    if (typeof code === 'number' || code === null) return false;
    throw error;
  }
  try {
    return Boolean((await readdir(path.resolve(cwd, modelDir))).length);
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code === 'string') return false;
    throw error;
  }
}

export async function readH3Output(file: string) {
  const buffer = await readFile(file).catch(localFileFailure('output'));
  return requireVideoBytes(buffer);
}
