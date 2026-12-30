import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import { createServer } from '../server/index.ts';
import { listLocalVideoModels } from '../server/providers/local-video.ts';
import type { AccountStatus, CanvasNode, ModelDescriptor, ProviderConfig } from '../shared/types.ts';
import {
  hasConfiguredRemoteProvider,
  needsProviderSetupForAgent,
  needsProviderSetupForNode,
  needsProviderSetupForWorkflow,
} from '../web/src/utils/providerReadiness.ts';

function makeNode(
  id: string,
  type: CanvasNode['type'],
  extra: Partial<CanvasNode['data']> = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: 0, y: 0 },
    data: {
      label: `Node ${id}`,
      nodeType: type,
      title: `Node ${id}`,
      status: 'idle',
      ...extra,
    },
  };
}

const SIGNED_OUT: AccountStatus = {
  mode: 'byok',
  signedIn: false,
  connectorInstalled: true,
  checkedAt: '2026-12-15T00:00:00.000Z',
};

const SIGNED_IN: AccountStatus = {
  mode: 'hybrid',
  signedIn: true,
  email: 'creator@example.com',
  connectorInstalled: true,
  checkedAt: '2026-12-15T00:00:00.000Z',
};

const UNCONFIGURED_PROVIDERS: ProviderConfig[] = [
  { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true },
  { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
  { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: false, hasApiKey: false },
];

test('needsProviderSetupForNode blocks unconfigured remote AI nodes and preserves local-only nodes', () => {
  const imageNode = makeNode('img-1', 'image', { model: 'google/nano-banana-3' });
  const videoNode = makeNode('vid-1', 'video', { model: 'minimax/h3-developer/image-to-video' });
  const editorNode = makeNode('ed-1', 'editor');
  const stage3dNode = makeNode('s3d-1', 'stage3d');

  assert.equal(needsProviderSetupForNode(imageNode, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  assert.equal(needsProviderSetupForNode(videoNode, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  assert.equal(needsProviderSetupForNode(editorNode, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), false);
  assert.equal(needsProviderSetupForNode(stage3dNode, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), false);
});

test('needsProviderSetupForNode allows OpenDesign signed-in users and configured BYOK providers', () => {
  const imageNode = makeNode('img-1', 'image', { model: 'google/nano-banana-3' });
  assert.equal(needsProviderSetupForNode(imageNode, SIGNED_IN, UNCONFIGURED_PROVIDERS, true), false);

  const byokReady: ProviderConfig[] = [
    ...UNCONFIGURED_PROVIDERS.slice(0, 1),
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
  ];
  assert.equal(hasConfiguredRemoteProvider(SIGNED_OUT, byokReady), true);
  assert.equal(needsProviderSetupForNode(imageNode, SIGNED_OUT, byokReady, true), false);

  const comfyReady: ProviderConfig[] = [
    ...UNCONFIGURED_PROVIDERS,
    { id: 'comfyui', kind: 'openai-compatible', name: 'ComfyUI', enabled: true, baseUrl: 'http://127.0.0.1:8188' },
  ];
  assert.equal(needsProviderSetupForNode(imageNode, SIGNED_OUT, comfyReady, true), false);
});

test('Agnes video readiness requires a key and the selected official channel', () => {
  const provider: ProviderConfig = { id: 'studio', name: 'Studio', kind: 'openai-compatible', enabled: true,
    baseUrl: 'https://api.agnes-ai.cn/v1/', hasApiKey: true };
  const node = makeNode('clip', 'video', { providerId: provider.id, model: 'agnes-video-2.5' });
  const blocked = (changes: Partial<ProviderConfig>) => needsProviderSetupForNode(node, SIGNED_OUT, [{ ...provider, ...changes }], true);
  assert.equal(blocked({}), false);
  assert.equal(blocked({ baseUrl: 'https://apihub.agnes-ai.com/v1' }), false);
  for (const baseUrl of ['https://api.agnes-ai.cn', 'https://apihub.agnes-ai.com/']) {
    assert.equal(blocked({ baseUrl }), false);
    assert.equal(blocked({ baseUrl, hasApiKey: false }), true);
  }
  assert.equal(blocked({ hasApiKey: false }), true);
  assert.equal(blocked({ id: 'another-channel' }), true);
  for (const baseUrl of [
    'https://api.agnes-ai.cn.example/v1', 'https://api.agnes-ai.cn/proxy/v1', 'http://api.agnes-ai.cn/v1',
    'http://api.agnes-ai.cn', 'https://api.agnes-ai.cn:9443', 'https://user@api.agnes-ai.cn',
    'https://api.agnes-ai.cn/?', 'https://apihub.agnes-ai.com/#',
    'https://api.agnes-ai.cn/v1?proxy', 'https://apihub.agnes-ai.com/v1#other',
    'https://api.agnes-ai.cn/?proxy', 'https://api.agnes-ai.cn/#other', 'https://apihub.agnes-ai.com/v2',
  ]) {
    assert.equal(blocked({ baseUrl }), true);
  }
});

test('needsProviderSetupForNode allows local MiniMax H3 video runs without remote keys', () => {
  const providersWithLocalH3: ProviderConfig[] = [
    ...UNCONFIGURED_PROVIDERS,
    { id: 'local-minimax-h3', kind: 'local-video', name: 'Local MiniMax H3', enabled: true },
  ];

  const localVideoNode = makeNode('vid-local', 'video', {
    model: 'local-minimax-h3',
    providerId: 'local-minimax-h3',
  });
  const modelOnlyNode = makeNode('h3', 'video', { model: 'local/minimax-h3-fl2va' });
  assert.equal(needsProviderSetupForNode(modelOnlyNode, SIGNED_OUT, providersWithLocalH3, true), false);
  assert.equal(needsProviderSetupForWorkflow([modelOnlyNode], undefined, SIGNED_OUT, providersWithLocalH3, true), false);
  assert.equal(needsProviderSetupForNode(modelOnlyNode, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  const cloudVideoNode = makeNode('vid-cloud', 'video', {
    model: 'minimax/h3-developer/image-to-video',
  });

  assert.equal(needsProviderSetupForNode(localVideoNode, SIGNED_OUT, providersWithLocalH3, true), false);
  assert.equal(needsProviderSetupForNode(cloudVideoNode, SIGNED_OUT, providersWithLocalH3, true), true);
});

test('needsProviderSetupForNode fails open before bootstrap finishes', () => {
  const imageNode = makeNode('img-1', 'image');
  assert.equal(needsProviderSetupForNode(imageNode, null, [], false), false);
  assert.equal(needsProviderSetupForNode(imageNode, null, [], true), false);
});

test('needsProviderSetupForWorkflow checks AI nodes in scope and ignores editor-only workflows', () => {
  const nodes: CanvasNode[] = [
    makeNode('img-1', 'image'),
    makeNode('ed-1', 'editor'),
  ];

  assert.equal(needsProviderSetupForWorkflow(nodes, undefined, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  assert.equal(needsProviderSetupForWorkflow(nodes, ['ed-1'], SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), false);
  assert.equal(needsProviderSetupForWorkflow(nodes, undefined, SIGNED_IN, UNCONFIGURED_PROVIDERS, true), false);
});

function assertGate(node: CanvasNode, providers: ProviderConfig[], expected: boolean, account: AccountStatus | null = SIGNED_OUT) {
  assert.equal(needsProviderSetupForNode(node, account, providers, true), expected);
  assert.equal(needsProviderSetupForWorkflow([node], undefined, account, providers, true), expected);
}

test('enabled compatible endpoints can run keyless except for built-in cloud presets', () => {
  const node = makeNode('text', 'text', { mode: 'llm' });
  const endpoint: ProviderConfig = {
    id: 'openai-compatible', name: 'Custom', kind: 'openai-compatible',
    enabled: true, baseUrl: 'http://127.0.0.1:11434/v1',
  };
  for (const id of ['openai-compatible', 'ollama', 'lm-studio', 'vllm']) {
    assertGate(node, [...UNCONFIGURED_PROVIDERS, { ...endpoint, id }], false);
  }
  assertGate(node, [{ ...endpoint, enabled: false }], true);
  assertGate(node, [{ ...endpoint, baseUrl: '  ' }], true);
  for (const id of ['openrouter', 'openai', 'gemini', 'deepseek', 'new-api']) {
    assertGate(node, [{ ...endpoint, id }], true);
    assertGate(node, [{ ...endpoint, id, hasApiKey: true }], false);
  }
});

test('local image and video models match enabled providers, including custom IDs and aliases', () => {
  const provider: ProviderConfig = {
    id: 'studio', kind: 'local-video', name: 'Studio', enabled: true,
    customModels: [{
      id: 'custom-still', aliases: ['studio-alias'], name: 'Still', displayName: 'Still',
      providerId: 'studio', providerKind: 'local-video', modality: 'image', categories: [], costTier: 'standard',
    }],
  };
  const providers = [...UNCONFIGURED_PROVIDERS, provider];
  for (const type of ['image', 'video'] as const) {
    assertGate(makeNode(type, type, { providerId: 'studio' }), providers, false);
  }
  for (const descriptor of listLocalVideoModels(provider)) {
    for (const model of [descriptor.id, ...(descriptor.aliases ?? [])]) {
      const node = makeNode(model, descriptor.modality === 'image' ? 'image' : 'video', { model });
      assertGate(node, providers, false);
      assertGate(node, [{ ...provider, enabled: false }], true);
    }
  }
  assertGate(makeNode('remote', 'image', { model: 'google/nano-banana-3/text-to-image' }), providers, true);
  assertGate(makeNode('text', 'text', { mode: 'llm', providerId: 'studio' }), providers, true);
  assertGate(makeNode('passive-text', 'text', { prompt: 'Static story seed' }), providers, false);
});

test('either missing bootstrap result leaves node and workflow execution available', () => {
  const node = makeNode('image', 'image');
  assertGate(node, UNCONFIGURED_PROVIDERS, false, null);
  assertGate(node, [], false);
});

test('OPEND-7131: text-only openai-compatible BYOK blocks video nodes and media-only fal blocks text nodes', () => {
  const textByokOnly: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: false },
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
    {
      id: 'text-byok',
      kind: 'openai-compatible',
      name: 'Text BYOK',
      enabled: true,
      baseUrl: 'https://api.example.invalid/v1',
      hasApiKey: true,
    },
  ];
  const textNode = makeNode('txt-1', 'text', { mode: 'llm' });
  const passiveTextNode = makeNode('txt-passive', 'text', { prompt: 'Passthrough prompt' });
  const videoNode = makeNode('vid-1', 'video', { model: 'minimax/h3-developer/text-to-video' });
  assertGate(textNode, textByokOnly, false);
  assertGate(videoNode, textByokOnly, true);

  const falOnly: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: false },
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
    { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: true, hasApiKey: true },
  ];
  assertGate(videoNode, falOnly, false);
  assertGate(textNode, falOnly, true);
  assertGate(passiveTextNode, falOnly, false);

  // Disabled OpenDesign provider does not count as ready even if signedIn === true
  const disabledOd: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: false },
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
  ];
  assertGate(videoNode, disabledOd, true, SIGNED_IN);

  // Ark Seedance via openai-compatible provider remains video-ready when keyed (OPEND-7156),
  // while keyless Ark and non-Ark text-only compatible endpoints stay blocked.
  const arkReady: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: false },
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
    {
      id: 'volcengine-ark',
      kind: 'openai-compatible',
      name: 'Volcengine Ark',
      enabled: true,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      hasApiKey: true,
    },
  ];
  const arkKeyless: ProviderConfig[] = arkReady.map((p) =>
    p.id === 'volcengine-ark' ? { ...p, hasApiKey: false } : p,
  );
  const seedanceVideoNode = makeNode('vid-ark', 'video', {
    model: 'doubao-seedance-2-5-flash-261115',
    providerId: 'volcengine-ark',
  });
  const modelLessVideoNode = makeNode('vid-ark-default', 'video', { prompt: 'Ocean sunset' });
  const arkCatalog: ModelDescriptor[] = [
    {
      id: 'doubao-seedance-2-5-260628',
      name: 'Doubao Seedance 2.5',
      displayName: 'Doubao Seedance 2.5',
      providerId: 'volcengine-ark',
      providerKind: 'openai-compatible',
      modality: 'video',
      categories: ['IMAGE-TO-VIDEO'],
      costTier: 'standard',
      available: true,
    },
  ];
  assert.equal(needsProviderSetupForNode(seedanceVideoNode, SIGNED_OUT, arkReady, true), false);
  assert.equal(needsProviderSetupForWorkflow([seedanceVideoNode], undefined, SIGNED_OUT, arkReady, true), false);
  assert.equal(needsProviderSetupForNode(modelLessVideoNode, SIGNED_OUT, arkReady, true, arkCatalog), false);
  assert.equal(needsProviderSetupForWorkflow([modelLessVideoNode], undefined, SIGNED_OUT, arkReady, true, arkCatalog), false);
  assert.equal(needsProviderSetupForNode(seedanceVideoNode, SIGNED_OUT, arkKeyless, true, arkCatalog), true);
  assert.equal(needsProviderSetupForNode(seedanceVideoNode, SIGNED_OUT, textByokOnly, true), true);
  const bare = makeNode('bare', 'video', { model: seedanceVideoNode.data.model });
  const accountModel: ModelDescriptor = { ...arkCatalog[0], id: `opendesign:${bare.data.model}`,
    providerId: 'opendesign-account', providerKind: 'opendesign-account' };
  const hybrid = UNCONFIGURED_PROVIDERS.map(provider => ({ ...provider, hasApiKey: provider.kind === 'atlascloud' }));
  assert.equal(needsProviderSetupForWorkflow([bare], undefined, SIGNED_IN, hybrid, true, [accountModel]), true);
  assert.equal(needsProviderSetupForNode(bare, SIGNED_IN, UNCONFIGURED_PROVIDERS, true, [accountModel]), false);
  for (const node of [makeNode('ark', 'video', { model: seedanceVideoNode.data.model }),
    makeNode('image', 'image', { model: 'doubao-seedream-5-0-flash-260915' })]) {
    assertGate(node, textByokOnly, true);
    assertGate(node, [...textByokOnly, ...falOnly], true);
    assertGate(node, arkReady, false);
  }
});

test('needsProviderSetupForAgent gates unconfigured built-in agent and never blocks local CLI agents', () => {
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  assert.equal(needsProviderSetupForAgent('builtin', SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  assert.equal(needsProviderSetupForAgent(undefined, SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), true);
  assert.equal(needsProviderSetupForAgent('codex', SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), false);
  assert.equal(needsProviderSetupForAgent('claude', SIGNED_OUT, UNCONFIGURED_PROVIDERS, true), false);
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_IN, UNCONFIGURED_PROVIDERS, true), false);
  const withByok: ProviderConfig[] = [
    ...UNCONFIGURED_PROVIDERS.slice(0, 1),
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true },
  ];
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, withByok, true), false);
  assert.equal(needsProviderSetupForAgent('native', SIGNED_OUT, withByok, true), false);
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, UNCONFIGURED_PROVIDERS, false), false);

  // Media-only fal BYOK does not satisfy built-in agent text/LLM requirement (OPEND-7131 / TV-95)
  const falOnly: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: false },
    { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: false },
    { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: true, hasApiKey: true },
  ];
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, falOnly, true), true);
  assert.equal(needsProviderSetupForAgent('native', SIGNED_OUT, falOnly, true), true);
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

