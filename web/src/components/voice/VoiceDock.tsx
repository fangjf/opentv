import { useProfilePillPosition } from './openSkydivePosition';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useLocation } from 'react-router';
import { getHost } from '../../host';
import { useI18n } from '../../store/useI18n';
import { collectOrbObstacles, computeOrbBaseRect, computeOrbOffset, parseOrbOffset, type OrbOffset } from './orbPlacement';
import { voiceStorage } from './openSkydivePrefs';

export function matchesVoiceShortcut(ev: KeyboardEvent) {
  if (ev.defaultPrevented || ev.repeat || !ev.altKey || ev.code !== 'Space' || getHost().platform === 'win32') return false;
  const target = ev.composedPath()[0];
  return !(target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable));
}

interface DockControls {
  isDraggingPill: boolean;
  dragMovedRef: React.RefObject<boolean>;
  handlePillPointerDown: React.PointerEventHandler<HTMLDivElement>;
  resetPosition: () => void;
}

// Keep the in-memory position across the orb, Suspense fallback and full engine.
export function useDockPosition() {
  const [pillPos, setPillPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const raw = voiceStorage().getItem('otv_openskydive_pos') || voiceStorage().getItem('otv_opendive_pos');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { x?: number; y?: number };
      if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
        return { x: parsed.x, y: parsed.y };
      }
    } catch {
      // fail-open: use the default dock for invalid stored coordinates.
    }
    return null;
  });
  const hudRootRef = useRef<HTMLDivElement | null>(null);
  const rememberPillPos = useProfilePillPosition(pillPos, setPillPos, hudRootRef);
  return { pillPos, setPillPos, hudRootRef, rememberPillPos };
}

