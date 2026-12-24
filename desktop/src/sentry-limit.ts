import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Fault } from '../../shared/desktop-fault.ts';
import { persist, readRecord } from './sentry-session.ts';

const limits = { ordinary: 12, boundary: 3 };
type Group = keyof typeof limits;
const today = () => Math.floor(Date.now() / 86_400_000);
const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;

function bucket(saved: { seen?: unknown; attempts?: unknown } | undefined, group: Group) {
  const seen: string[] = Array.isArray(saved?.seen)
    ? saved.seen.slice(0, limits[group]).filter(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) : [];
  return { seen, attempts: count(saved?.attempts) };
}

export function errorLimit(dir: string, release: string) {
  const file = join(dir, 'error-limit.json');
  type State = Record<Group, ReturnType<typeof bucket>> & { day: number; release: string; suppressed: number };
  let state: State | undefined;
  function current() {
    const day = today();
    if (state?.day === day) return state;
    const saved = state ?? readRecord(file);
    const same = saved?.day === day && saved.release === release ? saved : undefined;
    state = {
      day, release, suppressed: count(saved?.suppressed),
      ordinary: bucket(same?.ordinary, 'ordinary'),
      boundary: bucket(same?.boundary, 'boundary'),
    };
    return state;
  }
  function suppress() {
    const data = current();
    data.suppressed = Math.min(Number.MAX_SAFE_INTEGER, data.suppressed + 1);
    persist(file, data);
  }
  return {
    admit(role: string, reason: string, fault: Fault) {
      const data = current();
      const group = reason === 'route_boundary' ? 'boundary' : 'ordinary';
      const { seen } = data[group];
      const id = createHash('sha256').update(JSON.stringify([role, reason, fault.name, fault.locations])).digest('hex').slice(0, 32);
      if (seen.length >= limits[group] || seen.includes(id)) return suppress();
      const skipped = data.suppressed;
      seen.push(id);
      data.suppressed = 0;
      persist(file, data);
      return skipped;
    },
    // Include offline replay and retries in a separate wire ceiling.
    attempt(group: Group) {
      const data = current();
      if (data[group].attempts >= limits[group] * 2) {
        suppress();
        return false;
      }
      data[group].attempts++;
      persist(file, data);
      return true;
    },
    forget() {
      state = undefined;
      persist(file, null);
    },
  };
}
