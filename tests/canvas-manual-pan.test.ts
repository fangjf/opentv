import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeValidWav } from './fixtures/media.ts';
import { cleanupServerHome, createServer } from './fixtures/server.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

async function openCanvas(
  t: TestContext, width: number, height: number,
  type: 'image' | 'video' | 'audio' | 'text' | 'script',
  aspectRatio?: '9:16' | '16:9', player = false,
) {
  const executablePath = resolveChromeBinary();
  const webDistDir = resolve('web/dist');
  if (!executablePath || !existsSync(join(webDistDir, 'index.html'))) {
    return t.skip('Requires built web/dist and local Chrome');
  }
  const root = await mkdtemp(join(tmpdir(), 'opentv-manual-pan-'));
  const cleanup = cleanupServerHome(t, root, 3);
  const handle = await createServer({
    port: 0, host: '127.0.0.1', webDistDir, enableWatcher: false, writeRuntimeState: false,
    projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'), prismCatalog: { env: 'off' },
  });
  cleanup(() => handle.close());
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox'] });
  cleanup(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({ width, height });
  const { project, canvas } = await handle.store.createProject({ name: 'Canvas composition' });
  const audio = player ? {
    audioTrackKind: 'sfx' as const, mode: 'text-to-sfx', model: 'elevenlabs/sfx-v3/text-to-sound-effects',
    outputAssets: [await handle.store.saveAssetBuffer(project.id, { filename: 'tone.wav', buffer: makeValidWav(5) })],
  } : {};
  await handle.store.updateCanvas(project.id, canvas.id, {
    nodes: [{ id: 'card', type, position: { x: 260, y: 160 },
      data: { label: type, nodeType: type, status: 'idle', ...audio, aspectRatio, prompt: 'A lighthouse at dawn' } }],
  });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.locator('.react-flow__node').click({ offset: { x: 50, y: 22 } });
  await page.waitForSelector('.otv-param-dock');
  if (aspectRatio && width > 640) await page.waitForFunction(() => {
    const card = document.querySelector('.react-flow__node.selected')?.getBoundingClientRect();
    const dock = document.querySelector('.otv-param-dock')?.getBoundingClientRect();
    return card && dock && dock.height >= 200 && dock.top >= card.bottom;
  });
  // Both hide while something moves. After that the dock alone may stay folded.
  const expectOverlays = async (hidden: boolean, folded = false) => {
    await page.waitForFunction((hide, fold) => ['.otv-param-dock-wrap', '.otv-node-actions'].every(selector => {
      const el = document.querySelector(selector);
      if (!el) return false;
      const style = getComputedStyle(el);
      return style.opacity === (hide ? '0' : '1') && (style.pointerEvents === 'none') === hide &&
        (hide || (style.visibility === 'hidden') === (fold && selector === '.otv-param-dock-wrap'));
    }), { timeout: 2500 }, hidden, folded);
  };
  const viewport = () => page.$eval('.react-flow__viewport', el => (el as HTMLElement).style.transform);
  const controls = () => page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const dock = rect('.otv-param-dock');
    const visible = ['.otv-dock-prompt-input', '[data-testid="dock-run-btn"]'].every(selector => {
      const el = document.querySelector(selector)!;
      const box = el.getBoundingClientRect();
      return box.height >= 24 && box.top >= dock.top && box.bottom <= dock.bottom &&
        el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    return visible && dock.bottom <= rect('.otv-canvas-bottom-bar').top - 8;
  });
  return { browser, page, viewport, controls, expectOverlays };
}

type Canvas = Exclude<Awaited<ReturnType<typeof openCanvas>>, void>;
const pause = () => new Promise(resolve => setTimeout(resolve, 400)); // longer than the delay before the dock makes room

// The first fit can still be running when the dock is already there.
async function settle({ viewport }: Canvas) {
  for (let last = ''; last !== (last = await viewport());) await pause();
}

// Pans with the middle button until the card is centered and starts `top` pixels below the edge of the stage.
async function panCardTo(context: Canvas, top: number, folded = true) {
  const { page, viewport, expectOverlays } = context;
  await settle(context);
  const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
  const card = await page.$eval('.react-flow__node.selected', el => el.getBoundingClientRect().toJSON());
  const [x, y] = [stage.left + 6, stage.top + 48];
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(x + stage.left + stage.width / 2 - card.left - card.width / 2, y + stage.top + top - card.top, { steps: 8 });
  await expectOverlays(true);
  const panned = await viewport();
  await page.mouse.up({ button: 'middle' });
  await expectOverlays(false, folded);
  await pause();
  assert.equal(await viewport(), panned);
}

// Clicking the card brings the dock back, and only then may the canvas move.
async function openDock({ page, controls, expectOverlays }: Canvas) {
  await page.locator('.react-flow__node.selected').click({ offset: { x: 50, y: 22 } });
  await expectOverlays(false);
  await pause();
  assert.ok(await controls());
}

for (const [width, height, top] of [[910, 610, 210], [960, 620, 230]] as const) {
  for (const type of ['image', 'video', 'audio', 'text', 'script'] as const) {
    test(`a panned ${type} keeps its place and its actions at ${width} × ${height}`, async t => {
      const context = await openCanvas(t, width, height, type, type === 'image' || type === 'video' ? '16:9' : undefined);
      if (!context) return;
      const { page } = context;
      await panCardTo(context, top);
      await openDock(context);
      await panCardTo(context, top);
      await page.click('.otv-node-actions button:is([aria-label="Duplicate"], [aria-label="复制节点"])');
      await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 2);
    });
  }
}

