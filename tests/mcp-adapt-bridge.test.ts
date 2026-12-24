import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import type { RemakeService } from '../server/remake/service.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import {
  callOpenTvMcpTool,
  listMcpToolCatalog,
  OPENTV_MCP_RESOURCE_MAP,
  type McpDeps,
} from '../server/mcp/tools.ts';

async function setup(t: TestContext, mode?: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-mcp-adapt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectStore = new ProjectStore(root, {
    hosted: mode === 'host', settingsLocale: async () => mode === 'host' ? 'ko-KR' : mode === 'system' ? 'system' : undefined,
  });
  const providers = {
    listModels: async () => [
      { id: 'opendesign:happywan', modality: 'video', supportsAudioOutput: true, available: true, capabilities: { durations: [2, 3, 4, 5] } },
    ],
  } as unknown as ProviderService;
  const remake = {
    capabilities: async () => ({
      imageModel: 'opendesign:nano-banana-3',
      videoModel: 'opendesign:happywan',
      audioModel: 'opendesign:byteplus-tts-2',
    }),
    listLibrary: async () => [],
  } as unknown as RemakeService;
  const adaptService = new AdaptService(projectStore, providers, remake);

  let callIdx = 0;
  (adaptService as unknown as {
    generate: (messages: Array<{ role: string; content: string }>) => Promise<{ data: Record<string, unknown>; modelUsed: string }>;
  }).generate = async () => {
    callIdx++;
    if (callIdx === 1) {
      return {
        modelUsed: 'mock-vlm',
        data: {
          sourceTitle: '反差身份短片',
          logline: '表面冷酷的主角暗中善举引发同伴起疑。',
          viralFormula: {
            openingHook: '众人畏惧冷酷主角',
            coreConflict: '外冷内热的细微反差举动',
            turningPoint: '同伴目睹后眼神凝固起疑',
            pacingNote: '动作紧接目击者反应特写',
          },
          characters: [
            { id: 'char_1', name: '顾临', archetype: '反差主角', appearance: '深色风衣', motivation: '隐瞒来历', arc: '冷峻到流露善意' },
            { id: 'char_2', name: '陈羽', archetype: '起疑同伴', appearance: '夹克', motivation: '查清真相', arc: '忌惮到起疑' },
          ],
          relationships: [
            { from: 'char_2', to: 'char_1', label: '忌惮起疑', tension: '目睹反常动作后怀疑身份' },
          ],
          beats: [
            { index: 1, timeRange: '00:00–00:05', durationSec: 5, stage: 'hook', summary: '众人让路避让', camera: '中景跟拍', emotion: '压迫', keyLine: '别惹他。' },
            { index: 2, timeRange: '00:05–00:10', durationSec: 5, stage: 'twist', summary: '顾临做出细微温柔举动，陈羽僵在门边', camera: '近景切反应特写', emotion: '怀疑', keyLine: '他到底是谁？' },
          ],
          suggestions: [
            {
              id: 'sug_1',
              title: '冷面总监的身份谜局',
              genreTag: '都市职场反差',
              hookPitch: '全司惧怕的新任总监暗中善举引发助理怀疑其真实来历',
              characterShifts: ['顾临 → 陆沉', '陈羽 → 林舟'],
              keptStructure: '保留人物动机 → 反常动作 → 同伴反应 → 身份悬念因果链',
              visualStyle: '真人实拍 · 自然光影、真实布景、连贯动作',
              recommendedKind: 'short-drama',
              recommendedVideoModel: 'opendesign:happywan',
            },
          ],
        },
      };
    }
    return {
      modelUsed: 'mock-writer',
      data: {
        adaptedTitle: '冷面总监的身份谜局',
        logline: '表面冷酷的空降总监暗中护住弱者，令助理起疑其真实身份。',
        characters: [
          { id: 'c1', name: '陆沉', role: '主角', sourceCharacterName: '顾临', description: '冷面空降总监', visualPrompt: 'Photorealistic portrait', voiceStyle: '低沉克制' },
          { id: 'c2', name: '林舟', role: '怀疑者', sourceCharacterName: '陈羽', description: '警觉助理', visualPrompt: 'Photorealistic portrait', voiceStyle: '清亮急促' },
        ],
        scenes: [
          { id: 's1', name: '办公走廊', description: '冷调办公走廊', visualPrompt: 'Photorealistic office hallway' },
        ],
        shots: [
          {
            index: 1,
            title: mode ? undefined : '众人避让',
            sceneId: 's1',
            characterIds: ['c1', 'c2'],
            durationSec: 4,
            stage: 'hook',
            tensionScore: 80,
            camera: '中景跟拍',
            visualPrompt: 'Office hallway, employees stepping back',
            motionPrompt: 'Lu Chen strides calmly forward while coworkers freeze with mouths closed.',
            dialogue: '',
            speakerName: '',
          },
          {
            index: 2,
            title: '反常举动与起疑',
            sceneId: 's1',
            characterIds: ['c1', 'c2'],
            durationSec: 5,
            stage: 'twist',
            tensionScore: 90,
            camera: '近景切反应特写',
            visualPrompt: 'Lu Chen quietly helping while Lin Zhou watches from doorway',
            motionPrompt: 'Lu Chen gently steadies the dropped box; camera cuts to Lin Zhou stiffening in suspicion, only Lin Zhou speaks while Lu Chen keeps mouth closed.',
            dialogue: '他根本不是总部派来的那个人。',
            speakerName: '林舟',
          },
        ],
      },
    };
  };

  const deps: McpDeps = {
    projectStore,
    providers,
    executor: new WorkflowExecutor(projectStore, {} as never),
    adaptService,
    state: {},
  };
  return { deps, projectStore, adaptService, getCalls: () => callIdx };
}

