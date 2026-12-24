import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  cancelPendingLogin, generateOpenDesignText, getAccountStatus, getAgentLinkProfile, getOpenDesignCacheEpoch,
  isLoginPending, logoutOpenDesign, startLogin,
} from '../server/providers/opendesign.ts';
import { createServer } from './fixtures/server.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { LOGIN_TIMEOUT_MS } from '../shared/account-login.ts';
import { refreshJoinedLogin } from '../server/providers/login-refresh.ts';

const skip = process.platform === 'win32';

// whoami succeeds only for a profile with a control key, unless `whoami-fail`
// (exit 1) or `whoami-empty` (no identity) exists. `slow-whoami` delays it once.
// Login waits for `success`, or exits 1 on `fail`. Logout removes the profile.
const vela = `#!/bin/sh
cfg="$AMR_HOME/config.json"
case "$1" in
whoami)
  if [ -f "$AMR_HOME/hold-whoami" ]; then
    mv "$AMR_HOME/hold-whoami" "$AMR_HOME/whoami-held"
    while [ -f "$AMR_HOME/whoami-held" ]; do sleep 0.02; done
  fi
  if [ -f "$AMR_HOME/slow-whoami" ]; then rm -f "$AMR_HOME/slow-whoami"; sleep 1; fi
  [ -f "$AMR_HOME/whoami-fail" ] && exit 1
  [ -f "$AMR_HOME/whoami-empty" ] && exit 0
  grep -q controlKey "$cfg" 2>/dev/null || exit 1
  echo 'ID: user'
  exit 0 ;;
logout) rm -f "$cfg"; exit 0 ;;
login) ;;
*) exit 1 ;;
esac
echo "Open this URL to continue: https://open-design.ai/mock/$$"
while [ ! -f "$AMR_HOME/success" ]; do
  [ -f "$AMR_HOME/fail" ] && exit 1
  sleep 0.1
done
`;

type Profile = { apiUrl: string; linkUrl: string; controlKey?: string; runtimeKey?: string; user: { id: string } };

async function setup(t: TestContext, initial: 'runtime' | 'control' | 'none' = 'runtime') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-relogin-'));
  const runtime = manageOpenDesignFixture(t, home);
  const bin = path.join(home, 'vela');
  runtime.setEnvironment({ HOME: home, AMR_HOME: home, OPENTV_VELA_BIN: bin, OPENTV_TELEMETRY: '0' });
  await writeFile(bin, vela, { mode: 0o700 });
  // The record is process-wide by design. Start each row from a signed-out sidecar.
  await logoutOpenDesign();

  const apiUrl = 'https://example.invalid';
  const config = path.join(home, 'config.json');
  let prod: Profile = { apiUrl, linkUrl: apiUrl, controlKey: randomUUID(), runtimeKey: randomUUID(), user: { id: 'user' } };
  if (initial === 'control') delete prod.runtimeKey;
  const write = (value: unknown) => writeFile(config, typeof value === 'string' ? value : JSON.stringify(value));
  const save = (next: Partial<Profile> = {}) => {
    prod = { ...prod, ...next };
    for (const key of ['controlKey', 'runtimeKey'] as const) if (prod[key] === undefined) delete prod[key];
    return write({ profiles: { prod } });
  };
  if (initial === 'none') await rm(config, { force: true });
  else await save();
  const original = { ...prod };
  const good = new Set<string>();
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.endsWith('/chat/completions')) {
      const key = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      sent.push(key);
      if (!good.has(key)) return new Response(null, { status: 401 });
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    }
    // The free catalog accepts exactly the keys that generation accepts.
    if (request.url.endsWith('/v1/models')) {
      const key = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      return good.has(key) ? Response.json({ data: [] }) : new Response(null, { status: 401 });
    }
    return new Response(null, { status: 404 });
  });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'studio.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const generate = () => generateOpenDesignText({
    model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hello' }],
  });
  const request = async (route: string, body?: unknown) => {
    const response = await studio.app.request(route, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return (await response.json()).account;
  };
  const status = () => request('/api/account/status?refresh=true');
  const login = (hookId = 'session_expired_401') => request('/api/account/login', { hookId });
  const flag = (name: string) => writeFile(path.join(home, name), '');
  const unflag = (name: string) => rm(path.join(home, name), { force: true });
  const settle = async () => {
    await t.waitFor(() => assert.equal(isLoginPending(), false));
    return status();
  };
  // The text generation that showed the session-expired prompt.
  const expire = async () => {
    await assert.rejects(generate(), { status: 401 });
    assert.equal((await status()).signedIn, true);
  };
  const runtimeKey = () => {
    const key = randomUUID();
    good.add(key);
    return key;
  };
  return {
    acceptOriginal: () => { good.add(original.runtimeKey!); },
    home, bin, original, save, write, generate, status, login, flag, unflag, settle, expire, runtimeKey,
    readsRejected: async () => {
      const before = sent.length;
      assert.equal(await getAgentLinkProfile(), null);
      await assert.rejects(generate());
      assert.equal(sent.length, before, 'no request may carry the rejected key');
    },
    logout: async () => {
      const response = await studio.app.request('/api/account/logout', { method: 'POST' });
      assert.equal(response.status, 200);
    },
  };
}