test('ProviderSetupModal blocks Escape and Cmd/Ctrl+, while home-launch resume is in flight', async (t) => {
  const chrome = resolveChromeBinary();
  if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
    t.skip('Requires npm run build and Chrome binary');
    return;
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-provider-setup-modal-'));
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
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });
  t.after(async () => {
    await browser.close().catch(() => undefined);
    await handle.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  let signedIn = false;
  let createStartedResolve: (() => void) | undefined;
  const createStarted = new Promise<void>((resolve) => {
    createStartedResolve = resolve;
  });
  let releaseCreateResolve: (() => void) | undefined;
  const releaseCreate = new Promise<void>((resolve) => {
    releaseCreateResolve = resolve;
  });
  t.after(() => releaseCreateResolve?.());

  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    const target = new URL(request.url());
    if (target.origin !== baseUrl) return request.abort();
    if (target.pathname === '/api/account/status') {
      return request.respond({
        contentType: 'application/json',
        body: JSON.stringify({ account: signedIn ? SIGNED_IN : SIGNED_OUT }),
      });
    }
    if (target.pathname === '/api/account/login' && request.method() === 'POST') {
      signedIn = true;
      return request.respond({
        contentType: 'application/json',
        body: JSON.stringify({ account: SIGNED_IN }),
      });
    }
    if (target.pathname === '/api/providers' && request.method() === 'GET') {
      return request.respond({
        contentType: 'application/json',
        body: JSON.stringify({ providers: UNCONFIGURED_PROVIDERS }),
      });
    }
    if (target.pathname === '/api/models') {
      return request.respond({
        contentType: 'application/json',
        body: JSON.stringify({ models: signedIn ? [{
          id: 'opendesign:director', name: 'Director', displayName: 'Director', modality: 'text',
          providerId: 'opendesign-account', providerKind: 'opendesign-account', available: true, categories: [],
        }] : [] }),
      });
    }
    if (target.pathname === '/api/projects' && request.method() === 'POST') {
      createStartedResolve?.();
      await releaseCreate;
      return request.respond({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Simulated createProject failure' }),
      });
    }
    return request.continue();
  });

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="home-composer-input"]', { visible: true });
  await page.type('[data-testid="home-composer-input"]', 'Neon rain short drama');
  await page.keyboard.press('Enter');

  await page.waitForSelector('[data-testid="provider-setup-signin-btn"]', { visible: true });
  await page.click('[data-testid="provider-setup-signin-btn"]');
  await page.waitForSelector('[data-testid="provider-setup-continue-btn"]:enabled', { visible: true });

  await page.click('[data-testid="provider-setup-continue-btn"]');
  await createStarted;
  await page.waitForSelector('[data-testid="provider-setup-continue-btn"]:disabled');

  // Global shortcuts must not dismiss or replace the modal while resuming is in flight.
  await page.keyboard.press('Escape');
  await page.keyboard.down('Control');
  await page.keyboard.press(',');
  await page.keyboard.up('Control');
  await page.evaluate(() => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true, cancelable: true }));
  });
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.ok(
    await page.$('[data-testid="provider-setup-modal"]'),
    'ProviderSetupModal should stay mounted while home-launch createProject is in flight',
  );
  assert.equal(
    await page.evaluate(() => window.location.pathname),
    '/',
    'Cmd/Ctrl+, should not navigate to Settings while resuming',
  );

  // Once createProject fails, modal remains open for retry and Escape works again.
  releaseCreateResolve?.();
  await page.waitForSelector('[data-testid="provider-setup-continue-btn"]:not(:disabled)');
  assert.ok(await page.$('[data-testid="provider-setup-modal"]'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="provider-setup-modal"]', { hidden: true });
});

