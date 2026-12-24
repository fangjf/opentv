import type { DesktopTracker } from './startup.ts';

type Listener = { on(event: string, listener: () => void): unknown };
type WindowProbe = Listener & {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  webContents: Listener & { getURL(): string; executeJavaScript(code: string): Promise<boolean | 'hidden'> };
};

const sampled = Math.random();
let lastReport = -Infinity;

// Return only the probe result. React replaces the initial splash on its first
// commit, but a failed entry module can leave it in place after load.
const check = `(() => {
  const root = document.getElementById('root');
  if (document.hidden) return 'hidden';
  if (document.readyState !== 'complete' || !root || window.flushCanvasSaves) return false;
  const children = Array.from(root.children).filter(el => el.tagName !== 'STYLE');
  if (children.length === 1 && children[0].classList?.contains('otv-boot-splash')) return true;
  return !children.some(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) &&
    !root.innerText.trim();
})()`;

export function guardBlankWindow(
  win: WindowProbe, current: () => string | undefined, reload: () => void,
  tracker?: DesktopTracker, sample = sampled,
) {
  if (win.isDestroyed()) return;
  const contents = win.webContents;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let done = false;
  let deferred = false;
  let retryHidden = false;
  function reset() {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    deferred = false;
    retryHidden = false;
  }
  function schedule() {
    if (done || timer) return;
    deferred = false;
    const attempt = ++generation;
    timer = setTimeout(() => void probe(attempt), 15_000);
    timer.unref();
  }
  function defer() {
    deferred = true;
    // An activation can precede the visibility update. Consume it only once.
    if (retryHidden) {
      retryHidden = false;
      schedule();
    }
  }
  async function probe(attempt: number, previousUrl?: string) {
    timer = undefined;
    try {
      const origin = current();
      if (done || !origin || win.isDestroyed()) return;
      if (!win.isVisible() || win.isMinimized()) return defer();
      const url = contents.getURL();
      if (previousUrl && previousUrl !== url) return;
      if (new URL(url).origin !== new URL(origin).origin) return;
      const result = await contents.executeJavaScript(check);
      if (generation !== attempt || current() !== origin || win.isDestroyed() || contents.getURL() !== url) return;
      if (result === 'hidden' || !win.isVisible() || win.isMinimized()) return defer();
      retryHidden = false;
      if (result !== true) return;
      if (!previousUrl) {
        timer = setTimeout(() => void probe(attempt, url), 5000);
        timer.unref();
        return;
      }
      done = true;
      reload();
      const now = performance.now();
      if (sample < 0.05 && now - lastReport >= 60_000 && tracker?.isActive()) {
        lastReport = now;
        tracker.capture('desktop_recovery_event', { reason: 'blank_screen', action: 'reload' }, { surface: 'desktop' });
      }
    } catch {
      // A navigation can destroy the JS context. Only positive checks warrant a reload.
      if (generation === attempt) reset();
    }
  }
  contents.on('did-finish-load', () => { reset(); schedule(); });
  contents.on('did-start-loading', reset);
  for (const event of ['show', 'restore', 'focus']) {
    win.on(event, () => {
      retryHidden = true;
      if (event !== 'focus' || deferred) schedule();
    });
  }
  win.on('closed', () => { done = true; reset(); });
  schedule();
}