for (const elapsed of [5_000, LOGIN_TIMEOUT_MS]) {
  test(`OPEND-7633: overlapping status reads recompute login fields after ${elapsed}ms`, { skip }, async t => {
    const f = await setup(t, 'none');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const login = await startLogin();
    assert.ok(login.authUrl);
    await f.flag('hold-whoami');
    const earlier = f.status();
    try {
      await t.waitFor(() => assert.ok(existsSync(path.join(f.home, 'whoami-held'))));
      const newer = await f.status();
      assert.ok(newer.loginPending && newer.authUrl);
      assert.equal(newer.loginRemainingMs, LOGIN_TIMEOUT_MS);
      now += elapsed;
    } finally {
      await f.unflag('whoami-held');
    }
    const result = await earlier;
    if (elapsed === LOGIN_TIMEOUT_MS) {
      assert.equal(result.loginError, 'timeout');
      assert.ok(!result.authUrl && !result.loginPending && !result.loginId && result.loginRemainingMs === undefined);
      assert.equal(isLoginPending(), false);
    } else {
      assert.equal(result.loginRemainingMs, LOGIN_TIMEOUT_MS - elapsed);
      assert.ok(result.loginPending && result.loginId === login.loginId && result.authUrl === login.authUrl);
      await cancelPendingLogin(login.loginId);
    }
  });
}

test('OPEND-7633: a status read crossing the deadline returns timeout immediately', { skip }, async t => {
  await setup(t, 'none');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.ok((await startLogin()).authUrl);
  const reading = getAccountStatus(true);
  now += LOGIN_TIMEOUT_MS;
  const status = await reading;
  assert.equal(status.loginError, 'timeout');
  assert.ok(!status.loginPending && !status.authUrl && !isLoginPending());
});

for (const firstRead of ['status', 'login']) {
  test(`OPEND-7633: wall-clock expiry before the timer fires, first read via ${firstRead}`, { skip }, async t => {
    await setup(t, 'none');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const results: string[] = [];
    const first = await startLogin({ onFinish: record => results.push(record.outcome) });
    assert.ok(first.authUrl);
    now += LOGIN_TIMEOUT_MS - 1;
    assert.equal((await startLogin()).loginId, first.loginId);
    now++;
    if (firstRead === 'status') {
      const expired = await getAccountStatus();
      assert.equal(expired.loginError, 'timeout');
      assert.equal(expired.authUrl, undefined);
      assert.equal(expired.loginPending, undefined);
    }
    const fresh = await startLogin();
    assert.ok(fresh.authUrl);
    assert.notEqual(fresh.loginId, first.loginId);
    assert.notEqual(fresh.authUrl, first.authUrl);
    assert.deepEqual(results, ['timeout']);
    await cancelPendingLogin(fresh.loginId);
  });
}