test('a compatible video catalog only unlocks the selected model on its own keyed provider', () => {
  const provider: ProviderConfig = {
    id: 'custom', name: 'Studio', enabled: true, hasApiKey: true, kind: 'openai-compatible', baseUrl: 'https://studio.example/v1',
  };
  const model: ModelDescriptor = {
    id: 'clip', name: 'Clip', displayName: 'Clip', modality: 'video', providerId: provider.id,
    providerKind: provider.kind, categories: ['TEXT-TO-VIDEO'], costTier: 'standard',
  };
  const node = makeNode('clip', 'video', { providerId: provider.id, model: model.id });
  const blocked = (entry: ModelDescriptor, channel = provider) =>
    needsProviderSetupForNode(node, SIGNED_OUT, [channel], true, [entry]);
  assert.equal(blocked(model), false);
  assert.equal(blocked({ ...model, modality: 'text' }), true);
  assert.equal(blocked({ ...model, id: 'other' }), true);
  assert.equal(blocked({ ...model, available: false }), true);
  assert.equal(blocked(model, { ...provider, hasApiKey: false }), true);
  assert.equal(blocked(model, { ...provider, id: 'other' }), true);
  assert.equal(needsProviderSetupForWorkflow([node], undefined, SIGNED_OUT, [{ ...provider, customModels: [model] }], true), false);
});

