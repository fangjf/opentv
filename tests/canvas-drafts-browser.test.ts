import { answerAppConfirmation } from './helpers/app-confirmation.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer } from '../server/index.ts';
import { browserTestConfig } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

async function fixtureForDraft(t: TestContext) {
  const { executablePath, screenshots } = browserTestConfig;
  if (!executablePath || !existsSync('web/dist/index.html')) {
    t.skip('Requires npm run build and CHROME_PATH');
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), 'canvas drafts '));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, PATH: browserTestConfig.path, OPENTV_TELEMETRY: '0' });
  const studio = await createServer({
    projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, tracking: { spmA: null },
  });
  fixture.trackStudio(studio);
  await studio.providers.updateUserSettings({ locale: 'en-US' });
  const { store } = studio;
  const { project, canvas } = await store.createProject({ name: 'Night train' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'text', position: { x: 150, y: 150 }, data: { label: 'Opening scene' },
  });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const open = async (route: string) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url + route, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const route = '/projects/' + project.id + '/canvas/' + canvas.id;
  const endpoint = url + '/api/projects/' + project.id + '/canvases/' + canvas.id;
  const selector = '.react-flow__node[data-id="' + node.id + '"]';
  return { open, route, endpoint, selector, store, project, canvas, node, screenshots };
}

test('an interrupted canvas save survives renderer loss, offers recovery, restores undo and clears on ACK', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, endpoint, selector, store, project, canvas, node, screenshots } = fixture;
  const first = await open(route);
  await first.waitForSelector(selector);
  await first.setRequestInterception(true);
  first.on('request', req => {
    if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
    else void req.continue();
  });
  const failed = first.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint && !JSON.parse(req.postData()!).nodes.length);
  await first.locator(selector + ' .otv-node-eyebrow-title').click();
  await first.keyboard.press('Delete');
  await failed;
  await first.close({ runBeforeUnload: false });
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.length, 1);
  const reopened = await open(route);
  await reopened.waitForSelector(selector);
  await reopened.waitForSelector('[data-testid="canvas-draft-restore"]');
  if (screenshots) await reopened.screenshot({ path: path.join(screenshots, 'recovery.png') });
  const saved = () => reopened.waitForResponse(res => res.url() === endpoint && res.request().method() === 'PUT' && res.ok());
  const restored = saved();
  await reopened.locator('[data-testid="canvas-draft-restore"]').click();
  await restored;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.length, 0);
  const undone = saved();
  await reopened.keyboard.down('Control');
  await reopened.keyboard.press('z');
  await reopened.keyboard.up('Control');
  await undone;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0].id, node.id);
  await reopened.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const count = db.transaction('drafts').objectStore('drafts').count();
    db.close();
    return new Promise<boolean>(resolve => { count.onsuccess = () => resolve(count.result === 0); });
  });
});

test('a pending undo survives an earlier deletion ACK and can be reopened from home', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, endpoint, selector, store, project, canvas, node, screenshots } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  const release = Promise.withResolvers<void>();
  page.on('request', request => {
    if (request.method() !== 'PUT' || request.url() !== endpoint) void request.continue();
    else if (JSON.parse(request.postData()!).nodes.length) void request.abort();
    else void release.promise.then(() => request.continue());
  });
  const deleting = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT' && !JSON.parse(r.postData()!).nodes.length);
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  await deleting;
  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  await page.waitForSelector(selector);
  const undoing = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT' && JSON.parse(r.postData()!).nodes.length === 1);
  release.resolve();
  await undoing;
  const revision = (await store.getCanvas(project.id, canvas.id)).revision;
  await page.waitForFunction(async expected => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAll();
    db.close();
    return new Promise<boolean>(resolve => {
      records.onsuccess = () => resolve(JSON.parse(records.result[0].payload).base?.revision === expected);
    });
  }, {}, revision);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.length, 0);
  await page.close({ runBeforeUnload: false });
  const home = await open('/');
  await home.waitForSelector('[data-testid="canvas-draft-open"]');
  if (screenshots) await home.screenshot({ path: path.join(screenshots, 'home.png') });
  await home.locator('[data-testid="canvas-draft-open"]').click();
  const restored = home.waitForResponse(res => res.url() === endpoint && res.request().method() === 'PUT' && res.ok());
  await home.locator('[data-testid="canvas-draft-restore"]').click();
  await restored;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0]?.id, node.id);
});

