import assert from 'node:assert/strict';
import { test } from 'node:test';

test('sidecar heap sample checks consent at each tick, caps volume and stops on shutdown', async t => {
  const { monitorHeap } = await import('../server/desktop-watchdog.ts');
  t.mock.timers.enable({ apis: ['setInterval'] });
  let active = false;
  const events: unknown[] = [];
  const tracker = { isActive: () => active, capture: (...args: unknown[]) => { events.push(args); } };
  const read = () => ({ used_heap_size: 75, heap_size_limit: 100 });
  monitorHeap(tracker, 0.05, read);
  const stop = monitorHeap(tracker, 0.01, read);
  t.mock.timers.tick(60_000);
  active = true;
  t.mock.timers.tick(59_999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, [['daemon-health', {
    heap_used_bytes: 75, heap_limit_bytes: 100, heap_usage_pct: 75,
  }, { surface: 'desktop' }]]);
  active = false;
  t.mock.timers.tick(60_000);
  stop();
  active = true;
  t.mock.timers.tick(60_000);
  assert.equal(events.length, 1);
});

test('desktop FPS measures short visible windows only, cancels on revoke and never resamples on grant', async t => {
  const { sampleFps } = await import('../web/src/tracking/fps.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let active = true;
  let frame: FrameRequestCallback | undefined;
  let sync = () => {};
  const events: unknown[] = [];
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const host = { document: doc, requestAnimationFrame(callback: FrameRequestCallback) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; } };
  const start = (sample: number) => sampleFps(() => active, cb => { sync = cb; },
    (...args) => events.push(args), sample, host);
  start(0.05);
  t.mock.timers.tick(60_000);
  assert.equal(typeof frame, 'undefined');
  start(0.01);
  t.mock.timers.tick(60_000);
  const tick = (now: number) => { const cb = frame; frame = undefined; cb?.(now); };
  for (let ms = 0; ms <= 2000; ms += 20) tick(ms);
  assert.deepEqual(events, [['desktop_fps_sample', { fps: 50 }]]);
  t.mock.timers.tick(59_999);
  assert.equal(typeof frame, 'undefined');
  t.mock.timers.tick(1);
  tick(100);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(typeof frame, 'undefined');
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(60_000);
  tick(200);
  active = false;
  sync();
  assert.equal(typeof frame, 'undefined');
  t.mock.timers.tick(120_000);
  assert.equal(events.length, 1);
  active = true;
  sync();
  t.mock.timers.tick(60_000);
  assert.equal(typeof frame, 'function');
});

test('a persistent blank workspace requests one guarded reload, independent of sampling and consent', async t => {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const events: unknown[] = [];
  const origin = 'http://127.0.0.1:4500';
  let blank = true;
  let url = origin + '/private';
  let reloads = 0;
  let active = true;
  const create = (sample: number) => {
    const webContents = Object.assign(new EventEmitter(), { getURL: () => url, executeJavaScript: async () => blank });
    const win = Object.assign(new EventEmitter(), {
      webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    });
    guardBlankWindow(win, () => origin, () => { reloads++; },
      { isActive: () => active, capture: (...args: unknown[]) => { events.push(args); } }, sample);
    webContents.emit('did-finish-load');
    return win;
  };
  const win = create(0);
  await tick(15_000);
  assert.equal(reloads, 0);
  blank = false;
  await tick(5000);
  assert.equal(reloads, 0);
  blank = true;
  win.webContents.emit('did-finish-load');
  await tick(15_000);
  url = 'https://example.invalid/';
  await tick(5000);
  assert.equal(reloads, 0);
  url = origin;
  win.webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
  assert.deepEqual(events, [['desktop_recovery_event', { reason: 'blank_screen', action: 'reload' }, { surface: 'desktop' }]]);
  win.webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
  active = false;
  create(0);
  create(0.9);
  create(0).emit('closed');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 3);
  assert.equal(events.length, 1);
});

