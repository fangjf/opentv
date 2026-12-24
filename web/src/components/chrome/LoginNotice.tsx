import { useEffect, useState, type SyntheticEvent } from 'react';
import { Button } from 'open-design-ui/button';
import RiArrowRightUpLine from 'open-design-ui/icons/arrow-right-up-line';
import type { AccountStatus } from '../../../../shared/types.ts';
import { safeAuthorizationUrl } from '../../../../shared/account-login.ts';
import { loginTimeLeft } from '../../store/login-poll';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';

function canUseLink(account: AccountStatus | null) {
  const { accountStatus, loginNotice, recheckLogin } = useAppStore.getState();
  if (loginNotice !== 'pending' || !accountStatus || accountStatus !== account) return false;
  if (loginTimeLeft(accountStatus) > 0) return true;
  recheckLogin();
  return false;
}

function CopyLink({ url }: { url: string }) {
  const t = useI18n().login;
  const [result, setResult] = useState<'copy' | 'copied' | 'copyFailed'>('copy');
  const account = useAppStore(s => s.accountStatus);
  useEffect(() => {
    if (!account || result !== 'copyFailed') return;
    const ms = loginTimeLeft(account);
    if (!Number.isFinite(ms)) return;
    const timer = window.setTimeout(() => canUseLink(account), Math.max(0, Math.ceil(ms)));
    return () => window.clearTimeout(timer);
  }, [account, result]);
  function guard(event: SyntheticEvent<HTMLInputElement>) {
    if (canUseLink(account)) return;
    event.preventDefault();
    event.currentTarget.value = '';
  }
  function select(event: SyntheticEvent<HTMLInputElement>) {
    guard(event);
    if (!event.defaultPrevented) event.currentTarget.select();
  }
  async function copy() {
    if (!canUseLink(account)) return;
    try {
      await navigator.clipboard.writeText(url);
      setResult('copied');
    } catch {
      const current = useAppStore.getState().accountStatus;
      if (current?.loginId === account?.loginId && current?.authUrl === account?.authUrl && canUseLink(current)) setResult('copyFailed');
    }
  }
  return (
    <>
      {result === 'copyFailed' && (
        <label className="otv-login-copy-fallback">
          <span role="alert">{t.copyFailed}</span>
          <input className="otv-input" readOnly value={url} onFocus={select} onClick={select}
            onPointerDown={guard} onContextMenu={guard} onCopy={guard}
            onDragStart={event => event.preventDefault()} />
        </label>
      )}
      <Button size="sm" variant="secondary" data-testid="login-copy" onClick={copy}>
        {result === 'copied' ? t.copied : t.copy}
      </Button>
    </>
  );
}

export function LoginNotice() {
  const notice = useAppStore(s => s.loginNotice);
  const account = useAppStore(s => s.accountStatus);
  const t = useI18n().login;
  const cancel = useAppStore(s => s.cancelLogin);
  const retry = useAppStore(s => s.retryLogin);
  const dismiss = useAppStore(s => s.dismissLoginNotice);
  if (!notice) return null;
  const pending = notice === 'pending';
  const url = pending ? safeAuthorizationUrl(account?.authUrl) : undefined;
  const invalid = pending && account?.authUrl && !url;
  return (
    <section className="otv-login-notice" data-testid="login-notice" data-state={notice} aria-live="polite">
      <strong>OpenDesign</strong>
      <div role="status">{invalid ? t.invalid_authorization_url : t[notice] ?? t.runtime}</div>
      {url && (
        <div>
          {account?.browserOpenFailed && <span>{t.browserFailed} </span>}
          <Button type="button" variant="ghost" size="sm" className="otv-login-reopen" data-testid="login-manual"
            onClick={() => {
              if (!canUseLink(account)) return;
              try { window.open(url, '_blank', 'noopener,noreferrer'); } catch {
                useAppStore.getState().pushToast(t.browser_open_error, 'error');
              }
            }}>
            {t.reopen} <RiArrowRightUpLine size={13} aria-hidden="true" />
          </Button>
        </div>
      )}
      {notice !== 'starting' && (
        <div className="otv-login-actions">
          <Button size="sm" variant="ghost" disabled={pending && !account?.loginId}
            data-testid="login-cancel" onClick={() => pending ? void cancel() : dismiss()}>
            {pending ? t.cancel : t.dismiss}
          </Button>
          {url ? <CopyLink key={account?.loginId} url={url} /> : (
            <Button size="sm" variant="secondary" data-testid="login-retry"
              onClick={() => pending && account?.loginId ? void cancel(true) : void retry()}>
              {pending ? t.restart : notice === 'timeout' ? t.renew : t.retry}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
