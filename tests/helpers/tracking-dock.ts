import type { Page } from 'puppeteer-core';

export async function triggerProviderGateFromDock(page: Page) {
  // The canvas recenters after node creation. Activate the button directly
  // so a moving dock cannot turn a coordinate click into a pane deselection.
  const runButton = '[data-testid="dock-run-btn"]:enabled';
  await page.waitForSelector(runButton, { visible: true });
  const runDock = () => page.$eval(runButton, (button) => (button as HTMLButtonElement).click());
  await runDock();
  await page.waitForSelector('[data-run-input="prompt"] .otv-dock-prompt-input:focus', { visible: true });
  await page.keyboard.type('private-gate-prompt');
  await page.waitForSelector('.otv-dock-prompt-input[data-prompt-value="private-gate-prompt"]');
  await runDock();
}
