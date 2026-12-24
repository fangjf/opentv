import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { LOGIN_TIMEOUT_MS } from '../../shared/account-login.ts';
import { createStandaloneCapabilities } from '../../web/src/platform/capabilities.ts';
import { loginTimeLeft, pollBrowserLogin } from '../../web/src/store/login-poll.ts';
import type { Page } from 'puppeteer-core';
import type { OpenTvServerHandle } from '../../server/index.ts';
import { getAccountStatus } from '../../server/providers/opendesign.ts';

type LoginBrowser = (t: TestContext) => Promise<{
  page: Page;
  url: string;
  home: string;
  studio: OpenTvServerHandle;
  amr: string;
  signInAs: (user: 'bob', clear: boolean) => Promise<void>;
  finish: (code: 0) => Promise<void>;
} | undefined>;

export function registerLoginTests(loginBrowser: LoginBrowser) {
  for (const action of ['status', 'login'] as const) {
    test(`OPEND-7633: ${action} request includes ${action === 'login' ? 'suspend' : 'response delay'} in link age`, async t => {
      let mono = 1_000;
      let wall = Date.now();
      t.mock.method(performance, 'now', () => mono);
      t.mock.method(Date, 'now', () => wall);
      const response = Promise.withResolvers<import('../../shared/types.ts').AccountStatus>();
      const adapter = createStandaloneCapabilities({
        getAccountStatus: () => response.promise,
        startAccountLogin: () => response.promise,
        logoutAccount: () => response.promise,
        listModels: async () => [],
      }, () => {}, () => ({}));
      const read = action === 'login' ? adapter.auth!.login!() : adapter.session.getAccount();
      if (action === 'login') wall += 600_000;
      else mono += 5_000;
      response.resolve({
        signedIn: false, connectorInstalled: true, mode: 'byok', checkedAt: new Date().toISOString(),
        loginPending: true, loginRemainingMs: action === 'login' ? 295_000 : 2_000,
      });
      const result = await read;
      assert.ok(result.ok);
      const account = 'started' in result.data ? result.data.account : result.data;
      assert.ok(account?.local);
      assert.equal(loginTimeLeft(account.local), action === 'login' ? -305_000 : -3_000);
    });
  }

  test('OPEND-7633: returning at the deadline checks for completed authorization before expiring', async t => {
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    const win = Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout: () => {} });
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const stopped = Promise.withResolvers<boolean>();
    let checks = 0;
    pollBrowserLogin(async refresh => {
      assert.equal(refresh, true);
      checks++;
      return true;
    }, win as unknown as Window & typeof globalThis, doc as unknown as Document, stopped.resolve);
    now += LOGIN_TIMEOUT_MS;
    win.dispatchEvent(new Event('focus'));
    assert.equal(await stopped.promise, false);
    assert.equal(checks, 1);
  });

  test('OPEND-7633: resume blocks copy and reopen before the first status response and permits a fresh login', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, signInAs, finish } = fixture;
    await page.goto(url);
    await page.locator('[data-testid="sidebar-quick-signin-btn"]').click();
    const manual = '[data-testid="login-manual"]';
    await page.waitForSelector(manual);
    const first = (await getAccountStatus(true)).loginId;
    assert.ok(first);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 420_000);
    const leaked = await page.evaluate(() => {
      const clock = Date.now;
      Date.now = () => clock() + 420_000;
      const result = { copied: false, opened: false };
      Object.assign(window, { result });
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { result.copied = true; } } });
      window.open = () => { result.opened = true; return null; };
      const manual = document.querySelector<HTMLElement>('[data-testid="login-manual"]')!;
      manual.addEventListener('click', event => {
        result.opened ||= !event.defaultPrevented && manual.hasAttribute('href');
        event.preventDefault();
      }, { once: true });
      document.querySelector<HTMLButtonElement>('[data-testid="login-copy"]')!.click();
      manual.click();
      return result;
    });
    assert.deepEqual(leaked, { copied: false, opened: false });
    await page.waitForSelector('[data-state="timeout"]');
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'result')), { copied: false, opened: false });
    assert.equal(await page.$(manual), null);
    await page.click('[data-testid="login-retry"]');
    await page.waitForSelector(manual);
    const second = (await getAccountStatus(true)).loginId;
    assert.ok(second && second !== first);
    await signInAs('bob', false);
    await finish(0);
    await page.waitForSelector('[data-testid="login-notice"]', { hidden: true });
    assert.ok((await getAccountStatus(true)).signedIn);
  });

  async function pendingPage(t: TestContext, offset = 0, fallback = false) {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, home } = fixture;
    if (offset) {
      const start = Date.now();
      t.mock.method(Date, 'now', () => start + offset);
      await page.evaluateOnNewDocument((delta: number) => {
        const clock = Date.now;
        Date.now = () => clock() + delta;
      }, offset);
    }
    if (fallback) {
      const bin = path.join(home, 'vela');
      const script = await readFile(bin, 'utf8');
      await writeFile(bin, script.replace('echo \'Open this', "echo 'Could not open browser automatically'\necho 'Open this"));
    }
    await page.goto(url);
    await page.locator('[data-testid="sidebar-quick-signin-btn"]').click();
    await page.waitForSelector('[data-testid="login-manual"]');
    return page;
  }

  test('OPEND-7633: rollback before login preserves immediate manual and automatic fallback opens', async t => {
    const page = await pendingPage(t, -420_000, true);
    if (!page) return;
    const result = await page.evaluate(() => {
      const automatic = Boolean(document.documentElement.dataset.loginOpen);
      let manual = false;
      window.open = () => { manual = true; return null; };
      document.querySelector<HTMLButtonElement>('[data-testid="login-manual"]')!.click();
      return { automatic, manual };
    });
    assert.deepEqual(result, { automatic: true, manual: true });
  });

  test('OPEND-7633: sleep before login and rollback during login cannot extend monotonic lifetime', async t => {
    const page = await pendingPage(t, 600_000);
    if (!page) return;
    const opens = await page.evaluate(() => {
      let count = 0;
      window.open = () => { count++; return null; };
      const clock = Date.now;
      Date.now = () => clock() - 420_000;
      const button = document.querySelector<HTMLButtonElement>('[data-testid="login-manual"]')!;
      button.click();
      const mono = performance.now.bind(performance);
      performance.now = () => mono() + 300_000;
      button.click();
      return count;
    });
    assert.equal(opens, 1);
  });

  test('OPEND-7633: forward jump and double click refresh once without replaying a gesture', async t => {
    const page = await pendingPage(t);
    if (!page) return;
    let requests = 0;
    page.on('request', request => { if (request.url().includes('/api/account/status')) requests++; });
    const response = page.waitForResponse(r => r.url().includes('/api/account/status'));
    await page.evaluate(() => {
      const clock = Date.now;
      Date.now = () => clock() + 420_000;
      const button = document.querySelector<HTMLButtonElement>('[data-testid="login-manual"]')!;
      button.click();
      button.click();
      document.querySelector<HTMLButtonElement>('[data-testid="login-copy"]')!.click();
    });
    await (await response).json();
    await page.waitForSelector('[data-testid="login-manual"]:enabled');
    assert.equal(requests, 1);
    assert.deepEqual(await page.evaluate(() => {
      const before = Boolean(document.documentElement.dataset.loginOpen);
      document.querySelector<HTMLButtonElement>('[data-testid="login-manual"]')!.click();
      return [before, Boolean(document.documentElement.dataset.loginOpen)];
    }), [false, true]);
  });

  test('OPEND-7633: clipboard denial after a poll still offers manual copy for the same login', async t => {
    const page = await pendingPage(t);
    if (!page) return;
    await page.evaluate(() => {
      const denial = Promise.withResolvers<void>();
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => denial.promise } });
      Object.assign(window, { denyClipboard: () => denial.reject(new Error('Denied')) });
    });
    const poll = page.waitForResponse(r => r.url().includes('/api/account/status'));
    await page.click('[data-testid="login-copy"]');
    await (await poll).json();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => {
      Reflect.get(window, 'denyClipboard')();
      resolve();
    })));
    await page.waitForSelector('[data-testid="login-notice"] input[readonly]', { timeout: 1500 });
  });

  test('OPEND-7633: expired manual field cannot select or copy and a fresh snapshot restores copying', async t => {
    const page = await pendingPage(t);
    if (!page) return;
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('Denied'); } } });
    });
    const copy = '[data-testid="login-copy"]';
    const field = '[data-testid="login-notice"] input[readonly]';
    await page.click(copy);
    await page.waitForSelector(field);
    const response = page.waitForResponse(r => r.url().includes('/api/account/status'));
    const blocked = await page.$eval(field, el => {
      const input = el as HTMLInputElement;
      const clock = Date.now;
      Date.now = () => clock() + 420_000;
      input.focus();
      input.click();
      const allowed = input.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
      return !input.isConnected || (!allowed && !input.value && input.selectionStart === input.selectionEnd);
    });
    assert.ok(blocked);
    await (await response).json();
    await page.waitForSelector(copy + ':enabled');
    await page.click(copy);
    await page.waitForSelector(field);
    assert.ok(await page.$eval(field, el => {
      const input = el as HTMLInputElement;
      input.focus();
      return input.value.length > 0 && input.selectionEnd === input.value.length &&
        input.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    }));
  });

  test('OPEND-7633: failed expiry refresh shows the existing network error', async t => {
    const page = await pendingPage(t);
    if (!page) return;
    await page.setRequestInterception(true);
    page.on('request', request => request.url().includes('/api/account/status')
      ? request.respond({ status: 503 }) : request.continue());
    await page.evaluate(() => {
      const clock = Date.now;
      Date.now = () => clock() + 420_000;
      document.querySelector<HTMLButtonElement>('[data-testid="login-manual"]')!.click();
    });
    await page.waitForSelector('[data-state="network_error"]', { timeout: 3000 });
    assert.equal(await page.$('[data-testid="login-manual"]'), null);
  });

  test('OPEND-7633: a slow login start keeps peers busy without inventing a network error', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url } = fixture;
    await page.goto(url + '/settings/account');
    await page.waitForSelector('[data-testid="opendesign-login"]');
    const sender = await page.browserContext().newPage();
    const release = Promise.withResolvers<void>();
    await sender.setRequestInterception(true);
    sender.on('request', async request => {
      if (!request.url().endsWith('/api/account/login')) return request.continue();
      await release.promise;
      await request.respond({ status: 503 });
    });
    await sender.goto(url);
    try {
      await sender.locator('[data-testid="sidebar-quick-signin-btn"]').click();
      await page.waitForSelector('[data-state="starting"]');
      // A cold account lookup can outlast the connector's 2.5 s URL wait.
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 3500)));
      assert.ok(await page.$('[data-state="starting"]'));
      assert.ok(await page.$('[data-testid="opendesign-login"]:disabled'));
    } finally {
      release.resolve();
    }
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="opendesign-login"]')?.disabled,
      { polling: 'mutation' });
    assert.equal(await page.$('[data-state="network_error"]'), null);
  });

  test('OPEND-7633: two tabs share startup, cancellation, expiration and a fresh link without losing setup', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, amr, signInAs, finish } = fixture;
    await page.goto(url);
    const input = '[data-testid="home-composer-input"][data-draft-ready="true"]';
    await page.waitForSelector(input);
    await page.type(input, 'Keep this project');
    await page.keyboard.press('Enter');
    const start = '[data-testid="provider-setup-signin-btn"]';
    await page.waitForSelector(start);
    const peer = await page.browserContext().newPage();
    peer.setDefaultTimeout(page.getDefaultTimeout());
    await peer.evaluateOnNewDocument(() => { window.open = () => null; });
    await peer.goto(url + '/settings/account');
    const button = '[data-testid="opendesign-login"]';
    await peer.waitForSelector(button);
    // Background tabs suspend animation frames, including Puppeteer's visibility and scroll checks.
    const clickInBackground = (selector: string) => page.$eval(selector, el => (el as HTMLButtonElement).click());
    const manual = '[data-testid="login-manual"]';
    const release = Promise.withResolvers<void>();
    await page.setRequestInterception(true);
    page.on('request', async request => {
      if (request.url().endsWith('/api/account/login')) await release.promise;
      await request.continue();
    });
    try {
      await clickInBackground(start);
      await peer.waitForSelector('[data-state="starting"]');
      assert.ok(await peer.$(button + ':disabled'));
    } finally {
      release.resolve();
    }
    const both = (selector: string) => Promise.all([page, peer].map(tab => tab.waitForSelector(selector)));
    await both(manual);
    const opened = await Promise.all([page, peer].map(tab => tab.$eval(manual, el => {
      let value: string | undefined;
      window.open = url => { value = String(url); return null; };
      (el as HTMLButtonElement).click();
      return value;
    })));
    assert.ok(opened[0] && opened[0] === opened[1]);
    await peer.click('[data-testid="login-cancel"]');
    await both('[data-state="cancelled"]');
    await clickInBackground(start);
    await both(manual);
    const first = (await getAccountStatus(true)).loginId;
    assert.ok(first);
    await writeFile(path.join(amr, 'expired'), '');
    await both('[data-state="timeout"]');
    assert.match(await page.$eval('[data-testid="login-retry"]', el => el.textContent ?? ''), /重新获取链接|Get a new link/);
    await rm(path.join(amr, 'expired'));
    assert.equal(await page.$(manual), null);
    await clickInBackground('[data-testid="login-retry"]');
    await both(manual);
    const next = (await getAccountStatus(true)).loginId;
    assert.ok(next);
    assert.notEqual(first, next);
    await signInAs('bob', false);
    await finish(0);
    await peer.waitForSelector('[data-testid="account-workspace-row"]');
    await page.waitForSelector('[data-testid="provider-setup-ready"]');
    assert.ok(await page.$('[data-testid="provider-setup-continue-btn"]'));
    for (const tab of [page, peer]) assert.equal(await tab.$('[data-testid="login-notice"]'), null);
  });

  test('OPEND-7633: rapid clicks across standalone sign-in buttons share the request and the wait', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url } = fixture;
    const release = Promise.withResolvers<void>();
    let requests = 0;
    await page.setRequestInterception(true);
    page.on('request', async request => {
      if (request.url().endsWith('/api/account/login')) {
        requests++;
        await release.promise;
      }
      await request.continue();
    });
    await page.goto(url);
    const button = '[data-testid="sidebar-quick-signin-btn"]';
    const busy = ':disabled[aria-busy="true"]';
    await page.waitForSelector(button);
    try {
      await page.$eval(button, el => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      await page.waitForSelector('[data-testid="login-notice"][data-state="starting"]');
      assert.ok(await page.$(button + busy));
    } finally {
      release.resolve();
    }
    await page.waitForSelector('[data-testid="login-manual"]');
    await page.click(button);
    await page.click('[data-testid="sidebar-user-btn"]');
    await page.waitForSelector('[data-testid="sidebar-menu-signin-btn"]');
    assert.ok(await page.$('[data-testid="sidebar-menu-signin-btn"]' + busy));
    assert.ok(await page.$(button + busy));
    assert.equal(requests, 1);
    await page.keyboard.press('Escape');
    await page.click('[data-testid="login-cancel"]');
    await page.waitForSelector(button + ':enabled');
  });

  test('OPEND-7633: copying the validated link keeps the original browser authorization active', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url } = fixture;
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
        if (document.documentElement.dataset.copied) throw new Error('Clipboard unavailable');
        document.documentElement.dataset.copied = text;
      } } });
    });
    await page.goto(url);
    const started = page.waitForResponse(r => r.url().endsWith('/api/account/login'));
    await page.locator('[data-testid="sidebar-quick-signin-btn"]').click();
    const { account } = await (await started).json();
    await page.waitForSelector('[data-testid="login-manual"]');
    const copy = '[data-testid="login-copy"]';
    assert.ok(await page.$(copy));
    await page.click(copy);
    assert.ok(await page.evaluate(() => document.documentElement.dataset.copied) === account.authUrl);
    await page.click(copy);
    await page.waitForSelector('[data-testid="login-notice"] [role="alert"]');
    const reopened = await page.$eval('[data-testid="login-manual"]', el => {
      let matches = false;
      window.open = (url, target, features) => {
        matches = url === document.documentElement.dataset.copied && target === '_blank' && features === 'noopener,noreferrer';
        return null;
      };
      (el as HTMLButtonElement).click();
      return { matches, label: el.textContent };
    });
    assert.ok(reopened.matches);
    assert.match(reopened.label ?? '', /重新打开浏览器|Reopen browser/);
    assert.equal((await getAccountStatus(true)).loginId, account.loginId);
    await page.click('[data-testid="login-cancel"]');
    await page.waitForSelector('[data-state="cancelled"]');
    assert.equal(await page.$(copy), null);
  });

  test('OPEND-7633: desktop clipboard denial exposes a selectable read-only link until cancellation', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url } = fixture;
    await page.evaluateOnNewDocument(() => {
      Object.assign(window, { __OPENTV_DESKTOP__: { platform: 'win32' } });
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {
        throw new Error('Clipboard denied');
      } } });
    });
    await page.goto(url);
    await page.locator('[data-testid="sidebar-quick-signin-btn"]').click();
    const field = '[data-testid="login-notice"] input[readonly]';
    const copy = '[data-testid="login-copy"]';
    await page.waitForSelector('[data-testid="login-manual"]');
    assert.equal(await page.$(field), null);
    assert.ok(await page.$(copy));
    await page.click(copy);
    await page.waitForSelector('[data-testid="login-notice"] [role="alert"]');
    assert.ok(await page.$(field));
    await page.click(field);
    assert.equal(await page.$eval(field, el => {
      const input = el as HTMLInputElement;
      return input.value.slice(input.selectionStart!, input.selectionEnd!);
    }), 'https://open-design.ai/mock');
    await page.click('[data-testid="login-cancel"]');
    await page.waitForSelector('[data-state="cancelled"]');
    assert.equal(await page.$(field), null);
  });

  test('OPEND-7633: narrow canvas keeps busy sign-in within the icon button', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, studio } = fixture;
    const { project, canvas } = await studio.store.createProject({ name: 'Narrow sign-in', aspectRatio: '9:16' });
    await page.setViewport({ width: 580, height: 780 });
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
    const button = '[data-testid="canvas-header-signin-btn"]';
    await page.locator(button).click();
    await page.waitForSelector('[data-testid="login-manual"]');
    assert.ok(await page.$(button + ':disabled[aria-busy="true"]'));
    const size = await page.$eval(button, el => ({
      fits: el.scrollWidth <= el.clientWidth,
      label: (el as HTMLElement).innerText.trim(),
      name: el.getAttribute('aria-label'),
    }));
    assert.ok(size.fits);
    assert.equal(size.label, '');
    assert.match(size.name ?? '', /Signing in|登录中/);
    await page.setViewport({ width: 960, height: 780 });
    await page.waitForFunction((selector, label) =>
      (document.querySelector(selector) as HTMLElement)?.innerText.trim() === label, {}, button, size.name);
    await page.click('[data-testid="login-cancel"]');
  });

  test('OPEND-7633: a pending login without a link keeps restart available', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, home } = fixture;
    const bin = path.join(home, 'vela');
    const original = await readFile(bin);
    await writeFile(bin, '#!/bin/sh\n[ "$1" = login ] || exit 1\nexec sleep 60\n');
    await page.goto(url);
    await page.locator('[data-testid="sidebar-quick-signin-btn"]').click();
    await page.waitForSelector('[data-state="pending"] [data-testid="login-retry"]:enabled');
    assert.equal(await page.$('[data-testid="login-copy"]'), null);
    const first = (await getAccountStatus(true)).loginId;
    assert.ok(first);
    await writeFile(bin, original);
    await page.click('[data-testid="login-retry"]');
    await page.waitForSelector('[data-testid="login-manual"]');
    assert.ok(await page.$('[data-testid="login-copy"]:enabled'));
    const second = (await getAccountStatus(true)).loginId;
    assert.ok(second);
    assert.notEqual(second, first);
    await page.click('[data-testid="login-cancel"]');
    await page.waitForSelector('[data-state="cancelled"]');
  });

  test('OPEND-7633: device authorization creation failure explains retry and clears on the next attempt', async t => {
    const fixture = await loginBrowser(t);
    if (!fixture) return;
    const { page, url, home } = fixture;
    const bin = path.join(home, 'vela');
    const original = await readFile(bin);
    const frame = JSON.stringify({ schema_version: 1, auth_attempt_id: '$OPEN_DESIGN_AMR_AUTH_ATTEMPT_ID',
      stage: 'device_auth_create_result', result: 'failed', error_kind: 'network_error' });
    await writeFile(bin, `#!/bin/sh
[ "$1" = login ] || exit 1
printf 'OPEN_DESIGN_AMR_AUTH_STAGE\\t%s\\n' "${frame.replaceAll('"', '\\"')}"
exit 1
`);
    await page.goto(url);
    await page.locator('[data-testid="sidebar-quick-signin-btn"]').click();
    await page.waitForSelector('[data-testid="login-retry"]');
    assert.match(await page.$eval('[data-testid="login-notice"] [role="status"]', el => el.textContent ?? ''),
      /authorization link.*try again|授权链接.*重试/i);
    assert.equal((await getAccountStatus(true)).loginCreateFailed, true);
    await writeFile(bin, original);
    await page.click('[data-testid="login-retry"]');
    await page.waitForSelector('[data-testid="login-manual"]');
    assert.equal((await getAccountStatus(true)).loginCreateFailed, undefined);
    await page.click('[data-testid="login-cancel"]');
  });
}
