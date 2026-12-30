// Adapted from OpenMotion's session-health.ts. A crashed process can't report
// its own end, so the next launch closes the previous release's session.
import { BRAND } from '../../shared/brand.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function readRecord(file: string) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

export function persist(file: string, data: unknown) {
  try {
    if (data === null) {
      rmSync(file, { force: true });
      rmSync(file + '.tmp', { force: true });
      return true;
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
    renameSync(file + '.tmp', file);
    return true;
  } catch { return false; }
}

export function validRelease(value: unknown) {
  const prefix = BRAND.internal.sentryReleasePrefix + '@';
  return typeof value === 'string' && value.startsWith(prefix) &&
    /^\d+\.\d+\.\d+(?:-[\w.-]{1,64})?$/.test(value.slice(prefix.length));
}

export function sessionHealth(dir: string, release: string, channel: string, send: (item: object) => void) {
  const file = path.join(dir, 'session.json');
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
  let current: { sid: string; started: string; end?: string; errors: number; crashed: boolean; did: string; release: string; channel: string } | undefined;
  return {
    start(hasDump: (time: number) => boolean) {
      if (current) return;
      const prev = readRecord(file);
      const did = uuid.test(prev?.did) ? prev.did : randomUUID();
      if (uuid.test(prev?.sid) && Number.isFinite(Date.parse(prev.started)) &&
          validRelease(prev.release) && prev.channel === channel) {
        const started = Date.parse(prev.started);
        const end = Date.parse(prev.end);
        const ended = Number.isFinite(end);
        const crashed = prev.crashed || (!ended && hasDump(started));
        send({
          sid: prev.sid, did, init: false, started: new Date(prev.started).toISOString(),
          timestamp: new Date(ended ? end : Date.now()).toISOString(),
          // An interrupted session has no known duration. Exclude time spent offline.
          ...(ended && { duration: Math.max(0, end - started) / 1000 }),
          status: crashed ? 'crashed' : ended ? 'exited' : 'abnormal',
          errors: Number(prev.errors) || Number(crashed), attrs: { release: prev.release, environment: channel },
        });
      }
      current = { sid: randomUUID(), did, started: new Date().toISOString(), errors: 0, crashed: false, release, channel };
      persist(file, current);
      send({
        sid: current.sid, did, init: true, started: current.started, timestamp: current.started,
        status: 'ok', errors: 0, attrs: { release, environment: channel },
      });
    },
    error(fatal: boolean) {
      // The reporter still sends late faults as events. Do not reopen a closed session.
      if (!current || current.end) return;
      current.errors++;
      current.crashed ||= fatal;
      persist(file, current);
    },
    end() {
      if (!current || current.end) return;
      current.end = new Date().toISOString();
      persist(file, current);
    },
    forget() {
      current = undefined;
      persist(file, null);
    },
  };
}
