import assert from 'node:assert/strict';
import { generationLabel } from '../shared/agent-action.ts';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  describeAgentApproval,
  extractChoiceCardFromText,
  findChoiceCardOriginTurn,
  formatConsumerAgentError,
  hasStreamingChoiceCardFence,
  localizeAgentToolLabel,
  resolveReasoningForModel,
  stripStreamingChoiceCardFence,
} from '../shared/agent-utils.ts';
import { createServer } from './fixtures/server.ts';
import {
  isLengthTruncatedFinishReason,
  parseToolArgumentsJson,
  resolveNativeTurnMaxTokens,
} from '../server/agents/runtime.ts';
import { generateCompatibleText } from '../server/providers/compatible.ts';
import { ProviderService } from '../server/providers/store.ts';

describe('OpenDesign TV Super Agent parity utilities', () => {
  it('uses success labels only for completed workflow and node calls', () => {
    for (const tool of ['opentv_run_workflow', 'run_node']) {
      for (const summary of ['Node is outside the authorized scope: one',
        'Required provider "atlascloud" has no credentials or conflicts with the requested model. No fallback is authorized.',
        'The action was not approved and did not run.']) {
        const failed = { status: 'failed', tool, summary } as const;
        assert.match(generationLabel(failed)!, /blocked/);
        assert.match(generationLabel(failed, undefined, true)!, /已阻止/);
      }
      assert.match(generationLabel({ tool, status: 'failed', summary: 'Job error' })!, /failed/);
      assert.doesNotMatch(generationLabel({ tool, status: 'running' })!, /Generated|Executed/);
      assert.match(generationLabel({ tool, status: 'completed' })!, /Generated|Executed/);
    }
  });

  it('describes canvas, generation, stitch, file, and command approvals in plain language', () => {
    const workflowApproval = describeAgentApproval(
      {
        kind: 'canvas',
        tool: 'batch_build_workflow',
        title: 'batch_build_workflow',
        detail: JSON.stringify({
          nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }],
          edges: [{ source: 'n1', target: 'n2' }],
        }),
      },
      true,
    );
    assert.equal(workflowApproval.heading, '搭建画布工作流');
    assert.match(workflowApproval.summary, /3 个节点/);
    assert.equal(workflowApproval.target, '3 个节点');
    assert.ok(workflowApproval.technicalDetail?.includes('"nodes"'));

    const nodeApprovalEn = describeAgentApproval(
      {
        kind: 'canvas',
        tool: 'create_canvas_node',
        title: 'create_canvas_node',
        detail: JSON.stringify({
          type: 'video',
          label: 'Shot 1 Cyber Street',
          prompt: 'Neon rain over wet asphalt, cinematic dolly zoom',
        }),
      },
      false,
    );
    assert.equal(nodeApprovalEn.heading, 'Add video node');
    assert.match(nodeApprovalEn.summary, /Neon rain/);
    assert.equal(nodeApprovalEn.target, 'Shot 1 Cyber Street');

    const runApproval = describeAgentApproval({
      kind: 'tool', target: 'opentv_run_node', tool: 'opentv_run_node', title: 'Run Canvas Node',
      detail: 'Node scene · Execute a single canvas node',
    });
    assert.equal(runApproval.target, 'scene');
    assert.match(runApproval.summary, /scene/);
    assert.doesNotMatch(runApproval.summary, /opentv_/);

    const stitchApproval = describeAgentApproval(
      {
        kind: 'generation',
        tool: 'stitch_video',
        title: 'stitch_video',
        detail: JSON.stringify({
          clipPaths: ['a.mp4', 'b.mp4'],
          outputTitle: 'final-cut.mp4',
        }),
      },
      true,
    );
    assert.equal(stitchApproval.heading, '合成视频');
    assert.doesNotMatch(stitchApproval.summary, /ffmpeg/i);
    assert.equal(localizeAgentToolLabel('Stitched final video with FFmpeg', true), '合成最终视频');
    assert.match(stitchApproval.summary, /2 段视频/);
    assert.equal(stitchApproval.target, 'final-cut.mp4');

    const fileApproval = describeAgentApproval(
      {
        kind: 'file',
        tool: 'write_canvas_file',
        title: 'write_canvas_file',
        detail: JSON.stringify({ relativePath: 'scripts/ep1.md' }),
      },
      true,
    );
    assert.equal(fileApproval.heading, '写入项目文件');
    assert.equal(fileApproval.target, 'ep1.md');

    const cmdApproval = describeAgentApproval(
      {
        kind: 'command',
        title: 'Run shell',
        detail: 'ffmpeg -i input.mp4 -c copy out.mp4',
      },
      false,
    );
    assert.equal(cmdApproval.heading, 'Run command');
    assert.equal(cmdApproval.target, 'ffmpeg');
    assert.match(cmdApproval.summary, /ffmpeg -i input\.mp4/);
  });

  it('resolves compatible reasoning levels when switching models', () => {
    const modelWithEffort = {
      id: 'gpt-5',
      label: 'GPT-5',
      source: 'cli' as const,
      reasoning: ['low', 'medium', 'high', 'xhigh'],
    };
    assert.equal(resolveReasoningForModel(modelWithEffort, 'extra', 'low'), 'xhigh');
    assert.equal(resolveReasoningForModel(modelWithEffort, 'unsupported', 'high'), 'high');
    assert.equal(resolveReasoningForModel(modelWithEffort, 'default', undefined), 'default');
    assert.equal(
      resolveReasoningForModel({ id: 'plain', label: 'Plain', source: 'alias' }, 'high'),
      'default',
    );
  });

  it('finds ChoiceCard origin turn and detects latest turn cleanly', () => {
    const messages = [
      { id: 'u1', role: 'user' },
      { id: 'a1', role: 'assistant', choiceCard: { id: 'card-1' } },
      { id: 'u2', role: 'user' },
      { id: 'a2', role: 'assistant', choiceCard: { id: 'card-2' } },
    ];
    const oldHit = findChoiceCardOriginTurn(messages, 'card-1');
    assert.equal(oldHit.originUser?.id, 'u1');
    assert.equal(oldHit.isLatestTurn, false);

    const latestHit = findChoiceCardOriginTurn(messages, 'card-2');
    assert.equal(latestHit.originUser?.id, 'u2');
    assert.equal(latestHit.isLatestTurn, true);
  });

  it('handles ChoiceCard fences while streaming and finalizes cleanly', () => {
    const partial = '我们先确认风格：\n```opentv-choice-card\n{"title":"风格选择"';
    assert.equal(hasStreamingChoiceCardFence(partial), true);
    assert.equal(stripStreamingChoiceCardFence(partial), '我们先确认风格：');

    const complete = [
      '请按步骤确认以下创作参数：',
      '```opentv-choice-card',
      JSON.stringify({
        id: 'style-flow',
        title: '短片方向确认',
        groups: [
          {
            id: 'style',
            label: '视觉风格',
            selectionMode: 'single',
            options: [
              { id: 'cyber', label: '赛博霓虹' },
              { id: 'ink', label: '水墨国风' },
            ],
            defaultOptionIds: ['cyber'],
          },
          {
            id: 'pace',
            label: '剪辑节奏',
            selectionMode: 'single',
            options: [
              { id: 'fast', label: '快节奏 15s' },
              { id: 'cinema', label: '电影感 45s' },
            ],
            defaultOptionIds: ['fast'],
          },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = extractChoiceCardFromText(complete);
    assert.equal(parsed.text, '请按步骤确认以下创作参数：');
    assert.equal(parsed.choiceCard?.groups.length, 2);
    assert.equal(parsed.choiceCard?.groups[0]?.defaultOptionIds[0], 'cyber');
  });

  it('formats consumer-friendly errors and localizes OpenDesign TV tool labels', () => {
    const connErr = formatConsumerAgentError('Error: connect ECONNREFUSED 127.0.0.1:41730', true);
    assert.match(connErr.summary, /连接已中断/);
    assert.ok(connErr.detail?.includes('ECONNREFUSED'));

    assert.equal(localizeAgentToolLabel('Inspected canvas workflow', true), '检查画布工作流');
    assert.equal(localizeAgentToolLabel('Built workflow (6 nodes)', true), '搭建工作流（6 个节点）');
    assert.equal(localizeAgentToolLabel('Added node: 镜头 1', true), '添加节点：镜头 1');
    assert.equal(localizeAgentToolLabel('Inspected canvas workflow', false), 'Inspected canvas workflow');
  });
});

describe('AgentRuntime streaming, step-by-step approval & alwaysAllow', () => {
  let prevPiEnv: string | undefined;
  before(() => {
    prevPiEnv = process.env.OPENTV_PI_AGENT;
    process.env.OPENTV_PI_AGENT = '0';
  });
  after(() => {
    if (prevPiEnv === undefined) delete process.env.OPENTV_PI_AGENT;
    else process.env.OPENTV_PI_AGENT = prevPiEnv;
  });
  it('pauses on mutating canvas tools in on-request mode and unlocks all pending when alwaysAllow=true via HTTP', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-agent-parity-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    try {
      const { project } = await handle.store.createProject({ name: 'Approval Parity Project' });
      const { app, agentRuntime, providers } = handle;

      let callCount = 0;
      providers.generateText = async (req) => {
        callCount += 1;
        if (callCount === 1) {
          await req.onReasoningDelta?.('先分析画布结构，再准备创建节点。');
          await req.onDelta?.('我先为您在画布上创建一个分镜生图节点。');
          return {
            content: '我先为您在画布上创建一个分镜生图节点。',
            reasoning: '先分析画布结构，再准备创建节点。',
            modelId: req.model || 'deepseek/deepseek-v3',
            providerId: 'mock',
            estimatedCostUsd: 0,
            toolCalls: [
              {
                id: 'tc-add-1',
                type: 'function',
                function: {
                  name: 'create_canvas_node',
                  arguments: JSON.stringify({
                    type: 'image',
                    label: '分镜首帧图',
                    prompt: 'Neon cyber street at night',
                  }),
                },
              },
            ],
          };
        }
        await req.onDelta?.('已完成节点搭建！\n\n| 节点 | 状态 |\n|---|---|\n| 分镜首帧图 | 已创建 |');
        return {
          content: '已完成节点搭建！\n\n| 节点 | 状态 |\n|---|---|\n| 分镜首帧图 | 已创建 |',
          modelId: req.model || 'deepseek/deepseek-v3',
          providerId: 'mock',
          estimatedCostUsd: 0,
          toolCalls: [],
        };
      };

      const session = await agentRuntime.createSession(project.id, {
        agentId: 'opentv-native',
        modelId: 'deepseek/deepseek-v3',
        permissionMode: 'on-request',
      });

      await agentRuntime.startTurn(project.id, session.id, {
        content: '帮我加一个分镜首帧图节点',
        agentId: 'opentv-native',
        modelId: 'deepseek/deepseek-v3',
        permissionMode: 'on-request',
      });

      // Wait until the runtime pauses in `waiting` state with a pending approval
      let waitingSession = await agentRuntime.getSession(project.id, session.id);
      for (let i = 0; i < 200; i += 1) {
        if (waitingSession?.state === 'waiting' && (waitingSession.approvals?.length ?? 0) > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
        waitingSession = await agentRuntime.getSession(project.id, session.id);
      }

      assert.equal(waitingSession?.state, 'waiting', 'Expected session to pause for step-by-step approval');
      assert.equal(waitingSession?.approvals?.length, 1);
      const pending = waitingSession!.approvals![0];
      assert.equal(pending.tool, 'create_canvas_node');
      assert.equal(pending.kind, 'canvas');

      // Verify streaming reasoning and pre-tool commentary were captured before pausing
      assert.ok(
        waitingSession!.messages.some((m) => m.role === 'reasoning' && m.content.includes('分析画布')),
        'Expected streamed reasoning message in worklog',
      );
      assert.ok(
        waitingSession!.messages.some(
          (m) => m.role === 'assistant' && m.phase === 'commentary' && m.content.includes('分镜生图节点'),
        ),
        'Expected pre-tool commentary message preserved in timeline',
      );
      assert.ok(
        waitingSession!.messages.some(
          (m) => m.role === 'tool' && m.toolEvent?.waitingApproval === true,
        ),
        'Expected running tool event to show waitingApproval=true while paused',
      );

      // Approve via HTTP endpoint with alwaysAllow: true
      const approveRes = await app.request(
        `/api/projects/${project.id}/agent/sessions/${session.id}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            approvalId: pending.id,
            decision: 'approve',
            alwaysAllow: true,
          }),
        },
      );
      assert.equal(approveRes.status, 200);
      const approveBody = (await approveRes.json()) as { session: { permissionMode?: string } };
      assert.equal(approveBody.session.permissionMode, 'auto');

      // Wait until the turn finishes completely
      let finalSession = await agentRuntime.getSession(project.id, session.id);
      for (let i = 0; i < 200; i += 1) {
        if (finalSession?.state === 'idle') break;
        await new Promise((r) => setTimeout(r, 30));
        finalSession = await agentRuntime.getSession(project.id, session.id);
      }

      assert.equal(finalSession?.state, 'idle');
      assert.equal(finalSession?.permissionMode, 'auto', 'alwaysAllow should persist permissionMode=auto');
      assert.equal(finalSession?.approvals?.length ?? 0, 0);
      const finalAssistant = finalSession!.messages
        .filter((m) => m.role === 'assistant' && m.phase === 'final_answer')
        .at(-1);
      assert.ok(finalAssistant?.content.includes('| 节点 | 状态 |'), 'Expected final GFM table reply');
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('OpenDesign TV Super Agent performance regressions', () => {
  it('fast-paths resolveMentions and keeps startTurn instant even when listModels is slow', async t => {
    const previousPi = process.env.OPENTV_PI_AGENT;
    process.env.OPENTV_PI_AGENT = '1';
    t.after(() => {
      if (previousPi === undefined) delete process.env.OPENTV_PI_AGENT;
      else process.env.OPENTV_PI_AGENT = previousPi;
    });
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-perf-turn-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    const { store, agentRuntime, providers } = handle;

    try {
      const { project } = await store.createProject({ name: 'Perf StartTurn Demo' });
      const session = await agentRuntime.createSession(project.id, {
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
      });

      let listModelsCalls = 0;
      (providers as unknown as { listModels: () => Promise<unknown[]> }).listModels = async () => {
        listModelsCalls += 1;
        await new Promise((r) => setTimeout(r, 1500));
        return [];
      };
      (providers as unknown as { generateText: () => Promise<unknown> }).generateText = async () => ({
        content: '快速完成。',
        model: 'deepseek-chat',
      });

      // Plain starter prompt has zero @model/@node/@entity mentions -> must NOT touch listModels
      const resolved = await agentRuntime.resolveMentions(
        project.id,
        project.activeCanvasId,
        '策划一部 16:9 赛博古风短片《赛博长安》',
        [],
        [],
      );
      assert.equal(listModelsCalls, 0, 'Plain prompt must not fetch remote model catalog');
      assert.deepEqual(resolved.contextLines, []);

      // Detect cold imports even on machines fast enough to pass the wall-clock check.
      let piRequested = false;
      const hook = registerHooks({
        resolve(specifier, context, next) {
          if (specifier === './pi-embedded.ts') piRequested = true;
          return next(specifier, context);
        },
      });
      t.after(() => hook.deregister());
      const t0 = performance.now();
      const startRes = await agentRuntime.startTurn(project.id, session.id, {
        content: '策划一部 16:9 赛博古风短片《赛博长安》',
      });
      const elapsedMs = performance.now() - t0;

      assert.equal(startRes.queued, false);
      assert.equal(startRes.session.state, 'running');
      assert.ok(
        elapsedMs < 750,
        `Expected startTurn HTTP handoff < 750ms even with 1500ms slow listModels, got ${Math.round(elapsedMs)}ms`,
      );

      // Cleanly abort background run so tmpDir cleanup does not race
      await agentRuntime.stopSession(project.id, session.id);
      assert.equal(piRequested, false, 'Stopping at handoff must avoid loading Pi');
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('caches ProviderService.listModels and invalidates on refresh=true or provider config change', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-perf-cache-'));
    const configPath = path.join(tmpDir, 'config.json');

    let remoteHits = 0;
    const fakeServer = http.createServer((req, res) => {
      if (req.url?.endsWith('/models')) {
        remoteHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: `mock-model-v${remoteHits}`, object: 'model' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fakeServer.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const store = new ProviderService(configPath);
      await store.upsertProvider({
        id: 'mock-compat',
        kind: 'openai-compatible',
        name: 'Mock Compat',
        enabled: true,
        baseUrl,
        apiKey: 'sk-test',
      });

      // Concurrent cold calls should deduplicate to a single remote GET /models
      const [first, concurrent] = await Promise.all([
        store.listModels({ providerId: 'mock-compat' }),
        store.listModels({ providerId: 'mock-compat' }),
      ]);
      assert.equal(remoteHits, 1, 'Concurrent cold calls must coalesce into 1 upstream request');
      assert.ok(first.some((m) => m.id === 'mock-model-v1'));
      assert.equal(concurrent.length, first.length);

      // Subsequent warm call hits cache with zero network requests
      const second = await store.listModels({ providerId: 'mock-compat' });
      assert.equal(remoteHits, 1, 'Warm cache call must not hit upstream');
      assert.ok(second.some((m) => m.id === 'mock-model-v1'));

      // Explicit refresh: true bypasses cache and fetches fresh list
      const refreshed = await store.listModels({ providerId: 'mock-compat', refresh: true });
      assert.equal(remoteHits, 2, 'refresh=true must bypass ProviderService + compatible cache');
      assert.ok(refreshed.some((m) => m.id === 'mock-model-v2'));

      // Updating provider config invalidates cache automatically
      await store.upsertProvider({
        id: 'mock-compat',
        kind: 'openai-compatible',
        name: 'Mock Compat Renamed',
        enabled: true,
        baseUrl,
        apiKey: 'sk-test',
      });
      const afterMutation = await store.listModels({ providerId: 'mock-compat' });
      assert.equal(remoteHits, 3, 'Provider mutation must clear cached catalog');
      assert.ok(afterMutation.some((m) => m.id === 'mock-model-v3'));
    } finally {
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('coalesces bursty streaming snapshots and guarantees trailing-edge delivery', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-perf-sse-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    const { store, agentRuntime } = handle;

    try {
      const { project } = await store.createProject({ name: 'Perf Coalesce Demo' });
      const session = await agentRuntime.createSession(project.id, {
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
      });

      const delivered: string[] = [];
      const unsubscribe = agentRuntime.subscribeSession(project.id, session.id, (snap) => {
        delivered.push(snap.messages.at(-1)?.content ?? '');
      });

      const emit = (
        agentRuntime as unknown as { emitSessionSnapshot: (s: typeof session, immediate?: boolean) => void }
      ).emitSessionSnapshot.bind(agentRuntime);

      // Emit 25 rapid non-immediate deltas synchronously (simulating 500 tokens/sec)
      for (let i = 1; i <= 25; i += 1) {
        session.messages = [
          {
            id: 'stream-1',
            role: 'assistant',
            content: `chunk-${i}`,
            createdAt: new Date().toISOString(),
            status: 'streaming',
            streaming: true,
          },
        ];
        emit(session, false);
      }

      // Immediately after the burst, only the leading frame should have been dispatched (not 25!)
      assert.ok(delivered.length <= 2, `Expected throttled burst <= 2 emits, got ${delivered.length}`);

      // After the 60ms coalescing window elapses, the final chunk-25 MUST arrive via trailing edge
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(delivered.at(-1), 'chunk-25', 'Trailing-edge coalesced snapshot must deliver final frame');
      assert.ok(delivered.length <= 3, `Expected total coalesced emits <= 3, got ${delivered.length}`);
      unsubscribe();
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('Native agent workflow completion & truncation recovery', () => {
  let prevPiEnv: string | undefined;
  before(() => {
    prevPiEnv = process.env.OPENTV_PI_AGENT;
    process.env.OPENTV_PI_AGENT = '0';
  });
  after(() => {
    if (prevPiEnv === undefined) delete process.env.OPENTV_PI_AGENT;
    else process.env.OPENTV_PI_AGENT = prevPiEnv;
  });
  it('resolves higher maxTokens budgets, detects length finishReason, and validates tool argument JSON', () => {
    assert.equal(resolveNativeTurnMaxTokens('opendesign:claude-sonnet-5.5'), 16384);
    assert.equal(resolveNativeTurnMaxTokens('anthropic/claude-sonnet-5.5-aws'), 16384);
    assert.equal(resolveNativeTurnMaxTokens('openai/gpt-6.3-astra-codex'), 16384);
    assert.equal(resolveNativeTurnMaxTokens('google/gemini-3.8-flash'), 16384);
    assert.equal(resolveNativeTurnMaxTokens('deepseek-ai/deepseek-v4.1-flash'), 16384);
    assert.equal(resolveNativeTurnMaxTokens('deepseek-chat'), 8192);
    assert.equal(resolveNativeTurnMaxTokens('gpt-4o'), 8192);

    assert.equal(isLengthTruncatedFinishReason('length'), true);
    assert.equal(isLengthTruncatedFinishReason('MAX_TOKENS'), true);
    assert.equal(isLengthTruncatedFinishReason('max_output_tokens'), true);
    assert.equal(isLengthTruncatedFinishReason('stop'), false);
    assert.equal(isLengthTruncatedFinishReason(undefined), false);

    assert.deepEqual(parseToolArgumentsJson(''), { ok: true, args: {} });
    assert.deepEqual(parseToolArgumentsJson('{"nodes":[{"type":"image"}]}'), {
      ok: true,
      args: { nodes: [{ type: 'image' }] },
    });
    const arrayErr = parseToolArgumentsJson('[]');
    assert.equal(arrayErr.ok, false);
    const truncatedErr = parseToolArgumentsJson('{"nodes":[{"type":"image","label":"墨十三');
    assert.equal(truncatedErr.ok, false);
  });

  it('recovers from length truncation after commentary and completes multi-node workflow creation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-trunc-recover-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    const { store, agentRuntime, providers } = handle;

    try {
      const { project, canvas } = await store.createProject({ name: '赛博长安' });
      await store.addNode(project.id, canvas.id, {
        type: 'director',
        position: { x: 140, y: 140 },
        data: { label: 'AI 导演台', prompt: '制作国风漫剧《赛博长安》' },
      });

      const recordedRequests: Array<{ maxTokens?: number; messageCount: number; lastUserText: string }> = [];
      let callCount = 0;

      (providers as unknown as { listModelsFast: () => Promise<unknown[]> }).listModelsFast = async () => [];
      (providers as unknown as {
        generateText: (req: {
          maxTokens?: number;
          messages: Array<{ role: string; content: string | null }>;
        }) => Promise<unknown>;
      }).generateText = async (req) => {
        callCount += 1;
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        recordedRequests.push({
          maxTokens: req.maxTokens,
          messageCount: req.messages.length,
          lastUserText: typeof lastUser?.content === 'string' ? lastUser.content : '',
        });

        if (callCount === 1) {
          return {
            content: '先建立角色设定并拆解计划。',
            modelId: 'opendesign:claude-sonnet-5.5',
            providerId: 'opendesign',
            estimatedCostUsd: 0,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc_plan_1',
                type: 'function',
                function: {
                  name: 'update_plan',
                  arguments: JSON.stringify({
                    entries: [
                      { content: '设定角色', status: 'in_progress' },
                      { content: '搭建工作流', status: 'pending' },
                    ],
                  }),
                },
              },
              {
                id: 'tc_entity_1',
                type: 'function',
                function: {
                  name: 'create_story_entity',
                  arguments: JSON.stringify({
                    kind: 'character',
                    name: '墨十三',
                    description: '唐装剑客',
                  }),
                },
              },
            ],
          };
        }

        if (callCount === 2) {
          return {
            content: '分镜脚本已存到工作区。现在一次性搭好整条工作流：设定图 → 三镜头首帧 → 三段视频 → 拼接。',
            modelId: 'opendesign:claude-sonnet-5.5',
            providerId: 'opendesign',
            estimatedCostUsd: 0,
            finishReason: 'length',
            toolCalls: [],
          };
        }

        if (callCount === 3) {
          return {
            content: '正在搭建节点工作流。',
            modelId: 'opendesign:claude-sonnet-5.5',
            providerId: 'opendesign',
            estimatedCostUsd: 0,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc_batch_1',
                type: 'function',
                function: {
                  name: 'batch_build_workflow',
                  arguments: JSON.stringify({
                    nodes: [
                      { key: 'char1', type: 'image', label: '墨十三设定图', prompt: '唐装剑客' },
                      { key: 'shot1', type: 'video', label: '镜头一', prompt: '朱雀大街相遇' },
                      { key: 'cut', type: 'editor', label: '成片拼接' },
                    ],
                    edges: [
                      { sourceKey: 'char1', targetKey: 'shot1' },
                      { sourceKey: 'shot1', targetKey: 'cut' },
                    ],
                  }),
                },
              },
            ],
          };
        }

        return {
          content: '工作流已搭建完成，包含角色设定图、镜头视频与成片拼接节点。',
          modelId: 'opendesign:claude-sonnet-5.5',
          providerId: 'opendesign',
          estimatedCostUsd: 0,
          finishReason: 'stop',
          toolCalls: [],
        };
      };

      const session = await agentRuntime.createSession(project.id, {
        agentId: 'opentv-native',
        modelId: 'opendesign:claude-sonnet-5.5',
        permissionMode: 'auto',
      });

      await agentRuntime.startTurn(project.id, session.id, {
        content: '制作国风漫剧《赛博长安》', locale: 'zh-CN',
        agentId: 'opentv-native',
        modelId: 'opendesign:claude-sonnet-5.5',
        permissionMode: 'auto',
      });

      let finalSession = await agentRuntime.getSession(project.id, session.id);
      for (let i = 0; i < 80; i += 1) {
        if (finalSession?.state === 'idle') break;
        await new Promise((r) => setTimeout(r, 25));
        finalSession = await agentRuntime.getSession(project.id, session.id);
      }

      assert.equal(finalSession?.state, 'idle');
      assert.equal(callCount, 4);
      assert.equal(recordedRequests[0].maxTokens, 16384);
      assert.match(recordedRequests[2].lastUserText, /长度上限被截断/);

      const updatedCanvas = await store.getCanvas(project.id, canvas.id);
      assert.equal(updatedCanvas.nodes.length, 4, 'Expected initial director node + 3 workflow nodes');
      assert.equal(updatedCanvas.edges.length, 2);

      const truncatedCommentary = finalSession!.messages.find(
        (m) => m.role === 'assistant' && m.content.includes('现在一次性搭好整条工作流'),
      );
      assert.equal(truncatedCommentary?.phase, 'commentary');

      const finalMsg = finalSession!.messages
        .filter((m) => m.role === 'assistant' && m.phase === 'final_answer')
        .at(-1);
      assert.ok(finalMsg?.content.includes('工作流已搭建完成'));
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('marks truncated batch_build_workflow JSON arguments as failed and recovers on retry', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-trunc-tool-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    const { store, agentRuntime, providers } = handle;

    try {
      const { project, canvas } = await store.createProject({ name: 'Truncated Tool JSON' });
      let callCount = 0;
      let retryToolMessage = '';

      (providers as unknown as { listModelsFast: () => Promise<unknown[]> }).listModelsFast = async () => [];
      (providers as unknown as {
        generateText: (req: {
          messages: Array<{ role: string; content: string | null }>;
        }) => Promise<unknown>;
      }).generateText = async (req) => {
        callCount += 1;
        if (callCount === 1) {
          return {
            content: '开始生成节点。',
            modelId: 'opendesign:claude-sonnet-5.5',
            providerId: 'opendesign',
            estimatedCostUsd: 0,
            finishReason: 'length',
            toolCalls: [
              {
                id: 'tc_bad_1',
                type: 'function',
                function: {
                  name: 'batch_build_workflow',
                  arguments: '{"nodes":[{"type":"image","label":"墨十三',
                },
              },
            ],
          };
        }

        if (callCount === 2) {
          const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
          retryToolMessage = typeof lastTool?.content === 'string' ? lastTool.content : '';
          return {
            content: '拆分为精简调用重试。',
            modelId: 'opendesign:claude-sonnet-5.5',
            providerId: 'opendesign',
            estimatedCostUsd: 0,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc_good_1',
                type: 'function',
                function: {
                  name: 'batch_build_workflow',
                  arguments: JSON.stringify({
                    nodes: [
                      { key: 'img1', type: 'image', label: '墨十三' },
                      { key: 'vid1', type: 'video', label: '镜头一' },
                    ],
                    edges: [{ sourceKey: 'img1', targetKey: 'vid1' }],
                  }),
                },
              },
            ],
          };
        }

        return {
          content: '已创建 2 个节点。',
          modelId: 'opendesign:claude-sonnet-5.5',
          providerId: 'opendesign',
          estimatedCostUsd: 0,
          finishReason: 'stop',
          toolCalls: [],
        };
      };

      const session = await agentRuntime.createSession(project.id, {
        agentId: 'opentv-native',
        modelId: 'opendesign:claude-sonnet-5.5',
        permissionMode: 'auto',
      });
      await agentRuntime.startTurn(project.id, session.id, {
        content: '搭建工作流',
        agentId: 'opentv-native',
        modelId: 'opendesign:claude-sonnet-5.5',
        permissionMode: 'auto',
      });

      let finalSession = await agentRuntime.getSession(project.id, session.id);
      for (let i = 0; i < 80; i += 1) {
        if (finalSession?.state === 'idle') break;
        await new Promise((r) => setTimeout(r, 25));
        finalSession = await agentRuntime.getSession(project.id, session.id);
      }

      assert.equal(finalSession?.state, 'idle');
      assert.equal(callCount, 3);
      assert.match(retryToolMessage, /truncated by max_tokens/i);

      const failedToolMsg = finalSession!.messages.find((m) => m.id === 'tool:tc_bad_1');
      assert.equal(failedToolMsg?.toolEvent?.status, 'failed');

      const updatedCanvas = await store.getCanvas(project.id, canvas.id);
      assert.equal(updatedCanvas.nodes.length, 2);
      assert.equal(updatedCanvas.edges.length, 1);
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('nudges premature mid-plan stops once when no canvas nodes exist, but does not nudge user questions', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-plan-nudge-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    const { store, agentRuntime, providers } = handle;

    try {
      (providers as unknown as { listModelsFast: () => Promise<unknown[]> }).listModelsFast = async () => [];

      // Case A: auto mode premature commentary stop mid-plan -> nudged once -> creates workflow
      const { project: projA, canvas: canvasA } = await store.createProject({ name: 'Case A Nudge' });
      let callsA = 0;
      let continuation = '';
      type Request = { messages: Array<{ content: string | null }> };
      (providers as unknown as { generateText: (request: Request) => Promise<unknown> }).generateText = async request => {
        callsA += 1;
        if (callsA === 3) continuation = request.messages.at(-1)?.content ?? '';
        if (callsA === 1) {
          return {
            content: '制定计划。',
            modelId: 'deepseek-chat',
            providerId: 'mock',
            estimatedCostUsd: 0,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc_a_plan',
                type: 'function',
                function: {
                  name: 'update_plan',
                  arguments: JSON.stringify({
                    entries: [
                      { content: '准备脚本', status: 'in_progress' },
                      { content: '搭建工作流', status: 'pending' },
                    ],
                  }),
                },
              },
            ],
          };
        }
        if (callsA === 2) {
          return {
            content: '现在开始搭工作流。',
            modelId: 'deepseek-chat',
            providerId: 'mock',
            estimatedCostUsd: 0,
            finishReason: 'stop',
            toolCalls: [],
          };
        }
        if (callsA === 3) {
          return {
            content: '创建节点。',
            modelId: 'deepseek-chat',
            providerId: 'mock',
            estimatedCostUsd: 0,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc_a_batch',
                type: 'function',
                function: {
                  name: 'batch_build_workflow',
                  arguments: JSON.stringify({
                    nodes: [
                      { key: 's1', type: 'script', label: '分镜脚本' },
                      { key: 'i1', type: 'image', label: '首帧图' },
                    ],
                    edges: [{ sourceKey: 's1', targetKey: 'i1' }],
                  }),
                },
              },
            ],
          };
        }
        return {
          content: '画布工作流已建好。',
          modelId: 'deepseek-chat',
          providerId: 'mock',
          estimatedCostUsd: 0,
          finishReason: 'stop',
          toolCalls: [],
        };
      };

      const sessA = await agentRuntime.createSession(projA.id, {
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
        mode: 'auto',
        permissionMode: 'auto',
      });
      await agentRuntime.startTurn(projA.id, sessA.id, {
        content: '帮我制作短片', locale: 'en-US',
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
        mode: 'auto',
        permissionMode: 'auto',
      });

      let doneA = await agentRuntime.getSession(projA.id, sessA.id);
      for (let i = 0; i < 80; i += 1) {
        if (doneA?.state === 'idle') break;
        await new Promise((r) => setTimeout(r, 25));
        doneA = await agentRuntime.getSession(projA.id, sessA.id);
      }
      assert.equal(doneA?.state, 'idle');
      assert.equal(callsA, 4);
      assert.match(continuation, /unfinished steps.*batch_build_workflow.*opentv-choice-card/);
      const updatedCanvasA = await store.getCanvas(projA.id, canvasA.id);
      assert.equal(updatedCanvasA.nodes.length, 2);

      // Case B: user question ends with '?' / '？' -> NOT nudged
      const { project: projB } = await store.createProject({ name: 'Case B Question' });
      let callsB = 0;
      (providers as unknown as { generateText: () => Promise<unknown> }).generateText = async () => {
        callsB += 1;
        if (callsB === 1) {
          return {
            content: '先列一下步骤。',
            modelId: 'deepseek-chat',
            providerId: 'mock',
            estimatedCostUsd: 0,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc_b_plan',
                type: 'function',
                function: {
                  name: 'update_plan',
                  arguments: JSON.stringify({
                    entries: [
                      { content: '确认风格', status: 'in_progress' },
                      { content: '搭建工作流', status: 'pending' },
                    ],
                  }),
                },
              },
            ],
          };
        }
        return {
          content: '请问你更喜欢赛博国风还是水墨画风？',
          modelId: 'deepseek-chat',
          providerId: 'mock',
          estimatedCostUsd: 0,
          finishReason: 'stop',
          toolCalls: [],
        };
      };

      const sessB = await agentRuntime.createSession(projB.id, {
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
        mode: 'auto',
        permissionMode: 'auto',
      });
      await agentRuntime.startTurn(projB.id, sessB.id, {
        content: '帮我制作短片',
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
        mode: 'auto',
        permissionMode: 'auto',
      });

      let doneB = await agentRuntime.getSession(projB.id, sessB.id);
      for (let i = 0; i < 80; i += 1) {
        if (doneB?.state === 'idle') break;
        await new Promise((r) => setTimeout(r, 25));
        doneB = await agentRuntime.getSession(projB.id, sessB.id);
      }
      assert.equal(doneB?.state, 'idle');
      assert.equal(callsB, 2, 'Question ending in ？ must not trigger mid-plan nudge');
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('rejects empty batch_build_workflow calls instead of returning createdNodeIds: []', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-empty-batch-'));
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(tmpDir, 'projects'),
      configPath: path.join(tmpDir, 'config.json'),
      templatesPath: path.join(tmpDir, 'templates.json'),
      enableWatcher: false,
    });
    const { store, agentRuntime } = handle;

    try {
      const { project } = await store.createProject({ name: 'Empty Batch Reject' });
      const session = await agentRuntime.createSession(project.id, {
        agentId: 'opentv-native',
        modelId: 'deepseek-chat',
      });
      await assert.rejects(
        () => agentRuntime.executeNativeTool(session, 'batch_build_workflow', {}),
        /requires at least one node/i,
      );
    } finally {
      await handle.close();
      await new Promise((r) => setTimeout(r, 80));
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('parses SSE finish_reason=length and tool_calls without index or with repeated function names', async () => {
    const fakeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunks = [
        {
          choices: [
            {
              delta: {
                content: '正在搭建',
                tool_calls: [{ id: 'call_a', function: { name: 'batch_build_workflow', arguments: '{"nodes":[' } }],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ id: 'call_a', function: { name: 'batch_build_workflow', arguments: '{"type":"image"}]}' } }],
              },
              finish_reason: 'length',
            },
          ],
        },
      ];
      for (const c of chunks) {
        res.write(`data: ${JSON.stringify(c)}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });

    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fakeServer.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const result = await generateCompatibleText({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });
      assert.equal(result.finishReason, 'length');
      assert.equal(result.content, '正在搭建');
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].id, 'call_a');
      assert.equal(result.toolCalls[0].function.name, 'batch_build_workflow');
      assert.equal(result.toolCalls[0].function.arguments, '{"nodes":[{"type":"image"}]}');
    } finally {
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
    }
  });
});