test('an Agnes manual override or loaded disabled entry blocks a pinned video even with another provider', () => {
  const provider: ProviderConfig = { id: 'studio', name: 'Studio', kind: 'openai-compatible', enabled: true,
    baseUrl: 'https://api.agnes-ai.cn/v1', hasApiKey: true };
  const model: ModelDescriptor = { id: 'agnes-video-2.5', name: 'Agnes', displayName: 'Agnes', modality: 'video',
    providerId: provider.id, providerKind: provider.kind, categories: ['TEXT-TO-VIDEO'], costTier: 'standard' };
  const node = makeNode('video', 'video', { providerId: provider.id, model: model.id });
  const blocked = (models?: ModelDescriptor[], customModels?: ModelDescriptor[]) => needsProviderSetupForNode(
    node, SIGNED_IN, [{ ...provider, customModels }, { ...provider, id: 'second' }], true, models);
  assert.equal(blocked([model]), false);
  assert.equal(blocked([{ ...model, available: false }]), true);
  assert.equal(blocked([{ ...model, modality: 'text' }]), true);
  assert.equal(blocked([model], [{ ...model, modality: 'text' }]), true);
  assert.equal(blocked(undefined, [{ ...model, available: false }]), true);
});

test('native video names on a relay need an explicit Videos API declaration before discovery', () => {
  const provider: ProviderConfig = { id: 'relay', name: 'Relay', kind: 'openai-compatible', enabled: true,
    baseUrl: 'https://relay.example/v1', hasApiKey: true };
  for (const id of ['agnes-video-2.5', 'doubao-seedance-1-5-pro']) {
    const model: ModelDescriptor = { id, name: id, displayName: id, modality: 'video', providerId: provider.id,
      providerKind: provider.kind, categories: ['TEXT-TO-VIDEO'], costTier: 'standard' };
    const node = makeNode('video', 'video', { providerId: provider.id, model: id });
    const blocked = () => needsProviderSetupForNode(node, SIGNED_OUT, [{ ...provider, customModels: [model] }], true);
    assert.equal(blocked(), true);
    model.compatible = { source: 'manual', protocol: 'openai-videos', declared: { protocol: 'openai-videos' } };
    assert.equal(blocked(), false);
  }
});

