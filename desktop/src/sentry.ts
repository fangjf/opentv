import { errorLimit } from './sentry-limit.ts';
import { BRAND } from '../../shared/brand.ts';
import { createHash, randomUUID } from 'node:crypto';
import { release as kernelRelease } from 'node:os';
import path from 'node:path';
import type { gpuSnapshot } from './gpu-snapshot.ts';
import type { Fault } from '../../shared/desktop-fault.ts';
import { persist, readRecord, sessionHealth } from './sentry-session.ts';

export function endpoints(dsn: string) {
  try {
    const url = new URL(dsn);
    if (url.protocol !== 'https:' || !/^[a-zA-Z0-9_-]+$/.test(url.username) ||
        url.password || url.search || url.hash || !/\/\d+$/.test(url.pathname)) return;
    const base = url.origin + url.pathname.replace(/\/(\d+)$/, '/api/$1');
    return { envelope: base + '/envelope/', key: url.username, minidump: base + '/minidump/?sentry_key=' + url.username };
  } catch { return; }
}

export type Role = 'main' | 'sidecar' | 'renderer' | 'gpu' | 'child';
type Pending = { at: number; id: string; type: 'session' | 'event'; payload: object };

function osContext() {
  const name = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const version = 'getSystemVersion' in process && typeof process.getSystemVersion === 'function'
    ? process.getSystemVersion() : kernelRelease();
  // Custom kernel suffixes can contain host or user names.
  return { name, version: /^\d+(?:\.\d+){0,3}/.exec(version)?.[0] };
}

function gpuContext(snapshot?: ReturnType<typeof gpuSnapshot>) {
  const device = snapshot?.devices.find(item => item.active);
  if (!device || ![device.vendorId, device.deviceId].every(id => Number.isInteger(id) && id >= 0 && id <= 0xffffffff)) return;
  return { vendor_id: String(device.vendorId), id: String(device.deviceId), driver_version: device.driverVersion };
}