// Hold only the login child's first refresh. Studio and MCP can still poll normally.
async function holdLoginRefresh(t: TestContext, waitForEntry = true) {
  const f = await setup(t, 'none');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let first = true;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (first && new Request(input, init).url.endsWith('/api/v1/workspaces')) {
      first = false;
      entered.resolve();
      await resume.promise;
    }
    return fetch(input, init);
  });
  const outcomes: string[] = [];
  const login = await startLogin({ onFinish: record => outcomes.push(record.outcome) });
  assert.ok(login.authUrl);
  await f.save();
  await f.flag('success');
  if (waitForEntry) await entered.promise;
  await f.unflag('success');
  return { ...f, firstLogin: login, outcomes, resume: resume.resolve, entered: entered.promise };
}

test('joined refresh retries superseded reads before a settled success', { skip }, async () => {
  type Probe = { signedIn: boolean };
  class SupersededProbeError extends Error {}
  let current = true;
  let exited = false;
  let calls = 0;
  const settled = Promise.withResolvers<void>();
  const result = await refreshJoinedLogin<Probe>({
    refresh: async () => {
      calls += 1;
      if (calls < 3) {
        throw new SupersededProbeError();
      }
      exited = true;
      current = false;
      settled.resolve();
      return { signedIn: true };
    },
    isSuperseded: error => error instanceof SupersededProbeError,
    isExited: () => exited,
    settled: settled.promise,
    isCurrent: () => current,
    isTerminal: status => status.signedIn,
    merge: status => status,
  });
  assert.equal(calls, 3);
  assert.equal(result.signedIn, true);
});

test('joined refresh rechecks the settled login state', { skip }, async () => {
  type Probe = { signedIn: boolean; loginPending?: boolean; loginError?: string };
  let current = true;
  let exited = false;
  let calls = 0;
  const result = await refreshJoinedLogin<Probe>({
    refresh: async () => {
      calls += 1;
      if (calls === 1) {
        exited = true;
        current = false;
        return { signedIn: false, loginPending: true };
      }
      return { signedIn: false, loginError: 'cancelled' };
    },
    isSuperseded: () => false,
    isExited: () => exited,
    settled: Promise.resolve(),
    isCurrent: () => current,
    merge: status => status,
  });
  assert.equal(calls, 2);
  assert.equal(result.loginPending, undefined);
  assert.equal(result.loginError, 'cancelled');
});

test('joining login survives credential persistence refresh race', { skip, timeout: 10000 }, async t => {
  const f = await setup(t, 'none');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let paused = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!paused && request.url.endsWith('/api/v1/workspaces')) {
      paused = true;
      entered.resolve();
      await resume.promise;
    }
    return fetch(input, init);
  });
  const oldControlKey = randomUUID();
  try {
    const firstLogin = await f.login('settings_account_signin');
    assert.ok(firstLogin.authUrl);
    await f.save({ controlKey: oldControlKey, runtimeKey: f.runtimeKey() });
    const joined = f.login('settings_account_signin');
    await entered.promise;
    assert.equal(isLoginPending(), true);
    await f.save({ controlKey: randomUUID(), runtimeKey: f.runtimeKey() });
    resume.resolve();
    const status = await joined;
    assert.equal(status.signedIn, true);
  } finally {
    resume.resolve();
    await cancelPendingLogin();
  }
});

test('login refresh: after sign-in and external logout a new login gets a fresh child', { skip, timeout: 10000 }, async t => {
  const f = await holdLoginRefresh(t);
  try {
    assert.equal((await f.status()).signedIn, true);
    await f.unflag('config.json');
    const next = await f.login('settings_account_signin');
    assert.ok(next.authUrl);
    assert.notEqual(next.loginId, f.firstLogin.loginId);
    assert.notEqual(next.authUrl, f.firstLogin.authUrl);
    assert.deepEqual(f.outcomes, ['success']);
  } finally {
    f.resume();
    await cancelPendingLogin();
  }
});

