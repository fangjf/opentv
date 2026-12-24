import { useEffect, useRef } from 'react';
import type { AgentSession, AgentExplicitSettings, AgentFollowUpMode, AssetRef, MentionItem } from '@shared/types';
import { useAppStore, agentDraftKey, type AppState } from '@/store/useAppStore';

type Draft = AppState['rejectedTurns'][string];

export function canMoveDraft(session?: AgentSession | null) {
  return !session || (!session.textOnly && !session.messages.length && !session.compactedSummary &&
    !session.queuedMessages?.length && session.state !== 'running');
}

function replaceDraft(key: string, original: Draft, updated?: Draft, destination = key) {
  useAppStore.setState(state => {
    if (state.rejectedTurns[key] !== original) return state;
    const remaining = { ...state.rejectedTurns };
    delete remaining[key];
    if (updated) remaining[destination] = updated;
    return { rejectedTurns: remaining };
  });
}

export function moveBlockedDraft(key: string, session: AgentSession) {
  const draft = useAppStore.getState().rejectedTurns[key];
  if (!draft?.shortfall) return;
  const { agentId, modelId } = session;
  const native = agentId === 'opentv-native';
  replaceDraft(key, draft, {
    ...draft, shortfall: false, movedFrom: draft, agentId, modelId,
    skillIds: native ? draft.skillIds : undefined,
    mentions: native ? draft.mentions : draft.mentions?.filter(item => item.kind !== 'skill'),
    explicitSettings: { ...draft.explicitSettings, agentId, modelId },
  }, agentDraftKey(session.projectId, session.canvasId, session.id));
}

export function useRejectedDraft({ draftKey, rejected, sending, input, mentions, attachments,
  setInput, setMentions, setAttachments, setSelection, setFollowUpMode }: {
  draftKey: string; rejected?: Draft; sending: boolean; input: string; mentions: MentionItem[]; attachments: AssetRef[];
  setInput: (value: string) => void; setMentions: (value: MentionItem[]) => void; setAttachments: (value: AssetRef[]) => void;
  setSelection: (value: { key: string; values: AgentExplicitSettings }) => void;
  setFollowUpMode: (value: AgentFollowUpMode) => void;
}) {
  const restored = useRef<Draft>(undefined);
  useEffect(() => {
    if (!rejected || sending) return;
    const editing = restored.current === rejected;
    restored.current = rejected;
    // A first send can create a session and change the draft key before it fails.
    // Restore its settings only when the composer still holds the submitted draft.
    const empty = !input && !mentions.length && !attachments.length;
    const unchanged =
      input === rejected.content &&
      (mentions === rejected.mentions || (!mentions.length && !rejected.mentions?.length)) &&
      (attachments === rejected.attachments || (!attachments.length && !rejected.attachments?.length));
    if (editing) {
      if (unchanged) return;
      const cleared = !input.trim() && !!rejected.content.trim();
      const retained = cleared ? mentions.filter(item => item.kind !== 'skill') : mentions;
      if (retained.length !== mentions.length) setMentions(retained);
      const updated = { ...rejected, movedFrom: undefined, content: input, attachments, mentions: retained,
        skillIds: cleared ? undefined : rejected.skillIds };
      restored.current = updated;
      replaceDraft(draftKey, rejected, !input.trim() && !retained.length && !attachments.length ? undefined : updated);
      return;
    }
    if (empty) {
      setInput(rejected.content);
      setMentions(rejected.mentions ?? []);
      setAttachments(rejected.attachments ?? []);
    }
    if (empty || unchanged) {
      setSelection({ key: draftKey, values: rejected.explicitSettings ?? {} });
      if (rejected.followUpMode) setFollowUpMode(rejected.followUpMode);
    }
    if (!rejected.shortfall && !rejected.skillIds?.length) replaceDraft(draftKey, rejected);
  }, [draftKey, rejected, sending, input, mentions, attachments, setInput, setMentions, setAttachments, setSelection, setFollowUpMode]);
}