// OpenMotion-style envelope transport. Queue *before* fetch so fatal events
// survive immediate process termination. Never enqueue raw exception text.
export function createReporter(options: {
  dsn: string; version: string; channel: string; dir: string; ids: Record<string, string>;
  gpu?: () => ReturnType<typeof gpuSnapshot> | undefined;
  allowed: () => boolean; hasDump: (since: number) => boolean; ready?: Promise<void>;
  transport: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const { channel, ids } = options;
  const release = BRAND.internal.sentryReleasePrefix + '@' + options.version;
  const target = endpoints(options.dsn);
  const key = createHash('sha256').update(options.dsn).digest('hex').slice(0, 16);
  const dir = path.join(options.dir, channel);
  const file = path.join(dir, 'outbox.json');
  const enabled = () => Boolean(target && options.allowed());
  const budgetFile = path.join(dir, 'attempts.json');
  const limit = errorLimit(dir, release);
  const attempts: number[] = [];
  const breadcrumbs: object[] = [];
  let queue: Pending[] = [];
  let active = false;
  let sending: Promise<void> | undefined;
  let controller = new AbortController();
  const save = () => persist(file, queue.length ? { key, queue } : null);

  const isError = (item: Pending) => item.type === 'event' && (item.payload as { level?: string })?.level === 'error';
  const isBoundary = (item: Pending) => isError(item) &&
    (item.payload as { exception?: { values?: { value?: string }[] } }).exception?.values?.[0]?.value === 'route_boundary';
  let retryErrorsAt = 0;
  async function drain() {
    if (options.ready) await options.ready;
    let deferErrors = false;
    while (target && queue.length && enabled()) {
      const now = Date.now();
      // Keep fatal and session order, including when replaying a saved outbox.
      const item = queue.find(entry => !isError(entry)) ??
        (!deferErrors && now >= retryErrorsAt ? queue.find(isBoundary) ?? queue[0] : undefined);
      if (!item) return;
      while (attempts.length && attempts[0] <= now - 60000) attempts.shift();
      if (attempts.length >= 20) return;
      const nonfatal = isError(item);
      if (nonfatal && !limit.attempt(isBoundary(item) ? 'boundary' : 'ordinary')) {
        queue = queue.filter(entry => entry !== item);
        save();
        continue;
      }
      attempts.push(now);
      // A crash loop can restart the main process many times in one minute.
      persist(budgetFile, attempts);
      const header = { sent_at: new Date(now).toISOString(), event_id: item.type === 'event' ? item.id : undefined };
      const body = [header, { type: item.type }, item.payload].map(part => JSON.stringify(part)).join('\n') + '\n';
      let status: number;
      try {
        const response = await options.transport(target.envelope, {
          method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', body,
          headers: {
            'Content-Type': 'application/x-sentry-envelope',
            'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=' + target.key,
          },
          signal: AbortSignal.any([AbortSignal.timeout(3000), controller.signal]),
        });
        status = response.status;
      } catch {
        status = 0;
      }
      if (!status || status >= 500 || [407, 408, 429].includes(status)) {
        if (!nonfatal) return;
        deferErrors = true;
        retryErrorsAt = Date.now() + 60_000;
        if (status !== 429) continue;
      }
      queue = queue.filter(entry => entry !== item);
      save();
    }
  }

  function send(type: Pending['type'], payload: object, id = randomUUID().replaceAll('-', '')) {
    if (!enabled()) return;
    queue.push({ at: Date.now(), id, type, payload });
    if (queue.length > 20) {
      const ordinary = queue.findIndex(entry => isError(entry) && !isBoundary(entry));
      queue.splice(ordinary >= 0 ? ordinary : Math.max(0, queue.findIndex(isError)), 1);
    }
    save();
    sending ??= drain().finally(() => { sending = undefined; });
  }

  const session = sessionHealth(dir, release, channel, payload => send('session', payload));
  function sync() {
    if (!enabled()) {
      controller.abort();
      active = false;
      queue = [];
      breadcrumbs.length = 0;
      attempts.length = 0;
      retryErrorsAt = 0;
      persist(budgetFile, null);
      session.forget();
      limit.forget();
      save();
    } else if (!active) {
      active = true;
      controller = new AbortController();
      const recent = readRecord(budgetFile);
      if (Array.isArray(recent)) {
        const now = Date.now();
        attempts.push(...recent.slice(-20).filter(at => Number.isFinite(at) && at <= now && at > now - 60000));
      }
      const saved = readRecord(file);
      if (saved?.key === key && Array.isArray(saved.queue)) {
        queue = saved.queue.slice(-20).filter((item: Pending) =>
          item && ['event', 'session'].includes(item.type) && item.at <= Date.now() && Date.now() - item.at < 7 * 86400000);
      }
      session.start(options.hasDump);
    }
  }

  return {
    sync,
    end() { if (enabled()) session.end(); else sync(); },
    flush: () => sending,
    capture(role: Role, reason: string, fault: Fault, incidentId: string, fatal: boolean, localOnly = false) {
      sync();
      if (!active) return;
      session.error(fatal);
      if (!fatal && localOnly) return;
      const skipped = fatal ? 0 : limit.admit(role, reason, fault);
      if (skipped === undefined) return;
      const event_id = randomUUID().replaceAll('-', '');
      const frames = fault.locations.map(({ file, line, column }) => ({
        filename: 'app:///' + file, abs_path: 'app:///' + file, lineno: line, colno: column, in_app: true,
      })).reverse();
      const images = [...new Set(fault.locations.map(loc => loc.file))].map(file => ({
        type: 'sourcemap', code_file: 'app:///' + file, debug_id: ids[file],
      }));
      const timestamp = Date.now() / 1000;
      send('event', {
        extra: skipped ? { suppressed_since_last_event: skipped } : undefined,
        event_id, timestamp, release, environment: channel, platform: 'javascript', level: fatal ? 'fatal' : 'error',
        // Stackless stalls from different processes must not collapse into a single issue.
        fingerprint: !fatal && (reason === 'event_loop_stall' || reason === 'unresponsive') ? [role, reason] : undefined,
        tags: { process_role: role, incident_id: incidentId, release_channel: channel,
          host_platform: process.platform, host_arch: process.arch, shell_version: options.version },
        contexts: {
          runtime: { name: 'Electron', version: process.versions.electron },
          os: osContext(), gpu: gpuContext(options.gpu?.()),
        },
        exception: { values: [{ type: fault.name, value: reason, stacktrace: { frames } }] },
        debug_meta: { images }, breadcrumbs: breadcrumbs.slice(),
      }, event_id);
      breadcrumbs.push({ timestamp, category: role, message: reason });
      if (breadcrumbs.length > 50) breadcrumbs.shift();
    },
  };
}