test('login refresh: external logout during verification leaves the signed-out cache intact', { skip, timeout: 10000 }, async t => {
  const f = await holdLoginRefresh(t);
  await f.unflag('config.json');
  const signedOut = await f.status().finally(f.resume);
  const epoch = getOpenDesignCacheEpoch();
  await t.waitFor(() => assert.equal(isLoginPending(), false));
  const after = await getAccountStatus();
  assert.equal(after.loginPending, undefined);
  assert.equal(after.loginError, undefined);
  assert.equal(after.signedIn, false);
  assert.equal(signedOut.authUrl, undefined);
  assert.equal(getOpenDesignCacheEpoch(), epoch);
  assert.deepEqual(f.outcomes, ['cancelled']);
});

test('login refresh: switching credentials cannot credit the previous login or evict the new account', { skip, timeout: 10000 }, async t => {
  const f = await holdLoginRefresh(t);
  await f.save({ controlKey: randomUUID(), runtimeKey: f.runtimeKey() });
  const replacement = await getAccountStatus(true).finally(f.resume);
  await t.waitFor(() => assert.equal(isLoginPending(), false));
  assert.equal(replacement.signedIn, true);
  assert.equal(await getAccountStatus(), replacement);
  assert.deepEqual(f.outcomes, ['cancelled']);
});

test('login refresh: a newer workspace selection survives the old response', { skip, timeout: 10000 }, async t => {
  const f = await holdLoginRefresh(t);
  const scope = { workspaceId: 'new-workspace' };
  const selected = await getAccountStatus(true, scope).finally(f.resume);
  assert.equal(selected.workspaceId, scope.workspaceId);
  const epoch = getOpenDesignCacheEpoch();
  await t.waitFor(() => assert.equal(isLoginPending(), false));
  assert.equal(getOpenDesignCacheEpoch(), epoch);
  assert.equal(await getAccountStatus(false, scope), selected);
  assert.deepEqual(f.outcomes, ['success']);
});

// Decision table rows. Each starts after a text generation returned 401.

test('row 1: replacing the runtime key completes sign in again', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login('settings_account_signin')).signedIn, true);
  const pending = await f.login();
  assert.equal(pending.signedIn, false);
  assert.equal(pending.loginPending, true);
  assert.ok(pending.authUrl);
  await f.save({ runtimeKey: f.runtimeKey() });
  await f.flag('success');
  const after = await f.settle();
  assert.equal(after.signedIn, true);
  assert.equal(after.loginError, undefined);
  assert.ok(await getAgentLinkProfile());
  await f.generate();
});

test('row 2: while sign in again is pending, the rejected key is unreadable', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  const pending = await f.login();
  const polled = await f.status();
  assert.equal(polled.signedIn, false);
  assert.equal(polled.loginId, pending.loginId);
  await f.readsRejected();
  await cancelPendingLogin();
});

test('row 3: a failed login keeps the rejected credentials signed out', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  await f.flag('fail');
  const after = await f.settle();
  assert.equal(after.signedIn, false);
  assert.ok(after.loginError);
  await f.readsRejected();
});

test('row 4: after a cancel, another sign-in entry starts a new login', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  const pending = await f.login();
  await cancelPendingLogin(pending.loginId);
  assert.equal((await f.status()).signedIn, false);
  const again = await f.login('settings_account_signin');
  assert.equal(again.signedIn, false);
  assert.equal(again.loginPending, true);
  assert.notEqual(again.loginId, pending.loginId);
  await f.readsRejected();
  await cancelPendingLogin();
});

test('row 5: an empty, unreadable, or pending-only profile during login keeps the record', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  for (const value of ['', '{', { profiles: { prod: { ...f.original, controlKey: undefined, runtimeKey: undefined, pendingLogin: true } } }]) {
    await f.write(value);
    assert.equal((await f.status()).signedIn, false);
  }
  await f.save(f.original);
  await f.flag('fail');
  assert.equal((await f.settle()).signedIn, false);
  await f.readsRejected();
});

test('row 6: replacing only the control key does not complete sign in again', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  await f.save({ controlKey: randomUUID() });
  assert.equal((await f.status()).signedIn, false);
  await f.flag('success');
  assert.equal((await f.settle()).signedIn, false);
  await f.readsRejected();
});

