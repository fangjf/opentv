import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import { type Page } from 'puppeteer-core';
import { createServer } from './fixtures/server.ts';
import { storagePrefix } from '../web/src/store/preferences.ts';
import { ProjectStore } from '../server/projects/store.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => existsSync(p)) ?? null;
}

describe('OPEND-7074: Canvas delete confirmation & concurrency hardening', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('guards last canvas (400), missing canvas (404), deduplicates auto-names, and serializes concurrent writes', async () => {
    const root = await makeTempDir('opentv-7074-api-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
      tracking: { spmA: null },
    });

    try {
      const { store, app } = handle;
      const { project, canvas: c1 } = await store.createProject({ name: 'OPEND-7074 Lock & Dedup', locale: 'zh-CN' });

      // Last remaining canvas returns HTTP 400
      const resLast = await app.request(`/api/projects/${project.id}/canvases/${c1.id}`, {
        method: 'DELETE',
      });
      assert.equal(resLast.status, 400);

      // Missing canvas returns HTTP 404
      const resMissing = await app.request(`/api/projects/${project.id}/canvases/canvas-missing`, {
        method: 'DELETE',
      });
      assert.equal(resMissing.status, 404);

      // Delete-then-create unnamed canvas must not collide with existing names
      const c2 = await store.createCanvas(project.id, { locale: 'zh-CN' });
      const c3 = await store.createCanvas(project.id, { locale: 'zh-CN' });
      assert.equal(c2.name, '画布 2');
      assert.equal(c3.name, '画布 3');

      await store.deleteCanvas(project.id, c1.id);
      const c4 = await store.createCanvas(project.id, { locale: 'zh-CN' });
      const afterDedup = await store.listCanvases(project.id);
      const names = afterDedup.map((c) => c.name);
      assert.equal(new Set(names).size, names.length, `Expected unique auto names, got: ${names.join(', ')}`);
      assert.equal(c4.name, '画布 4');

      // Explicit duplicate names are still supported with distinct IDs
      const dupNamed = await store.createCanvas(project.id, { name: '画布 2' });
      assert.equal(dupNamed.name, '画布 2');
      assert.notEqual(dupNamed.id, c2.id);

      // Concurrent updateProject + deleteCanvas + createCanvas must serialize via withProjectLock
      // without resurrecting a deleted canvas entry into project.json
      const [updatedMeta, delResult, createdConcurrent] = await Promise.all([
        store.updateProject(project.id, { name: 'Renamed Concurrently' }),
        store.deleteCanvas(project.id, dupNamed.id),
        store.createCanvas(project.id, { name: '并发新画布' }),
      ]);
      assert.ok(updatedMeta.id === project.id);
      assert.ok(delResult.activeCanvasId);
      assert.ok(createdConcurrent.id);

      const finalProject = await store.getProject(project.id);
      assert.equal(finalProject.name, 'Renamed Concurrently');
      assert.equal(
        finalProject.canvases.some((c) => c.id === dupNamed.id),
        false,
        'Deleted canvas must never be resurrected by concurrent updateProject',
      );
      assert.equal(
        finalProject.canvases.some((c) => c.id === createdConcurrent.id),
        true,
        'Concurrently created canvas must be preserved',
      );
    } finally {
      await handle.close();
    }
  });

  it('ProjectStore withProjectLock serializes deleteCanvas against updateCanvas without corruption', async () => {
    const root = await makeTempDir('opentv-7074-store-');
    const store = new ProjectStore(root);
    const { project, canvas: c1 } = await store.createProject({ name: 'Race Check' });
    const c2 = await store.createCanvas(project.id, { name: 'Target Canvas' });

    const settled = await Promise.allSettled([
      store.deleteCanvas(project.id, c2.id),
      store.updateCanvas(project.id, c2.id, { name: 'Late Update' }),
      store.updateProject(project.id, { description: 'Updated desc' }),
    ]);

    assert.equal(settled[0].status, 'fulfilled');
    assert.equal(settled[1].status, 'rejected');
    assert.equal(settled[2].status, 'fulfilled');

    const finalProject = await store.getProject(project.id);
    assert.equal(finalProject.canvases.length, 1);
    assert.equal(finalProject.canvases[0].id, c1.id);
    assert.equal(finalProject.description, 'Updated desc');
  });

  it('verifies full confirmation dialog UX, duplicate-name disambiguation, Storyboard preservation, single-flight lock, and 500 error recovery in headless Chrome', async (t) => {
    const chrome = resolveChromeBinary();
    if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('Chrome binary or web/dist not available');
      return;
    }

    const root = await makeTempDir('opentv-7074-e2e-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
      tracking: { spmA: null },
    });
    const addr = await handle.listen(0);
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const browser = await launchBrowser(t, {
      executablePath: chrome,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    t.after(() => handle.close());
    {
      const { store } = handle;
      const { project, canvas: c1 } = await store.createProject({ name: 'OPEND-7074 E2E 项目' });
      await store.addNode(project.id, c1.id, {
        type: 'text',
        position: { x: 120, y: 120 },
        data: { label: '开场剧本', prompt: '霓虹雨夜追逐戏' },
      });
      await store.addNode(project.id, c1.id, {
        type: 'image',
        position: { x: 420, y: 120 },
        data: { label: '分镜首帧', prompt: '雨夜霓虹街巷' },
      });

      const c2Empty = await store.createCanvas(project.id, {
        id: 'canvas-2-empty',
        name: '画布 2',
        activate: false,
      });
      const c2WithNodes = await store.createCanvas(project.id, {
        id: 'canvas-2-nodes',
        name: '画布 2',
        activate: false,
      });
      await store.addNode(project.id, c2WithNodes.id, {
        type: 'text',
        position: { x: 100, y: 100 },
        data: { label: '第二幕剧本', prompt: '天台对峙' },
      });
      await store.addNode(project.id, c2WithNodes.id, {
        type: 'image',
        position: { x: 380, y: 100 },
        data: { label: '天台分镜', prompt: '天台剪影' },
      });
      const c3Empty = await store.createCanvas(project.id, {
        id: 'canvas-3-empty',
        name: '画布 3',
        activate: false,
      });

      const page = await browser.newPage();
      await page.setViewport({ width: 1366, height: 840 });

      const deleteRequests: string[] = [];
      let interceptMode: 'pass' | 'fail500' | 'delay350' = 'pass';
      const delayGate: {
        release: (() => void) | null;
        onStarted: (() => void) | null;
      } = { release: null, onStarted: null };

      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const url = req.url();
        if (req.method() === 'DELETE' && url.includes('/api/projects/') && url.includes('/canvases/')) {
          deleteRequests.push(url);
          if (interceptMode === 'fail500') {
            void req.respond({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Simulated disk failure' }),
            });
            return;
          }
          if (interceptMode === 'delay350') {
            delayGate.onStarted?.();
            delayGate.onStarted = null;
            void new Promise<void>((resolve) => {
              delayGate.release = resolve;
            }).then(() => req.continue());
            return;
          }
        }
        void req.continue();
      });

      await page.evaluateOnNewDocument((prefix) => {
        localStorage.setItem(prefix + 'locale', 'zh-CN');
        localStorage.setItem(prefix + 'theme', 'dark');
      }, storagePrefix);

      await page.goto(`${baseUrl}/projects/${project.id}/canvas/${c1.id}`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      });
      await page.waitForSelector('.react-flow__node', { timeout: 15_000 });
      await page.waitForSelector('[data-testid="canvas-switcher-btn"][data-canvas-count="4"]', { timeout: 10_000 });

      // Select first node on active canvas 1 so we verify selection survives cancel & non-active delete
      await page.click('.react-flow__node');
      await page.waitForSelector('.react-flow__node.selected', { timeout: 5_000 });

      const waitDialogClosed = async (targetPage: Page = page) => {
        await targetPage.waitForFunction(
          () =>
            !document.querySelector('[data-testid="delete-canvas-confirm-dialog"]') &&
            !document.querySelector('.otv-confirm-backdrop'),
          { timeout: 5_000 },
        );
        await targetPage.evaluate(
          () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
        );
      };

      const openSwitcher = async () => {
        await page.click('[data-testid="canvas-switcher-btn"]');
        await page.waitForSelector('[data-testid="canvas-switcher-popover"]', { timeout: 5_000 });
      };

      // 1. Inspect dropdown rows: live counts, active item, #2/#3 ordinals ONLY on duplicate names, zero raw IDs
      await openSwitcher();
      const dropdownInfo = await page.evaluate((ids) => {
        const pop = document.querySelector('[data-testid="canvas-switcher-popover"]');
        const fullText = pop?.textContent ?? '';
        const rows = ids.map((id) => {
          const item = document.querySelector(`[data-testid="canvas-menu-item-${id}"]`);
          return {
            id,
            text: item?.textContent ?? '',
            ordinal: item?.querySelector('.otv-canvas-switcher-ordinal')?.textContent ?? null,
            active: item?.getAttribute('aria-current') ?? null,
            count: item?.querySelector('.otv-canvas-switcher-count')?.textContent ?? null,
          };
        });
        return { fullText, rows };
      }, [c1.id, c2Empty.id, c2WithNodes.id, c3Empty.id]);

      assert.equal(dropdownInfo.rows[0].active, 'page');
      assert.equal(dropdownInfo.rows.filter(row => row.active).length, 1);
      assert.ok(dropdownInfo.fullText.includes('全部画布'));
      assert.equal(dropdownInfo.rows[0].count, '2');
      assert.equal(dropdownInfo.rows[0].ordinal, null);
      assert.equal(dropdownInfo.rows[1].ordinal, '#2');
      assert.equal(dropdownInfo.rows[1].count, '0');
      assert.equal(dropdownInfo.rows[2].ordinal, '#3');
      assert.equal(dropdownInfo.rows[2].count, '2');
      assert.equal(dropdownInfo.rows[3].ordinal, null);
      assert.equal(dropdownInfo.rows[3].count, '0');
      assert.equal(dropdownInfo.fullText.includes(c2Empty.id), false, 'Must not expose raw canvas ID in dropdown');
      assert.equal(dropdownInfo.fullText.includes(c2WithNodes.id), false, 'Must not expose raw canvas ID in dropdown');

      // 2. Cancel button dismissal -> 0 DELETE requests, focus returns to switcher btn, selection intact
      await page.click(`[data-testid="delete-canvas-btn-${c2Empty.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      await page.waitForFunction(
        () =>
          (document.activeElement as HTMLElement | null)?.getAttribute('data-testid') ===
          'delete-canvas-confirm-dialog-cancel',
        { timeout: 5_000 },
      );

      const dialogState = await page.evaluate(() => {
        const dlg = document.querySelector('[data-testid="delete-canvas-confirm-dialog"]');
        const activeEl = document.activeElement as HTMLElement | null;
        return {
          role: dlg?.getAttribute('role'),
          ariaModal: dlg?.getAttribute('aria-modal'),
          canvasIdAttr: dlg?.getAttribute('data-canvas-id'),
          text: dlg?.textContent ?? '',
          focusedTestId: activeEl?.getAttribute('data-testid') ?? null,
        };
      });
      assert.equal(dialogState.role, 'alertdialog');
      assert.equal(dialogState.ariaModal, 'true');
      assert.equal(dialogState.canvasIdAttr, c2Empty.id);
      assert.equal(
        dialogState.focusedTestId,
        'delete-canvas-confirm-dialog-cancel',
        'Safe Cancel button must receive initial focus',
      );
      assert.ok(dialogState.text.includes('画布 2'));
      assert.ok(dialogState.text.includes('空画布（0 个节点）'));
      assert.ok(dialogState.text.includes('第 2 个标签页'));
      assert.ok(dialogState.text.includes('其余同名画布不受影响'));
      assert.equal(dialogState.text.includes(c2Empty.id), false, 'Must not expose raw canvas ID in dialog copy');

      await page.click('[data-testid="delete-canvas-confirm-dialog-cancel"]');
      await waitDialogClosed();
      const focusAfterCancel = await page.evaluate(
        () => (document.activeElement as HTMLElement | null)?.getAttribute('data-testid') ?? null,
      );
      assert.equal(focusAfterCancel, 'canvas-switcher-btn', 'Focus should return to canvas-switcher-btn on cancel');
      assert.equal(deleteRequests.length, 0);
      assert.ok(await page.$('[data-testid="canvas-switcher-btn"][data-canvas-count="4"]'));
      assert.equal(await page.evaluate(() => document.querySelectorAll('.react-flow__node.selected').length), 1);

      // 3. Close X dismissal -> 0 DELETE requests
      await openSwitcher();
      await page.click(`[data-testid="delete-canvas-btn-${c2WithNodes.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      const dupNodesText = await page.evaluate(
        () => document.querySelector('[data-testid="delete-canvas-confirm-dialog"]')?.textContent ?? '',
      );
      assert.ok(dupNodesText.includes('2 个节点'));
      assert.ok(dupNodesText.includes('第 3 个标签页'));
      assert.ok(dupNodesText.includes('项目资产库中已生成的素材文件会保留'));
      await page.click('[data-testid="delete-canvas-confirm-dialog-close"]');
      await waitDialogClosed();
      assert.equal(deleteRequests.length, 0);

      // 4. Escape dismissal on active non-empty canvas -> 0 DELETE requests
      await openSwitcher();
      await page.click(`[data-testid="delete-canvas-btn-${c1.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      const activeText = await page.evaluate(
        () => document.querySelector('[data-testid="delete-canvas-confirm-dialog"]')?.textContent ?? '',
      );
      assert.ok(activeText.includes('当前画布'));
      assert.ok(activeText.includes('2 个节点'));
      assert.ok(activeText.includes('自动切换至其他画布'));
      await page.keyboard.press('Escape');
      await waitDialogClosed();
      assert.equal(deleteRequests.length, 0);

      // 5. Backdrop click dismissal -> 0 DELETE requests
      await openSwitcher();
      await page.click(`[data-testid="delete-canvas-btn-${c3Empty.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      await page.mouse.click(16, 16);
      await waitDialogClosed();
      assert.equal(deleteRequests.length, 0);
      assert.ok(await page.$('[data-testid="canvas-switcher-btn"][data-canvas-count="4"]'));
      assert.equal(await page.evaluate(() => document.querySelectorAll('.react-flow__node.selected').length), 1);

      // 6. Confirm deleting FIRST duplicate '画布 2' (non-active, 0 nodes) -> only target deleted, sibling intact, active selection preserved!
      await openSwitcher();
      await page.click(`[data-testid="delete-canvas-btn-${c2Empty.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      await page.click('[data-testid="delete-canvas-confirm-dialog-confirm"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="delete-canvas-confirm-dialog"]'),
        { timeout: 8_000 },
      );
      await page.waitForSelector('[data-testid="canvas-switcher-btn"][data-canvas-count="3"]', { timeout: 8_000 });
      assert.equal(deleteRequests.length, 1);
      assert.ok(deleteRequests[0].endsWith(`/canvases/${c2Empty.id}`));
      assert.equal(
        await page.evaluate(() => window.location.pathname),
        `/projects/${project.id}/canvas/${c1.id}`,
        'Deleting non-active canvas must preserve active canvas URL',
      );
      assert.equal(
        await page.evaluate(() => document.querySelectorAll('.react-flow__node.selected').length),
        1,
        'Deleting non-active canvas must preserve current node selection',
      );
      // Verify sibling duplicate canvas still intact on disk with both nodes
      const siblingDoc = await store.getCanvas(project.id, c2WithNodes.id);
      assert.equal(siblingDoc.name, '画布 2');
      assert.equal(siblingDoc.nodes.length, 2);

      // 7. Storyboard view preservation: delete non-active c3Empty in Storyboard -> stays in Storyboard on c1
      await page.goto(`${baseUrl}/projects/${project.id}/storyboard/${c1.id}`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      });
      await page.waitForSelector('.otv-storyboard', { timeout: 10_000 });
      await openSwitcher();
      await page.click(`[data-testid="delete-canvas-btn-${c3Empty.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      await page.click('[data-testid="delete-canvas-confirm-dialog-confirm"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="delete-canvas-confirm-dialog"]'),
        { timeout: 8_000 },
      );
      await page.waitForSelector('[data-testid="canvas-switcher-btn"][data-canvas-count="2"]', { timeout: 8_000 });
      assert.equal(await page.evaluate(() => window.location.pathname), `/projects/${project.id}/storyboard/${c1.id}`);
      assert.ok(await page.$('.otv-storyboard'), 'Deleting non-active canvas must stay in Storyboard view');

      // 8. Active canvas deletion in Storyboard -> switches cleanly to remaining canvas while preserving Storyboard view
      await openSwitcher();
      await page.click(`[data-testid="delete-canvas-btn-${c1.id}"]`);
      await page.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      await page.click('[data-testid="delete-canvas-confirm-dialog-confirm"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="delete-canvas-confirm-dialog"]'),
        { timeout: 8_000 },
      );
      await page.waitForFunction(
        (expected) => window.location.pathname === expected,
        { timeout: 8_000 },
        `/projects/${project.id}/storyboard/${c2WithNodes.id}`,
      );
      await page.waitForSelector('.otv-storyboard', { timeout: 5_000 });
      assert.ok(await page.$('.otv-storyboard'), 'Deleting active canvas in Storyboard must preserve Storyboard view');

      // 9. Single remaining canvas hides trash icon
      await openSwitcher();
      const trashCountWhenSingle = await page.evaluate(
        () => document.querySelectorAll('[data-testid^="delete-canvas-btn-"]').length,
      );
      assert.equal(trashCountWhenSingle, 0);
      await page.keyboard.press('Escape');

      // 10. Failure (HTTP 500) keeps canvas intact + shows inline Alert without duplicate toast, then retry with double-click protection in en-US
      const cExtra = await store.createCanvas(project.id, {
        id: 'canvas-extra',
        name: 'Draft Scene',
        activate: false,
      });
      await page.close();

      const enPage = await browser.newPage();
      await enPage.setViewport({ width: 1366, height: 840 });
      await enPage.setRequestInterception(true);
      enPage.on('request', (req) => {
        const url = req.url();
        if (req.method() === 'DELETE' && url.includes('/api/projects/') && url.includes('/canvases/')) {
          deleteRequests.push(url);
          if (interceptMode === 'fail500') {
            void req.respond({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Simulated disk failure' }),
            });
            return;
          }
          if (interceptMode === 'delay350') {
            delayGate.onStarted?.();
            delayGate.onStarted = null;
            void new Promise<void>((resolve) => {
              delayGate.release = resolve;
            }).then(() => req.continue());
            return;
          }
        }
        void req.continue();
      });
      await enPage.evaluateOnNewDocument((prefix) => {
        localStorage.setItem(prefix + 'locale', 'en-US');
        localStorage.setItem(prefix + 'theme', 'dark');
      }, storagePrefix);
      await enPage.goto(`${baseUrl}/projects/${project.id}/canvas/${c2WithNodes.id}`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      });
      await enPage.waitForFunction(
        () => Number(document.querySelector('[data-testid="canvas-switcher-btn"]')?.getAttribute('data-canvas-count')) === 2,
        { timeout: 10_000 },
      );

      // Select a node on the active canvas so we can verify in-flight Delete/Backspace does not mutate it
      await enPage.waitForSelector('.react-flow__node', { timeout: 10_000 });
      await enPage.click('.react-flow__node');
      await enPage.waitForSelector('.react-flow__node.selected', { timeout: 5_000 });
      const nodeCountBeforeDelete = await enPage.evaluate(
        () => document.querySelectorAll('.react-flow__node').length,
      );

      interceptMode = 'fail500';
      const countBeforeFail = deleteRequests.length;
      await enPage.click('[data-testid="canvas-switcher-btn"]');
      await enPage.waitForSelector('[data-testid="canvas-switcher-popover"]', { timeout: 5_000 });
      await enPage.click(`[data-testid="delete-canvas-btn-${cExtra.id}"]`);
      await enPage.waitForSelector('[data-testid="delete-canvas-confirm-dialog"]', { timeout: 5_000 });
      await enPage.click('[data-testid="delete-canvas-confirm-dialog-confirm"]');
      await enPage.waitForSelector('[data-testid="delete-canvas-confirm-dialog-error"]', { timeout: 5_000 });

      const errCheck = await enPage.evaluate(() => ({
        inlineError:
          document.querySelector('[data-testid="delete-canvas-confirm-dialog-error"]')?.textContent ?? '',
        confirmText:
          document.querySelector('[data-testid="delete-canvas-confirm-dialog-confirm"]')?.textContent ?? '',
        toastCount: document.querySelectorAll('.otv-toast-stack > *').length,
        canvasCount: Number(document.querySelector('[data-testid="canvas-switcher-btn"]')?.getAttribute('data-canvas-count')),
      }));
      assert.ok(errCheck.inlineError.includes('Simulated disk failure'));
      assert.equal(errCheck.confirmText.trim(), 'Retry delete');
      assert.equal(errCheck.toastCount, 0, 'Must not show duplicate toast alongside inline error');
      assert.equal(errCheck.canvasCount, 2, 'Failed delete must keep canvas intact');
      assert.equal(deleteRequests.length, countBeforeFail + 1);

      // Now switch to delayed success and attempt rapid double-click + Escape/backdrop mid-flight
      interceptMode = 'delay350';
      const countBeforeRetry = deleteRequests.length;
      const startedPromise = new Promise<void>((resolve) => {
        delayGate.onStarted = resolve;
      });

      await enPage.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>(
          '[data-testid="delete-canvas-confirm-dialog-confirm"]',
        );
        btn?.click();
        btn?.click();
      });
      await startedPromise;

      // Verify loading lock: all dismiss controls disabled, Esc & backdrop do NOT close dialog
      const inFlightState = await enPage.evaluate(() => {
        const confirmBtn = document.querySelector<HTMLButtonElement>(
          '[data-testid="delete-canvas-confirm-dialog-confirm"]',
        );
        const cancelBtn = document.querySelector<HTMLButtonElement>(
          '[data-testid="delete-canvas-confirm-dialog-cancel"]',
        );
        const closeBtn = document.querySelector<HTMLButtonElement>(
          '[data-testid="delete-canvas-confirm-dialog-close"]',
        );
        return {
          confirmDisabled: Boolean(confirmBtn?.disabled),
          cancelDisabled: Boolean(cancelBtn?.disabled),
          closeDisabled: Boolean(closeBtn?.disabled),
          confirmText: confirmBtn?.textContent?.trim() ?? '',
        };
      });
      assert.equal(inFlightState.confirmDisabled, true);
      assert.equal(inFlightState.cancelDisabled, true);
      assert.equal(inFlightState.closeDisabled, true);
      assert.equal(inFlightState.confirmText, 'Deleting…');

      await enPage.keyboard.press('Escape');
      await enPage.keyboard.press('Delete');
      await enPage.keyboard.press('Backspace');
      await enPage.mouse.click(16, 16);
      assert.ok(
        await enPage.$('[data-testid="delete-canvas-confirm-dialog"]'),
        'Dialog must stay open when Esc/backdrop triggered mid-flight',
      );
      assert.equal(
        await enPage.evaluate(() => document.querySelectorAll('.react-flow__node').length),
        nodeCountBeforeDelete,
        'Canvas shortcuts (Delete/Backspace) must stay blocked while delete is in flight',
      );

      // Release in-flight DELETE and verify exactly 1 request completed cleanly
      delayGate.release?.();
      await enPage.waitForFunction(
        () => !document.querySelector('[data-testid="delete-canvas-confirm-dialog"]'),
        { timeout: 8_000 },
      );
      await enPage.waitForFunction(
        () => Number(document.querySelector('[data-testid="canvas-switcher-btn"]')?.getAttribute('data-canvas-count')) === 1,
        { timeout: 8_000 },
      );
      assert.equal(
        deleteRequests.length,
        countBeforeRetry + 1,
        'Rapid double-click on Confirm must send at most one DELETE request',
      );
    }
  });
});