for (const [width, height] of [[710, 460], [740, 480], [800, 500], [980, 640]] as const) {
  test(`a panned audio player still plays at ${width} × ${height}`, async t => {
    const context = await openCanvas(t, width, height, 'audio', undefined, true);
    if (!context) return;
    const { page, viewport } = context;
    await panCardTo(context, height * 0.4);
    const panned = await viewport();
    await page.click('.otv-audio-play-btn');
    await page.waitForFunction(() => {
      const audio = document.querySelector('.otv-audio-player audio');
      return audio instanceof HTMLAudioElement && !audio.paused && audio.currentTime > 0.1;
    });
    assert.equal(await viewport(), panned);
  });
}

for (const type of ['image', 'video', 'audio', 'text'] as const) {
  test(`scrolling folds the ${type} dock, but not while somebody types in it`, async t => {
    const context = await openCanvas(t, 910, 610, type, type === 'image' || type === 'video' ? '16:9' : undefined);
    if (!context) return;
    const { page, viewport, expectOverlays } = context;
    await panCardTo(context, 210); // centered, so the dock has no room beside the card
    await openDock(context);
    await settle(context);
    const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
    const scroll = async () => {
      await page.mouse.move(stage.left + 10, stage.top + 48);
      const top = await page.$eval('.react-flow__node.selected', el => el.getBoundingClientRect().top);
      await page.mouse.wheel({ deltaX: 0.5, deltaY: top - stage.top - 210 });
    };
    // A small pan first: it must not count any more once somebody types.
    await page.mouse.move(stage.left + 10, stage.top + 48);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(stage.left + 10, stage.top + 30, { steps: 3 });
    await page.mouse.up({ button: 'middle' });
    await expectOverlays(false);
    await page.click('.otv-dock-prompt-input');
    await page.keyboard.type('QA');
    const prompt = () => page.$eval('.otv-dock-prompt-input', el => (el as HTMLElement).dataset.promptValue ?? '');
    await page.waitForFunction(() => document.querySelector<HTMLElement>('.otv-dock-prompt-input')?.dataset.promptValue?.includes('QA'));
    const typed = await prompt();
    await scroll();
    await pause();
    await expectOverlays(false);
    await page.keyboard.press('Backspace');
    await page.waitForFunction(length => document.querySelector<HTMLElement>('.otv-dock-prompt-input')?.dataset.promptValue?.length === length,
      {}, typed.length - 1);
    assert.equal(await prompt(), typed.replace('QA', 'Q'));
    assert.ok(await page.$('.react-flow__node.selected'));

    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await settle(context);
    await scroll();
    await expectOverlays(false, true);
    const moved = await viewport();
    await pause();
    assert.equal(await viewport(), moved);
    await openDock(context);
  });
}

test('dragging a card that was not selected keeps the canvas in place', async t => {
  const context = await openCanvas(t, 800, 600, 'text');
  if (!context) return;
  const { page, viewport, expectOverlays } = context;
  await panCardTo(context, 210);
  await openDock(context);
  await settle(context);
  const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
  await page.mouse.click(stage.left + 10, stage.top + 48);
  await page.waitForSelector('.otv-param-dock-wrap', { hidden: true });
  const card = await page.$eval('.react-flow__node', el => el.getBoundingClientRect().toJSON());
  const initial = await viewport();
  await page.mouse.move(card.left + 40, card.top + 18);
  await page.mouse.down();
  await page.mouse.move(card.left + 40, stage.top + 260, { steps: 12 });
  await pause(); // still holding the card
  assert.equal(await viewport(), initial);
  await page.mouse.up();
  await expectOverlays(false, true);
  await pause();
  assert.equal(await viewport(), initial);
});

test('a card dropped near the edge stays there, and losing the pointer restores its actions', async t => {
  const context = await openCanvas(t, 800, 600, 'image', '16:9');
  if (!context) return;
  const { browser, page, viewport, expectOverlays } = context;
  await settle(context);
  const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
  const card = await page.$eval('.react-flow__node.selected', el => el.getBoundingClientRect().toJSON());
  const initial = await viewport();
  await page.mouse.move(card.left + 40, card.top + 18);
  await page.mouse.down();
  await page.mouse.move(stage.left + (stage.width - card.width) / 2 + 40, stage.bottom - 224, { steps: 12 });
  await expectOverlays(true);
  await page.mouse.up();
  await expectOverlays(false, true);
  await pause();
  assert.equal(await viewport(), initial);
  await openDock(context);

  // Start another drag and interrupt it without a pointer release.
  const point = await page.$eval('.react-flow__node.selected', el => {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + 40, y: rect.top + 18 };
  });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 30, point.y - 15, { steps: 4 });
  await expectOverlays(true);
  const other = await browser.newPage();
  await other.bringToFront();
  await page.bringToFront();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.otv-node-actions')!).opacity === '1');
  await page.mouse.up();
});