test('row 7: a control key rejected by whoami must also be replaced', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  await f.flag('whoami-fail');
  assert.equal((await f.login()).loginPending, true);
  await f.unflag('whoami-fail');
  await f.save({ runtimeKey: f.runtimeKey() });
  assert.equal((await f.status()).signedIn, false);
  await f.readsRejected();
  await f.flag('whoami-empty');
  assert.equal((await f.status()).signedIn, false);
  await f.unflag('whoami-empty');
  await f.save({ controlKey: randomUUID() });
  await f.flag('success');
  assert.equal((await f.settle()).signedIn, true);
  await f.generate();
});

test('row 8: removing the runtime key does not complete sign in again', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  await f.save({ controlKey: randomUUID(), runtimeKey: undefined });
  await f.flag('success');
  assert.equal((await f.settle()).signedIn, false);
});

test('row 9: an account without a runtime key completes by replacing the control key', { skip }, async t => {
  const f = await setup(t, 'control');
  assert.equal((await f.status()).signedIn, true);
  const pending = await f.login();
  assert.equal(pending.signedIn, false);
  assert.equal(pending.loginPending, true);
  assert.equal((await f.status()).signedIn, false);
  await f.save({ controlKey: randomUUID() });
  await f.flag('success');
  const after = await f.settle();
  assert.equal(after.signedIn, true);
  assert.equal(after.loginError, undefined);
});

test('row 10: without Vela, sign in again reports the missing connector', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  // The repository's own Vela shim must not be found either.
  const cwd = process.cwd();
  process.chdir(f.home);
  t.after(() => process.chdir(cwd));
  await rm(f.bin);
  const result = await f.login();
  assert.equal(result.signedIn, false);
  assert.equal(result.connectorInstalled, false);
  assert.equal(result.loginError, 'vela_binary_missing');
  assert.equal((await f.status()).signedIn, false);
  await f.readsRejected();
});

test('row 11: reusing a pending login keeps the snapshot after Vela rotates the key', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  const pending = await f.login();
  // Vela has written the new key but has not exited, so whoami cannot vouch yet.
  await f.flag('whoami-empty');
  await f.save({ runtimeKey: f.runtimeKey() });
  assert.equal((await f.login()).loginId, pending.loginId);
  await f.unflag('whoami-empty');
  await f.flag('success');
  const after = await f.settle();
  assert.equal(after.signedIn, true);
  assert.equal(after.loginError, undefined);
  await f.generate();
});

test('row 12: a concurrent status refresh cannot satisfy sign in again', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  await f.flag('slow-whoami');
  const started = f.login();
  await new Promise(resolve => setTimeout(resolve, 200));
  const refreshed = await f.status();
  const result = await started;
  assert.equal(refreshed.signedIn, false);
  assert.equal(result.signedIn, false);
  assert.equal(result.loginPending, true);
  await cancelPendingLogin();
});

test('row 13: signing out clears the record', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  await f.logout();
  assert.equal((await f.status()).signedIn, false);
  await f.save({ controlKey: randomUUID(), runtimeKey: f.runtimeKey() });
  assert.equal((await f.status()).signedIn, true);
  await f.generate();
});

test('row 14: a login that keeps a runtime key the catalog accepts completes', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  // The 401 was transient: Vela keeps the key and the catalog now accepts it.
  f.acceptOriginal();
  await f.flag('success');
  const after = await f.settle();
  assert.equal(after.signedIn, true);
  assert.equal(after.loginError, undefined);
  await f.generate();
});

test('row 15: a login that keeps a runtime key the catalog rejects asks to sign in again', { skip }, async t => {
  const f = await setup(t);
  await f.expire();
  assert.equal((await f.login()).loginPending, true);
  await f.flag('success');
  const after = await f.settle();
  assert.equal(after.signedIn, false);
  assert.equal(after.loginError, 'invalid_state');
  await f.readsRejected();
  await f.unflag('success');
  const retry = await f.login('settings_account_signin');
  assert.equal(retry.loginPending, true);
  await cancelPendingLogin();
});

// Without a 401, behavior matches main.

