import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';

test('a blocked first voice turn keeps the draft and resets the watch and its visible status', async t => {
  const { store, api, ApiError, vite } = await loadUi(t);
  const { startVoiceTurn } = await vite.ssrLoadModule('/src/components/voice/voiceTurn.ts');
  const provider = 'opendesign-account';
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    accountStatus: { signedIn: true }, bootstrapped: true,
    providers: [{ id: provider, kind: provider, enabled: true }],
    models: [{ id: 'opendesign:director', providerKind: provider, providerId: provider,
      modality: 'text', isDefault: true, name: 'Director', displayName: 'Director', categories: [] }],
  });
  api.createAgentSession = async () => {
    throw new ApiError('insufficient', 409, { code: 'director_insufficient_balance' });
  };
  const watch = { current: { active: true } };
  let status = 'watching';
  const outcome = await startVoiceTurn(store.getState(), 'p', undefined, { canvasId: 'a', content: 'scene' },
    watch, (value: string) => { status = value; });
  assert.equal(outcome, 'shortfall');
  const draft = store.getState().rejectedTurns['["p","a",null]'];
  assert.equal(draft?.shortfall, true);
  assert.equal(draft.content, 'scene');
  assert.equal(watch.current.active, false);
  assert.equal(status, '');
});

test('an older voice shortfall cannot trigger a warning or reset the newer command', async t => {
  const { vite } = await loadUi(t);
  const { startVoiceTurn } = await vite.ssrLoadModule('/src/components/voice/voiceTurn.ts');
  const watch = { current: { active: true } };
  const newer = { active: true };
  const outcome = await startVoiceTurn({
    sessions: {},
    startAgentTurn: async (_p: string, _id: undefined, _draft: unknown, options: { onShortfall(): void }) => {
      watch.current = newer;
      options.onShortfall();
      return false;
    },
  }, 'p', undefined, { canvasId: 'a', content: 'older' }, watch, () => assert.fail('cleared the new status'));
  assert.equal(outcome, 'shortfall');
  assert.equal(newer.active, true);
});
