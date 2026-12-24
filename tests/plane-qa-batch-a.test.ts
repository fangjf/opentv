import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createServer } from './fixtures/server.ts';
import { ffmpegMedia } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import {
  NodeValidationError,
  WorkflowExecutor,
  type ProviderGatewayLike,
} from '../server/workflows/executor.ts';
import type { CanvasNode } from '../shared/types.ts';

const execFileAsync = promisify(execFile);

async function makeSilentColorMp4(outPath: string, color: string, durationSec = 2): Promise<void> {
  await mkdir(path.dirname(outPath), { recursive: true });
  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=${color}:s=320x180:d=${durationSec}:r=24`,
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    outPath,
  ]);
}

async function makeToneWav(outPath: string, freqHz: number, durationSec = 1): Promise<void> {
  await mkdir(path.dirname(outPath), { recursive: true });
  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `sine=frequency=${freqHz}:duration=${durationSec}:sample_rate=44100`,
    '-c:a', 'pcm_s16le',
    outPath,
  ]);
}

async function measureWindowRms(mediaPath: string, startSec: number, durationSec: number): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-ss', String(startSec),
      '-t', String(durationSec),
      '-i', mediaPath,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-f', 's16le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 },
  );
  const buf = stdout as unknown as Buffer;
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const val = buf.readInt16LE(i * 2);
    sumSq += val * val;
  }
  return Math.sqrt(sumSq / samples);
}

async function submitStitch(
  app: Awaited<ReturnType<typeof createServer>>['app'],
  projectId: string,
  canvasId: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; result?: any; error?: string }> {
  const res = await app.request(`/api/projects/${projectId}/canvases/${canvasId}/stitch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as any;
  if (res.status !== 202) {
    return { ok: res.ok, status: res.status, result: body, error: body?.error };
  }
  const jobId = body?.job?.id;
  assert.ok(jobId, 'Expected async job id on 202');
  // Encoding can take several seconds per clip on a busy runner.
  const start = performance.now();
  let lastChange = start;
  let lastState = '';
  while (true) {
    const poll = await app.request(`/api/jobs/${encodeURIComponent(jobId)}?projectId=${encodeURIComponent(projectId)}`);
    assert.ok(poll.ok, `Stitch job poll returned HTTP ${poll.status}`);
    const data = (await poll.json()) as any;
    const st = data?.job?.status;
    if (st === 'completed') {
      return { ok: true, status: 200, result: data.result ?? data };
    }
    if (st === 'error' || st === 'cancelled') {
      return { ok: false, status: data?.status ?? 400, error: data?.error ?? data?.job?.error ?? data?.job?.message };
    }
    const now = performance.now();
    const state = `${st} (${data.job?.progress}%)`;
    if (state !== lastState) {
      lastChange = now;
      lastState = state;
    }
    if (now - lastChange >= 15_000 || now - start >= 60_000) {
      throw new Error(`Stitch job ${jobId} timed out after ${Math.round(now - start)}ms at ${state}, unchanged for ${Math.round(now - lastChange)}ms`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('Plane QA Batch A Regressions (#7204, #7205, #7207, #7215, #7225, #7227, #7228, #7237)', () => {
  it('#7204 & #7227: /stitch respects explicit empty audioPaths=[] and clipPaths=[] without falling back to disconnected canvas assets', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-7204-7227-'));
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });

    const { store, app } = handle;
    const { project, canvas } = await store.createProject({ name: 'Disconnected Stitch Test' });

    const redRel = 'assets/videos/red.mp4';
    const greenRel = 'assets/videos/green.mp4';
    const toneRel = 'assets/audio/tone440.wav';
    await makeSilentColorMp4(path.join(project.rootDir, redRel), 'red', 2);
    await makeSilentColorMp4(path.join(project.rootDir, greenRel), 'green', 2);
    await makeToneWav(path.join(project.rootDir, toneRel), 440, 1);

    const redAsset = await store.registerExistingAsset(project.id, redRel, {
      kind: 'video', category: 'video', name: 'red.mp4', durationSec: 2, source: 'uploaded',
    });
    const greenAsset = await store.registerExistingAsset(project.id, greenRel, {
      kind: 'video', category: 'video', name: 'green.mp4', durationSec: 2, source: 'uploaded',
    });
    const audioAsset = await store.registerExistingAsset(project.id, toneRel, {
      kind: 'audio', category: 'audio', role: 'voiceover', name: 'tone440.wav', durationSec: 1, source: 'uploaded',
    });

    const vRed: CanvasNode = {
      id: 'v-red', type: 'video', position: { x: 0, y: 0 },
      data: { label: '红片', nodeType: 'video', status: 'completed', outputAssets: [redAsset] },
    };
    const vGreen: CanvasNode = {
      id: 'v-green', type: 'video', position: { x: 0, y: 200 },
      data: { label: '绿片', nodeType: 'video', status: 'completed', outputAssets: [greenAsset] },
    };
    const aTone: CanvasNode = {
      id: 'a-tone', type: 'audio', position: { x: 0, y: 400 },
      data: { label: '配音', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [audioAsset] },
    };
    const editor: CanvasNode = {
      id: 'ed-1', type: 'editor', position: { x: 400, y: 0 },
      data: { label: '剪辑器', nodeType: 'editor', status: 'idle', aspectRatio: '16:9' },
    };

    // Connect ONLY red video (audio disconnected -> audioPaths: [])
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [vRed, vGreen, aTone, editor],
      edges: [{ id: 'e-red', source: 'v-red', target: 'ed-1' }],
    });

    const stitchNoAudio = await submitStitch(app, project.id, canvas.id, {
      nodeId: 'ed-1',
      clipPaths: [redRel],
      audioPaths: [],
      aspectRatio: '16:9',
    });
    assert.equal(stitchNoAudio.ok, true, stitchNoAudio.error);
    const noAudioData = stitchNoAudio.result as { asset: { relativePath: string } };
    const outPath = path.join(project.rootDir, noAudioData.asset.relativePath);
    const probe = await ffmpegMedia.probeMedia(outPath);
    assert.ok(probe.durationSec > 1.5 && probe.durationSec < 2.8, `Expected ~2s red clip only, got ${probe.durationSec}`);
    const rms = await measureWindowRms(outPath, 0.1, 0.8);
    assert.ok(rms < 20, `Disconnected audio must NOT be mixed in, got RMS=${rms}`);

    // Now disconnect ALL videos -> clipPaths: [] must fail and preserve previous final
    await store.updateCanvas(project.id, canvas.id, {
      edges: [],
    });
    const stitchNoVideo = await submitStitch(app, project.id, canvas.id, {
      nodeId: 'ed-1',
      clipPaths: [],
      audioPaths: [],
      aspectRatio: '16:9',
    });
    assert.equal(stitchNoVideo.ok, false);
    const afterReject = await store.getCanvas(project.id, canvas.id);
    const edAfter = afterReject.nodes.find((n) => n.id === 'ed-1')!;
    assert.equal(edAfter.data.outputAssets?.[0]?.relativePath, noAudioData.asset.relativePath);
  });

  it('#7205, #7207, #7228: /stitch preserves silent-shot voiceover alignment, BGM start=0 vol=0.25, and appends takeHistory', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-7205-7207-7228-'));
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });

    const { store, app } = handle;
    const { project, canvas } = await store.createProject({ name: 'Alignment BGM TakeHistory' });

    const c1 = 'assets/videos/shot1.mp4';
    const c2 = 'assets/videos/shot2.mp4';
    const c3 = 'assets/videos/shot3.mp4';
    const a1 = 'assets/audio/vo1.wav';
    const a3 = 'assets/audio/vo3.wav';
    const bgm = 'assets/audio/bgm.wav';
    await makeSilentColorMp4(path.join(project.rootDir, c1), 'red', 2);
    await makeSilentColorMp4(path.join(project.rootDir, c2), 'green', 2);
    await makeSilentColorMp4(path.join(project.rootDir, c3), 'blue', 2);
    await makeToneWav(path.join(project.rootDir, a1), 440, 1);
    await makeToneWav(path.join(project.rootDir, a3), 880, 1);
    await makeToneWav(path.join(project.rootDir, bgm), 660, 6);

    const aC1 = await store.registerExistingAsset(project.id, c1, { kind: 'video', category: 'video', name: 'shot1.mp4', durationSec: 2, source: 'uploaded' });
    const aC2 = await store.registerExistingAsset(project.id, c2, { kind: 'video', category: 'video', name: 'shot2.mp4', durationSec: 2, source: 'uploaded' });
    const aC3 = await store.registerExistingAsset(project.id, c3, { kind: 'video', category: 'video', name: 'shot3.mp4', durationSec: 2, source: 'uploaded' });
    const aA1 = await store.registerExistingAsset(project.id, a1, { kind: 'audio', category: 'audio', role: 'voiceover', name: 'vo1.wav', durationSec: 1, source: 'uploaded' });
    const aA3 = await store.registerExistingAsset(project.id, a3, { kind: 'audio', category: 'audio', role: 'voiceover', name: 'vo3.wav', durationSec: 1, source: 'uploaded' });
    const aBgm = await store.registerExistingAsset(project.id, bgm, { kind: 'audio', category: 'audio', role: 'bgm', name: 'bgm.wav', durationSec: 6, source: 'uploaded' });

    const director: CanvasNode = {
      id: 'dir-1', type: 'director', position: { x: 0, y: 0 },
      data: {
        label: '导演', nodeType: 'director', status: 'completed',
        scriptShots: [
          { id: 's1', index: 1, title: '镜1', scene: 's1', visualPrompt: 'v1', dialogue: '第一句', durationSec: 2, videoNodeId: 'vid-1', audioNodeId: 'aud-1' },
          { id: 's2', index: 2, title: '镜2', scene: 's2', visualPrompt: 'v2', dialogue: '', durationSec: 2, videoNodeId: 'vid-2' },
          { id: 's3', index: 3, title: '镜3', scene: 's3', visualPrompt: 'v3', dialogue: '第三句', durationSec: 2, videoNodeId: 'vid-3', audioNodeId: 'aud-3' },
        ],
      },
    };
    const nodes: CanvasNode[] = [
      director,
      { id: 'vid-1', type: 'video', position: { x: 100, y: 0 }, data: { label: '镜1', nodeType: 'video', status: 'completed', durationSec: 2, outputAssets: [aC1] } },
      { id: 'vid-2', type: 'video', position: { x: 100, y: 100 }, data: { label: '镜2', nodeType: 'video', status: 'completed', durationSec: 2, outputAssets: [aC2] } },
      { id: 'vid-3', type: 'video', position: { x: 100, y: 200 }, data: { label: '镜3', nodeType: 'video', status: 'completed', durationSec: 2, outputAssets: [aC3] } },
      { id: 'aud-1', type: 'audio', position: { x: 200, y: 0 }, data: { label: '旁白1', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [aA1] } },
      { id: 'aud-3', type: 'audio', position: { x: 200, y: 200 }, data: { label: '旁白3', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [aA3] } },
      { id: 'aud-bgm', type: 'audio', position: { x: 200, y: 300 }, data: { label: '配乐', nodeType: 'audio', status: 'completed', audioTrackKind: 'bgm', outputAssets: [aBgm] } },
      {
        id: 'ed-1', type: 'editor', position: { x: 400, y: 0 },
        data: {
          label: '剪辑', nodeType: 'editor', status: 'completed', aspectRatio: '16:9',
          outputAssets: [aC1],
          takeHistory: [
            { id: 't1', createdAt: new Date().toISOString(), prompt: '', outputAssets: [aC1] },
            { id: 't2', createdAt: new Date().toISOString(), prompt: '', outputAssets: [aC2] },
          ],
          activeTakeIndex: 1,
        },
      },
    ];

    // Part A (#7205 & #7228): Connect 3 shots + vo1 + vo3 (NO BGM) -> shot 2 (2s-4s) MUST stay silent, shot 3 (4s-5s) audible, and takeHistory becomes length 3 with activeTakeIndex=2!
    await store.updateCanvas(project.id, canvas.id, {
      nodes,
      edges: [
        { id: 'e1', source: 'vid-1', target: 'ed-1' },
        { id: 'e2', source: 'vid-2', target: 'ed-1' },
        { id: 'e3', source: 'vid-3', target: 'ed-1' },
        { id: 'ea1', source: 'aud-1', target: 'ed-1' },
        { id: 'ea3', source: 'aud-3', target: 'ed-1' },
      ],
    });

    const r1 = await submitStitch(app, project.id, canvas.id, {
      nodeId: 'ed-1',
      clipPaths: [c1, c2, c3],
      audioPaths: [a1, a3],
      aspectRatio: '16:9',
    });
    assert.equal(r1.ok, true, r1.error);
    const d1 = r1.result as { asset: { relativePath: string }; canvas: { nodes: CanvasNode[] } };
    const out1 = path.join(project.rootDir, d1.asset.relativePath);
    const rmsShot1 = await measureWindowRms(out1, 0.2, 0.6);
    const rmsShot2 = await measureWindowRms(out1, 2.2, 0.6);
    const rmsShot3 = await measureWindowRms(out1, 4.2, 0.6);
    assert.ok(rmsShot1 > 1000, `Shot 1 should be audible, got ${rmsShot1}`);
    assert.ok(rmsShot2 < 50, `Shot 2 (silent middle shot) must remain silent, got ${rmsShot2}`);
    assert.ok(rmsShot3 > 1000, `Shot 3 dialogue must start at 4s, got ${rmsShot3}`);

    // #7228: Editor node takeHistory appended v3 and activeTakeIndex=2
    const edAfter1 = d1.canvas.nodes.find((n) => n.id === 'ed-1')!;
    assert.equal(edAfter1.data.takeHistory?.length, 3);
    assert.equal(edAfter1.data.activeTakeIndex, 2);
    assert.equal(edAfter1.data.takeHistory?.[2]?.outputAssets?.[0]?.relativePath, d1.asset.relativePath);

    // Part B (#7207): Connect BGM + vo1 -> BGM must start at 0s (present in shot 1 tail 1.2s-1.8s after 1s vo1 ends) with subdued ~0.25 volume
    await store.updateCanvas(project.id, canvas.id, {
      edges: [
        { id: 'e1', source: 'vid-1', target: 'ed-1' },
        { id: 'e2', source: 'vid-2', target: 'ed-1' },
        { id: 'e3', source: 'vid-3', target: 'ed-1' },
        { id: 'ea1', source: 'aud-1', target: 'ed-1' },
        { id: 'ebgm', source: 'aud-bgm', target: 'ed-1' },
      ],
    });
    const r2 = await submitStitch(app, project.id, canvas.id, {
      nodeId: 'ed-1',
      clipPaths: [c1, c2, c3],
      audioPaths: [a1, bgm],
      aspectRatio: '16:9',
    });
    assert.equal(r2.ok, true, r2.error);
    const d2 = r2.result as { asset: { relativePath: string } };
    const out2 = path.join(project.rootDir, d2.asset.relativePath);
    const bgmInShot1Tail = await measureWindowRms(out2, 1.2, 0.6);
    const bgmInShot2 = await measureWindowRms(out2, 2.5, 0.6);
    assert.ok(bgmInShot1Tail > 500, `BGM must start from 0s (audible at 1.2s in shot 1), got ${bgmInShot1Tail}`);
    assert.ok(bgmInShot2 > 500 && bgmInShot2 < 9000, `BGM must play at ~0.25 subdued volume, got ${bgmInShot2}`);
  });

  it('#7237: blocks editor stitch when any connected upstream video shot failed or has no video output', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-7237-'));
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });

    const { store, app, executor } = handle;
    const { project, canvas } = await store.createProject({ name: 'Incomplete Upstream Video' });
    const c1 = 'assets/videos/shot1.mp4';
    await makeSilentColorMp4(path.join(project.rootDir, c1), 'red', 2);
    const aC1 = await store.registerExistingAsset(project.id, c1, { kind: 'video', category: 'video', name: 'shot1.mp4', durationSec: 2, source: 'uploaded' });

    await store.updateCanvas(project.id, canvas.id, {
      nodes: [
        { id: 'vid-1', type: 'video', position: { x: 0, y: 0 }, data: { label: '镜1视频', nodeType: 'video', status: 'completed', outputAssets: [aC1] } },
        { id: 'vid-2', type: 'video', position: { x: 0, y: 150 }, data: { label: '镜2视频', nodeType: 'video', status: 'error', errorMessage: '402 insufficient_balance' } },
        { id: 'ed-1', type: 'editor', position: { x: 300, y: 0 }, data: { label: '剪辑', nodeType: 'editor', status: 'idle', aspectRatio: '16:9' } },
      ],
      edges: [
        { id: 'e1', source: 'vid-1', target: 'ed-1' },
        { id: 'e2', source: 'vid-2', target: 'ed-1' },
      ],
    });

    const stitchRes = await submitStitch(app, project.id, canvas.id, {
      nodeId: 'ed-1',
      clipPaths: [c1],
      audioPaths: [],
      aspectRatio: '16:9',
    });
    assert.equal(stitchRes.ok, false);
    assert.match(stitchRes.error ?? '', /镜2视频/);

    // Direct runNode on editor must also reject with NodeValidationError
    await assert.rejects(
      () => executor.runNode(project.id, canvas.id, 'ed-1'),
      (err: unknown) => err instanceof NodeValidationError && /镜2视频/.test(err.message),
    );
  });

  it('#7225: director re-run in full workflow (autoCreateWorkflow=false) preserves existing scriptShots node bindings', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-7225-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Director Binding Preservation' });

    const providers: ProviderGatewayLike = {
      generateText: async () => ({
        text: JSON.stringify({
          title: '都市悬疑',
          shots: [
            { index: 1, title: '镜1', scene: '雨夜', visualPrompt: 'rainy street', motionPrompt: 'dolly in', dialogue: '你在哪', durationSec: 5 },
            { index: 2, title: '镜2', scene: '空镜', visualPrompt: 'empty bridge', motionPrompt: 'pan', dialogue: '', durationSec: 5 },
            { index: 3, title: '镜3', scene: '桥下', visualPrompt: 'under bridge', motionPrompt: 'push', dialogue: '在桥下', durationSec: 5 },
          ],
        }),
        model: 'mock/text',
      }),
      generateImage: async () => ({ outputs: [], model: 'mock/img' }),
      generateVideo: async () => ({ outputs: [], model: 'mock/vid' }),
      generateAudio: async () => ({ outputs: [], model: 'mock/aud' }),
    };

    const executor = new WorkflowExecutor(store, providers);
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [
        {
          id: 'dir-1', type: 'director', position: { x: 0, y: 0 },
          data: {
            label: 'AI 导演', nodeType: 'director', status: 'completed', prompt: '都市悬疑三镜',
            scriptShots: [
              { id: 's1', index: 1, title: '镜1', scene: '雨夜', visualPrompt: 'v1', dialogue: '你在哪', durationSec: 5, imageNodeId: 'img-1', videoNodeId: 'vid-1', audioNodeId: 'aud-1' },
              { id: 's2', index: 2, title: '镜2', scene: '空镜', visualPrompt: 'v2', dialogue: '', durationSec: 5, imageNodeId: 'img-2', videoNodeId: 'vid-2' },
              { id: 's3', index: 3, title: '镜3', scene: '桥下', visualPrompt: 'v3', dialogue: '在桥下', durationSec: 5, imageNodeId: 'img-3', videoNodeId: 'vid-3', audioNodeId: 'aud-3' },
            ],
          },
        },
        { id: 'img-1', type: 'image', position: { x: 100, y: 0 }, data: { label: 'img1', nodeType: 'image', status: 'idle' } },
        { id: 'img-2', type: 'image', position: { x: 100, y: 100 }, data: { label: 'img2', nodeType: 'image', status: 'idle' } },
        { id: 'img-3', type: 'image', position: { x: 100, y: 200 }, data: { label: 'img3', nodeType: 'image', status: 'idle' } },
        { id: 'vid-1', type: 'video', position: { x: 200, y: 0 }, data: { label: 'vid1', nodeType: 'video', status: 'idle' } },
        { id: 'vid-2', type: 'video', position: { x: 200, y: 100 }, data: { label: 'vid2', nodeType: 'video', status: 'idle' } },
        { id: 'vid-3', type: 'video', position: { x: 200, y: 200 }, data: { label: 'vid3', nodeType: 'video', status: 'idle' } },
        { id: 'aud-1', type: 'audio', position: { x: 300, y: 0 }, data: { label: 'aud1', nodeType: 'audio', status: 'idle' } },
        { id: 'aud-3', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'aud3', nodeType: 'audio', status: 'idle' } },
      ],
      edges: [],
    });

    const res = await executor.runNode(project.id, canvas.id, 'dir-1', { autoCreateWorkflow: false });
    const shots = res.node.data.scriptShots ?? [];
    assert.equal(shots.length, 3);
    assert.equal(shots[0].videoNodeId, 'vid-1');
    assert.equal(shots[0].audioNodeId, 'aud-1');
    assert.equal(shots[1].videoNodeId, 'vid-2');
    assert.equal(shots[1].audioNodeId, undefined);
    assert.equal(shots[2].videoNodeId, 'vid-3');
    assert.equal(shots[2].audioNodeId, 'aud-3');
  });

  it('#7215: late out-of-order take selection with lower selectionSeq never overwrites latest selection', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-qa-7215-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Take Selection Order' });
    const executor = new WorkflowExecutor(store, {
      generateText: async () => ({ text: '', model: 'mock' }),
      generateImage: async () => ({ outputs: [], model: 'mock' }),
      generateVideo: async () => ({ outputs: [], model: 'mock' }),
      generateAudio: async () => ({ outputs: [], model: 'mock' }),
    });

    await store.updateCanvas(project.id, canvas.id, {
      nodes: [
        {
          id: 'vid-1',
          type: 'video',
          position: { x: 0, y: 0 },
          data: {
            label: '视频',
            nodeType: 'video',
            status: 'completed',
            activeTakeIndex: 1,
            takeHistory: [
              { id: 't1', createdAt: new Date().toISOString(), prompt: 'green', textContent: 'v1' },
              { id: 't2', createdAt: new Date().toISOString(), prompt: 'yellow', textContent: 'v2' },
            ],
          },
        },
      ],
      edges: [],
    });

    // Latest click (seq=2 -> index=1) arrives first
    const rLatest = await executor.selectNodeTake(project.id, canvas.id, 'vid-1', 1, undefined, 2);
    assert.equal(rLatest.node.data.activeTakeIndex, 1);

    // Delayed earlier click (seq=1 -> index=0) arrives late -> MUST be ignored!
    const rStale = await executor.selectNodeTake(project.id, canvas.id, 'vid-1', 0, undefined, 1);
    assert.equal(rStale.ignored, true);
    assert.equal(rStale.node.data.activeTakeIndex, 1);

    const persisted = await store.getCanvas(project.id, canvas.id);
    assert.equal(persisted.nodes[0].data.activeTakeIndex, 1);
  });
});