test('MCP adapt tools share the exact .adaptations/ library, 1-to-N runs, and workflow state with AdaptService', async (t) => {
  const { deps, projectStore, adaptService, getCalls } = await setup(t);

  // Catalog registers all 5 tools and expanded drama-adaptation skill mentions them.
  const catalogNames = new Set(listMcpToolCatalog().map((entry) => entry.name));
  for (const name of [
    'opentv_adapt_analyze',
    'opentv_adapt_list_sources',
    'opentv_adapt_get_source',
    'opentv_adapt_draft_script',
    'opentv_adapt_build_workflow',
  ]) {
    assert.ok(catalogNames.has(name), `Missing MCP tool ${name}`);
  }
  const skillText = await OPENTV_MCP_RESOURCE_MAP.get('opentv://skills/drama-adaptation')!.read(deps);
  assert.match(skillText, /opentv_adapt_analyze/);
  assert.match(skillText, /opentv_adapt_build_workflow/);

  // 1. Analyze via MCP
  const analyzeRes = await callOpenTvMcpTool('opentv_adapt_analyze', {
    storyText: '众人皆怕冷面顾临，他却暗中停下做出细微温柔举动，门后的同伴陈羽眼神一滞起疑。',
    title: '反差身份短片',
  }, deps);
  assert.equal(analyzeRes.isError, undefined);
  const analyzed = analyzeRes.structuredContent as { analysis: { id: string; sourceTitle: string }; reused: boolean };
  assert.equal(analyzed.reused, false);
  const analysisId = analyzed.analysis.id;

  // 2. Exact reuse via MCP avoids a second LLM call
  const reuseRes = await callOpenTvMcpTool('opentv_adapt_analyze', {
    storyText: '众人皆怕冷面顾临，他却暗中停下做出细微温柔举动，门后的同伴陈羽眼神一滞起疑。',
  }, deps);
  assert.equal((reuseRes.structuredContent as { reused: boolean }).reused, true);
  assert.equal(getCalls(), 1);

  // 3. List sources via MCP matches AdaptService.listSessions() used by /remake UI
  const listRes = await callOpenTvMcpTool('opentv_adapt_list_sources', {}, deps);
  const uiList = await adaptService.listSessions();
  assert.equal((listRes.structuredContent as { totalCount: number }).totalCount, 1);
  assert.equal(uiList[0].analysisId, analysisId);

  // 4. Draft script via MCP creates run 1; duplicateFromRunId forks run 2 without overwriting run 1
  const draft1Res = await callOpenTvMcpTool('opentv_adapt_draft_script', {
    analysisId,
    suggestionId: 'sug_1',
    shotCount: 4,
  }, deps);
  const run1Id = (draft1Res.structuredContent as { draft: { runId: string } }).draft.runId;
  assert.ok(run1Id);

  const dupRes = await callOpenTvMcpTool('opentv_adapt_draft_script', {
    analysisId,
    duplicateFromRunId: run1Id,
  }, deps);
  const run2Id = (dupRes.structuredContent as { draft: { runId: string } }).draft.runId;
  assert.ok(run2Id && run2Id !== run1Id);

  // 5. Build workflow via MCP creates project with adaptationMeta and sets active MCP project/canvas
  const buildRes = await callOpenTvMcpTool('opentv_adapt_build_workflow', {
    analysisId,
    runId: run1Id,
    videoModel: 'opendesign:happywan',
    audioSyncMode: 'native',
    burnSubtitles: true,
  }, deps);
  assert.equal(buildRes.isError, undefined);
  const workflow = (buildRes.structuredContent as { workflow: { projectId: string; canvasId: string; runId: string } }).workflow;
  assert.equal(workflow.runId, run1Id);
  assert.equal(deps.state?.currentProjectId, workflow.projectId);
  assert.equal(deps.state?.currentCanvasId, workflow.canvasId);

  const project = await projectStore.getProject(workflow.projectId);
  assert.equal(project.adaptationMeta?.sourceAnalysisId, analysisId);
  assert.equal(project.adaptationMeta?.runId, run1Id);

  // 6. Get source via MCP sees both runs and returns exact state matching /remake UI
  const detailRes = await callOpenTvMcpTool('opentv_adapt_get_source', { analysisId, runId: run1Id }, deps);
  const detail = detailRes.structuredContent as { runs: Array<{ runId: string; stage: string }>; activeRunId: string };
  assert.equal(detail.runs.length, 2);
  assert.equal(detail.activeRunId, run1Id);
  assert.equal(detail.runs.find((r) => r.runId === run1Id)?.stage, 'ready');
  assert.equal(detail.runs.find((r) => r.runId === run2Id)?.stage, 'drafted');
});

