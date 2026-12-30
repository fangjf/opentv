import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// OS temporary files can be removed even if the active project library changes.
export async function withTempDirectory<T>(prefix: string, consume: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await consume(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error: NodeJS.ErrnoException) => {
      console.warn('Could not remove temporary directory', error.code ?? 'unknown');
    });
  }
}
