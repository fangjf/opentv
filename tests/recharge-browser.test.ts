import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildFallbackPricingConfig } from '../shared/prism-pricing.ts';
import { resetPricingCmsCache } from '../server/pricing-cms.ts';
import { createServer } from '../server/index.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

function resolveChrome() {
  return [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(file => file && existsSync(file));
}

// Verify the default Pricing build opens direct Stripe Checkout through the real sidecar and refreshes on return.
test('Pricing opens direct Stripe Checkout through the real sidecar, polls status on return, and supports offer refresh & cancel', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-pricing-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const profile = { controlKey: 'mock-key', user: { id: 'owner', name: 'Test User' } };
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
  const workspace = { workspaceId: 'A', activeWorkspaceId: 'A', workspaceName: 'Studio A', lifecycleState: 'active', permissions: { canManageBilling: true },
    workspaceMemberId: 'owner', role: 'owner', workspaceType: 'personal', isDefault: true };
  const directRequests: Array<{ body: Record<string, unknown>; expectedUserId: string | null; scopeHeader: string | null }> = [];
  const cancelRequests: string[] = [];
  const pollRequests: string[] = [];
  let orderSeq = 0;
  let failDirect = false;
  let offerChangedOnce = false;
  let cancelStatus: 'cancelled' | 'already_completed' = 'cancelled';
  let pollState: { paymentStatus: string; entitlementStatus: string } = { paymentStatus: 'awaiting_payment', entitlementStatus: 'pending' };
  let firstRechargeMaxUsd: number | undefined = 3000;
  let balanceUsd = '0';
  const opUuid = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === '127.0.0.1') return nativeFetch(req);
    if (url.hostname !== 'amr-api.open-design.ai') return new Response(null, { status: 404 });
    if (url.pathname === '/api/v1/workspaces') return Response.json({ items: [workspace] });
    if (url.pathname.endsWith('/current')) return Response.json(workspace);
    if (url.pathname.endsWith('/billing/snapshot')) return Response.json({
      ...workspace,
      ...(firstRechargeMaxUsd !== undefined ? { firstRechargeMaxUsd } : {}),
      wallet: { balanceUsd: '90' }, apiWallet: { enabled: true, balanceUsd }, plan: { tier: 'free' }, permissions: { canRecharge: true },
    });
    const cancelMatch = /^\/api\/v1\/workspaces\/[^/]+\/billing\/desktop-recharges\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelMatch) {
      cancelRequests.push(cancelMatch[1]!);
      return Response.json({ status: cancelStatus });
    }
    const statusMatch = /^\/api\/v1\/workspaces\/[^/]+\/billing\/desktop-recharges\/([^/]+)$/.exec(url.pathname);
    if (statusMatch && req.method === 'GET') {
      pollRequests.push(statusMatch[1]!);
      return Response.json({
        operation: {
          operationId: statusMatch[1]!,
          paymentStatus: pollState.paymentStatus,
          entitlementStatus: pollState.entitlementStatus,
        },
      });
    }
    if (url.pathname.endsWith('/billing/desktop-recharges') && req.method === 'POST') {
      const body = (await req.json()) as Record<string, unknown>;
      directRequests.push({
        body,
        expectedUserId: req.headers.get('x-expected-app-user-id'),
        scopeHeader: req.headers.get('x-opentv-account-scope'),
      });
      if (offerChangedOnce) {
        offerChangedOnce = false;
        firstRechargeMaxUsd = undefined;
        return Response.json({ error: 'offer_changed', actualBonusCents: 0 }, { status: 409 });
      }
      if (failDirect) return new Response(null, { status: 503 });
      orderSeq += 1;
      return Response.json({
        operation: { operationId: opUuid(orderSeq) },
        checkoutUrl: `https://checkout.stripe.com/c/pay/cs_test_${orderSeq}`,
      });
    }
    return new Response(null, { status: 404 });
  });
  const handle = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setRequestInterception(true);
  let holdConfig = true;
  let releaseConfig!: () => void;
  const configReady = new Promise<void>(resolve => { releaseConfig = resolve; });
  page.on('request', req => {
    const target = new URL(req.url());
    if (target.origin === url && target.pathname === '/api/pricing/go') {
      return void req.respond({ contentType: 'application/json', body: '[]' });
    }
    if (holdConfig && target.origin === url && target.pathname === '/api/pricing/config') {
      if (target.searchParams.get('locale') !== 'en-US') return void req.abort();
      void configReady.then(() => req.respond({
        contentType: 'application/json',
        body: JSON.stringify({ ...buildFallbackPricingConfig(), minCustomUsd: 15, firstTopUpBonusPercent: 60, copyOverrides: { title: 'CMS English' } }),
      }));
      return;
    }
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await page.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tv-wallet strong');
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  assert.ok(await page.$('[data-testid="nav-pricing"][aria-current="page"]'));
  assert.equal(await page.$('[data-testid="nav-usage"]'), null);
  assert.equal(await page.$('[data-testid="project-tab-bar"] .tv-balance'), null);
  assert.ok(await page.$('[data-testid="project-tab-bar"][data-sidebar-only]'));
  assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API Wallet · $0.00');
  assert.equal(await page.$eval('.tv-wallet button[aria-label="Refresh balance"]', el => el.textContent), '');
  assert.equal(await page.$eval('[data-testid="account-usage"]', el => el.textContent), 'Cloud Balance $90.00');
  const fieldValue = () => page.$eval('#tv-amount', input => (input as HTMLInputElement).value);
  assert.equal(await fieldValue(), '10');
  releaseConfig();
  await page.waitForFunction(() => document.querySelector('.tv-title h1')?.textContent === 'CMS English');
  assert.equal(await fieldValue(), '15');
  assert.match(await page.$eval('.tv-pricing > p', el => el.textContent ?? ''), /Get 60% extra/);
  assert.match(await page.$eval('.tv-packs .tv-bonus', el => el.textContent ?? ''), /\+\$12 /);
  assert.ok(await page.$$eval('.tv-packs .tv-bonus', bonuses => bonuses.every(bonus => {
    const price = bonus.closest('article')!.querySelector('h2')!.getBoundingClientRect();
    const label = bonus.getBoundingClientRect();
    return label.left >= price.right && label.top >= price.top && label.bottom <= price.bottom;
  })), 'Keep each bonus to the right of its price');
  const expiry = '.otv-icon-tooltip:popover-open';
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.tv-expiry').hover();
  await page.waitForSelector(expiry, { visible: true });
  assert.equal(await page.$eval(expiry, el => el.textContent), 'Paid funds never expire. Bonuses last 30 days.');
  await page.mouse.move(0, 0);
  await page.waitForSelector(expiry, { hidden: true });
  await page.keyboard.press('Tab');
  await page.focus('.tv-expiry');
  await page.waitForSelector(expiry, { visible: true });
  await page.keyboard.press('Escape');
  await page.waitForSelector(expiry, { hidden: true });
  for (const width of [1540, 960]) {
    await page.setViewport({ width, height: 850 });
    assert.ok(await page.$eval('.tv-custom', form => {
      const label = form.querySelector('label')!.getBoundingClientRect();
      const hint = form.querySelector('#tv-min')!.getBoundingClientRect();
      const field = form.querySelector('input')!.getBoundingClientRect();
      const action = form.querySelector('button')!.getBoundingClientRect();
      return hint.left > label.right && hint.top < label.bottom && hint.bottom < field.top &&
        label.bottom < field.top && label.bottom < action.top &&
        field.right < action.left && form.scrollWidth <= form.clientWidth;
    }), `Keep the bonus hint beside the custom amount label above the field and action at ${width}px`);
  }
  await page.focus('#tv-amount');
  await page.keyboard.press('Backspace');
  await page.type('#tv-amount', '2');
  assert.equal(await fieldValue(), '12');
  assert.match(await page.$eval('#tv-min', el => el.textContent ?? ''), /minimum \$15/);
  assert.ok(await page.$('.tv-custom .tv-pay:disabled'));
  await page.click('[data-testid="sidebar-user-btn"]');
  await page.click('[data-testid="locale-zh-btn"]');
  await page.waitForFunction(() => document.querySelector('.tv-title h1')?.textContent === '充值');
  assert.equal(await fieldValue(), '12');
  assert.equal(await page.$eval('.tv-wallet strong', el => el.textContent), 'API 钱包 · $0.00');
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.tv-title .tv-workspace'), null);
  assert.doesNotMatch(await page.$eval('.tv-pricing > p', el => el.textContent ?? ''), /永久有效|30 天/);
  assert.equal(await page.$eval('.tv-expiry', el => el.getAttribute('data-icon-tooltip')),
    '充值本金永久有效，赠金到账后 30 天内有效。');
  await (await page.$$('.tv-categories [role="tab"]'))[1].click();
  const videoPrices = await page.$$eval('.tv-rates tbody tr', rows =>
    rows.map(row => row.querySelector('td:last-child')?.textContent));
  assert.equal(videoPrices.length, 8);
  assert.ok(videoPrices.every(price => price?.endsWith(' / 条')));
  assert.deepEqual(videoPrices.slice(0, 2), ['$6.0264 / 条', '$0.6912 / 条']);
  assert.match(await page.$eval('.tv-rates tbody tr:nth-child(2) .tv-info', el => el.getAttribute('data-icon-tooltip') ?? ''), /720p · 5秒 · 有参考视频/);
  holdConfig = false;

  // Double-click creates only one direct Stripe Checkout order.
  await page.evaluate(() => {
    const button = document.querySelector<HTMLButtonElement>('.tv-packs .tv-pay')!;
    button.click();
    button.click();
  });
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_test_1');
  assert.equal(directRequests.length, 1);
  assert.equal(directRequests[0].expectedUserId, 'owner');
  assert.equal(directRequests[0].scopeHeader, null);
  assert.equal(directRequests[0].body.amountUsd, '20');
  assert.equal(directRequests[0].body.expectedBonusCents, 1000);
  assert.equal(directRequests[0].body.locale, 'zh-CN');
  assert.equal(directRequests[0].body.source, 'opentv');
  assert.equal(directRequests[0].body.entry, 'desktop_pricing');

  // Switching to $40 synchronously cancels the previous $20 order first.
  await page.evaluate(() => { delete document.documentElement.dataset.opened; });
  await page.click('.tv-packs article:nth-child(2) .tv-pay');
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_test_2');
  assert.deepEqual(cancelRequests, [opUuid(1)]);
  assert.equal(directRequests.length, 2);
  assert.equal(directRequests[1].body.amountUsd, '40');

  // Returning to foreground polls GET /api/billing/recharge/:opId, updates balance, and shows credited toast.
  balanceUsd = '60';
  pollState = { paymentStatus: 'paid', entitlementStatus: 'applied' };
  const otherTab = await browser.newPage();
  await otherTab.bringToFront();
  await page.bringToFront();
  await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent?.includes('$60'));
  await page.waitForSelector('.otv-toast[data-variant="success"]');
  assert.ok(pollRequests.includes(opUuid(2)));

  // Switching to $100 when previous order just completed returns already_paid -> refreshes balance without opening Stripe.
  await page.evaluate(() => { delete document.documentElement.dataset.opened; });
  pollState = { paymentStatus: 'awaiting_payment', entitlementStatus: 'pending' };
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_test_3');
  await page.evaluate(() => { delete document.documentElement.dataset.opened; });
  cancelStatus = 'already_completed';
  balanceUsd = '90';
  const countBeforeAlreadyPaid = directRequests.length;
  await page.click('.tv-packs article:nth-child(3) .tv-pay');
  await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent?.includes('$90'));
  assert.equal(directRequests.length, countBeforeAlreadyPaid);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.opened), undefined);
  cancelStatus = 'cancelled';

  // 409 offer_changed refreshes cards (removes first top-up bonus) and shows inline updated-offer alert.
  offerChangedOnce = true;
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForSelector('.tv-packs article:first-child .tv-checkout-error');
  assert.match(await page.$eval('.tv-packs article:first-child .tv-checkout-error', el => el.textContent ?? ''), /优惠已更新/);
  await page.waitForFunction(() => document.querySelector('.tv-packs .tv-bonus') === null);
  firstRechargeMaxUsd = 3000;

  workspace.activeWorkspaceId = 'B';
  await page.click('.tv-title .tv-refresh');
  await page.waitForSelector('.tv-packs .tv-pay:disabled');
  assert.match(await page.$eval('.tv-warning', el => el.textContent), /工作区已变更/);

  workspace.activeWorkspaceId = 'A';
  const web = await browser.newPage();
  web.setDefaultTimeout(8000);
  await web.setRequestInterception(true);
  let status: number | 'offline' | 'pending' = 0;
  const pending = Promise.withResolvers<void>();
  web.on('request', req => {
    if (new URL(req.url()).pathname === '/api/billing/recharge' && status) {
      if (status === 'offline') return void req.abort();
      if (status === 'pending') {
        void pending.promise.then(() => req.respond({ status: 429 }));
        return;
      }
      return void req.respond({ status });
    }
    if (req.url().startsWith(url) || req.url().startsWith('data:')) void req.continue();
    else void req.abort();
  });
  await web.goto(url + '/usage?lang=en');
  const refreshBalance = '[data-testid="usage-refresh-cloud-btn"]';
  await web.waitForSelector(refreshBalance, { visible: true });
  assert.equal(await web.$('[data-testid="project-tab-bar"] .tv-balance'), null);
  assert.equal(await web.$('[data-testid="usage-refresh-btn"]'), null);
  assert.ok(await web.$('.otv-usage-balance button[aria-label]'));
  await Promise.all([
    web.waitForResponse(response => response.url().includes('/account/status?refresh=true')),
    web.click(refreshBalance),
  ]);
  const sidebarBalance = '[data-testid="sidebar-user-btn"] [data-testid="account-usage"]';
  await web.waitForFunction(selector => document.querySelector(selector)?.textContent === 'Cloud Balance $90.00', {}, sidebarBalance);
  await web.click('[data-testid="sidebar-user-btn"]');
  await web.waitForFunction(() => document.querySelector('.otv-user-balances [data-testid="account-api-balance"]')?.textContent === '$90.00');
  assert.deepEqual(await web.$$eval('.otv-user-balances > *', rows => rows.map(row => row.textContent)),
    ['Cloud Balance', '$90.0000', 'API Balance', '$90.00']);
  await web.keyboard.press('Escape');
  await web.waitForSelector('.otv-user-popover', { hidden: true });
  for (const section of ['home', 'remake', 'projects', 'assets', 'mcp', 'plugins', 'featured', 'skills', 'academy', 'challenge', 'pricing']) {
    const link = '[data-testid="nav-' + section + '"]';
    await web.click(link);
    await web.waitForSelector(link + '[aria-current="page"]');
    assert.equal(await web.$eval('.otv-row1-right', el => el.textContent?.includes('$')), false, section);
    assert.equal(await web.$eval('[data-testid="project-tab-bar"]', el => el.hasAttribute('data-sidebar-only')), section !== 'home', section);
    assert.equal(await web.$eval(sidebarBalance, el => el.textContent), 'Cloud Balance $90.00', section);
  }
  await web.setViewport({ width: 680, height: 720 });
  assert.ok(await web.evaluate(() => document.querySelector('.otv-home-main')!.getBoundingClientRect().top >=
    document.querySelector('.otv-home-sidebar')!.getBoundingClientRect().bottom));
  await web.setViewport({ width: 1007, height: 706 });
  await web.goto(url + '/pricing?lang=en');
  // Signed-out pricing also enables these buttons. Wait for the reloaded wallet
  // before checking the signed-in popup flow, including the synchronous open.
  await web.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $90.00');
  const pay = '.tv-packs .tv-pay:not(:disabled)';
  async function clickWithPopup(blocked: boolean, selector = pay) {
    await web.waitForSelector(pay);
    return web.evaluate((selector, blocked) => {
      const log = document.documentElement.dataset;
      delete log.popup;
      window.open = (href, target) => {
        log.popup = String(href) + target;
        if (blocked) return null;
        return {
          document: document.implementation.createHTMLDocument(),
          location: { href, replace(link: string) { log.popup = link; } },
          close() { log.popup = 'closed'; },
        } as unknown as Window;
      };
      document.querySelector<HTMLButtonElement>(selector)!.click();
      return log.popup;
    }, selector, blocked);
  }
  const inline = '.tv-packs article:first-child .tv-checkout-error';
  const textOf = (selector: string) => web.$eval(selector, el => el.textContent);
  const directBeforePopup = directRequests.length;
  assert.equal(await clickWithPopup(true), 'about:blank_blank');
  await web.waitForSelector(inline);
  assert.match(await textOf(inline), /Allow pop-ups/);
  assert.equal(await web.$('.otv-toast'), null);
  await web.click(inline + ' button');
  await web.waitForSelector(inline, { hidden: true });
  assert.equal(directRequests.length, directBeforePopup);
  failDirect = true;
  assert.equal(await clickWithPopup(false), 'about:blank_blank');
  await web.waitForFunction(() => document.documentElement.dataset.popup === 'closed');
  await web.waitForSelector(inline);
  assert.match(await textOf(inline), /Top-up is temporarily unavailable/);
  assert.equal(await web.$('.otv-toast'), null);
  failDirect = false;
  assert.equal(await clickWithPopup(false), 'about:blank_blank');
  await web.waitForFunction(() => /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_\d+$/.test(document.documentElement.dataset.popup ?? ''));

  assert.equal(await web.$('.tv-checkout-error, .otv-toast'), null);
  for (const [code, message] of [[401, /session has expired/], [403, /workspace owner/], [409, /Workspace changed/]] as const) {
    status = code;
    await clickWithPopup(false);
    await web.waitForSelector('.tv-warning');
    assert.match(await textOf('.tv-warning'), message);
    assert.match(await textOf('.tv-wallet strong'), /—/);
    assert.equal(await textOf(sidebarBalance), 'Cloud Balance $90.00');
    assert.equal(await web.$('.tv-checkout-error, .otv-toast, .tv-pay:not(:disabled)'), null);
    await web.click('.tv-refresh');
    await web.waitForSelector(pay);
    assert.equal(await web.$('.tv-warning'), null);
  }
  status = 'pending';
  await clickWithPopup(false, '.tv-custom .tv-pay');
  await web.waitForSelector('.tv-custom .tv-pay[aria-busy=true]');
  assert.equal(await web.$('.tv-pay:enabled, .tv-packs [aria-busy=true]'), null);
  await web.waitForFunction(() => document.querySelector('#tv-amount')?.hasAttribute('readonly'));
  pending.resolve();
  await web.waitForSelector('.tv-custom .tv-checkout-error');
  assert.match(await textOf('.tv-custom .tv-checkout-error'), /Too many attempts/);
  assert.ok(await web.$eval('.tv-custom .tv-checkout-error', el => {
    const pay = el.closest('form')!.querySelector('.tv-pay')!.getBoundingClientRect();
    const notice = el.getBoundingClientRect();
    return notice.top >= pay.bottom && Math.abs(notice.right - pay.right) < 2;
  }));
  assert.equal(await web.$eval('#tv-amount', el => (el as HTMLInputElement).value), '10');
  await web.type('#tv-amount', '0');
  assert.equal(await web.$('.tv-checkout-error'), null);
  status = 'offline';
  await clickWithPopup(false);
  await web.waitForSelector(inline);
  assert.match(await textOf(inline), /connection/);
  assert.equal(await web.$('.otv-toast'), null);
  status = 0;

  const { project, canvas } = await handle.store.createProject({ name: 'Host pricing' });
  const canvasPath = `/projects/${project.id}/canvas/${canvas.id}`;
  await web.setViewport({ width: 1600, height: 900 });
  await web.goto(url + canvasPath);
  await web.locator('[data-testid="global-account-menu"] [data-testid="open-pricing-btn"]').click();
  await web.waitForSelector(pay);
  assert.equal(new URL(web.url()).pathname, '/pricing');

  await web.goto(url + canvasPath + '?hostChrome=1');
  await web.waitForSelector('[data-testid="canvas-sub-bar"]', { visible: true });
  assert.equal(await web.$('[data-testid="open-pricing-btn"]'), null);
  assert.equal(await web.$('.tv-balance'), null);
  assert.equal(new URL(web.url()).pathname, canvasPath);

  await page.bringToFront();
  await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(pay);
  const packs = [20, 40, 100, 200, 400];
  assert.deepEqual(await page.$$eval('.tv-packs article h2', headings => headings.map(h => h.textContent)),
    packs.map(amount => '$' + amount));
  const submissions: Array<Record<string, unknown>> = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname === '/api/billing/recharge' && req.method() === 'POST') {
      submissions.push(JSON.parse(req.postData()!));
    }
  });
  async function checkSelection(selector: string, amount: number) {
    assert.equal(await page.$eval(selector, el => el.textContent?.trim()), 'Top up $' + amount.toLocaleString('en-US'));
    await page.evaluate(() => { delete document.documentElement.dataset.opened; });
    await page.click(selector);
    await page.waitForFunction(() => /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_\d+$/.test(document.documentElement.dataset.opened ?? ''));
    const submitted = submissions.splice(0);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].workspaceId, 'A');
    assert.equal(submitted[0].amountUsd, amount);
    assert.equal(typeof submitted[0].clientOperationId, 'string');
  }
  async function enterAmount(value: string) {
    await page.$eval('#tv-amount', input => (input as HTMLInputElement).select());
    if (value) await page.type('#tv-amount', value);
    else await page.keyboard.press('Backspace');
  }
  const beforeInvalid = directRequests.length;
  for (const value of ['', '9', '-10', '10.5', '1e3', '1000x', '90071992547410']) {
    await enterAmount(value);
    assert.equal(await page.$eval('#tv-amount', input => input.getAttribute('aria-invalid')), 'true', value);
    assert.ok(await page.$('.tv-custom .tv-pay:disabled'), value);
    assert.equal(await page.$eval('.tv-custom .tv-pay', el => el.textContent?.trim()), 'Top up');
    assert.ok(await page.$('.tv-sales[data-large="false"]'), value);
    await page.keyboard.press('Enter');
    await page.$eval('form.tv-custom', form => (form as HTMLFormElement).requestSubmit());
  }
  const salesBackground = () => page.$eval('.tv-sales', el => getComputedStyle(el).backgroundColor);
  await enterAmount('999');
  const normal = await salesBackground();
  await enterAmount('1000');
  assert.ok(await page.$('.tv-sales[data-large="true"]'));
  assert.notEqual(await salesBackground(), normal);
  await enterAmount('999');
  assert.ok(await page.$('.tv-sales[data-large="false"]'));
  assert.equal(await salesBackground(), normal);
  assert.ok(await page.$('.tv-custom .tv-pay:not(:disabled)'));
  assert.deepEqual(submissions, []);
  assert.equal(directRequests.length, beforeInvalid);
  for (const amount of [10, 123, 999, 1000, 3000]) {
    await enterAmount(String(amount));
    await checkSelection('.tv-custom .tv-pay', amount);
  }
  for (const [index, amount] of packs.entries()) {
    await checkSelection(`.tv-packs article:nth-child(${index + 1}) .tv-pay`, amount);
  }
});

