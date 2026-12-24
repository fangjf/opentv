import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { resolveSidecarRuntimeBinary } from './sidecar.ts';

export type WriterFailure = { code: number } | { signal: NodeJS.Signals };

export function startWriter(dist: string, root: string, target: string, env: NodeJS.ProcessEnv,
  finished: () => void, failed: (exit: WriterFailure) => void) {
  const child = spawn(resolveSidecarRuntimeBinary({ env: {} }), [join(dist, 'cache-writer.mjs'), root, target], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_COMPILE_CACHE: undefined },
    stdio: 'ignore', windowsHide: true,
  });
  return watchWriter(child, finished, failed);
}

export function watchWriter(child: ChildProcess, finished: () => void, failed: (exit: WriterFailure) => void) {
  const kill = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null && !child.killed) {
      try { child.kill('SIGKILL'); } catch { /* fail-open: a concurrent exit must not veto shutdown. */ }
    }
  };
  const timeout = setTimeout(kill, 90_000).unref();
  const closed = Promise.withResolvers<void>();
  let stopping: Promise<void> | undefined;
  // A failed spawn emits error then close, without an exit event.
  child.on('error', () => { /* close provides the numeric status without a path. */ });
  child.once('close', (code, signal) => {
    clearTimeout(timeout);
    closed.resolve();
    if (code === 0) finished();
    else if (!stopping) failed(signal ? { signal } : { code: code ?? -1 });
  });
  child.unref();
  return () => stopping ??= (async () => {
    kill();
    const limit = setTimeout(closed.resolve, 1500);
    await closed.promise;
    clearTimeout(limit);
  })();
}
