import type { TestContext } from 'node:test';
import { createTestViteModuleLoader } from '../helpers/vite-loader.ts';

export async function storeFixture(t: TestContext) {
  const vite = await createTestViteModuleLoader(t);
  let session: { dispose(): Promise<void> } | undefined;
  t.after(async () => {
    await session?.dispose();
  });
  const storage = new Map<string, string>();
  const timers: Array<() => Promise<void>> = [];
  const stubs = {
    document: { addEventListener() {}, removeEventListener() {}, documentElement: { setAttribute() {}, style: {} } },
    window: {
      addEventListener() {}, removeEventListener() {}, clearTimeout() {},
      location: { origin: 'http://localhost' },
      setTimeout(callback: () => Promise<void>) { timers.push(callback); },
    },
    localStorage: { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) },
  };
  for (const [key, value] of Object.entries(stubs)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const store = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { planCheckout } = await vite.ssrLoadModule('/src/store/checkout-refresh.ts');
  const { localPreferences } = await vite.ssrLoadModule('/src/store/preferences.ts');
  session = store.initializeStore(localPreferences());
  const { apiUrl, mountApi } = await vite.ssrLoadModule('/src/api/transport.ts');
  const { useAgentTextModels } = await vite.ssrLoadModule('/src/store/useAgentTextModels.ts');
  const { AttributedOutboundLink } = await vite.ssrLoadModule('/src/components/common/AttributedOutboundLink.tsx');
  const { BillingNotice } = await vite.ssrLoadModule('/src/components/common/BillingNotice.tsx');
  const { HostedBillingSummary } = await vite.ssrLoadModule('/src/components/common/HostedBillingSummary.tsx');
  return { vite, store, storage, timers, apiUrl, mountApi, useAgentTextModels, BillingNotice, HostedBillingSummary, AttributedOutboundLink, planCheckout };
}