test('Pricing stashes pending amount while signed out and resumes in native or web mode, and honors console checkoutMode', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-pricing-resume-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const handle = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });

  // 1. Native desktop mode: signed-out click stashes $40 -> login finishes -> waits for pricing CMS -> auto-resumes with CMS bonus.
  const desktopPage = await browser.newPage();
  desktopPage.setDefaultTimeout(8000);
  await desktopPage.setRequestInterception(true);
  let desktopSignedIn = false;
  let desktopCmsResolved = false;
  const releaseDesktopCms = Promise.withResolvers<void>();
  t.after(() => releaseDesktopCms.resolve());
  const desktopRecharges: Array<Record<string, unknown>> = [];
  desktopPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') {
      void releaseDesktopCms.promise.then(() => {
        desktopCmsResolved = true;
        return respond({ ...buildFallbackPricingConfig('off', 'en'), firstTopUpBonusPercent: 60 });
      }).catch(() => {
        // fail-open: ignore intercepted request cleanup if the test exits early.
      });
      return;
    }
    if (target.pathname === '/api/account/status') {
      return void respond({
        account: desktopSignedIn
          ? { signedIn: true, workspaceId: 'A', accountScope: 'scope-1' }
          : { signedIn: false, connectorInstalled: true },
      });
    }
    if (target.pathname === '/api/account/login') {
      desktopSignedIn = true;
      return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-1' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({
        workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true,
        firstTopUp: true, firstRechargeMaxUsd: 3000,
      });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      desktopRecharges.push(JSON.parse(req.postData()!));
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555599',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_resumed_native',
      });
    }
    void req.continue();
  });
  await desktopPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await desktopPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await desktopPage.waitForSelector('.tv-packs article:nth-child(2) .tv-pay:not(:disabled)');
  await desktopPage.click('.tv-packs article:nth-child(2) .tv-pay');
  await desktopPage.waitForSelector('.tv-wallet strong');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(desktopCmsResolved, false);
  assert.equal(desktopRecharges.length, 0);
  releaseDesktopCms.resolve();
  await desktopPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_resumed_native');
  assert.equal(desktopRecharges.length, 1);
  assert.equal(desktopRecharges[0].amountUsd, 40);
  assert.equal(desktopRecharges[0].expectedBonusCents, 2400);

  // 2. Pure web mode: signed-out custom $75 click -> login finishes -> shows one-click resume banner -> click opens Stripe;
  //    also verify console checkoutMode renders "Open top-up window" and opens AMR intent.
  const webPage = await browser.newPage();
  webPage.setDefaultTimeout(8000);
  await webPage.setRequestInterception(true);
  let webSignedIn = false;
  let webMode: 'direct' | 'console' = 'direct';
  const webRecharges: Array<Record<string, unknown>> = [];
  webPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') {
      return void respond({ ...buildFallbackPricingConfig('off', 'en'), checkoutMode: webMode });
    }
    if (target.pathname === '/api/account/status') {
      return void respond({
        account: webSignedIn
          ? { signedIn: true, workspaceId: 'A', accountScope: 'scope-web' }
          : { signedIn: false, connectorInstalled: true },
      });
    }
    if (target.pathname === '/api/account/login') {
      webSignedIn = true;
      return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-web' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({
        workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true,
        firstTopUp: true, firstRechargeMaxUsd: 3000,
      });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      webRecharges.push(JSON.parse(req.postData()!));
      if (webMode === 'console') {
        return void respond({ mode: 'intent', intentId: 'console-fallback-id' });
      }
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555598',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_resumed_web',
      });
    }
    void req.continue();
  });
  await webPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await webPage.waitForSelector('.tv-custom .tv-pay:not(:disabled)');
  await webPage.$eval('#tv-amount', input => (input as HTMLInputElement).select());
  await webPage.type('#tv-amount', '75');
  await webPage.click('.tv-custom .tv-pay');
  await webPage.waitForSelector('[data-testid="pricing-resume-banner"]');
  assert.equal(await webPage.$eval('#tv-amount', input => (input as HTMLInputElement).value), '75');
  assert.match(await webPage.$eval('[data-testid="pricing-resume-banner"]', el => el.textContent ?? ''), /Continue to pay \$75/);
  assert.equal(webRecharges.length, 0);
  await webPage.evaluate(() => {
    const log = document.documentElement.dataset;
    window.open = (href) => ({
      document: document.implementation.createHTMLDocument(),
      location: { href, replace(link: string) { log.popup = link; } },
      close() { log.popup = 'closed'; },
    } as unknown as Window);
  });
  await webPage.click('[data-testid="pricing-resume-banner"] button');
  await webPage.waitForFunction(() => document.documentElement.dataset.popup === 'https://checkout.stripe.com/c/pay/cs_resumed_web');
  assert.equal(webRecharges.length, 1);
  assert.equal(webRecharges[0].amountUsd, 75);
  assert.equal(webRecharges[0].expectedBonusCents, 3750);
  assert.equal(await webPage.$('[data-testid="pricing-resume-banner"]'), null);

  // Switch Prism checkoutMode to console -> button copy switches to "Open top-up window" and opens AMR intent URL.
  webMode = 'console';
  await webPage.reload({ waitUntil: 'domcontentloaded' });
  await webPage.waitForSelector('.tv-wallet strong');
  await webPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  await webPage.waitForFunction(() => document.querySelector('.tv-packs .tv-pay')?.textContent?.trim() === 'Open top-up window');
  assert.equal(await webPage.$eval('.tv-packs .tv-pay', el => el.textContent?.trim()), 'Open top-up window');
  assert.equal(await webPage.$eval('.tv-custom .tv-pay', el => el.textContent?.trim()), 'Open top-up window');
  await webPage.evaluate(() => {
    const log = document.documentElement.dataset;
    delete log.popup;
    window.open = (href) => ({
      document: document.implementation.createHTMLDocument(),
      location: { href, replace(link: string) { log.popup = link; } },
      close() { log.popup = 'closed'; },
    } as unknown as Window);
  });
  await webPage.click('.tv-packs .tv-pay');
  await webPage.waitForFunction(() => document.documentElement.dataset.popup === 'https://open-design.ai/cloud/login?intentId=console-fallback-id');

  // 3. Direct checkout return polling: expired stops on 1st poll; awaiting_payment stops silently at 60s cap (no toast);
  //    paid+pending or status 503 error shows delayed-credit info toast at 60s cap.
  const pollPage = await browser.newPage();
  pollPage.setDefaultTimeout(8000);
  await pollPage.setRequestInterception(true);
  let pollPaymentStatus: 'awaiting_payment' | 'expired' | 'paid' | 'error_503' = 'expired';
  let statusPollCount = 0;
  let checkoutCount = 0;
  pollPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-poll' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      checkoutCount += 1;
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555577',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_poll_test',
      });
    }
    if (target.pathname === '/api/billing/recharge/11111111-2222-4333-8444-555555555577' && req.method() === 'GET') {
      statusPollCount += 1;
      if (pollPaymentStatus === 'error_503') {
        return void respond({ error: 'wallet_unavailable' }, 503);
      }
      return void respond({
        operationId: '11111111-2222-4333-8444-555555555577',
        paymentStatus: pollPaymentStatus,
        entitlementStatus: 'pending',
      });
    }
    void req.continue();
  });
  await pollPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
    // Compress the 5s/15s/30s/60s checkout polling delays,
    // without accelerating the 4200ms info toast auto-dismiss timer.
    const realDateNow = Date.now.bind(Date);
    let virtualOffset = 0;
    Date.now = () => realDateNow() + virtualOffset;
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const ms = typeof delay === 'number' ? delay : 0;
      // After the last response, balance polling returns to its normal five-minute interval.
      if (ms === 5 * 60_000) document.documentElement.dataset.balancePolling = 'regular';
      if (ms >= 4_300 && ms <= 60_000) {
        return realSetTimeout(() => {
          virtualOffset += ms;
          if (typeof fn === 'function') fn(...args);
        }, 15);
      }
      return realSetTimeout(fn, delay, ...args);
    }) as typeof window.setTimeout;
  });
  await pollPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await pollPage.waitForSelector('.tv-wallet strong');
  await pollPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');

  async function returnFromCheckout() {
    await webPage.bringToFront();
    await pollPage.evaluate(() => { delete document.documentElement.dataset.balancePolling; });
    await pollPage.bringToFront();
    await pollPage.waitForFunction(() => document.documentElement.dataset.balancePolling === 'regular');
  }

  // Expired order stops polling on first check with no toast.
  await pollPage.click('.tv-packs .tv-pay');
  await pollPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_poll_test');
  await returnFromCheckout();
  assert.equal(statusPollCount, 1);
  assert.equal(await pollPage.$('.otv-toast'), null);

  // Unpaid awaiting_payment order (user closed Stripe without paying) completes 5 checks and ends silently with NO toast.
  pollPaymentStatus = 'awaiting_payment';
  statusPollCount = 0;
  await pollPage.evaluate(() => { delete document.documentElement.dataset.opened; });
  await pollPage.click('.tv-packs .tv-pay');
  await pollPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_poll_test');
  await returnFromCheckout();
  assert.equal(statusPollCount, 5); // immediate on focus + 5s + 15s + 30s + 60s
  assert.equal(await pollPage.$('.otv-toast'), null);

  // Paid-but-pending order completes 5 checks and shows delayed-credit info toast at 60s cap.
  pollPaymentStatus = 'paid';
  statusPollCount = 0;
  await pollPage.evaluate(() => { delete document.documentElement.dataset.opened; });
  await pollPage.click('.tv-packs .tv-pay');
  await pollPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_poll_test');
  await returnFromCheckout();
  await pollPage.waitForFunction(() =>
    /Payment is being confirmed/.test(document.querySelector('.otv-toast[data-variant="info"]')?.textContent ?? ''));
  assert.equal(statusPollCount, 5);

  // Uncertain status (503 poll errors) also shows delayed-credit info toast at 60s cap.
  await pollPage.evaluate(() => {
    document.querySelector<HTMLButtonElement>('.otv-toast button')?.click();
    delete document.documentElement.dataset.opened;
  });
  pollPaymentStatus = 'error_503';
  statusPollCount = 0;
  await pollPage.click('.tv-packs .tv-pay');
  await pollPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_poll_test');
  await returnFromCheckout();
  await pollPage.waitForFunction(() =>
    /Payment is being confirmed/.test(document.querySelector('.otv-toast[data-variant="info"]')?.textContent ?? ''));
  assert.equal(statusPollCount, 5);
  assert.equal(checkoutCount, 4);
  assert.equal(desktopRecharges.length, 1);
  assert.equal(webRecharges.length, 2); // One direct checkout and one console intent.
});

