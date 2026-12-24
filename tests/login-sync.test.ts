import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeFixture } from './fixtures/account-store.ts';

const signedOut = { mode: 'byok', signedIn: false, connectorInstalled: true, checkedAt: '2026-01-01' };

test('OPEND-7633: peer logout clears authorization without a connector failure', async t => {
  const { store, apiUrl } = await storeFixture(t);
  const state = store.useAppStore.getState;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login')) return Response.json({ account: { ...signedOut, loginPending: true, loginId: 'old' } });
    if (url.startsWith(apiUrl('/account/status'))) return Response.json({ account: signedOut });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
    throw new Error('Unexpected request');
  });
  await state().loginOpenDesign();
  assert.equal(state().loginNotice, 'pending');
  await state().syncAccountOnReturn(true);
  assert.equal(state().loginNotice, undefined);
  assert.equal(state().loginIncomplete, false);
  assert.equal(state().loginPolling, false);
});

test('OPEND-7633: restart never publishes a cancelled interval to peers', async t => {
  const { store, storage, apiUrl } = await storeFixture(t);
  const state = store.useAppStore.getState;
  const events: string[] = [];
  const cancel = Promise.withResolvers<Response>();
  let logins = 0;
  t.mock.method(storage, 'set', (key: string, value: string) => {
    if (key === 'opentv.loginChanged') events.push(value.split(':')[0]);
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login')) return Response.json({ account: { ...signedOut, loginPending: true, loginId: String(++logins) } });
    if (url === apiUrl('/account/login/cancel')) return cancel.promise;
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
    throw new Error('Unexpected request');
  });
  await state().loginOpenDesign();
  events.length = 0;
  const restarting = state().cancelLogin(true);
  const beforeCancel = [...events];
  cancel.resolve(Response.json({}));
  await restarting;
  assert.deepEqual(beforeCancel, ['starting']);
  assert.equal(events.at(-1), 'updated');
  assert.ok(events.slice(0, -1).every(phase => phase === 'starting'));
  assert.equal(state().accountStatus.loginId, '2');
});

test('OPEND-7633: a peer restart invalidates older status reads and stays busy through replacement', async t => {
  const { store, apiUrl } = await storeFixture(t);
  const state = store.useAppStore.getState;
  const old = Promise.withResolvers<Response>();
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login')) return Response.json({ account: { ...signedOut, loginPending: true, loginId: 'old' } });
    if (url.startsWith(apiUrl('/account/status'))) {
      if (++checks === 1) return old.promise;
      return Response.json({ account: { ...signedOut, loginPending: true, loginId: 'new' } });
    }
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
    throw new Error('Unexpected request');
  });
  await state().loginOpenDesign();
  const refresh = () => state().refreshAccount(true, { skipModels: true, fromOtherTab: true });
  const stale = refresh();
  const interruptions: string[] = [];
  const off = store.useAppStore.subscribe((s: ReturnType<typeof state>) => {
    if (s.loginIncomplete || (!s.loginPolling && s.loginNotice !== 'starting')) interruptions.push(s.loginNotice);
  });
  assert.equal(state().beginPeerLogin(), true);
  old.resolve(Response.json({ account: { ...signedOut, loginError: 'cancelled' } }));
  await stale;
  assert.equal(state().loginNotice, 'starting');
  await refresh();
  off();
  assert.deepEqual(interruptions, []);
  assert.equal(state().loginNotice, 'pending');
  assert.equal(state().accountStatus.loginId, 'new');
});
