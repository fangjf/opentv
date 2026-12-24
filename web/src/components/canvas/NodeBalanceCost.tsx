import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { CREDITS_PER_USD } from '@shared/media-estimate';
import type { CanvasNode } from '@shared/types';
import { extractRequiredCredits } from '@shared/media-limit';
import { useI18n } from '@/store/useI18n';
import { useAppStore } from '@/store/useAppStore';

interface DockPrice {
  nodeId: string;
  scope: string;
  until: number;
  credits: number;
  count?: number;
}

const PublishedPrice = createContext<DockPrice | undefined>(undefined);
const PublishPrice = createContext<((price: DockPrice | undefined) => void) | undefined>(undefined);

export function DockPriceProvider({ children }: { children: ReactNode }) {
  const [price, publish] = useState<DockPrice>();
  return (
    <PublishPrice.Provider value={publish}>
      <PublishedPrice.Provider value={price}>{children}</PublishedPrice.Provider>
    </PublishPrice.Provider>
  );
}

// The selected node's dock owns request matching, cancellation, refresh and expiry.
export function usePublishDockPrice(nodeId: string, quote?: {
  scope: string; until?: number; credits?: number;
}, count?: number) {
  const publish = useContext(PublishPrice);
  useLayoutEffect(() => {
    if (!publish || !quote?.credits || !quote.until) return;
    publish({ nodeId, count, scope: quote.scope, until: quote.until, credits: quote.credits });
    return () => publish(undefined);
  }, [publish, nodeId, quote, count]);
}

const creditsPerCent = CREDITS_PER_USD / 100;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function formatQuoteCredits(credits: number, prefix = '') {
  if (credits < creditsPerCent) return '< $0.01';
  const cents = Math.round(credits / creditsPerCent);
  return prefix + usd.format(cents / 100);
}

export function NodeBalanceCost({ node }: { node: CanvasNode }) {
  const { workspace } = useI18n();
  const price = useContext(PublishedPrice);
  const scope = useAppStore(s => s.accountStatus?.signedIn && s.accountStatus.accountScope);
  if (node.type !== 'image' && node.type !== 'video' && node.type !== 'audio') return null;
  if (node.data.providerId && node.data.providerId !== 'opendesign-account') return null;
  const required = extractRequiredCredits(node.data.errorMessage);
  if (required) return <span>{workspace.rejectedCredits(required)}</span>;
  if (!price || price.nodeId !== node.id || price.scope !== scope || price.until <= Date.now()) return null;
  const count = price.count ?? node.data.batchCount ?? 1;
  if (!Number.isSafeInteger(count) || count < 1 || count > 4 || !Number.isSafeInteger(price.credits * count)) return null;
  const unit = formatQuoteCredits(price.credits);
  return <span>{count > 1
    ? workspace.estimatedBatch(unit, formatQuoteCredits(price.credits * count), count)
    : workspace.estimatedRun(unit)}</span>;
}