test('Pricing preserves idempotency across failed amount switches, clears cancelled async login stashes, and recovers from order_conflict / 502', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-pricing-edge-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const handle = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });

  // Part A: Amount-switch failure idempotency & order_conflict / 502 recovery.
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setRequestInterception(true);
  const posts: Array<Record<string, unknown>> = [];
  let mode: 'ok_20' | 'fail_503' | 'order_conflict' | 'transient_502' | 'fail_502' | 'ok_next' = 'ok_20';
  const OP_20 = '11111111-2222-4333-8444-555555555520';
  const OP_NEXT = '11111111-2222-4333-8444-555555555521';
  page.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-edge' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      posts.push(JSON.parse(req.postData()!));
      if (mode === 'ok_20') {
        return void respond({ mode: 'direct', operationId: OP_20, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_20' });
      }
      if (mode === 'fail_503') return void respond({ error: 'wallet_unavailable' }, 503);
      if (mode === 'order_conflict') return void respond({ error: 'order_conflict' }, 409);
      if (mode === 'transient_502') return void respond({ error: 'wallet_unavailable' }, 502);
      if (mode === 'fail_502') return void respond({ error: 'invalid_checkout_url' }, 502);
      return void respond({ mode: 'direct', operationId: OP_NEXT, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_next' });
    }
    void req.continue();
  });
  await page.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tv-wallet strong');
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');

  // 1. Start $20 -> gets OP_20 and cid20.
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_20');
  const cid20 = posts[0].clientOperationId;

  // 2. Switch to $100 -> 503 failure -> retry $100 must reuse the exact same cid100 and still pass previousOperationId=OP_20.
  mode = 'fail_503';
  await page.click('.tv-packs article:nth-child(3) .tv-pay');
  await page.waitForSelector('.tv-packs article:nth-child(3) .tv-checkout-error');
  const cid100First = posts[1].clientOperationId;
  assert.equal(posts[1].previousOperationId, OP_20);
  await page.click('.tv-packs article:nth-child(3) .tv-pay');
  await page.waitForFunction(() => document.querySelectorAll('.tv-packs article:nth-child(3) .tv-checkout-error').length === 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(posts.length, 3);
  assert.equal(posts[2].clientOperationId, cid100First);
  assert.equal(posts[2].previousOperationId, OP_20);

  // 3. Switch back to $20 after failed $100 attempt -> must NOT reuse cancelled cid20, and still pass previousOperationId=OP_20.
  mode = 'ok_next';
  await page.evaluate(() => { delete document.documentElement.dataset.opened; });
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_next');
  assert.equal(posts.length, 4);
  assert.notEqual(posts[3].clientOperationId, cid20);
  assert.equal(posts[3].previousOperationId, OP_20);

  // 4. 409 order_conflict must NOT lock page with workspaceChanged warning and must allow fresh retry.
  mode = 'order_conflict';
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForSelector('.tv-packs article:nth-child(1) .tv-checkout-error');
  assert.equal(await page.$('.tv-warning'), null);
  assert.ok(await page.$('.tv-packs article:nth-child(1) .tv-pay:not(:disabled)'));
  const cidConflict = posts[4].clientOperationId;

  // 5. Transient 502 (wallet_unavailable) preserves clientOperationId on retry, while terminal 502 (invalid_checkout_url) clears it.
  mode = 'transient_502';
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForSelector('.tv-packs article:nth-child(1) .tv-checkout-error');
  const cidTransient502 = posts[5].clientOperationId;
  assert.notEqual(cidTransient502, cidConflict);
  mode = 'fail_502';
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForFunction(() => document.querySelectorAll('.tv-packs article:nth-child(1) .tv-checkout-error').length === 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(posts[6].clientOperationId, cidTransient502);
  mode = 'ok_next';
  await page.evaluate(() => { delete document.documentElement.dataset.opened; });
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_next');
  assert.notEqual(posts[7].clientOperationId, cidTransient502);

  // Part B: Cancelled async login must clear pendingRecharge so a later unrelated login never hijacks into checkout.
  const asyncPage = await browser.newPage();
  asyncPage.setDefaultTimeout(8000);
  await asyncPage.setRequestInterception(true);
  let accountState: 'signed_out' | 'pending' | 'signed_in' = 'signed_out';
  let asyncRechargeCount = 0;
  asyncPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      if (accountState === 'signed_in') {
        return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-later' } });
      }
      if (accountState === 'pending') {
        return void respond({ account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-1' } });
      }
      return void respond({ account: { signedIn: false, connectorInstalled: true } });
    }
    if (target.pathname === '/api/account/login') {
      accountState = 'pending';
      return void respond({ account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-1' } });
    }
    if (target.pathname === '/api/account/login/cancel') {
      accountState = 'signed_out';
      return void respond({ ok: true });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      asyncRechargeCount += 1;
      return void respond({ mode: 'direct', operationId: OP_NEXT, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_hijack' });
    }
    void req.continue();
  });
  await asyncPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await asyncPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await asyncPage.waitForSelector('.tv-packs article:nth-child(2) .tv-pay:not(:disabled)');
  await asyncPage.click('.tv-packs article:nth-child(2) .tv-pay');
  await asyncPage.waitForSelector('[data-testid="login-notice"][data-state="pending"]');
  // Cancel the async login via the notice cancel button.
  await asyncPage.click('[data-testid="login-notice"] button');
  await asyncPage.waitForSelector('[data-testid="login-notice"][data-state="cancelled"]');
  // Later the user signs in separately (returning focus picks up signed_in).
  accountState = 'signed_in';
  await page.bringToFront();
  await asyncPage.bringToFront();
  await asyncPage.waitForSelector('.tv-wallet strong');
  await asyncPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(asyncRechargeCount, 0);
  assert.equal(await asyncPage.evaluate(() => document.documentElement.dataset.opened), undefined);
  assert.equal(await asyncPage.$('[data-testid="pricing-resume-banner"]'), null);
});

test('Pricing distinguishes 409 account_changed from workspace_changed and avoids false credited toast on uncredited already_paid', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-pricing-r1fix-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const handle = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });

  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setRequestInterception(true);
  const OP_PREV = '11111111-2222-4333-8444-555555555561';
  let balanceCents = 0;
  let balanceError: 'account_changed' | 'workspace_changed' | null = null;
  let rechargeMode: 'direct' | 'already_paid_pending' | 'account_changed' | 'workspace_changed' = 'direct';
  let pollCount = 0;
  const allowSettle = Promise.withResolvers<void>();
  t.after(() => allowSettle.resolve());
  page.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-r1' } });
    }
    if (target.pathname === '/api/billing/balance') {
      if (balanceError) return void respond({ error: balanceError }, 409);
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      if (rechargeMode === 'direct') {
        return void respond({ mode: 'direct', operationId: OP_PREV, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_prev' });
      }
      if (rechargeMode === 'already_paid_pending') {
        // Unrelated +$0.01 wallet bump while order is still paid/not_started must NOT trigger false credited toast (OPEND-7764).
        balanceCents = 1001;
        return void respond({ mode: 'already_paid', operationId: OP_PREV, paymentStatus: 'paid', entitlementStatus: 'not_started' });
      }
      return void respond({ error: rechargeMode }, 409);
    }
    if (target.pathname === `/api/billing/recharge/${OP_PREV}` && req.method() === 'GET') {
      pollCount += 1;
      if (pollCount === 1) {
        return void respond({ operationId: OP_PREV, paymentStatus: 'paid', entitlementStatus: 'not_started' });
      }
      if (pollCount === 2) {
        // Hold the second poll until info-toast assertions finish so fast test timers cannot
        // advance past the 60s window or prematurely replace the info toast on slow runners.
        void allowSettle.promise.then(() => {
          balanceCents = 3001;
          return respond({ operationId: OP_PREV, paymentStatus: 'paid', entitlementStatus: 'applied' });
        }).catch(() => {
          // fail-open: ignore intercepted request cleanup if the test exits early.
        });
        return;
      }
      balanceCents = 3001;
      return void respond({ operationId: OP_PREV, paymentStatus: 'paid', entitlementStatus: 'applied' });
    }
    void req.continue();
  });
  await page.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
    // Compress 5s/15s/30s/60s checkout polling delays without accelerating the 4200ms info toast auto-dismiss timer.
    const realDateNow = Date.now.bind(Date);
    let virtualOffset = 0;
    Date.now = () => realDateNow() + virtualOffset;
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const ms = typeof delay === 'number' ? delay : 0;
      if (ms >= 4_300 && ms <= 60_000) {
        return realSetTimeout(() => {
          virtualOffset += ms;
          if (typeof fn === 'function') fn(...args);
        }, 25);
      }
      return realSetTimeout(fn, delay, ...args);
    }) as typeof window.setTimeout;
  });

  await page.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tv-wallet strong');
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');

  // C16 + OPEND-7764: start $20 -> switch to $40 -> already_paid with paid/not_started even when balance
  // independently rises $10.00 -> $10.01 -> must show info toast (NOT success toast), update balance display,
  // keep polling OP_PREV, then show success toast only once entitlementStatus=applied.
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_prev');
  await page.evaluate(() => { delete document.documentElement.dataset.opened; });
  rechargeMode = 'already_paid_pending';
  await page.click('.tv-packs article:nth-child(2) .tv-pay');
  await page.waitForFunction(() =>
    /Payment is being confirmed/.test(document.querySelector('.otv-toast[data-variant="info"]')?.textContent ?? ''));
  assert.equal(await page.$('.otv-toast[data-variant="success"]'), null);
  await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent?.includes('$10.01'));
  assert.equal(await page.evaluate(() => document.documentElement.dataset.opened), undefined);
  // Release gated polling so poll #2 settles paid+applied automatically without blur/focus.
  allowSettle.resolve();
  await page.waitForSelector('.otv-toast[data-variant="success"]');
  await page.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent?.includes('$30.01'));
  assert.ok(pollCount >= 2);

  // C25: 409 account_changed from POST /billing/recharge shows distinct account-changed warning (NOT Workspace changed).
  rechargeMode = 'account_changed';
  await page.click('.tv-packs article:nth-child(1) .tv-pay');
  await page.waitForSelector('.tv-warning');
  assert.match(await page.$eval('.tv-warning', el => el.textContent ?? ''), /account changed/i);
  assert.doesNotMatch(await page.$eval('.tv-warning', el => el.textContent ?? ''), /workspace changed/i);
  assert.match(await page.$eval('.tv-wallet strong', el => el.textContent ?? ''), /—/);
  assert.equal(await page.$('.tv-pay:not(:disabled)'), null);

  // Refreshing recovers when /billing/balance succeeds, and 409 account_changed on /billing/balance also shows accountChanged.
  balanceError = null;
  await page.click('.tv-refresh');
  await page.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  assert.equal(await page.$('.tv-warning'), null);

  balanceError = 'account_changed';
  await page.click('.tv-refresh');
  await page.waitForSelector('.tv-warning');
  assert.match(await page.$eval('.tv-warning', el => el.textContent ?? ''), /account changed/i);
  assert.doesNotMatch(await page.$eval('.tv-warning', el => el.textContent ?? ''), /workspace changed/i);
});

