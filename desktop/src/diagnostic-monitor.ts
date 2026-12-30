import type { app, powerMonitor } from 'electron';
import { faultSummary } from '../../shared/desktop-fault.ts';
import type { OpenTvTracker } from '../../server/tracking.ts';
import type { DesktopLogger } from './logger.ts';
import type { createReporter } from './sentry.ts';
import type { DesktopTracker } from './startup.ts';
import { monitorStability } from './stability.ts';
import { gpuContext, gpuSnapshot } from './gpu-snapshot.ts';

export function startMonitor(
  electron: typeof app, power: typeof powerMonitor, logger: DesktopLogger, tracker: DesktopTracker | undefined,
  gate: Pick<OpenTvTracker, 'isDiagnosticsActive'> | undefined, reporter: ReturnType<typeof createReporter>, id: string,
  onGpu: (snapshot: ReturnType<typeof gpuSnapshot>, context: ReturnType<typeof gpuContext>) => void,
) {
  // fail-open: feature flags remain useful when the driver omits the device list.
  void electron.getGPUInfo('basic').catch(() => undefined).then(info => {
    const gpu = gpuSnapshot(electron.getGPUFeatureStatus(), info);
    onGpu(gpu, gpuContext(gpu));
    logger.state('gpu-info.json', gpu);
  }).catch(() => logger.log('main', 'warn', 'gpu_info_unavailable'));
  const monitor = monitorStability({
    tracker,
    diagnosticsAllowed: () => gate?.isDiagnosticsActive() === true,
    log: (role, reason, durationMs) => logger.log(role, 'warn', reason, { durationMs }),
    report(role, reason) {
      if (gate?.isDiagnosticsActive()) reporter.capture(role, reason, faultSummary(null), id, false);
    },
  });
  power?.on('resume', monitor.resume);
  return {
    ...monitor,
    stop() {
      power?.off?.('resume', monitor.resume);
      monitor.stop();
    },
  };
}
