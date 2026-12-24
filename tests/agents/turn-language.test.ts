import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { bilingualModelAdvice } from '../../shared/model-advice-copy.ts';
import { turnLanguage } from '../../server/agents/turn-language.ts';
import { TurnSummary } from '../../server/agents/turn-summary.ts';
import { canvasFixture, loadUi, sessionFixture } from '../helpers/agent-context-fixture.ts';

test('native turns and queued messages carry the resolved UI language', async t => {
  const { store, api } = await loadUi(t);
  const session = { ...sessionFixture(), agentId: 'opentv-native' };
  store.setState({
    locale: 'ja-JP', activeProjectId: 'p', activeCanvasId: 'a',
    models: [{ id: 'model', providerId: 'fixture', modality: 'text', available: true }],
    canvases: { 'p:a': canvasFixture() }, sessions: { p: [session] },
    refreshProjectAssets: async () => {},
  });
  const sent: string[] = [];
  api.startAgentTurn = async (_: string, _sid: string, body: { locale: string }) => {
    sent.push(body.locale);
    return { session };
  };
  api.enqueueAgentMessage = async (_: string, _sid: string, body: { locale: string }) => {
    sent.push(body.locale);
    return session;
  };
  const draft = { agentId: 'opentv-native', canvasId: 'a', content: 'gpt-4o' };
  await store.getState().startAgentTurn('p', 's', draft);
  store.setState({ locale: 'ko-KR' });
  await store.getState().enqueueAgentMessage('p', 's', draft);
  assert.deepEqual(sent, ['ja-JP', 'ko-KR']);
});

test('fallback summaries keep counts, omit raw errors and use the current language', async () => {
  for (const [locale, count, failure] of [
    ['zh-CN', '创建 2 个节点', '执行失败'],
    ['en-US', 'Created 2 nodes', 'Failed'],
    ['ja-JP', 'ノードを2個', '実行できませんでした'],
    ['ko-KR', '노드 2개', '실패했습니다'],
  ] as const) {
    const { copy } = turnLanguage(locale);
    const summary = new TurnSummary(copy);
    summary.record('batch_build_workflow', { createdNodeIds: ['a', 'b'] });
    summary.record('batch_build_workflow', { blockedNodes: [
      { nodeId: 'voice', label: 'Narration', modality: 'audio', reason: 'No available TTS model. 请选择可用模型。' },
    ] });
    summary.record('add_node', { error: 'private dialogue' });
    const text = await summary.fallback(tmpdir(), 10);
    assert.ok(text.includes(count) && text.includes(failure) && text.includes('10'), text);
    assert.match(text, /Narration.*TTS/);
    if (locale !== 'zh-CN') assert.doesNotMatch(text, /请选择可用模型/);
    assert.doesNotMatch(text, /private dialogue/);
  }
});

test('English summaries handle bilingual provider names and Chinese-only catalog warnings', async () => {
  const summary = new TurnSummary(turnLanguage('en-US').copy);
  const disabled = bilingualModelAdvice({ failure: { code: 'disabled' } }, { id: 'router', name: 'OpenRouter' });
  summary.record('batch_build_workflow', { blockedNodes: [
    { nodeId: 'disabled', reason: disabled },
    { nodeId: 'ark', reason: '请在模型供应商设置中启用火山方舟（Volcengine Ark）并配置 API Key。' },
  ] });
  const text = await summary.fallback(tmpdir());
  assert.match(text, /OpenRouter or the selected model is disabled. Check Settings./);
  assert.match(text, /ark. .+settings/i);
  assert.doesNotMatch(text, /\p{Script=Han}/u);
});
