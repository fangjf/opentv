import { BRAND } from '../../shared/brand.ts';
import { app, crashReporter, dialog, powerMonitor, session, shell, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { mkdirSync, watchFile, unwatchFile } from 'node:fs';
import path from 'node:path';
import type { OpenTvTracker } from '../../server/tracking.ts';
import { faultSummary, rendererFaults, sidecarFaults, validatedFault } from '../../shared/desktop-fault.ts';
import { consumeSoftwareRendering, dumps, incidentId } from './diagnostics.ts';
import { nativeStrings, type NativeLocale } from './i18n.ts';
import { DesktopLogger } from './logger.ts';
import { createReporter, endpoints, type Role } from './sentry.ts';
import { isRecoveryPage } from './recoveryPage.ts';
import { readRecord } from './sentry-session.ts';

declare const __OPENTV_SENTRY_DSN__: string;
declare const __OPENTV_NATIVE_REPORTS__: boolean;

type Marker = { incidentId: string; reason: string; role: Role; timestamp: string };
function previousMarker(value: Marker | null): Marker | undefined {
  if (!value || !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(value.incidentId) ||
      !/^(?:[a-z_-]{1,40}|SIG[A-Z0-9]{1,20})$/.test(value.reason) || !Number.isFinite(Date.parse(value.timestamp)) ||
      !['main', 'sidecar', 'renderer', 'gpu', 'child'].includes(value.role)) return;
  return { incidentId: value.incidentId, reason: value.reason, role: value.role, timestamp: new Date(value.timestamp).toISOString() };
}

export function startDiagnostics(options: {
  tracker?: Pick<OpenTvTracker, 'isActive' | 'isDiagnosticsActive' | 'capture'>;
  logs: string; crashDumps: string; config: string; dist: string; channel: string;
  locale: () => NativeLocale; window: () => BrowserWindow | null;
  archive: (client?: unknown) => Promise<Buffer | undefined>; stopping: () => boolean;
}) {
  const { logs, crashDumps, config, channel, locale } = options;
  const id = incidentId();
  const logger = new DesktopLogger(logs, undefined, undefined, id);
  if (consumeSoftwareRendering(logs)) {
    app.disableHardwareAcceleration();
    logger.log('main', 'info', 'software_rendering_once');
  }
  const version = app.getVersion();
  const dsn = typeof __OPENTV_SENTRY_DSN__ === 'string' ? __OPENTV_SENTRY_DSN__ : '';
  const ids = readRecord(path.join(options.dist, 'debug-ids.json')) ?? {};
  const target = endpoints(dsn);
  const gate = target && app.isPackaged && channel !== 'candidate-test'
    ? options.tracker : undefined;
  // Raw memory needs a separately approved build and consent at launch.
  // Enabling sharing later must never upload an earlier local-only dump.
  function nativeAllowed() {
    if (!gate?.isDiagnosticsActive() || !gate.isActive()) return false;
    const record = readRecord(config);
    return record?.nativeCrashReportsEnabled === true && record.settings?.telemetryEnabled === true
      && record.settings.diagnosticsEnabled === true;
  }
  let native = typeof __OPENTV_NATIVE_REPORTS__ !== 'undefined' && __OPENTV_NATIVE_REPORTS__ && nativeAllowed() ? target : undefined;
  if (native) {
    // Never point an uploading handler at the local-only or another channel's database.
    const dir = path.join(crashDumps, 'upload-' + channel);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      app.setPath('crashDumps', dir);
    } catch { native = undefined; }
  }
  let uploading = Boolean(native);
  try {
    crashReporter.start({
      productName: BRAND.displayName, uploadToServer: uploading, compress: uploading, rateLimit: true,
      ...(native && { submitURL: native.minidump }),
      globalExtra: {
        'sentry[release]': BRAND.internal.sentryReleasePrefix + '@' + version, 'sentry[environment]': channel,
        'sentry[tags][release_channel]': channel, 'sentry[tags][incident_id]': id,
        'sentry[tags][host_platform]': process.platform, 'sentry[tags][host_arch]': process.arch,
        'sentry[tags][shell_version]': version,
      },
    });
  } catch { logger.log('main', 'warn', 'crashpad_unavailable'); }
  let gpu: ReturnType<typeof import('./gpu-snapshot.ts').gpuSnapshot> | undefined;
  const reporter = createReporter({
    // Persist pre-ready faults immediately. Let Chromium choose the system proxy
    // or DIRECT for the ingest URL, including per-host PAC and bypass rules.
    ready: app.whenReady(),
    transport: (url, init) => session.defaultSession.fetch(url, init),
    gpu: () => gpu,
    dsn, version, channel, dir: path.join(logs, 'sentry'), ids,
    allowed: () => gate?.isDiagnosticsActive() === true, hasDump: time => dumps(crashDumps).some(d => d.time >= time),
  });
  let stability: ReturnType<typeof import('./stability.ts').monitorStability> | undefined;
  let ended = false;
  function refreshConsent() {
    stability?.syncConsent();
    if (uploading && !nativeAllowed()) {
      try { crashReporter.setUploadToServer(false); uploading = false; }
      catch { logger.log('main', 'error', 'crashpad_opt_out_failed'); }
    }
    reporter.sync();
  }
  refreshConsent();
  if (options.tracker) watchFile(config, { persistent: false, interval: 500 }, refreshConsent);
  let marker = previousMarker(readRecord(path.join(logs, 'crash-marker.json')));
  const last = readRecord(path.join(logs, 'session-state.json'));
  if (!last?.active && marker?.incidentId !== last?.incidentId) marker = undefined;
  if (last?.active && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(last.incidentId) && marker?.incidentId !== last.incidentId) {
    marker = { incidentId: last.incidentId, role: 'main', reason: 'unclean_exit', timestamp: new Date().toISOString() };
    logger.state('crash-marker.json', marker);
  }
  logger.state('session-state.json', { active: true, incidentId: id });
  logger.log('main', 'info', 'launch', { version, channel, incidentId: id, previousUnclean: last?.active === true });
  let exporting = false;
  let processCrashRecorded = false;

  function capture(role: Role, reason: string, error: unknown, fatal = true, code?: number | null) {
    if (fatal && (role === 'renderer' || role === 'sidecar')) processCrashRecorded = true;
    const fault = validatedFault(error, ids);
    logger.log(role === 'renderer' || role === 'sidecar' ? role : 'main', 'error', reason, { role, code, ...fault, incidentId: id });
    if (fatal || !marker || marker.incidentId !== id) {
      marker = { incidentId: id, role, reason, timestamp: new Date().toISOString() };
      logger.state('crash-marker.json', marker);
    }
    const localOnly = reason === 'unhandled_rejection' && role === 'renderer' &&
      (error as { localOnly?: unknown } | null)?.localOnly === true;
    reporter.capture(role, reason, fault, id, fatal, localOnly);
  }

  function showMessage(message: MessageBoxOptions, win = options.window()) {
    return win && !win.isDestroyed() && win.isVisible() ? dialog.showMessageBox(win, message) : dialog.showMessageBox(message);
  }

  async function exportArchive(client?: unknown, parent?: BrowserWindow) {
    if (exporting) return;
    exporting = true;
    const language = locale();
    const t = nativeStrings[language];
    try {
      const snapshot = marker;
      const shipIt = process.platform === 'darwin' ? path.join(app.getPath('home'), 'Library', 'Caches',
        channel === 'stable' ? 'io.opentv.desktop.ShipIt' : 'io.opentv.desktop.candidate.ShipIt', 'ShipIt_stderr.log') : undefined;
      const { saveDiagnostics } = await import('./diagnostic-export.ts');
      await saveDiagnostics({
        shipIt, logs, crashDumps, incidentId: snapshot?.incidentId ?? id, version, channel, gpu, marker: snapshot,
      }, {
        locale: language, cancel: t.cancel, parent, window: options.window, dialog, confirm: showMessage,
        archive: () => options.archive(client),
      });
    } catch {
      if (!parent?.isDestroyed()) dialog.showErrorBox(BRAND.displayName, t.saveDiagnosticsFailed);
    } finally { exporting = false; }
  }

  async function openLogs() {
    if (await shell.openPath(logs).catch(() => 'failed')) {
      dialog.showErrorBox(BRAND.displayName, nativeStrings[locale()].openLogsFailed);
    }
  }

  async function showStartupFailure() {
    const t = nativeStrings[locale()];
    const result = await showMessage({
      type: 'info', title: BRAND.displayName,
      message: t.startFailed,
      detail: t.incidentId + ' ' + id,
      buttons: [t.quit, t.exportDiagnostics + '…', t.openLogs],
      defaultId: 0, cancelId: 0,
    });
    if (result.response === 1) await exportArchive();
    if (result.response === 2) await openLogs();
  }

  function uncaught(error: Error) {
    if ((typeof error?.message === 'string' && error.message.includes('setTypeOfService EINVAL')) || (options.stopping() && error?.name === 'AbortError')) return;
    process.removeListener('uncaughtException', uncaught);
    setImmediate(() => { throw error; });
    capture('main', 'uncaught_exception', faultSummary(error));
  }
  function rejection(error: unknown) {
    if (options.stopping() && error instanceof Error && error.name === 'AbortError') return;
    capture('main', 'unhandled_rejection', faultSummary(error), false);
  }
  process.on('uncaughtException', uncaught);
  process.on('unhandledRejection', rejection);
  app.on('render-process-gone', (_event, contents, details) => {
    // The renderer guard handles the workspace, including intentional reloads.
    // Electron emits both notifications for the same process.
    if (contents === options.window()?.webContents || options.stopping() ||
        details.reason === 'clean-exit' || details.reason === 'killed') return;
    if (isRecoveryPage(contents)) {
      logger.log('renderer', 'warn', 'recovery_page_failed', { reason: details.reason, code: details.exitCode });
      return;
    }
    capture('renderer', details.reason, null, true, details.exitCode);
  });
  let graphicsCrash: (() => Promise<void>) | undefined;
  async function handleGraphicsCrash() {
    const { createGraphicsPrompt } = await import('./graphics-recovery.ts');
    graphicsCrash ??= createGraphicsPrompt(logs, () => app.whenReady(), () => ended || options.stopping(), locale, showMessage);
    await graphicsCrash();
  }
  app.on('child-process-gone', (_event, details) => {
    if (options.stopping() || details.reason === 'clean-exit' || details.reason === 'killed') return;
    if (details.type === 'GPU') {
      void handleGraphicsCrash().catch(() => logger.log('main', 'warn', 'graphics_recovery_unavailable'));
    }
    capture(details.type === 'GPU' ? 'gpu' : 'child', details.reason, null, true, details.exitCode);
  });
  // OS logout may terminate the process without delivering will-quit.
  function endSession() {
    if (ended) return;
    ended = true;
    if (options.tracker) unwatchFile(config, refreshConsent);
    stability?.stop();
    reporter.end();
    logger.state('session-state.json', { active: false, incidentId: id });
  }
  app.on('will-quit', () => {
    process.removeListener('uncaughtException', uncaught);
    process.removeListener('unhandledRejection', rejection);
    endSession();
    logger.log('main', 'info', 'quit');
  });

  let lastError = 0;
  // A fault IPC, exit notification and failed restart attempts can all
  // describe one outage. Preserve the first cause until a healthy boot.
  let sidecarFault = false;
  let wasReady = false;
  function sidecarFailure(reason: string, fault: unknown = null, code?: number | null) {
    if (options.stopping()) return;
    if (sidecarFault) {
      logger.log('sidecar', 'warn', 'recovery_pending', { reason, code });
      return;
    }
    sidecarFault = true;
    if (wasReady) stability?.health('down');
    capture('sidecar', reason, fault, true, code);
  }
  return {
    logger, incidentId: id, exportArchive, openLogs, endSession,
    get sessionEnded() { return ended; },
    sidecar: {
      logger,
      ready() {
        if (wasReady && sidecarFault) stability?.health('recovered');
        wasReady = true;
        sidecarFault = false;
      },
      message(message: unknown) {
        const entry = message as { type: string; reason: string; fault: unknown; scope: string; category: string; status?: number; stallMs?: number; stallSince?: number };
        if (message === 'opentv:consent-changed') refreshConsent();
        if (entry?.type === 'fault' && sidecarFaults.some(reason => reason === entry.reason)) {
          sidecarFailure(entry.reason, entry.fault);
        }
        if (entry?.type === 'diagnostic' && /^[a-z_]{1,24}$/.test(entry.scope) && /^[a-z_]{1,32}$/.test(entry.category)) {
          if (stability && entry.scope === 'server_error' && entry.category === 'timeout' && typeof entry.stallMs === 'number') {
            return stability.stall('sidecar', entry.stallMs, entry.stallSince);
          }
          logger.log('sidecar', 'warn', entry.scope, {
            category: entry.category, status: Number.isInteger(entry.status) ? entry.status : undefined,
          });
        }
      },
      exited(code: number | null, signal: NodeJS.Signals | null) {
        sidecarFailure(signal ?? 'unexpected_exit', null, code);
      },
    },
    serviceUnhealthy() { sidecarFailure('health_check_failed'); },
    rendererHung(since: number) {
      if (stability) stability.stall('renderer', 10_000, since);
      else logger.log('renderer', 'warn', 'unresponsive');
    },
    rendererLoadFailed() {
      // A failed recovery navigation is a symptom, not another process crash.
      if (marker?.incidentId === id) logger.log('renderer', 'warn', 'load-failed');
      else capture('renderer', 'load-failed', null, false);
    },
    rendererGone(reason: string, exitCode: number) {
      capture('renderer', reason, null, true, exitCode);
    },
    rendererError(reason: unknown, fault: unknown) {
      if (typeof reason !== 'string' || !rendererFaults.some(item => item === reason) || Date.now() - lastError < 250) return;
      lastError = Date.now();
      capture('renderer', reason, fault, false);
    },
    ready() {
      void import('./diagnostic-monitor.ts').then(({ startMonitor }) => {
        if (ended || options.stopping()) return;
        stability = startMonitor(app, powerMonitor, logger, channel === 'stable' ? options.tracker : undefined,
          gate, reporter, id, snapshot => { gpu = snapshot; });
      }).catch(() => logger.log('main', 'warn', 'stability_monitor_unavailable'));
    },
    async startupFailed(error: unknown) {
      // A failed health check or navigation can be a consequence of an
      // already recorded process crash. Retain that original role and stack.
      if (!processCrashRecorded) {
        capture('main', 'startup_failed', faultSummary(error));
      }
      // The outbox is durable. A stalled proxy must not delay the failure dialog or quit.
      await showStartupFailure();
    },
  };
}
