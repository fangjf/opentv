import type { Pending } from './sentry.ts';
import type { errorLimit } from './sentry-limit.ts';

export async function drain({
  queue, state, budgetFile, readRecord, persist, limit, target, transport, signal, isError, isBoundary, enabled, save,
}: {
  queue: Pending[];
  state: { retryErrorsAt: number; attempts?: number[] };
  budgetFile: string;
  readRecord: (file: string) => unknown;
  persist: (file: string, value: unknown) => boolean;
  limit: ReturnType<typeof errorLimit>;
  target: { envelope: string; key: string };
  transport: (url: string, init: RequestInit) => Promise<Response>;
  signal: AbortSignal;
  isError: (item: Pending) => boolean;
  isBoundary: (item: Pending) => boolean;
  enabled: () => boolean;
  save: () => void;
}) {
  function remove(item: Pending) {
    // A full outbox can evict the in-flight item while the request is pending.
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
    save();
  }
  if (!state.attempts) {
    const recent = readRecord(budgetFile);
    const now = Date.now();
    state.attempts = Array.isArray(recent)
      ? recent.slice(-20).filter(at => Number.isFinite(at) && at <= now && at > now - 60000) : [];
  }
  const { attempts } = state;
  let deferErrors = false;
  // Fatal samples whose attempt could not be recorded stay queued for a later drain.
  const held = new Set<Pending>();
  while (!signal.aborted && queue.length && enabled()) {
    const now = Date.now();
    // Keep fatal and session order, including when replaying a saved outbox. After a failure,
    // sessions probe the connection first so an outage cannot use up the daily fatal attempts.
    const ready = queue.filter(entry => !isError(entry) && !held.has(entry));
    const item = ready.find(entry => !entry.tried) ?? ready[0] ??
      (!deferErrors && now >= state.retryErrorsAt ? queue.find(isBoundary) ?? queue.find(isError) : undefined);
    if (!item) return;
    while (attempts.length && attempts[0] <= now - 60000) attempts.shift();
    if (attempts.length >= 20) return;
    const nonfatal = isError(item);
    attempts.push(now);
    // A crash loop can restart the main process many times in one minute.
    const minuteSaved = persist(budgetFile, attempts);
    if (item.type === 'event') {
      const daily = minuteSaved ? limit.attempt(!nonfatal ? 'fatal' : isBoundary(item) ? 'boundary' : 'ordinary') : 'unsaved';
      if (daily !== 'allowed') {
        attempts.pop();
        if (daily === 'unsaved' && !nonfatal) held.add(item);
        else remove(item);
        continue;
      }
    }
    const header = { sent_at: new Date(now).toISOString(), event_id: item.type === 'event' ? item.id : undefined };
    const body = [header, { type: item.type }, item.payload].map(part => JSON.stringify(part)).join('\n') + '\n';
    let status: number;
    try {
      const response = await transport(target.envelope, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', body,
        headers: {
          'Content-Type': 'application/x-sentry-envelope',
          'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=' + target.key,
        },
        signal: AbortSignal.any([AbortSignal.timeout(3000), signal]),
      });
      status = response.status;
    } catch {
      status = 0;
    }
    if (!status || status >= 500 || [407, 408, 429].includes(status)) {
      if (!nonfatal) {
        if (item.type === 'event') {
          item.tried = true;
          save();
        }
        return;
      }
      deferErrors = true;
      state.retryErrorsAt = Date.now() + 60_000;
      if (status !== 429) continue;
    }
    remove(item);
  }
}