test('unchanged: first sign-in', { skip }, async t => {
  const f = await setup(t, 'none');
  assert.equal((await f.status()).signedIn, false);
  const pending = await f.login('settings_account_signin');
  assert.equal(pending.loginPending, true);
  await f.save({ controlKey: randomUUID(), runtimeKey: f.runtimeKey() });
  await f.flag('success');
  assert.equal((await f.settle()).signedIn, true);
  await f.generate();
});

test('unchanged: sign out, then sign in again', { skip }, async t => {
  const f = await setup(t);
  await f.logout();
  assert.equal((await f.status()).signedIn, false);
  assert.equal((await f.login('settings_account_signin')).loginPending, true);
  await f.save({ controlKey: randomUUID(), runtimeKey: f.runtimeKey() });
  await f.flag('success');
  assert.equal((await f.settle()).signedIn, true);
  await f.generate();
});

test('unchanged: an account without a runtime key signs in', { skip }, async t => {
  const f = await setup(t, 'none');
  assert.equal((await f.login('settings_account_signin')).loginPending, true);
  await f.save({ controlKey: randomUUID(), runtimeKey: undefined });
  await f.flag('success');
  const after = await f.settle();
  assert.equal(after.signedIn, true);
  assert.equal(after.loginError, undefined);
});

test('unchanged: status polls without a 401 stay signed in', { skip }, async t => {
  const f = await setup(t);
  for (let i = 0; i < 3; i++) assert.equal((await f.status()).signedIn, true);
  assert.equal((await f.login('settings_account_signin')).signedIn, true);
  assert.ok(await getAgentLinkProfile());
});

test('official Link text keeps the native fetch path when a BYOK proxy is configured', { skip }, async t => {
  const { configureCompatibleProxy } = await import('../server/providers/compatible.ts');
  const fixture = await setup(t);
  fixture.acceptOriginal();
  configureCompatibleProxy({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:1' });
  const fetch = globalThis.fetch;
  const dispatchers: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/chat/completions')) dispatchers.push(!!init && 'dispatcher' in init);
    return fetch(input, init);
  });
  assert.equal((await fixture.generate()).content, 'ok');
  assert.deepEqual(dispatchers, [false]);
});