test('a lost PUT response cannot erase a later undo, and a second tab cannot replay consumed edits', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, endpoint, selector, store, project, canvas, node } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (req.method() !== 'PUT' || req.url() !== endpoint) void req.continue();
  });
  const deleting = page.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint && !JSON.parse(req.postData()!).nodes.length);
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  await deleting;
  await store.updateCanvas(project.id, canvas.id, { nodes: [] });
  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  await page.waitForSelector(selector);
  await page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const req = indexedDB.open('opentv-canvas-drafts');
      req.onsuccess = () => resolve(req.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAll();
    db.close();
    return new Promise<boolean>(resolve => {
      records.onsuccess = () => resolve(JSON.parse(records.result[0].payload).canvas.nodes.length === 1);
    });
  });
  await page.close({ runBeforeUnload: false });
  const first = await open(route);
  const second = await open(route);
  const button = '[data-testid="canvas-draft-restore"]';
  await Promise.all([first.waitForSelector(button), second.waitForSelector(button)]);
  const saved = first.waitForResponse(res => res.url() === endpoint && res.request().method() === 'PUT' && res.ok());
  await first.bringToFront();
  await first.locator(button).click();
  await saved;
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0]?.id, node.id);
  const writes: string[] = [];
  second.on('request', r => { if (r.url() === endpoint && r.method() === 'PUT') writes.push(r.url()); });
  await second.bringToFront();
  await second.locator(button).click();
  await second.waitForSelector(button, { hidden: true });
  assert.equal(await second.evaluate(() => (window as Window & { flushCanvasSaves?: () => Promise<boolean> }).flushCanvasSaves?.()), true);
  assert.deepEqual(writes, []);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes[0]?.id, node.id);
});

test('the discard prompt remains usable after losing the sidecar and its JS chunks', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.setOfflineMode(true);
  await page.keyboard.press('Delete');
  await page.waitForSelector('[data-testid="retry-canvas-save"]');
  await page.locator('.otv-tab-pill.active .otv-tab-close').click();
  assert.match(await answerAppConfirmation(page, 'cancel'), /Discard unsaved changes/);
  await page.waitForSelector('[data-testid="retry-canvas-save"]');
});

test('pruning skips drafts held by another live renderer', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector } = fixture;
  const first = await open(route);
  await first.waitForSelector(selector);
  await first.waitForFunction(async () => (await indexedDB.databases()).some(db => db.name === 'opentv-canvas-drafts'));
  await first.evaluate(async () => {
    await new Promise<void>(resolve => {
      void navigator.locks.request('opentv-canvas:live', () => {
        resolve();
        return new Promise<void>(() => {});
      });
    });
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('opentv-canvas-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction('drafts', 'readwrite');
    const store = tx.objectStore('drafts');
    for (let i = 0; i < 13; i++) {
      store.put({ savedAt: Date.now() - (13 - i) * 1000 }, ['local', '/other', 'other', String(i), i ? 'closed' : 'live']);
    }
    store.put({ savedAt: Date.now() - 30_000 }, ['another-account', '/other', 'other', 'other', 'inactive']);
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
    db.close();
  });
  const next = await open(route);
  await next.waitForSelector(selector);
  await next.waitForFunction(async () => (await indexedDB.databases()).some(db => db.name === 'opentv-canvas-drafts'));
  const count = await next.evaluate(async () => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('opentv-canvas-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAllKeys();
    db.close();
    return new Promise<string[][]>(resolve => { records.onsuccess = () => resolve(records.result as string[][]); });
  });
  assert.equal(count.filter(key => key[0] === 'local').length, 13);
  assert.equal(count.filter(key => key[0] === 'another-account').length, 1);
});

