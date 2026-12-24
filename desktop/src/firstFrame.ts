import type { DesktopTracker, startupTiming } from './startup.ts';

type FrameWindow = {
  webContents: {
    executeJavaScript(code: string): Promise<boolean>;
    isLoadingMainFrame?(): boolean;
    once?(event: 'did-finish-load', callback: () => void): unknown;
    removeListener?(event: 'did-finish-load', callback: () => void): unknown;
  };
  isDestroyed?(): boolean;
};
type Timing = ReturnType<typeof startupTiming>;

export async function reportFirstFrame(
  win: FrameWindow, started: number, activation: Promise<void>, timing: Timing,
  tracker: DesktopTracker | undefined, warm: boolean, active: () => boolean,
  observed: (visible: boolean) => void,
) {
  const visible = await observeHome(win, activation, started) && !win.isDestroyed?.();
  observed(visible);
  if (!visible || !active()) return;
  return tracker ? reportHome(timing, tracker, warm) : Math.round(performance.now());
}

export function reportHome(timing: Timing, tracker: DesktopTracker, warm: boolean) {
  if (timing.offsets.home_interactive_ms !== undefined) return;
  const ms = timing.mark('home_interactive');
  tracker.capture('desktop_startup', {
    ...timing.offsets, platform: process.platform, arch: process.arch, startup_type: warm ? 'warm' : 'cold',
  }, { surface: 'desktop' });
  return ms;
}

// did-finish-load can precede React's lazy route commit. Observe only the
// first visible home or canvas frame, with no renderer-controlled metric payload.
export async function observeHome(
  win: FrameWindow, activation?: Promise<void>, started = performance.now(), now = () => performance.now(),
) {
  const deadline = started + 30_000;
  await activation;
  const remaining = Math.ceil(deadline - now());
  if (remaining <= 0 || win.isDestroyed?.()) return false;
  // A preload recovery reload can discard the renderer's pending promise.
  // Observe one replacement document without extending the launch deadline.
  const reload = Promise.withResolvers<'reload'>();
  const loaded = () => reload.resolve('reload');
  const expired = Promise.withResolvers<false>();
  const timer = setTimeout(() => expired.resolve(false), remaining);
  timer.unref?.();
  win.webContents.once?.('did-finish-load', loaded);
  try {
    const original = paint(win, remaining).catch<false | 'reload'>(() =>
      !win.isDestroyed?.() && win.webContents.isLoadingMainFrame?.() ? reload.promise : false);
    const first = await Promise.race([original, reload.promise, expired.promise]);
    if (first !== 'reload') return first && now() <= deadline;
    const left = Math.ceil(deadline - now());
    if (left <= 0 || win.isDestroyed?.()) return false;
    return await Promise.race([paint(win, left), expired.promise]) && now() <= deadline;
  } catch {
    // fail-open: A second navigation or destruction can invalidate the replacement frame.
    return false;
  } finally {
    clearTimeout(timer);
    win.webContents.removeListener?.('did-finish-load', loaded);
  }
}

function paint(win: FrameWindow, remaining: number) {
  return win.webContents.executeJavaScript(`new Promise(resolve => {
    const view = () => document.querySelector('[data-testid="home-view"], .react-flow');
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => { observer.disconnect(); resolve(false); }, ${remaining});
    let checking = false;
    function check() {
      if (checking || !view()) return;
      checking = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        checking = false;
        if (!view()?.getClientRects().length) return;
        observer.disconnect();
        clearTimeout(timer);
        resolve(true);
      }));
    }
    observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'hidden', 'class']
    });
    check();
  })`);
}
