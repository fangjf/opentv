import { LOGIN_TIMEOUT_MS, safeAuthorizationUrl } from '../../../shared/account-login.ts';
import type { AccountStatus } from '../../../shared/types.ts';

declare const __OPENTV_MOUNTED__: boolean;
const mountedBuild = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

export const LOGIN_CHANGE_KEY = 'opentv.loginChanged';

type LoginSnapshot = AccountStatus & { loginDeadline?: { wall: number; mono: number } };

// Start before the request so transit time and suspend cannot extend the link lifetime.
export function loginClock() {
  return { wall: Date.now(), mono: performance.now() };
}

export function withLoginDeadline(status: AccountStatus, started: ReturnType<typeof loginClock>): LoginSnapshot {
  const ms = status.loginRemainingMs;
  return ms === undefined ? status : { ...status, loginDeadline: { wall: started.wall + ms, mono: started.mono + ms } };
}

export function loginTimeLeft(status: LoginSnapshot) {
  const deadline = status.loginDeadline;
  return deadline ? Math.min(deadline.wall - Date.now(), deadline.mono - performance.now()) : Infinity;
}

export function createLoginFallback(isWeb: () => boolean) {
  return {
    id: undefined as string | undefined,
    open(status: AccountStatus) {
      if (mountedBuild) return;
      // A later poll may already describe another tab's login.
      if (!this.id || status.loginId !== this.id || !status.loginPending || !status.browserOpenFailed) return;
      const url = safeAuthorizationUrl(status.authUrl);
      if (!url || !isWeb() || loginTimeLeft(status) <= 0) return;
      this.id = undefined;
      try { window.open(url, '_blank', 'noopener,noreferrer'); } catch {
        // fail-open: the notice still offers the manual link when popups are blocked.
      }
    },
  };
}

interface LoginState {
  standalone: boolean;
  loginPolling: boolean;
  loginNotice?: string;
}

export function loginInProgress(state: LoginState) {
  return !mountedBuild && state.standalone && (state.loginPolling || state.loginNotice === 'starting');
}

export function shareLogin<T>(get: () => LoginState, start: (options: T) => Promise<boolean>) {
  if (mountedBuild) return start;
  let request: Promise<boolean> | undefined;
  return (options: T) => {
    const state = get();
    if (!state.standalone) return start(options);
    if (state.loginPolling) return Promise.resolve(true);
    if (state.loginNotice === 'starting') return request ?? Promise.resolve(false);
    const current = start(options).finally(() => {
      if (request === current) request = undefined;
    });
    request = current;
    return current;
  };
}

export function loginFailure(status: AccountStatus) {
  if (status.loginCreateFailed) return 'create_failed';
  return status.loginError ?? (status.connectorInstalled ? 'runtime' : 'vela_binary_missing');
}

export function loginOutcome(status: AccountStatus) {
  const failed = !status.signedIn && (status.loginError || status.loginCreateFailed || status.error || !status.connectorInstalled);
  return { loginNotice: failed ? loginFailure(status) : undefined, loginIncomplete: Boolean(failed) } as const;
}

// Keep one timer and at most one status request per browser authorization.
export function pollBrowserLogin(check: (refresh: boolean) => Promise<boolean>, win = window, doc = document, onStop?: (expired: boolean) => void) {
  const deadline = performance.now() + LOGIN_TIMEOUT_MS;
  let stopped = false;
  let checking = false;
  let accountUpdated = false;
  let recheckRequested = false;
  let timer: number;

  function stop(expired = false) {
    if (stopped) return;
    stopped = true;
    win.clearTimeout(timer);
    win.removeEventListener('focus', poll);
    doc.removeEventListener('visibilitychange', onVisibility);
    onStop?.(expired);
  }

  function onVisibility() {
    if (doc.visibilityState === 'visible') void poll();
  }

  async function poll() {
    if (stopped) return;
    if (checking) {
      recheckRequested = true;
      return;
    }
    win.clearTimeout(timer);
    const expired = performance.now() >= deadline;
    checking = true;
    try {
      // The server already verified and cached the account before sending SSE.
      const refresh = !accountUpdated;
      accountUpdated = false;
      if (await check(refresh)) stop();
      else if (expired && !recheckRequested) stop(true);
    } finally {
      checking = false;
      if (!stopped && recheckRequested) {
        recheckRequested = false;
        void poll();
      } else if (!stopped) {
        timer = win.setTimeout(poll, 2500);
      }
    }
  }

  win.addEventListener('focus', poll);
  doc.addEventListener('visibilitychange', onVisibility);
  timer = win.setTimeout(poll, 2500);
  return Object.assign(stop, {
    isActive: () => !stopped,
    recheck() { if (!checking) void poll(); },
    onAccountUpdated() {
      accountUpdated = true;
      void poll();
    },
  });
}

export interface BrowserLoginPollCheck<TStatus extends { signedIn?: boolean; loginPending?: boolean; error?: string }> {
  attempt: number;
  getLoginAttempt: () => number;
  nextAccountRequest: () => number;
  getAccountRequest: () => number;
  isSignedIn: () => boolean;
  fetchStatus: () => Promise<TStatus | null>;
  onUnavailable?: () => boolean;
  onPending?: (status: TStatus) => void;
  onIncomplete?: (status: TStatus) => void;
  onSignedIn: (status: TStatus) => Promise<void> | void;
}

// Run one browser-login poll check. Returns true only when polling should stop.
export async function checkBrowserLoginOnce<TStatus extends { signedIn?: boolean; loginPending?: boolean; error?: string }>(
  params: BrowserLoginPollCheck<TStatus>,
): Promise<boolean> {
  if (params.attempt !== params.getLoginAttempt() || params.isSignedIn()) return true;
  const pollReq = params.nextAccountRequest();
  const status = await params.fetchStatus().catch(() => null);
  if (params.attempt !== params.getLoginAttempt() || params.isSignedIn()) return true;
  // A concurrent account refresh bumped accountRequest. Ignore only this stale response and
  // keep polling so browser authorization can still complete.
  if (pollReq !== params.getAccountRequest()) return false;
  if (!status) return params.onUnavailable?.() ?? false;
  if (!status.signedIn) {
    if (status.loginPending && !status.error) {
      params.onPending?.(status);
      return false;
    }
    params.onIncomplete?.(status);
    return true;
  }
  await params.onSignedIn(status);
  return true;
}