test('white-screen confirmation cannot cross a route change or reload an editor with a save hook', async t => {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { runInNewContext } = await import('node:vm');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const origin = 'http://localhost:10000';
  let url = origin;
  let reloads = 0;
  const window = { flushCanvasSaves: undefined as undefined | (() => void) };
  const root = { children: [], innerText: '' };
  const document = { readyState: 'complete', hidden: false, getElementById: (id: string) => id === 'root' && root };
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => url, executeJavaScript: async (code: string) => runInNewContext(code, { document, window }),
  });
  guardBlankWindow(Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  }), () => origin, () => { reloads++; });
  await tick(15_000);
  url += '/other';
  await tick(5000);
  assert.equal(reloads, 0);
  webContents.emit('did-finish-load');
  window.flushCanvasSaves = () => {};
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 0);
  window.flushCanvasSaves = undefined;
  webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
});

test('only a hidden tooltip does not conceal a blank workspace, visible content prevents recovery', async t => {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { runInNewContext } = await import('node:vm');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const origin = 'http://localhost:10000';
  const tooltip = { checkVisibility: () => false };
  const visible = { checkVisibility: () => true };
  const root = { firstElementChild: tooltip, children: [tooltip, visible], textContent: '', innerText: '' };
  const document = { readyState: 'complete', hidden: false, getElementById: () => root };
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => origin, executeJavaScript: async (code: string) => runInNewContext(code, { document, window: {} }),
  });
  let reloads = 0;
  guardBlankWindow(Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  }), () => origin, () => { reloads++; });
  const check = async () => {
    webContents.emit('did-finish-load');
    for (const delay of [15_000, 5000]) {
      t.mock.timers.tick(delay);
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  await check();
  assert.equal(reloads, 0);
  root.children.pop();
  root.innerText = root.textContent = 'Loading';
  await check();
  assert.equal(reloads, 0);
  root.innerText = root.textContent = '';
  await check();
  assert.equal(reloads, 1);
  await check();
  assert.equal(reloads, 1);
});

test('a completed document stuck on the static boot splash recovers once, without interrupting startup', async t => {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { runInNewContext } = await import('node:vm');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const origin = 'http://127.0.0.1:4500';
  const style = { tagName: 'STYLE', checkVisibility: () => false };
  const splash = {
    className: 'otv-boot-splash', checkVisibility: () => true,
    get classList() { return { contains: (name: string) => this.className === name }; },
  };
  const root = { children: [style, splash], innerText: 'OpenTV Studio' };
  const document = { readyState: 'interactive', hidden: false, getElementById: () => root };
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => origin, executeJavaScript: async (code: string) => runInNewContext(code, { document, window: {} }),
  });
  let reloads = 0;
  guardBlankWindow(Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  }), () => origin, () => { reloads++; });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 0);
  document.readyState = 'complete';
  webContents.emit('did-finish-load');
  await tick(15_000);
  splash.className = 'otv-home-view';
  await tick(5000);
  assert.equal(reloads, 0);
  splash.className = 'otv-boot-splash';
  webContents.emit('did-finish-load');
  await tick(15_000);
  assert.equal(reloads, 0);
  await tick(5000);
  assert.equal(reloads, 1);
  webContents.emit('did-finish-load');
  await tick(15_000);
  await tick(5000);
  assert.equal(reloads, 1);
});

