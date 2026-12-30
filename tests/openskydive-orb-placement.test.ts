import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Page } from 'puppeteer-core';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { createServer } from '../server/index.ts';
import { computeOrbBaseRect, computeOrbOffset, parseOrbOffset, type OrbRect } from '../web/src/components/voice/orbPlacement.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');


const rect = (left: number, top: number, width: number, height: number): OrbRect => ({
  left, top, right: left + width, bottom: top + height,
});

describe('OpenSkydive compact orb default placement', () => {
  it('stays at the default dock when nothing is underneath', () => {
    assert.deepEqual(
      computeOrbOffset({ base: rect(1386, 810, 38, 38), obstacles: [rect(0, 0, 200, 40)] }),
      { dx: 0, dy: 0 },
    );
  });

  it('steps out of a side panel instead of sliding up over its content', () => {
    // 1440x920 canvas with the Agent panel open: composer box and its textarea under the dock.
    const composer = rect(1107, 815, 314, 85);
    const textarea = rect(1118, 820, 290, 40);
    const separator = rect(1088, 116, 6, 796);
    const offset = computeOrbOffset({ base: rect(1386, 810, 38, 38), obstacles: [composer, textarea, separator] });
    assert.equal(offset.dy, 0);
    assert.ok(1386 - offset.dx + 38 + 8 <= separator.left, `orb should clear the panel (dx=${offset.dx})`);
  });

  it('moves up when the whole bottom row is taken', () => {
    const bar = rect(0, 790, 1440, 110);
    const offset = computeOrbOffset({ base: rect(1386, 810, 38, 38), obstacles: [bar] });
    assert.equal(offset.dx, 0);
    assert.ok(810 - offset.dy + 38 + 8 <= bar.top);
  });

  it('derives the CSS dock base from the committed DOM offset rather than a pending state', () => {
    assert.deepEqual(parseOrbOffset(undefined), { dx: 0, dy: 0 });
    assert.deepEqual(parseOrbOffset('348,0'), { dx: 348, dy: 0 });
    assert.deepEqual(parseOrbOffset('bad'), { dx: 0, dy: 0 });
    // Orb is still at CSS dock (1386, 810) while data-orb-offset="0,0" before a pending React commit.
    const baseBeforeCommit = computeOrbBaseRect(rect(1386, 810, 38, 38), 38, parseOrbOffset('0,0'));
    assert.deepEqual(baseBeforeCommit, rect(1386, 810, 38, 38));
    // Once committed at translate(-348px, 0px), undoing the committed offset recovers the CSS dock.
    const baseAfterCommit = computeOrbBaseRect(rect(1038, 810, 38, 38), 38, parseOrbOffset('348,0'));
    assert.deepEqual(baseAfterCommit, rect(1386, 810, 38, 38));
    // Hover scaling (1.06x around center) still recovers the unscaled 38x38 CSS dock.
    const hovered = rect(1038 - 1.14, 810 - 1.14, 40.28, 40.28);
    const baseHovered = computeOrbBaseRect(hovered, 38, parseOrbOffset('348,0'));
    assert.ok(Math.abs(baseHovered.left - 1386) < 0.01);
    assert.ok(Math.abs(baseHovered.top - 810) < 0.01);
  });

  describe('in the built app (headless Chrome)', () => {
    const tempDirs: string[] = [];
    after(async () => {
      await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
    });

    it('never covers the Agent composer or other controls across pages and window sizes', async (t) => {
      const chromePath = resolveChromeBinary();
      if (!existsSync(path.join(WEB_DIST_DIR, 'index.html')) || !chromePath) {
        t.skip('Requires built web/dist and local Chrome binary');
        return;
      }
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-orb-placement-'));
      tempDirs.push(tmpRoot);
      const handle = await createServer({
        port: 0,
        host: '127.0.0.1',
        projectsDir: path.join(tmpRoot, 'projects'),
        configPath: path.join(tmpRoot, 'config.json'),
        templatesPath: path.join(tmpRoot, 'templates.json'),
        webDistDir: WEB_DIST_DIR,
        enableWatcher: false,
        tracking: { spmA: null },
      });
      let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;
      t.after(async () => {
        await browser?.close().catch(() => undefined);
        await handle.close().catch(() => undefined);
      });
      const { project } = await handle.store.createProject({ name: 'Orb Placement' });
      const { url } = await handle.listen(0, '127.0.0.1');
      browser = await launchBrowser(t, {
        executablePath: chromePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      });
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      const session = await page.createCDPSession();
      const storageId = { securityOrigin: new URL(url).origin, isLocalStorage: true };
      await session.send('DOMStorage.enable');
      await page.goto(url);
      await session.send('DOMStorage.setDOMStorageItem', { storageId, key: 'opentv.locale', value: 'zh-CN' });
      const savedPosition = async () => {
        const { entries } = await session.send('DOMStorage.getDOMStorageItems', { storageId });
        return entries.find(([key]) => key === 'otv_openskydive_pos')?.[1];
      };

      // Wait until the orb has settled and report any control it overlaps.
      const overlaps = async (ctx: string) => {
        await page.waitForSelector('.otv-sk-mini-orb', { timeout: 20_000 });
        let last = '';
        let stable = 0;
        for (let i = 0; i < 40 && stable < 3; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const now = await page.$eval('.otv-sk-mini-orb', (el) => JSON.stringify(el.getBoundingClientRect()));
          stable = now === last ? stable + 1 : 0;
          last = now;
        }
        return page.evaluate((ctx) => {
          const orb = document.querySelector('.otv-sk-mini-orb')!;
          const hud = orb.closest('[data-testid="voice-companion-hud"]')!;
          const o = orb.getBoundingClientRect();
          const found: string[] = [];
          const sel = 'textarea, input, select, button, a[href], [contenteditable="true"], [role="button"], ' +
            '[role="textbox"], [role="separator"], [role="scrollbar"], .otv-agent-composer-box';
          // Content inside a scrolling list or gallery moves under the orb by design; only fixed chrome counts.
          const scrolls = (el: Element) => {
            const s = getComputedStyle(el);
            return (/(auto|scroll|overlay)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1) ||
              (/(auto|scroll|overlay)/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 1);
          };
          const inScroller = (el: Element) => {
            for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (scrolls(p)) return true;
            return false;
          };
          for (const el of document.querySelectorAll(sel)) {
            if (hud.contains(el) || el.closest('.react-flow__viewport') || inScroller(el)) continue;
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') continue;
            if (o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top) {
              found.push(`${ctx}: ${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}`);
            }
          }
          const inside = o.left >= 0 && o.top >= 0 && o.right <= innerWidth && o.bottom <= innerHeight;
          if (!inside) found.push(`${ctx}: orb left the viewport`);
          return found;
        }, ctx);
      };
      const panel = `aside[aria-label="${BRAND.displayName} Agent"]`;
      const textarea = panel + ' textarea';
      const composerVisible = (p: Page) =>
        p.evaluate(selector => Boolean(document.querySelector(selector)?.getBoundingClientRect().width), textarea);

      // Arm in-page before navigation so CDP latency cannot hide a first-layout overlap (#1163).
      await page.evaluateOnNewDocument(() => {
        const w = window as unknown as {
          __firstComposerLayout?: { blocked: boolean; overlap: boolean; hit: string | null; offset: string | null };
          __composerObserverArmed?: boolean;
        };
        const sample = () => {
          if (w.__firstComposerLayout) return;
          const orb = document.querySelector('.otv-sk-mini-orb');
          const box = document.querySelector('.otv-agent-composer-box');
          const ta = document.querySelector('aside textarea');
          if (!orb || !box || !ta) return;
          const o = orb.getBoundingClientRect();
          const b = box.getBoundingClientRect();
          const t = ta.getBoundingClientRect();
          if (!o.width || !b.width || !t.width) return;
          const hud = orb.closest('[data-testid="voice-companion-hud"]');
          const overlap = (o.left < b.right && o.right > b.left && o.top < b.bottom && o.bottom > b.top) ||
            (o.left < t.right && o.right > t.left && o.top < t.bottom && o.bottom > t.top);
          const hit = document.elementFromPoint(t.right - 6, t.top + 6);
          w.__firstComposerLayout = {
            blocked: Boolean(hit && hud?.contains(hit)),
            overlap,
            hit: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className).split(' ')[0]}` : null,
            offset: hud?.getAttribute('data-orb-offset') ?? null,
          };
        };
        const arm = () => {
          if (w.__composerObserverArmed || !document.body) return;
          w.__composerObserverArmed = true;
          const observed = new WeakSet<Element>();
          const observers: ResizeObserver[] = [];
          const mo = new MutationObserver(() => attach());
          const cleanup = () => {
            mo.disconnect();
            for (const ro of observers) ro.disconnect();
          };
          const attach = () => {
            if (w.__firstComposerLayout) return cleanup();
            for (const el of document.querySelectorAll('.otv-agent-composer-box, .otv-sk-mini-orb')) {
              if (observed.has(el)) continue;
              observed.add(el);
              const ro = new ResizeObserver(() => {
                sample();
                if (w.__firstComposerLayout) cleanup();
              });
              observers.push(ro);
              ro.observe(el);
            }
          };
          mo.observe(document.body, { childList: true, subtree: true });
          attach();
        };
        document.addEventListener('DOMContentLoaded', arm, { once: true });
      });

      const sizes = [[1280, 800], [1440, 920], [1920, 1080]] as const;
      for (const [width, height] of sizes) {
        await page.setViewport({ width, height });
        await page.goto(`${url}/projects/${project.id}/canvas`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(textarea, { timeout: 20_000 });
        await page.waitForSelector('.otv-sk-mini-orb', { timeout: 20_000 });
        await page.waitForFunction(
          () => Boolean((window as unknown as { __firstComposerLayout?: unknown }).__firstComposerLayout),
          { timeout: 10_000 },
        );
        const firstLayout = await page.evaluate(
          () => (window as unknown as { __firstComposerLayout: { blocked: boolean; overlap: boolean; hit: string | null; offset: string | null } }).__firstComposerLayout,
        );
        assert.equal(firstLayout.overlap, false, `first interactive layout at ${width}x${height} overlapped composer (offset=${firstLayout.offset}, hit=${firstLayout.hit})`);
        assert.equal(firstLayout.blocked, false, `first interactive layout at ${width}x${height} blocked composer click (hit=${firstLayout.hit})`);
        assert.ok(await composerVisible(page));
        assert.deepEqual(await overlaps(`canvas+agent ${width}x${height}`), []);
      }

      const dockEvents = await page.evaluate(async () => {
        const wrapper = document.createElement('div');
        wrapper.className = 'otv-sb-split';
        const dock = document.createElement('div');
        dock.className = 'otv-param-dock-wrap';
        const composer = document.createElement('div');
        composer.className = 'otv-agent-composer-box';
        wrapper.append(dock, composer);
        const events: string[] = [];
        const { observe, unobserve } = ResizeObserver.prototype;
        try {
          ResizeObserver.prototype.observe = function (target, options) {
            if (target === dock) events.push('observe:dock');
            if (target === composer) events.push('observe:composer');
            observe.call(this, target, options);
          };
          ResizeObserver.prototype.unobserve = function (target) {
            if (target === dock) events.push('unobserve:dock');
            if (target === composer) events.push('unobserve:composer');
            unobserve.call(this, target);
          };
          document.body.append(wrapper);
          await Promise.resolve();
          wrapper.remove();
          await Promise.resolve();
          return events;
        } finally {
          wrapper.remove();
          Object.assign(ResizeObserver.prototype, { observe, unobserve });
        }
      });
      assert.deepEqual(dockEvents, ['observe:dock', 'observe:composer', 'unobserve:dock', 'unobserve:composer']);

      // Live window resizes without a reload — check both immediate post-resize layout and settled state.
      for (const [width, height] of [[1920, 1080], [1280, 800], [1440, 920]] as const) {
        await page.evaluate((target) => {
          const w = window as unknown as { __resizeComposerHit?: { blocked: boolean; overlap: boolean; hit: string | null } };
          delete w.__resizeComposerHit;
          const box = document.querySelector('.otv-agent-composer-box');
          if (!box) return;
          const ro = new ResizeObserver(() => {
            if (window.innerWidth !== target.width || window.innerHeight !== target.height) return;
            ro.disconnect();
            const orb = document.querySelector('.otv-sk-mini-orb');
            const ta = document.querySelector('aside textarea');
            if (!orb || !ta) return;
            const o = orb.getBoundingClientRect();
            const b = box.getBoundingClientRect();
            const t = ta.getBoundingClientRect();
            const hud = orb.closest('[data-testid="voice-companion-hud"]');
            const hit = document.elementFromPoint(t.right - 6, t.top + 6);
            w.__resizeComposerHit = {
              blocked: Boolean(hit && hud?.contains(hit)),
              overlap: (o.left < b.right && o.right > b.left && o.top < b.bottom && o.bottom > b.top) ||
                (o.left < t.right && o.right > t.left && o.top < t.bottom && o.bottom > t.top),
              hit: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className).split(' ')[0]}` : null,
            };
          });
          ro.observe(document.documentElement);
        }, { width, height });
        await page.setViewport({ width, height });
        await page.waitForFunction(
          () => Boolean((window as unknown as { __resizeComposerHit?: unknown }).__resizeComposerHit),
          { timeout: 5_000 },
        );
        const resizeHit = await page.evaluate(
          () => (window as unknown as { __resizeComposerHit: { blocked: boolean; overlap: boolean; hit: string | null } }).__resizeComposerHit,
        );
        assert.equal(resizeHit.overlap, false, `post-resize layout at ${width}x${height} overlapped composer (hit=${resizeHit.hit})`);
        assert.equal(resizeHit.blocked, false, `post-resize layout at ${width}x${height} blocked composer click (hit=${resizeHit.hit})`);
        assert.deepEqual(await overlaps(`resized canvas+agent ${width}x${height}`), []);
      }

      // Collapsing the Agent panel frees the corner again.
      await page.click(panel + ' [aria-label="收起对话面板"]');
      await page.waitForFunction(
        selector => !document.querySelector(selector)?.getBoundingClientRect().width,
        { timeout: 5_000 }, textarea,
      );
      assert.deepEqual(await overlaps('canvas, agent collapsed'), []);

      for (const route of ['/', '/settings']) {
        for (const [width, height] of sizes) {
          await page.setViewport({ width, height });
          await page.goto(`${url}${route}`, { waitUntil: 'domcontentloaded' });
          assert.deepEqual(await overlaps(`${route} ${width}x${height}`), []);
        }
      }

      // A dragged position is still remembered and not auto-adjusted.
      await page.setViewport({ width: 1440, height: 920 });
      await page.goto(`${url}/projects/${project.id}/canvas`, { waitUntil: 'domcontentloaded' });
      await overlaps('before drag');
      const start = await page.$eval('.otv-sk-mini-orb', (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x - 200, start.y - 300, { steps: 8 });
      await page.mouse.up();
      const saved = await savedPosition();
      assert.ok(saved, 'drag should persist the position');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.otv-vc-root.is-custom-pos .otv-sk-mini-orb', { timeout: 20_000 });
      assert.deepEqual(await savedPosition(), saved);
      assert.equal(await page.$eval('.otv-vc-root', (el) => el.getAttribute('data-orb-offset')), null);

      assert.deepEqual(pageErrors, []);
    });
  });
});
