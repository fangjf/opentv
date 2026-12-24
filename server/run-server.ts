import { prepareDesktopEnvironment } from './desktop-tools.ts';
import { installDesktopNetwork } from './desktop-proxy.ts';
import { monitorDesktopFaults, desktopRequest, desktopFault } from './desktop-diagnostics.ts';
import { watchDesktopParent } from './desktop-watchdog.ts';
import { announceDesktopReady, announceEmbeddedReady } from './desktop-startup.ts';
import { sidecarStartupLog } from './startup-log.ts';

export function runServer(startServer: typeof import('./index.ts').startServer, env: NodeJS.ProcessEnv) {
  const startupLog = sidecarStartupLog(process);
  const prepared = startupLog?.begin('environment');
  const desktop = prepareDesktopEnvironment(env);
  const initialProxy = installDesktopNetwork(process);
  monitorDesktopFaults();
  const embedded = env.OPENTV_HOST === 'dsh' && !desktop;
  // A DSH panel does not own the desktop's discovery file or installed hosts.
  prepared?.();
  const starting = startServer({ startupLog, initialProxy, writeRuntimeState: !embedded });
  const desktopShutdown = desktop
    ? watchDesktopParent(async () => (await starting).close(), () => {
      // fail-open: the startup rejection is handled by desktopFault below.
      void starting.then(handle => handle.watcher.refresh(), () => {});
    }) : undefined;
  starting
    .then((handle) => {
      console.log(`OpenTV server listening on ${handle.url}`);
      let closing = false;
      const shutdown = desktopShutdown ?? (async () => {
        if (closing) return;
        closing = true;
        await handle.close();
        process.exit(0);
      });
      if (desktopShutdown && process.connected) {
        process.on('message', message => { void desktopRequest(handle.port, message, handle.apiToken); });
      }
      if (desktopShutdown) announceDesktopReady(handle.url, desktopShutdown, handle.apiToken, startupLog);
      else if (embedded) announceEmbeddedReady(env, handle.url);
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch(async (err) => {
      startupLog?.record('startup_failed');
      await desktopFault('startup_failed', err);
      console.error('Failed to start OpenTV server:', err);
      process.exit(1);
    });
}
