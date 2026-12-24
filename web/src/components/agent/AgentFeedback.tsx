import { useState } from 'react';
import { agentBalanceExposure } from '@shared/tracking-registry';
import { external, getHost } from '@/host';
import { useI18n } from '@/store/useI18n';
import { getTranslations } from '@/i18n';
import { workspaceUnavailable } from '@/i18n/pricing';
import { Button } from 'open-design-ui/button';
import { AttributedOutboundLink } from '@/components/common/AttributedOutboundLink';
import type { AgentTurnError } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { createTrackingEntryId, trackUiClick } from '@/tracking/tracert';
import { useElementViewed } from '@/tracking/useElementViewed';

async function openRecharge(url: string) {
  const showFailure = () => {
    const state = useAppStore.getState();
    state.pushToast(getTranslations(state.locale).agentFeedback.openFailed, 'error');
  };
  try {
    const result = await getHost().invoke<{ ok: boolean }>(external, 'openExternal', { url });
    if (!result.ok || !result.data?.ok) showFailure();
  } catch {
    showFailure();
  }
}

type PreviewActions = { local: () => void; resume: () => void; disabled: boolean };

export function DirectorFundingNotice({ preview }: { preview: PreviewActions }) {
  return (
    <div className="otv-recovery-card is-failed" data-testid="director-funding">
      <div className="otv-recovery-copy">
        <AgentErrorNotice error={{ code: 'insufficient_balance' }} preview={preview} />
      </div>
    </div>
  );
}

export function AgentErrorNotice({ error, partialAnswer, preview }: {
  error: AgentTurnError;
  partialAnswer?: boolean;
  preview?: PreviewActions;
}) {
  const locale = useAppStore((s) => s.locale);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const openSettings = useAppStore((s) => s.openSettings);
  const { agentFeedback: copy, directorFunding } = useI18n();
  const [entryId, setEntryId] = useState<string>(() => createTrackingEntryId());
  const pricingEnabled = useAppStore(s => s.runtimeConfig.featureFlags.pricingPageEnabled);
  const isBillingError = error.code === 'tier_limit_exceeded' || error.code === 'insufficient_balance';
  const isAuthError = error.code === 'not_signed_in';
  const hookId =
    error.code === 'tier_limit_exceeded'
      ? 'agent_upgrade'
      : error.code === 'insufficient_balance'
        ? 'agent_topup'
        : isAuthError
          ? 'agent_auth_signin'
          : null;
  const [viewKey] = useState<string>(() => `agent_error:${error.code}:${entryId}`);
  useElementViewed(
    Boolean(hookId) && (!isBillingError || pricingEnabled),
    hookId ? viewKey : null,
    'agent_error',
    isAuthError ? 'signin_cta' : 'paywall_cta',
    hookId
      ? {
          hook_id: hookId,
          ...(error.code === 'insufficient_balance' ? agentBalanceExposure(Boolean(preview)) : {}),
          entry_id: entryId,
          ...(activeProjectId ? { work_id: activeProjectId } : {}),
        }
      : undefined,
  );
  const partial = partialAnswer ? copy.dshPartial + ' ' : '';
  switch (error.code) {
    case 'dsh_empty_output':
      return <div role="alert">{copy.dshEmpty}</div>;
    case 'dsh_missing_credential':
      return <div role="alert">{partial}{copy.dshCredentials}</div>;
    case 'dsh_terminal_error':
    case 'dsh_reported_error':
    case 'dsh_nonzero_exit':
      return <div role="alert">{partial}{copy.dshFailed}</div>;
    case 'dsh_timeout':
      return <div role="alert">{partial}{copy.dshTimeout}</div>;
    case 'dsh_cli_unavailable':
    case 'dsh_launch_error':
      return <div role="alert">{copy.dshUnavailable}</div>;
  }
  if (error.code === 'dsh_missing_provider' || error.code === 'dsh_config_error') {
    return (
      <div role="alert">
        {partial}{error.code === 'dsh_missing_provider' ? copy.dshMissingProvider : copy.dshConfigError}
        {error.message && (
          <details>
            <summary>{copy.dshDetails}</summary>
            {error.code === 'dsh_missing_provider' ? copy.dshProviderDetail : copy.dshConfigDetail}
          </details>
        )}
      </div>
    );
  }
  if (error.code === 'aborted') {
    return <div className="otv-muted">{copy.stopped}</div>;
  }
  if (isAuthError) {
    return (
      <div role="alert">
        <div>{copy.auth}</div>
        <Button
          type="button"
          size="sm"
          onClick={() => {
            trackUiClick('agent_error', 'signin_cta', {
              hook_id: 'agent_auth_signin',
              entry_id: entryId,
              ...(activeProjectId ? { work_id: activeProjectId } : {}),
            });
            openSettings('account');
          }}
        >
          {copy.signIn}
        </Button>
      </div>
    );
  }
  if (error.code === 'rate_limited') {
    return <div role="alert">{copy.slow}</div>;
  }
  if (error.code === 'workspace_unavailable') return <div role="alert">{workspaceUnavailable[locale]}</div>;
  if (error.code === 'model_unavailable') {
    return <div role="alert">{copy.model}</div>;
  }
  const tier = error.code === 'tier_limit_exceeded';
  if (!isBillingError) {
    return <div role="alert">{error.message || copy.failed}</div>;
  }
  const { resetAt, rechargeUrl, recharge_url } = error.details ?? {};
  const billingHookId = tier ? 'agent_upgrade' : 'agent_topup';
  const reset = resetAt == null ? null : new Date(typeof resetAt === 'number' && resetAt < 1e12 ? resetAt * 1000 : resetAt);
  const action = tier ? copy.upgrade : copy.topUp;
  const billingLink = (
    <AttributedOutboundLink
      targetKind={tier ? 'billing_plan' : 'billing_recharge'}
      hookId={billingHookId}
      entryId={entryId}
      onEntryIdRotated={setEntryId}
      area="agent_error"
      element={billingHookId}
      billingUrl={rechargeUrl ?? recharge_url}
      onOpenExternal={getHost().available(external) ? openRecharge : undefined}
    >
      {preview ? directorFunding.topUp : action}
    </AttributedOutboundLink>
  );
  return (
    <div role="alert">
      {preview && <strong className="otv-recovery-title">{directorFunding.title}</strong>}
      <div>{preview ? directorFunding.hint : tier ? copy.tier : copy.balance}</div>
      {reset && Number.isFinite(reset.getTime()) && (
        <div>{copy.reset}{reset.toLocaleString(locale)}</div>
      )}
      {preview ? (
        <div className="otv-recovery-actions">
          {billingLink}
          <Button size="sm" type="button" variant="secondary" onClick={() => openSettings('providers')}>{directorFunding.key}</Button>
          <Button size="sm" type="button" variant="secondary" onClick={preview.local}>{directorFunding.local}</Button>
          <Button size="sm" type="button" disabled={preview.disabled} onClick={preview.resume}>{directorFunding.resume}</Button>
        </div>
      ) : billingLink}
    </div>
  );
}