test('an edit made during draft lookup explains why recovery was postponed and keeps the orphan', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector, endpoint } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
    else void req.continue();
  });
  const edit = async () => {
    const failed = page.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint);
    await page.locator(selector + ' .otv-node-eyebrow-title').click();
    await page.keyboard.press('Delete');
    await failed;
  };
  await edit();
  await page.evaluateOnNewDocument(() => {
    const query = navigator.locks.query.bind(navigator.locks);
    const lookup = Promise.withResolvers<void>();
    Object.assign(window, { releaseLookup: lookup.resolve });
    navigator.locks.query = async () => {
      await lookup.promise;
      return query();
    };
  });
  page.once('dialog', dialog => void dialog.accept());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(selector);
  await edit();
  await page.evaluate(() => (window as Window & { releaseLookup?: () => void }).releaseLookup?.());
  const button = '[data-testid="canvas-draft-restore"]';
  await page.waitForSelector(button);
  await page.locator(button).click();
  await page.waitForFunction(() => document.body.innerText.includes('Save your current changes'), { timeout: 5000 });
  await page.waitForSelector(button, { hidden: true });
  const reopened = await open(route);
  await reopened.waitForSelector(button);
});

test('edits in a single unsaved cycle share the native discard marker', async t => {
  const fixture = await fixtureForDraft(t);
  if (!fixture) return;
  const { open, route, selector, endpoint } = fixture;
  const page = await open(route);
  await page.waitForSelector(selector);
  await page.setRequestInterception(true);
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
    else void req.continue();
  });
  const marker = async (nodes: number) => (await page.waitForFunction(async length => {
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open('opentv-canvas-drafts');
      request.onsuccess = () => resolve(request.result);
    });
    const records = db.transaction('drafts').objectStore('drafts').getAll();
    db.close();
    return new Promise<string | false>(resolve => {
      records.onsuccess = () => {
        const item = records.result[0];
        resolve(item && JSON.parse(item.payload).canvas.nodes.length === length && item.writeId);
      };
    });
  }, {}, nodes)).jsonValue();
  await page.locator(selector + ' .otv-node-eyebrow-title').click();
  await page.keyboard.press('Delete');
  const deletion = await marker(0);
  await page.keyboard.down('Control');
  await page.keyboard.press('z');
  await page.keyboard.up('Control');
  assert.equal(await marker(1), deletion);
});

for (const action of ['restore', 'discard']) {
  test('a double click cannot submit a second draft ' + action, async t => {
    const fixture = await fixtureForDraft(t);
    if (!fixture) return;
    const { open, route, selector, endpoint, screenshots } = fixture;
    const first = await open(route);
    await first.waitForSelector(selector);
    await first.setRequestInterception(true);
    first.on('request', req => {
      if (req.method() === 'PUT' && req.url() === endpoint) void req.abort();
      else void req.continue();
    });
    const failed = first.waitForRequest(req => req.method() === 'PUT' && req.url() === endpoint);
    await first.locator(selector + ' .otv-node-eyebrow-title').click();
    await first.keyboard.press('Delete');
    await failed;
    await first.close({ runBeforeUnload: false });
    const page = await open(route);
    const button = '[data-testid="canvas-draft-' + action + '"]';
    await page.waitForSelector(button);
    const requests = await page.evaluate(async selector => {
      const request = navigator.locks.request.bind(navigator.locks);
      const gate = Promise.withResolvers<void>();
      Object.assign(window, { resumeDraft: gate.resolve });
      const started = Promise.withResolvers<void>();
      let requests = 0;
      navigator.locks.request = (async (...args: Parameters<LockManager['request']>) => {
        if (args.length === 3) {
          requests++;
          started.resolve();
          await gate.promise;
        }
        return request(...args);
      }) as LockManager['request'];
      const button = document.querySelector<HTMLButtonElement>(selector)!;
      button.click();
      button.click();
      await started.promise;
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { requests, disabled: Array.from(button.parentElement!.querySelectorAll('button')).every(b => b.disabled) };
    }, button);
    assert.deepEqual(requests, { requests: 1, disabled: true });
    if (screenshots && action === 'restore') await page.screenshot({ path: path.join(screenshots, 'busy.png') });
    await page.evaluate(() => (window as Window & { resumeDraft?: () => void }).resumeDraft?.());
    await page.waitForSelector(button, { hidden: true });
  });
}

