import type { AppState } from '../../store/useAppStore';

export async function startVoiceTurn(
  state: Pick<AppState, 'startAgentTurn' | 'sendAgentMessage' | 'sessions'>,
  projectId: string,
  sessionId: string | undefined,
  draft: Parameters<AppState['startAgentTurn']>[2],
  watchRef: { current: { active: boolean } },
  setStatus: (status: string) => void,
) {
  const session = state.sessions[projectId]?.find(item => item.id === sessionId);
  const watch = watchRef.current;
  let shortfall = false;
  const sent = session?.messages.length || session?.compactedSummary
    ? await state.sendAgentMessage(projectId, sessionId, draft)
    : await state.startAgentTurn(projectId, sessionId, draft, {
        onShortfall() {
          shortfall = true;
          if (watch !== watchRef.current) return;
          watch.active = false;
          setStatus('');
        },
      });
  if (shortfall) return 'shortfall';
  if (sent) return 'sent';
  return watch !== watchRef.current || !watch.active ? 'superseded' : 'failed';
}
