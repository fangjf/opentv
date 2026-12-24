import { startupTiming, type DesktopTracker } from './startup.ts';
import { sidecarStages, startupSpans, type StartupSpan } from '../../shared/startup-spans.ts';
import { classifyTrackingError } from '../../shared/tracking-config.ts';
import { sidecarFacts } from './sidecar-failure.ts';
import type { DesktopLogger } from './logger.ts';

// Batch local writes: DesktopLogger performs synchronous rotation and append.
// Project child messages onto the fixed schema before they reach any log.
export function startupLog(logger: Pick<DesktopLogger, 'log'>) {
  const timing = startupTiming();
  let navigation: (() => void) | undefined;
  const pending: Record<'main' | 'sidecar', StartupSpan[]> = { main: [], sidecar: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = 64;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    for (const stream of ['main', 'sidecar'] as const) {
      const spans = pending[stream];
      while (spans.length) logger.log(stream, 'info', 'startup_timing', { spans: spans.splice(0, 16) });
    }
  }
  function queue(stream: keyof typeof pending, span: StartupSpan) {
    pending[stream].push(span);
    timer ??= setTimeout(flush, 200);
    timer.unref?.();
  }
  const trace = startupSpans(span => queue('main', span));
  trace.record('main_setup');
  function message(value: unknown) {
    if (!remaining || !value || typeof value !== 'object') return;
    const { type, stage, startedAtMs, durationMs } = value as StartupSpan & { type?: string };
    if (type !== 'opentv:startup-timing' || !sidecarStages.some(name => stage === name) ||
        !Number.isSafeInteger(startedAtMs) || startedAtMs < 0 ||
        !Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 600_000) return;
    remaining--;
    queue('sidecar', { stage, startedAtMs, durationMs });
  }
  function mark(stage: 'sidecar_spawn' | 'sidecar_ready' | 'window_shown' | 'electron_ready') {
    if (timing.offsets[stage + '_ms'] !== undefined) return;
    timing.mark(stage);
    trace.record(stage === 'window_shown' ? 'window_created' : stage);
  }
  return {
    mark, message, record: trace.record,
    navigating() { navigation = trace.begin('navigation'); },
    loaded(win: Parameters<typeof import('./firstFrame.ts').observeHome>[0], activation: Promise<void>,
      health: { loaded: (observe?: () => Promise<number | undefined>) => void } | undefined,
      tracker: DesktopTracker | undefined, performanceTracker: DesktopTracker | undefined, warm: boolean,
      live: () => boolean, afterFrame?: () => void) {
      navigation?.();
      const started = performance.now();
      const observe = async (track: boolean) => {
        try {
          const { reportFirstFrame } = await import('./firstFrame.ts');
          return await reportFirstFrame(win, started, activation, timing, performanceTracker, warm,
            () => track && live() && !!tracker?.isActive(),
            visible => {
              trace.record(visible ? 'first_frame' : 'frame_unavailable', started);
              if (visible && live()) afterFrame?.();
            });
        } catch {
          trace.record('frame_unavailable', started);
          return undefined;
        }
      };
      // The local observer never delays or enables usage reporting after opt-out.
      if (health && tracker?.isActive()) health.loaded(() => observe(true));
      else {
        health?.loaded();
        void observe(false);
      }
    },
    cacheFailed(exit: import('./cache-process.ts').WriterFailure) {
      logger.log('main', 'warn', 'cache_writer_failed', exit);
    },
    failed(error: unknown) {
      flush();
      logger.log('main', 'error', 'startup_failure', {
        durationMs: Math.round(performance.now()), category: classifyTrackingError(error), ...sidecarFacts(error),
      });
    },
    close() { trace.stop(); flush(); },
  };
}