for (const location of ['home', 'canvas', 'contended']) {
  const contended = location === 'contended';
  test(contended ? 'recovery continues when another tab locks the saved draft' :
    'recovery retires only the already saved draft on ' + location, async t => {
    const fixture = await fixtureForDraft(t);
    if (!fixture) return;
    const { open, route, selector, project, canvas, store } = fixture;
    const first = await open(route);
    await first.waitForSelector(selector);
    const saved = await store.getCanvas(project.id, canvas.id);
    await first.waitForFunction(async () => (await indexedDB.databases()).some(db => db.name === 'opentv-canvas-drafts'));
    await first.evaluate(async (root, doc) => {
      const db = await new Promise<IDBDatabase>(resolve => {
        const req = indexedDB.open('opentv-canvas-drafts');
        req.onsuccess = () => resolve(req.result);
      });
      const tx = db.transaction('drafts', 'readwrite');
      const drafts = tx.objectStore('drafts');
      const now = Date.now();
      for (const [writer, name] of [['lost-ack', doc.name], ['unsaved', 'Unsent scene']]) {
        const canvas = { ...doc, name, revision: 'previous', updatedAt: '2025-01-01' };
        const payload = JSON.stringify({ canvas, past: [], future: [] });
        drafts.put({ payload, savedAt: writer === 'lost-ack' ? now : now - 1 }, ['local', root, doc.projectId, doc.id, writer]);
      }
      await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });
      db.close();
    }, project.rootDir, saved);
    // Take the writer lock after the scan's snapshot, before discardOrphan
    // can acquire it. The real ifAvailable request must see a busy lock.
    if (contended) await first.evaluateOnNewDocument(() => {
      const query = navigator.locks.query.bind(navigator.locks);
      navigator.locks.query = async () => {
        navigator.locks.query = query;
        const snapshot = await query();
        await new Promise<void>(resolve => {
          void navigator.locks.request('opentv-canvas:lost-ack', () => {
            resolve();
            return new Promise<void>(() => {});
          });
        });
        return snapshot;
      };
    });
    if (contended) await first.reload({ waitUntil: 'domcontentloaded' });
    else await first.close();
    const page = contended ? first : await open(location === 'home' ? '/' : route);
    await page.waitForSelector(location === 'home' ? '[data-testid="canvas-draft-open"]' : '[data-testid="canvas-draft-restore"]');
    assert.match(await page.$eval('.otv-confirm-body strong', el => el.textContent), /Unsent scene/);
    const writers = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>(resolve => {
        const req = indexedDB.open('opentv-canvas-drafts');
        req.onsuccess = () => resolve(req.result);
      });
      const keys = db.transaction('drafts').objectStore('drafts').getAllKeys();
      db.close();
      return new Promise<string[]>(resolve => { keys.onsuccess = () => resolve((keys.result as string[][]).map(key => key[4])); });
    });
    assert.deepEqual(writers, contended ? ['lost-ack', 'unsaved'] : ['unsaved']);
    assert.deepEqual(await store.getCanvas(project.id, canvas.id), saved);
  });
}

for (const addition of ['Undo', 'Redo']) {
  test('drag history preserves a second editor’s text card added before ' + addition, async t => {
    const fixture = await fixtureForDraft(t);
    if (!fixture) return;
    const { open, route, endpoint, selector, store, project, canvas, node } = fixture;
    const first = await open(route);
    const read = () => store.getCanvas(project.id, canvas.id);
    const saved = (page = first) => page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'PUT');
    const title = selector + ' .otv-node-eyebrow-title';
    await first.locator(title).hover();
    const box = await (await first.waitForSelector(title))!.boundingBox();
    assert.ok(box);
    const drag = saved();
    await first.mouse.move(box.x + 10, box.y + 8);
    await first.mouse.down();
    await first.mouse.move(box.x + 130, box.y + 8, { steps: 10 });
    await first.mouse.up();
    assert.equal((await drag).status(), 200);
    const moved = (await read()).nodes[0].position;
    assert.notDeepEqual(moved, node.position);

    // Hold each replay until we can check the optimistic canvas independently of the ACK.
    let release = Promise.withResolvers<void>();
    await first.setRequestInterception(true);
    first.on('request', request => {
      if (request.method() === 'PUT' && request.url() === endpoint) void release.promise.then(() => request.continue());
      else void request.continue();
    });
    let note: string | undefined;
    for (const action of ['Undo', 'Redo']) {
      if (action === addition) {
        const second = await open(route);
        await second.locator(title).click();
        const adding = saved(second);
        await second.keyboard.down('Control');
        await second.keyboard.press('d');
        await second.keyboard.up('Control');
        assert.equal((await adding).status(), 200);
        note = (await read()).nodes.find(n => n.id !== node.id)!.id;
        await first.bringToFront();
        await first.waitForSelector('.react-flow__node[data-id="' + note + '"]', { visible: true });
      }
      release = Promise.withResolvers<void>();
      const pending = first.waitForRequest(r => r.method() === 'PUT' && r.url() === endpoint);
      const response = saved();
      await first.keyboard.down('Control');
      if (action === 'Redo') await first.keyboard.down('Shift');
      await first.keyboard.press('z');
      if (action === 'Redo') await first.keyboard.up('Shift');
      await first.keyboard.up('Control');
      await pending;
      const ids = (page = first) => page.$$eval('.react-flow__node', cards => cards.map(card => card.getAttribute('data-id')));
      const visible = await ids();
      release.resolve();
      assert.equal((await response).status(), 200);
      const disk = await read();
      assert.deepEqual(disk.nodes.find(n => n.id === node.id)?.position, action === 'Undo' ? node.position : moved);
      const reopened = await open(route);
      await reopened.waitForSelector(selector);
      const expected = note ? [node.id, note] : [node.id];
      assert.deepEqual(visible, expected, action + ' while saving');
      assert.deepEqual(disk.nodes.map(n => n.id), expected, action + ' on disk');
      assert.deepEqual(await ids(reopened), expected, action + ' after reopening');
      await reopened.close();
      await first.bringToFront();
    }
  });
}