test('OPEND-7766: stale test-lane profile sends zero requests and does not block launching login for the active test environment', { skip }, async t => {
  const { readFile } = await import('node:fs/promises');
  const { AMR_PROFILE_ENDPOINTS } = await import('../shared/link-billing.ts');
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-lane-mismatch-'));
  const runtime = manageOpenDesignFixture(t, home);
  const bin = path.join(home, 'vela');
  const envLog = path.join(home, 'login-api-url.txt');
  const testEndpoints = AMR_PROFILE_ENDPOINTS.test;
  const testVela = `#!/bin/sh
cfg="$AMR_HOME/config.json"
case "$1" in
whoami)
  grep -q new-lane-control "$cfg" 2>/dev/null || exit 1
  echo 'ID: user-new-lane'
  exit 0 ;;
logout) rm -f "$cfg"; exit 0 ;;
login)
  printf '%s' "$VELA_API_URL" > "$AMR_HOME/login-api-url.txt"
  echo "Open this URL to continue: ${testEndpoints.loginUrl.replace('/cloud/login', '')}/mock/$$"
  while [ ! -f "$AMR_HOME/success" ]; do sleep 0.05; done
  exit 0 ;;
*) exit 1 ;;
esac
`;
  runtime.setEnvironment({
    HOME: home,
    AMR_HOME: home,
    OPENTV_AMR_PROFILE: 'test',
    OPENTV_VELA_BIN: bin,
    OPENTV_TELEMETRY: '0',
  });
  await writeFile(bin, testVela, { mode: 0o700 });
  await logoutOpenDesign();

  // Seed a stale profile from an old test lane.
  const cfgPath = path.join(home, 'config.json');
  await writeFile(cfgPath, JSON.stringify({
    profiles: {
      test: {
        apiUrl: 'https://old-lane.example.invalid',
        linkUrl: 'https://old-link.example.invalid',
        controlKey: 'stale-old-lane-key',
        user: { id: 'old-user' },
      },
    },
  }));

  const seenRequests: Array<{ url: string; auth: string | null }> = [];
  const ws = {
    workspaceId: 'ws-new',
    activeWorkspaceId: 'ws-new',
    workspaceName: 'New Lane',
    lifecycleState: 'active',
    permissions: { canManageBilling: true },
    workspaceMemberId: 'm1',
    role: 'owner',
    workspaceType: 'personal',
    isDefault: true,
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seenRequests.push({ url: req.url, auth: req.headers.get('authorization') });
    if (req.url === `${testEndpoints.apiUrl}/api/v1/workspaces`) return Response.json({ items: [ws] });
    if (req.url === `${testEndpoints.apiUrl}/api/v1/workspaces/ws-new/current`) return Response.json(ws);
    if (req.url === `${testEndpoints.apiUrl}/api/v1/workspaces/ws-new/billing/snapshot`) {
      return Response.json({ ...ws, wallet: { balanceUsd: '15' }, apiWallet: { enabled: true, balanceUsd: '15' }, plan: { tier: 'free' }, permissions: { canRecharge: true } });
    }
    return new Response(null, { status: 404 });
  });

  // Low-level opendesign.getAccountStatus(true) keeps throwing (preserving tests/fixtures/api-environment.ts:144).
  await assert.rejects(getAccountStatus(true), /do not match/);
  assert.equal(seenRequests.length, 0);

  // ProviderService / GET /api/account/status returns signedIn=false without sending the stale key anywhere.
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'),
    configPath: path.join(home, 'studio.json'),
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const statusRes = await studio.app.request('/api/account/status?refresh=true');
  assert.equal(statusRes.status, 200);
  const before = (await statusRes.json()) as { account: { signedIn: boolean; error?: string } };
  assert.equal(before.account.signedIn, false);
  assert.match(before.account.error ?? '', /do not match/);
  assert.equal(seenRequests.length, 0);

  // POST /api/account/login recovers from the stale-lane mismatch and launches vela login with the active test VELA_API_URL.
  const loginRes = await studio.app.request('/api/account/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hookId: 'pricing_modal_signin' }),
  });
  assert.equal(loginRes.status, 200);
  const started = (await loginRes.json()) as { account: { loginPending?: boolean; loginId?: string; error?: string } };
  assert.equal(started.account.loginPending, true);
  assert.equal(seenRequests.length, 0);
  assert.equal(await readFile(envLog, 'utf8'), testEndpoints.apiUrl);

  // Mid-login poll while stale profile is STILL on disk must keep loginPending=true with NO error (prevents poller abort).
  const midPollRes = await studio.app.request('/api/account/status?refresh=true');
  assert.equal(midPollRes.status, 200);
  const midPoll = (await midPollRes.json()) as { account: { signedIn: boolean; loginPending?: boolean; loginId?: string; error?: string } };
  assert.equal(midPoll.account.signedIn, false);
  assert.equal(midPoll.account.loginPending, true);
  assert.equal(midPoll.account.loginId, started.account.loginId);
  assert.equal(midPoll.account.error, undefined);
  assert.equal(seenRequests.length, 0);

  // Complete login with a matching profile for the new test lane -> account signs in cleanly.
  await writeFile(cfgPath, JSON.stringify({
    profiles: {
      test: {
        apiUrl: testEndpoints.apiUrl,
        linkUrl: testEndpoints.linkUrl,
        controlKey: 'new-lane-control',
        user: { id: 'user-new-lane' },
      },
    },
  }));
  await writeFile(path.join(home, 'success'), '');
  const deadline = Date.now() + 5000;
  while (isLoginPending() && Date.now() < deadline) await new Promise(r => setTimeout(r, 30));
  const afterRes = await studio.app.request('/api/account/status?refresh=true');
  assert.equal(afterRes.status, 200);
  const after = (await afterRes.json()) as { account: { signedIn: boolean; workspaceId?: string } };
  assert.equal(after.account.signedIn, true);
  assert.equal(after.account.workspaceId, 'ws-new');
  assert.ok(seenRequests.every(r => !r.url.includes('old-lane.example.invalid') && r.auth !== 'Bearer stale-old-lane-key'));
});