for (const phase of ['initial', 'confirmation', 'layout']) {
  test(`boot splash recovery handles ${phase === 'layout' ? 'reordered styles and extra classes' : 'a hidden ' + phase + ' check'}`, async t => {
    const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
    const { runInNewContext } = await import('node:vm');
    const { EventEmitter } = await import('node:events');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    };
    const style = { tagName: 'STYLE', checkVisibility: () => false };
    const className = phase === 'layout' ? 'branded otv-boot-splash compact' : 'otv-boot-splash';
    const splash = { className, classList: { contains: (name: string) => className.split(' ').includes(name) }, checkVisibility: () => true };
    const root = { children: phase === 'layout' ? [splash, style] : [style, splash], innerText: 'OpenTV Studio' };
    const document = { readyState: 'complete', hidden: false, getElementById: () => root };
    const origin = 'http://127.0.0.1:4500';
    let checks = 0;
    let reloads = 0;
    const webContents = Object.assign(new EventEmitter(), {
      getURL: () => origin,
      executeJavaScript: async (code: string) => {
        checks++;
        return runInNewContext(code, { document, window: {} });
      },
    });
    const win = Object.assign(new EventEmitter(), {
      webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    });
    guardBlankWindow(win, () => origin, () => { reloads++; });
    if (phase !== 'layout') {
      if (phase === 'confirmation') await tick(15_000);
      document.hidden = true;
      await tick(phase === 'initial' ? 15_000 : 5000);
      assert.equal(reloads, 0);
      document.hidden = false;
      win.emit('focus');
    }
    const before = checks;
    await tick(14_000);
    win.emit('focus');
    await tick(1000);
    assert.equal(checks, before + 1);
    await tick(4000);
    win.emit('focus');
    win.emit('show');
    win.emit('restore');
    await tick(1000);
    assert.equal(reloads, 1);
    win.emit('focus');
    win.emit('show');
    await tick(15_000);
    await tick(5000);
    assert.equal(reloads, 1);
    assert.equal(checks, before + 2);
  });
}

async function splashTiming(t: import('node:test').TestContext) {
  const { guardBlankWindow } = await import('../desktop/src/blank-window.ts');
  const { EventEmitter } = await import('node:events');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const origin = 'http://127.0.0.1:4500';
  const state = { ready: true, result: true as boolean | 'hidden', checks: 0, reloads: 0 };
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => origin,
    executeJavaScript: async () => { state.checks++; return state.result; },
  });
  const win = Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  });
  guardBlankWindow(win, () => state.ready ? origin : undefined, () => { state.reloads++; });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { state, win, webContents, tick };
}

test('a slow startup gets the full grace period after load even when shown during navigation', async t => {
  const { state, win, webContents, tick } = await splashTiming(t);
  webContents.emit('did-start-loading');
  win.emit('show');
  await tick(14_500);
  webContents.emit('did-finish-load');
  await tick(500);
  await tick(5000);
  assert.equal(state.reloads, 0);
  await tick(9500);
  assert.equal(state.checks, 1);
  await tick(4999);
  state.result = false; // Home replaces the splash just before confirmation.
  await tick(1);
  assert.equal(state.checks, 2);
  assert.equal(state.reloads, 0);
});

test('load completion replaces a timer that would expire before the service URL is published', async t => {
  const { state, webContents, tick } = await splashTiming(t);
  state.ready = false;
  await tick(14_999);
  webContents.emit('did-finish-load');
  await tick(1);
  state.ready = true;
  await tick(14_999);
  assert.equal(state.checks, 1);
  await tick(5000);
  assert.equal(state.reloads, 1);
});

for (const event of ['focus', 'show', 'restore']) {
  test(`a stale hidden result just after ${event} gets one bounded retry`, async t => {
    const { state, win, tick } = await splashTiming(t);
    await tick(14_995);
    win.emit(event);
    state.result = 'hidden';
    await tick(5);
    assert.equal(state.checks, 1);
    await tick(15_000);
    await tick(120_000);
    assert.equal(state.checks, 2);
    assert.equal(state.reloads, 0);

    win.emit('focus');
    state.result = true;
    await tick(15_000);
    await tick(4995);
    win.emit(event);
    state.result = 'hidden';
    await tick(5);
    state.result = true; // Visibility catches up without another activation.
    await tick(15_000);
    await tick(5000);
    assert.equal(state.reloads, 1);
  });
}