test('MCP adapt tools enforce projectScope isolation and reject unsafe paths', async (t) => {
  const { deps, projectStore } = await setup(t);

  const a1 = await callOpenTvMcpTool('opentv_adapt_analyze', { storyText: '故事甲' }, deps);
  const id1 = (a1.structuredContent as { analysis: { id: string } }).analysis.id;
  const d1 = await callOpenTvMcpTool('opentv_adapt_draft_script', { analysisId: id1, suggestionId: 'sug_1' }, deps);
  const r1 = (d1.structuredContent as { draft: { runId: string } }).draft.runId;
  const b1 = await callOpenTvMcpTool('opentv_adapt_build_workflow', { analysisId: id1, runId: r1 }, deps);
  const p1 = (b1.structuredContent as { workflow: { projectId: string } }).workflow.projectId;

  const { project: unrelated } = await projectStore.createProject({ name: '无关项目', kind: 'short-drama', aspectRatio: '9:16' });

  const scopedToP1: McpDeps = {
    ...deps,
    projectScope: { id: p1, writeArchive: async () => 'exports/p1.zip' },
  };
  const scopedList = await callOpenTvMcpTool('opentv_adapt_list_sources', {}, scopedToP1);
  assert.equal((scopedList.structuredContent as { totalCount: number }).totalCount, 1);

  const scopedReadOk = await callOpenTvMcpTool('opentv_adapt_get_source', { analysisId: id1 }, scopedToP1);
  assert.equal(scopedReadOk.isError, undefined);

  const scopedMutateBlocked = await callOpenTvMcpTool('opentv_adapt_analyze', { storyText: '越权新拆解' }, scopedToP1);
  assert.equal(scopedMutateBlocked.isError, true);

  const scopedUnrelated: McpDeps = {
    ...deps,
    projectScope: { id: unrelated.id, writeArchive: async () => 'exports/p2.zip' },
  };
  const readSource = t.mock.method(deps.adaptService!, 'getSession');
  const unrelatedList = await callOpenTvMcpTool('opentv_adapt_list_sources', {}, scopedUnrelated);
  assert.equal((unrelatedList.structuredContent as { totalCount: number }).totalCount, 0);

  const unrelatedReadBlocked = await callOpenTvMcpTool('opentv_adapt_get_source', { analysisId: id1 }, scopedUnrelated);
  assert.equal(unrelatedReadBlocked.isError, true);
  assert.equal(readSource.mock.callCount(), 0);

  const badPath = await callOpenTvMcpTool('opentv_adapt_analyze', { filePath: '/etc/passwd' }, deps);
  assert.equal(badPath.isError, true);
});