for (const change of ['move', 'deletion']) {
  test('drag history preserves a remote ' + change + ' received before pointer release', async t => {
    const fixture = await fixtureForDraft(t);
    if (!fixture) return;
    const { open, route, endpoint, selector, store, project, canvas, node } = fixture;
    const { node: other } = await store.addNode(project.id, canvas.id, {
      type: 'text', position: { x: 650, y: 150 }, data: { label: 'Second scene' },
    });
    const page = await open(route);
    const read = () => store.getCanvas(project.id, canvas.id);
    const saved = () => page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'PUT');
    const positions = (editor = page) => editor.$$eval('.react-flow__node', cards => cards.map(card => {
      const { m41: x, m42: y } = new DOMMatrix(getComputedStyle(card).transform);
      return { id: card.getAttribute('data-id'), position: { x, y } };
    }));
    const title = selector + ' .otv-node-eyebrow-title';
    await page.locator(title).hover();
    const box = await (await page.waitForSelector(title))!.boundingBox();
    assert.ok(box);
    const second = '.react-flow__node[data-id="' + other.id + '"]';
    await page.waitForSelector(second, { visible: true });
    assert.deepEqual((await positions())[1].position, other.position);
    await page.mouse.move(box.x + 10, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 130, box.y + 8, { steps: 10 });
    const moved = (await positions())[0].position;
    assert.notDeepEqual(moved, node.position);

    const remote = change === 'move' ? [{ ...other, position: { x: 820, y: 150 } }] : [];
    const base = await read();
    const response = await fetch(endpoint, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodes: [node, ...remote], expectedRevision: base.revision }),
    });
    assert.equal(response.status, 200);
    await page.waitForFunction((selector, deleted) => {
      const card = document.querySelector(selector);
      return deleted ? !card : card && new DOMMatrix(getComputedStyle(card).transform).m41 === 820;
    }, {}, second, change === 'deletion');

    for (const action of ['drag', 'undo', 'redo']) {
      const save = saved();
      if (action === 'drag') await page.mouse.up();
      else await page.locator('[data-testid="' + action + '-btn"]').click();
      assert.equal((await save).status(), 200);
      const expected = [
        { id: node.id, position: action === 'undo' ? node.position : moved },
        ...remote.map(({ id, position }) => ({ id, position })),
      ];
      const disk = await read();
      assert.deepEqual(disk.nodes.map(({ id, position }) => ({ id, position })), expected, action + ' on disk');
      assert.deepEqual(await positions(), expected, action + ' in editor');
      const reopened = await open(route);
      await reopened.waitForSelector(selector, { visible: true });
      assert.deepEqual(await positions(reopened), expected, action + ' after reopening');
      await reopened.close();
      await page.bringToFront();
    }
  });
}
