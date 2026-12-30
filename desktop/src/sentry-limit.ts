import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Fault } from '../../shared/desktop-fault.ts';
import { persist, readRecord, validRelease } from './sentry-session.ts';

const limits = { ordinary: 12, boundary: 3, fatal: 3 };
type Group = keyof typeof limits;
const today = () => Math.floor(Date.now() / 86_400_000);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
type Bucket = { seen: string[]; attempts: number };
type State = Record<Group, Bucket> & { day: number; release: string; suppressed: number };
const empty = (): Bucket => ({ seen: [], attempts: 0 });

function validBucket(bucket: Bucket, limit: number) {
  return Array.isArray(bucket?.seen) && bucket.seen.length <= limit &&
    bucket.seen.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) &&
    count(bucket.attempts) && bucket.attempts <= 2 * limit;
}

function validState(saved: State, day: number) {
  return count(saved?.day) && saved.day <= day && validRelease(saved.release) && count(saved.suppressed) &&
    validBucket(saved.ordinary, limits.ordinary) && validBucket(saved.boundary, limits.boundary) &&
    (saved.fatal === undefined || validBucket(saved.fatal, limits.fatal));
}

export function errorLimit(dir: string, release: string) {
  const file = join(dir, 'error-limit.json');
  let state: State | { day: number; blocked: true } | undefined;
  function current() {
    const day = today();
    if (state?.day === day) return state;
    let saved = state ?? readRecord(file);
    if (saved?.blocked === true && count(saved.day) && saved.day < day) saved = undefined;
    if (saved !== undefined && !validState(saved, day)) {
      state = { day, blocked: true };
      persist(file, state);
      return state;
    }
    const daily = saved?.day === day ? saved : undefined;
    const same = daily?.release === release ? daily : undefined;
    state = {
      day, release, suppressed: saved?.suppressed ?? 0,
      ordinary: same?.ordinary ?? empty(),
      fatal: daily?.fatal ?? empty(),
      boundary: same?.boundary ?? empty(),
    };
    return state;
  }
  function suppress(data: State) {
    data.suppressed = Math.min(Number.MAX_SAFE_INTEGER, data.suppressed + 1);
    persist(file, data);
  }
  function available(group: Group) {
    const data = current();
    if ('blocked' in data) return;
    if (data[group].attempts >= limits[group] * 2) return suppress(data);
    return data;
  }
  return {
    admit(role: string, reason: string, fault: Fault, fatal: boolean) {
      const group = fatal ? 'fatal' : reason === 'route_boundary' ? 'boundary' : 'ordinary';
      const data = available(group);
      if (!data) return;
      const { seen } = data[group];
      const id = createHash('sha256').update(JSON.stringify([role, reason, fault.name, fault.locations])).digest('hex').slice(0, 32);
      if (seen.length >= limits[group] || seen.includes(id)) return suppress(data);
      const skipped = data.suppressed;
      seen.push(id);
      data.suppressed = 0;
      const rollback = () => {
        seen.pop();
        data.suppressed = skipped;
        persist(file, data);
      };
      if (persist(file, data)) return { skipped, rollback };
      rollback();
    },
    // Include offline replay and retries in a separate wire ceiling.
    attempt(group: Group) {
      const data = available(group);
      if (!data) return 'denied';
      data[group].attempts++;
      if (persist(file, data)) return 'allowed';
      data[group].attempts--;
      return 'unsaved';
    },
    forget() {
      state = undefined;
      persist(file, null);
    },
  };
}