export function VoiceDock({ position, compact, orbClass = '', onExpand, children }: {
  position: ReturnType<typeof useDockPosition>;
  compact: boolean;
  orbClass?: string;
  onExpand: () => void;
  children?: (controls: DockControls) => ReactNode;
}) {
  const t = useI18n();
  const location = useLocation();
  const { pillPos, setPillPos, hudRootRef, rememberPillPos } = position;
  const [isDraggingPill, setIsDraggingPill] = useState(false);
  const dragMovedRef = useRef(false);

  const resetPosition = () => {
    setPillPos(null);
    try {
      voiceStorage().removeItem('otv_openskydive_pos');
      voiceStorage().removeItem('otv_opendive_pos');
    } catch {
      // fail-open: reset the position in memory when storage is read-only.
    }
    rememberPillPos(null);
  };

  // Smooth drag-to-reposition for the OpenSkydive floating capsule (clamped inside viewport, persisted in localStorage).
  const handlePillPointerDown = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest('.otv-sk-pill-actions')) return;
    const root = hudRootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origCx = rect.left + rect.width / 2;
    const origY = rect.top;
    dragMovedRef.current = false;

    let saved: { x: number; y: number } | undefined;
    const onMove = (moveEv: PointerEvent) => {
      const dx = moveEv.clientX - startX;
      const dy = moveEv.clientY - startY;
      if (!dragMovedRef.current && Math.hypot(dx, dy) < 5) return;
      if (!dragMovedRef.current) {
        dragMovedRef.current = true;
        setIsDraggingPill(true);
      }
      const halfW = (root.offsetWidth || 260) / 2;
      const nextCx = Math.max(halfW + 12, Math.min(window.innerWidth - halfW - 12, Math.round(origCx + dx)));
      const nextY = Math.max(8, Math.min(window.innerHeight - 62, Math.round(origY + dy)));
      // A pointerup in the same frame can precede the React layout commit.
      saved = { x: nextCx, y: nextY };
      setPillPos(saved);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (dragMovedRef.current) {
        setIsDraggingPill(false);
        if (saved) {
          try {
            voiceStorage().setItem('otv_openskydive_pos', JSON.stringify(saved));
          } catch {
            // fail-open: keep the new position for this session.
          }
          rememberPillPos(saved);
        }
        window.setTimeout(() => {
          dragMovedRef.current = false;
        }, 60);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [hudRootRef, setPillPos, rememberPillPos]);

  // Keep dragged pill within viewport bounds on window resize.
  useEffect(() => {
    const onResize = () => {
      setPillPos((prev) => {
        if (!prev) return null;
        const halfW = (hudRootRef.current?.offsetWidth || 260) / 2;
        return {
          x: Math.max(halfW + 12, Math.min(window.innerWidth - halfW - 12, prev.x)),
          y: Math.max(8, Math.min(window.innerHeight - 62, prev.y)),
        };
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [hudRootRef, setPillPos]);

  // Default-docked compact orb: step aside when the bottom-right corner holds a control
  // (e.g. the Agent composer on the canvas page). A dragged position is left untouched.
  const [orbOffset, setOrbOffset] = useState<OrbOffset>({ dx: 0, dy: 0 });
  const orbOffsetRef = useRef<OrbOffset>(orbOffset);
  const autoPlaceOrb = compact && !pillPos;
  useLayoutEffect(() => {
    if (!autoPlaceOrb) {
      if (orbOffsetRef.current.dx || orbOffsetRef.current.dy) {
        orbOffsetRef.current = { dx: 0, dy: 0 };
        setOrbOffset(orbOffsetRef.current);
      }
      return;
    }
    let timer = 0;
    let settleTimer = 0;
    const place = (beforePaint = false) => {
      const root = hudRootRef.current;
      const orb = root?.querySelector('.otv-sk-mini-orb');
      if (!root || !orb) return;
      const r = orb.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      // Undo the offset actually committed to the DOM (not an uncommitted pending ref) to recover the CSS dock.
      const committed = parseOrbOffset(root.dataset.orbOffset);
      const base = computeOrbBaseRect(r, (orb as HTMLElement).offsetWidth, committed);
      const next = computeOrbOffset({ base, obstacles: collectOrbObstacles(root) });
      const pending = orbOffsetRef.current;
      if (next.dx === committed.dx && next.dy === committed.dy && next.dx === pending.dx && next.dy === pending.dy) {
        return;
      }
      if (!beforePaint && next.dx === pending.dx && next.dy === pending.dy) return;
      orbOffsetRef.current = next;
      if (beforePaint) flushSync(() => setOrbOffset(next));
      else setOrbOffset(next);
    };
    const schedule = () => {
      if (!timer) {
        timer = window.setTimeout(() => {
          timer = 0;
          place();
        }, 80);
      }
      window.clearTimeout(settleTimer);
      // Panels animate open/closed; check again once layout has settled.
      settleTimer = window.setTimeout(place, 450);
    };
    place();
    // Move the orb off newly laid out or resized controls before paint, ahead of the throttled scan.
    const dockSelector = '.otv-param-dock-wrap, .otv-agent-composer-box, [data-testid="agent-panel"]';
    const dockResize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place(true)) : null;
    const trackDocks = (nodes: Iterable<Node>, action: 'observe' | 'unobserve') => {
      if (!dockResize) return;
      for (const node of nodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(dockSelector)) dockResize[action](node);
        for (const dock of node.querySelectorAll(dockSelector)) dockResize[action](dock);
      }
    };
    dockResize?.observe(document.documentElement);
    trackDocks([document.body], 'observe');
    const observer = new MutationObserver((records) => {
      const root = hudRootRef.current;
      if (records.every((rec) => root?.contains(rec.target))) return;
      for (const record of records) {
        if (record.type !== 'childList') continue;
        trackDocks(record.addedNodes, 'observe');
        trackDocks(record.removedNodes, 'unobserve');
      }
      schedule();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'inert', 'aria-expanded', 'data-state'],
    });
    window.addEventListener('resize', schedule);
    return () => {
      observer.disconnect();
      dockResize?.disconnect();
      window.removeEventListener('resize', schedule);
      window.clearTimeout(timer);
      window.clearTimeout(settleTimer);
    };
  }, [hudRootRef, autoPlaceOrb, location.pathname]);

  return (
    <div
      ref={hudRootRef}
      className={`otv-vc-root ${pillPos ? 'is-custom-pos' : ''}`}
      style={
        pillPos
          ? { left: pillPos.x, top: pillPos.y }
          : autoPlaceOrb && (orbOffset.dx || orbOffset.dy)
            ? { transform: `translate(${-orbOffset.dx}px, ${-orbOffset.dy}px)` }
            : undefined
      }
      data-orb-offset={autoPlaceOrb ? `${orbOffset.dx},${orbOffset.dy}` : undefined}
      data-testid="voice-companion-hud"
    >
      {compact ? (
        <div
          className={`otv-sk-mini-orb ${orbClass} ${isDraggingPill ? 'is-dragging' : ''}`}
          onPointerDown={handlePillPointerDown}
          onClick={() => {
            if (dragMovedRef.current) return;
            onExpand();
          }}
          onDoubleClick={resetPosition}
          role="button"
          tabIndex={0}
          data-tip={t.app.voiceOrbTip}
          aria-label={t.app.expandVoice}
        >
          <span className={`otv-sk-orb ${orbClass}`} style={{ ['--otv-energy' as string]: '0' }}>
            <span className="otv-sk-orb-ambient" />
            <span className="otv-sk-orb-shell">
              <span className="otv-sk-orb-blob is-a" />
              <span className="otv-sk-orb-blob is-b" />
              <span className="otv-sk-orb-blob is-c" />
              <span className="otv-sk-orb-specular" />
              <span className="otv-sk-orb-caustic" />
            </span>
            <span className="otv-sk-orb-ring" />
          </span>
        </div>
      ) : (
        children?.({ isDraggingPill, dragMovedRef, handlePillPointerDown, resetPosition })
      )}
    </div>
  );
}