for (const mode of ['system', 'unset', 'host', 'mcp']) {
  test('draft and production labels use the request locale with ' + mode, async t => {
    const { deps, projectStore, adaptService } = await setup(t, mode);
    const app = new Hono();
    registerRemakeRoutes(app, { hosted: mode === 'host', store: projectStore, providers: deps.providers, adaptService });
    const scope = { accountId: 'user', workspaceId: 'studio' };
    const scoped = <T>(run: () => T) => mode === 'host' ? projectStore.withUserDataScope(scope, run) : run();
    const { analysis } = await scoped(() => adaptService.analyzeReference({
      storyText: '众人皆怕冷面顾临，他却暗中停下做出细微温柔举动，门后的同伴陈羽眼神一滞起疑。',
    }));
    const analysisId = analysis.id;
    for (const [locale, title, name, voice] of [
      ['en-US', 'Shot 1', 'Adaptation Workflow', 'Voiceover'], ['zh-CN', '第 1 镜', '改编工作流画布', '配音'],
      ['ja-JP', 'カット 1', '翻案ワークフロー', '吹き替え'], ['ko-KR', '샷 1', '각색 워크플로', '더빙'],
    ]) await t.test(locale, async () => {
      const post = async (action: string, body: object) => {
        if (mode === 'mcp') {
          const result = await callOpenTvMcpTool('opentv_adapt_' + action.replace('-', '_'), body, { ...deps, locale });
          assert.ok(!result.isError, JSON.stringify(result.content));
          return result.structuredContent;
        }
        const response = await scoped(() => app.request('/api/remake/adapt/' + action, {
          method: 'POST', headers: { host: 'localhost:3000', 'content-type': 'application/json' },
          body: JSON.stringify({ ...body, locale }),
        }));
        const data = await response.json();
        assert.equal(response.status, 201, JSON.stringify(data));
        return data;
      };
      const { draft } = await post('draft-script', { analysisId, suggestionId: 'sug_1', shotCount: 4 });
      const { workflow } = await post('build-workflow', {
        analysisId, runId: draft.runId, videoModel: 'opendesign:happywan', audioSyncMode: 'tts',
      });
      const canvas = await projectStore.getCanvas(workflow.projectId, workflow.canvasId);
      assert.deepEqual([draft.shots[0].title, draft.shots[1].title, canvas.name,
        canvas.nodes.find(n => n.type === 'audio')?.data.label], [title, '反常举动与起疑', name, 'S02 ' + voice + ' · 林舟']);
    });
  });
}
