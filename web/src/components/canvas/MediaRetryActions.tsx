import { useEffect, useState } from 'react';
import { Button } from 'open-design-ui/button';
import type { CanvasDocument, CanvasNode } from '@shared/types';
import type { MediaChoice, MediaRetry } from '@shared/media-retry';
import { getMediaRetry } from '@/api/media-retry';
import { useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';

type Preview = MediaRetry | null | 'error';
// The error strip and the dock subscribe to the same preview, including manual refreshes.
const previews = new Map<string, ReturnType<typeof preview>>();

function preview(projectId: string, canvasId: string, nodeId: string) {
  const listeners = new Set<(value: Preview) => void>();
  let controller: AbortController | undefined;
  let value: Preview | undefined;
  const refresh = () => {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const publish = (next: Preview) => {
      if (signal.aborted) return;
      value = next;
      for (const notify of listeners) notify(next);
    };
    getMediaRetry(projectId, canvasId, nodeId, signal).then(({ retry }) => publish(retry), () => publish('error'));
  };
  const timer = window.setTimeout(refresh, 100);
  return {
    refresh,
    subscribe(notify: (value: Preview) => void) {
      listeners.add(notify);
      if (value !== undefined) notify(value);
      return () => {
        listeners.delete(notify);
        if (listeners.size) return false;
        window.clearTimeout(timer);
        controller?.abort();
        return true;
      };
    },
  };
}

export function useMediaRetry(node: CanvasNode, canvas: CanvasDocument | undefined, disabled: boolean) {
  const enabled = useAppStore(s => s.health?.mediaBatches);
  const projectId = useAppStore(s => s.activeProjectId);
  const scope = useAppStore(s => s.accountStatus?.accountScope);
  const [result, setResult] = useState<{ key: string; retry: Preview }>();
  const canvasId = canvas?.id;
  const key = enabled && !disabled && (node.type === 'image' || node.type === 'video') &&
    JSON.stringify([projectId, canvasId, node.id, canvas?.revision, node.data.lastJobId, node.data.status, scope]);
  useEffect(() => {
    if (!key || !projectId || !canvasId) return;
    const source = previews.get(key) ?? preview(projectId, canvasId, node.id);
    previews.set(key, source);
    const unsubscribe = source.subscribe(retry => setResult({ key, retry }));
    return () => { if (unsubscribe()) previews.delete(key); };
  }, [key, projectId, canvasId, node.id]);
  const retry = key && result?.key === key ? result.retry : null;
  return { retry, refresh: () => { if (key) previews.get(key)?.refresh(); } };
}

export function MediaRetryActions({ retry, refresh, run, cost, blocked }: ReturnType<typeof useMediaRetry> & {
  run: (choice: MediaChoice) => void; cost: (count: number) => string; blocked: boolean;
}) {
  const { mediaRetry: copy } = useI18n();
  if (!retry) return null;
  const { state, remaining, total, version } = retry === 'error'
    ? { state: 'check' as const, remaining: 0, total: 0, version: '' } : retry;
  const saved = total - remaining;
  const action = (type: MediaChoice['action']) => () => run({ action: type, version });
  return (
    <div className="otv-media-retry" data-testid="media-retry" data-state={state} role="status">
      <span>{state === 'partial' ? copy.partial(saved) : copy[state]}</span>
      <div className="otv-media-retry-actions">
        {state === 'partial' && saved > 0 && (
          <Button type="button" size="xs" variant="primary" disabled={blocked} onClick={action('fill')} data-testid="media-fill">
            {copy.fill(remaining)} {cost(remaining)}
          </Button>
        )}
        {(state === 'partial' || state === 'changed' || state === 'charged') && (
          <Button type="button" size="xs" variant={saved ? 'outline' : 'primary'} disabled={blocked} onClick={action(state === 'partial' && !saved ? 'fill' : 'all')} data-testid="media-all">
            {copy.all(total)} {cost(total)}
          </Button>
        )}
        {(state === 'retry' || state === 'lookup') && (
          <Button type="button" size="xs" variant="outline" onClick={action('recover')} disabled={blocked && state !== 'lookup'}>
            {state === 'lookup' ? copy.recover : copy.replay}
          </Button>
        )}
        {(state === 'check' || state === 'expired') && (
          <Button type="button" size="xs" variant="outline" onClick={refresh}>{copy.refresh}</Button>
        )}
      </div>
    </div>
  );
}