test('Pricing applies 409 offer_changed actualBonusCents while still eligible and clears pending desktop resume on leaving /pricing', async t => {
  const executablePath = resolveChrome();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires Chrome and npm run build');
  }
  resetPricingCmsCache();
  const home = await mkdtemp(path.join(os.tmpdir(), 'tv-pricing-offer-leave-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off',
  });
  const handle = await createServer({
    port: 0, host: '127.0.0.1', projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'tv.json'),
    templatesPath: path.join(home, 'templates.json'), webDistDir, enableWatcher: false, writeRuntimeState: false,
  });
  fixture.trackStudio(handle);
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });

  // 1. Blocking 2: still first-topup eligible, backend bonus dropped 50% -> 25% ($10 -> $5).
  //    First click sends expectedBonusCents=1000 -> 409 offer_changed actualBonusCents=500 ->
  //    UI refreshes pricing config & updates $20 card bonus to +$5 -> second click sends 500 -> 200 OK.
  const offerPage = await browser.newPage();
  offerPage.setDefaultTimeout(8000);
  await offerPage.setRequestInterception(true);
  const configRefreshQueries: string[] = [];
  const rechargePosts: Array<Record<string, unknown>> = [];
  offerPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown, status = 200) =>
      req.respond({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') {
      configRefreshQueries.push(target.search);
      // Even if Prism still lags at 50%, actualBonusCents=500 breaks the 409 loop on retry.
      return void respond({ ...buildFallbackPricingConfig('off', 'en'), firstTopUpBonusPercent: 50 });
    }
    if (target.pathname === '/api/account/status') {
      return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-offer' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({
        workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true,
        firstTopUp: true, firstRechargeMaxUsd: 3000,
      });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      const body = JSON.parse(req.postData()!) as Record<string, unknown>;
      rechargePosts.push(body);
      if (body.expectedBonusCents !== 500) {
        return void respond({ error: 'offer_changed', actualBonusCents: 500 }, 409);
      }
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555588',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_offer_retry_ok',
      });
    }
    void req.continue();
  });
  await offerPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await offerPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await offerPage.waitForSelector('.tv-packs article:first-child .tv-pay:not(:disabled)');
  assert.match(await offerPage.$eval('.tv-packs article:first-child .tv-bonus', el => el.textContent ?? ''), /\+\$10 /);

  await offerPage.click('.tv-packs article:first-child .tv-pay');
  await offerPage.waitForSelector('.tv-packs article:first-child .tv-checkout-error');
  await offerPage.waitForFunction(() =>
    (document.querySelector('.tv-packs article:first-child .tv-bonus')?.textContent ?? '').includes('+$5 '));
  assert.ok(configRefreshQueries.some(q => q.includes('refresh=true')));
  assert.equal(rechargePosts.length, 1);
  assert.equal(rechargePosts[0].expectedBonusCents, 1000);

  await offerPage.click('.tv-packs article:first-child .tv-pay');
  await offerPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_offer_retry_ok');
  assert.equal(rechargePosts.length, 2);
  assert.equal(rechargePosts[1].expectedBonusCents, 500);

  // 2. Should fix 5: leaving /pricing clears stashed desktop pendingRecharge so returning after login never auto-opens Stripe.
  const leavePage = await browser.newPage();
  leavePage.setDefaultTimeout(8000);
  await leavePage.setRequestInterception(true);
  let leaveState: 'signed_out' | 'pending' | 'signed_in' = 'signed_out';
  let unexpectedRecharges = 0;
  leavePage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      if (leaveState === 'signed_in') {
        return void respond({ account: { signedIn: true, workspaceId: 'A', accountScope: 'scope-leave' } });
      }
      if (leaveState === 'pending') {
        return void respond({ account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-leave' } });
      }
      return void respond({ account: { signedIn: false, connectorInstalled: true } });
    }
    if (target.pathname === '/api/account/login') {
      leaveState = 'pending';
      return void respond({ account: { signedIn: false, connectorInstalled: true, loginPending: true, loginId: 'login-leave' } });
    }
    if (target.pathname === '/api/billing/balance') {
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: 0, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      unexpectedRecharges += 1;
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555589',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_should_not_open',
      });
    }
    void req.continue();
  });
  await leavePage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await leavePage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await leavePage.waitForSelector('.tv-packs article:nth-child(2) .tv-pay:not(:disabled)');
  await leavePage.click('.tv-packs article:nth-child(2) .tv-pay');
  await leavePage.waitForSelector('[data-testid="login-notice"][data-state="pending"]');
  // Leave /pricing to /home -> unmount clears pendingRecharge.
  await leavePage.click('[data-testid="nav-home"]');
  await leavePage.waitForSelector('[data-testid="nav-home"][aria-current="page"]');
  // Login finishes while elsewhere, then user navigates back to /pricing.
  leaveState = 'signed_in';
  await offerPage.bringToFront();
  await leavePage.bringToFront();
  await leavePage.click('[data-testid="nav-pricing"]');
  await leavePage.waitForSelector('.tv-wallet strong');
  await leavePage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(unexpectedRecharges, 0);
  assert.equal(await leavePage.evaluate(() => document.documentElement.dataset.opened), undefined);

  // 3. QA Bug #1: crediting API wallet ($0 -> $60) also refreshes sidebar Cloud Balance ($0.6978 -> $60.6978).
  const syncPage = await browser.newPage();
  syncPage.setDefaultTimeout(8000);
  await syncPage.setRequestInterception(true);
  let syncedApiCents = 0;
  let syncedCloudUsd = 0.6978;
  let syncedPaid = false;
  let manualReconcilePending = false;
  let accountRefreshCalls = 0;
  syncPage.on('request', req => {
    const target = new URL(req.url());
    const respond = (data: unknown) => req.respond({ contentType: 'application/json', body: JSON.stringify(data) });
    if (target.origin !== url && target.protocol !== 'data:') return void req.abort();
    if (target.pathname === '/api/pricing/go') return void respond([]);
    if (target.pathname === '/api/models') return void respond({ models: [] });
    if (target.pathname === '/api/pricing/config') return void respond(buildFallbackPricingConfig('off', 'en'));
    if (target.pathname === '/api/account/status') {
      if (target.searchParams.get('refresh') === 'true') accountRefreshCalls += 1;
      return void respond({
        account: {
          signedIn: true,
          workspaceId: 'A',
          accountScope: 'scope-sync',
          plan: 'go',
          billing: { balanceUsd: syncedCloudUsd, planTier: 'go', totalAvailableCreditsUsd: syncedCloudUsd },
        },
      });
    }
    if (target.pathname === '/api/billing/balance') {
      // Simulate server-side reconcilePendingRecharge crediting balance during /api/billing/balance.
      if (manualReconcilePending) {
        manualReconcilePending = false;
        syncedApiCents = 10000;
        syncedCloudUsd = 100.6978;
      }
      return void respond({ workspaceId: 'A', workspaceName: 'Studio A', balanceCents: syncedApiCents, canRecharge: true });
    }
    if (target.pathname === '/api/billing/recharge' && req.method() === 'POST') {
      return void respond({
        mode: 'direct',
        operationId: '11111111-2222-4333-8444-555555555591',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_sync_balance',
      });
    }
    if (target.pathname === '/api/billing/recharge/11111111-2222-4333-8444-555555555591' && req.method() === 'GET') {
      return void respond({
        operationId: '11111111-2222-4333-8444-555555555591',
        paymentStatus: syncedPaid ? 'paid' : 'awaiting_payment',
        entitlementStatus: syncedPaid ? 'applied' : 'pending',
      });
    }
    void req.continue();
  });
  await syncPage.evaluateOnNewDocument(() => {
    Object.assign(window, { __OPENTV_DESKTOP__: {
      platform: 'darwin',
      openExternal: async (link: string) => {
        document.documentElement.dataset.opened = link;
        return { ok: true };
      },
    } });
  });
  await syncPage.goto(url + '/pricing?lang=en', { waitUntil: 'domcontentloaded' });
  await syncPage.waitForSelector('.tv-wallet strong');
  await syncPage.waitForSelector('.tv-packs .tv-pay:not(:disabled)');
  const sidebarUsage = '[data-testid="sidebar-user-btn"] [data-testid="account-usage"]';
  await syncPage.waitForFunction(sel => document.querySelector(sel)?.textContent === 'Cloud Balance $0.6978', {}, sidebarUsage);
  assert.equal(await syncPage.$eval('.tv-wallet strong', el => el.textContent), 'API Wallet · $0.00');

  await syncPage.click('.tv-packs article:nth-child(2) .tv-pay');
  await syncPage.waitForFunction(() => document.documentElement.dataset.opened === 'https://checkout.stripe.com/c/pay/cs_sync_balance');
  syncedApiCents = 6000;
  syncedCloudUsd = 60.6978;
  syncedPaid = true;
  await leavePage.bringToFront();
  await syncPage.bringToFront();
  await syncPage.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $60.00');
  await syncPage.waitForFunction(sel => document.querySelector(sel)?.textContent === 'Cloud Balance $60.6978', {}, sidebarUsage);
  await syncPage.click('[data-testid="sidebar-user-btn"]');
  await syncPage.waitForFunction(() =>
    document.querySelector('[data-testid="account-cloud-balance"]')?.textContent === '$60.6978' &&
    document.querySelector('[data-testid="account-api-balance"]')?.textContent === '$60.00');
  assert.ok(accountRefreshCalls >= 1);

  // Manual Refresh must reconcile /api/billing/balance before syncing sidebar Cloud Balance (no leading-edge throttle drop).
  manualReconcilePending = true;
  await syncPage.click('.tv-wallet button');
  await syncPage.waitForFunction(() => document.querySelector('.tv-wallet strong')?.textContent === 'API Wallet · $100.00');
  await syncPage.waitForFunction(sel => document.querySelector(sel)?.textContent === 'Cloud Balance $100.6978', {}, sidebarUsage);
});