test('prefixed native video IDs stay ready before the pinned catalog loads', () => {
  for (const [baseUrl, id] of [
    ['https://api.agnes-ai.cn/v1', 'agnes-video-3.0-preview'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'doubao-seedance-1-5-pro-251215'],
  ]) {
    const provider: ProviderConfig = { id: 'studio', name: 'Studio', kind: 'openai-compatible', enabled: true, baseUrl, hasApiKey: true };
    const node = makeNode('video', 'video', { providerId: provider.id, model: 'studio/' + id });
    assert.equal(needsProviderSetupForNode(node, SIGNED_OUT, [provider], true), false);
    node.data.model = 'other/' + id;
    assert.equal(needsProviderSetupForNode(node, SIGNED_OUT, [provider], true), true);
  }
});

for (const [baseUrl, id, protocol] of [
  ['https://studio.example/v1', 'clip', 'openai-videos'],
  ['https://api.agnes-ai.cn/v1', 'agnes-video-2.5', 'agnes-video'],
] as const) {
  test(`automatic protocol on a saved ${protocol} video stays ready before and after catalog sync`, () => {
    const model: ModelDescriptor = {
      id, name: id, displayName: id, modality: 'video', providerId: 'studio',
      providerKind: 'openai-compatible', categories: [], costTier: 'standard',
      compatible: { source: 'manual', protocol: 'unsupported', declared: { maxInputImages: 1 } },
    };
    const provider: ProviderConfig = { id: 'studio', name: 'Studio', kind: 'openai-compatible', baseUrl,
      enabled: true, hasApiKey: true, customModels: [model] };
    const node = makeNode('video', 'video', { providerId: provider.id, model: id });
    const blocked = (models?: ModelDescriptor[]) => needsProviderSetupForNode(node, SIGNED_OUT, [provider], true, models);
    assert.equal(blocked(), false);
    assert.equal(needsProviderSetupForWorkflow([node], undefined, SIGNED_IN, [provider], true), false);
    assert.equal(blocked([{ ...model, compatible: { source: 'catalog', protocol, declared: {} } }]), false);
    assert.equal(blocked([{ ...model, available: false }]), true);
    assert.equal(blocked([{ ...model, compatible: { source: 'catalog', protocol: 'unsupported', declared: {} } }]), true);
    model.compatible!.declared.protocol = protocol === 'openai-videos' ? 'agnes-video' : 'openai-videos';
    assert.equal(blocked(), true);
    // Hand-written overrides may predate the nested declaration.
    Object.assign(model, { compatible: { source: 'manual', protocol: 'unsupported' } });
    assert.equal(blocked(), false);
  });
}

test('a cached video result neither blocks a live model nor authorizes an unlisted generic sender', () => {
  const model: ModelDescriptor = {
    id: 'clip', name: 'clip', displayName: 'clip', modality: 'video', providerId: 'studio',
    providerKind: 'openai-compatible', categories: [], costTier: 'standard',
    compatible: { source: 'catalog', protocol: 'openai-videos', declared: {} },
  };
  const provider: ProviderConfig = { id: 'studio', name: 'Studio', kind: 'openai-compatible', baseUrl: 'https://studio.example/v1',
    enabled: true, hasApiKey: true, customModels: [model] };
  const node = makeNode('video', 'video', { providerId: provider.id, model: model.id });
  assert.equal(needsProviderSetupForNode(node, SIGNED_OUT, [provider], true), true);
  provider.customModels = [{ ...model, available: false }];
  assert.equal(needsProviderSetupForNode(node, SIGNED_OUT, [provider], true, [model]), false);
});
