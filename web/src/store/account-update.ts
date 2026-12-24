import type { StoreApi } from 'zustand';
import { syncTrackingIdentity } from '../tracking/tracert';
import { LOGIN_CHANGE_KEY, loginOutcome, type createLoginFallback } from './login-poll';
import type { AccountStatus } from '../../../shared/types.ts';
import type { AppState } from './useAppStore';

export function accountAccessChanged(prev: AccountStatus | null, next: AccountStatus) {
  return prev?.accountScope !== next.accountScope || prev?.signedIn !== next.signedIn || prev?.userId !== next.userId ||
    prev?.email !== next.email || prev?.workspaceId !== next.workspaceId ||
    prev?.workspaceRole !== next.workspaceRole || prev?.plan !== next.plan ||
    prev?.billing?.planStatus !== next.billing?.planStatus;
}

export function accountUpdate(state: AppState, accountStatus: AccountStatus) {
  const changed = accountAccessChanged(state.accountStatus, accountStatus);
  return {
    accountStatus,
    ...(accountStatus.signedIn ? { loginNotice: undefined } : {}),
    loginIncomplete: false,
    sessionExpired: accountStatus.signedIn || changed ? false : state.sessionExpired,
    ...(changed ? {
      models: state.models.filter((model) => model.providerKind !== 'opendesign-account'),
      modelWarnings: state.modelWarnings.filter((warning) => warning.providerId !== 'opendesign-account'),
      modelsLoaded: false,
      modelsStatus: 'loading' as const,
    } : {}),
  };
}

type PollStatus = AccountStatus & { summary: AppState['billing'] };

export function loginPollUpdates(
  { getState: get, setState: set }: StoreApi<AppState>,
  fallback: ReturnType<typeof createLoginFallback>,
  notifyAccountChange: (key?: string) => void,
) {
  return {
    onUnavailable: () => {
      if (get().loginNotice !== 'starting') return false;
      set({ loginNotice: 'network_error', loginIncomplete: true });
      return true;
    },
    onPending: ({ summary, ...status }: PollStatus) => {
      fallback.open(status);
      set({ accountStatus: status, billing: summary, loginNotice: 'pending' });
    },
    onIncomplete: ({ summary, ...status }: PollStatus) => {
      notifyAccountChange(LOGIN_CHANGE_KEY);
      set(state => ({ ...accountUpdate(state, status), billing: summary, ...loginOutcome(status) }));
    },
    onSignedIn: async ({ summary, ...status }: PollStatus) => {
      set(state => ({ ...accountUpdate(state, status), billing: summary }));
      syncTrackingIdentity(status);
      notifyAccountChange();
      await get().refreshModels({ refresh: true });
    },
  };
}
