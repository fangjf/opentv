import { localImageFetch } from './local-image.ts';
import { buildAuthHeaders, probeFreeVideoService } from './local-probe.ts';

export interface LocalVideoWorkflowOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  prompt: string;
  width: number;
  height: number;
  frames: number;
  fps: number;
  seed: number;
  firstFrameName?: string;
  lastFrameName?: string;
  refImageNames: string[];
  custom?: Record<string, unknown> | null;
  signal?: AbortSignal;
}

// FreeVideo 0.7+ refuses every node but its own and reads the request from one FreeVideoGenerate
// node: length in seconds, a 32-pixel grid, and media through a linked FreeVideoMedia node whose
// assets are the uploaded input files.
function buildFreeVideoGraph(opts: LocalVideoWorkflowOptions): Record<string, unknown> {
  const align = (value: number) => Math.max(256, Math.round(value / 32) * 32);
  const inputs: Record<string, unknown> = {
    text: opts.prompt,
    width: align(opts.width),
    height: align(opts.height),
    seconds: opts.frames / opts.fps,
    seed: Math.max(0, Math.floor(opts.seed)),
  };
  const assets = [
    ...(opts.firstFrameName ? [{ file: opts.firstFrameName, role: 'first' }] : []),
    ...(opts.lastFrameName ? [{ file: opts.lastFrameName, role: 'last' }] : []),
    ...opts.refImageNames.map((file) => ({ file, role: 'reference' })),
  ];
  const workflow: Record<string, unknown> = { '1': { class_type: 'FreeVideoGenerate', inputs } };
  if (assets.length) {
    workflow['2'] = { class_type: 'FreeVideoMedia', inputs: { assets: JSON.stringify(assets) } };
    inputs.media = ['2', 0];
  }
  return workflow;
}

function buildComfyGraph(opts: LocalVideoWorkflowOptions, objectInfoKeys: string[]): Record<string, unknown> {
  const freeVideoNode = objectInfoKeys.find((k) =>
    /^(FreeVideoMiniMaxH3|FreeVideoGenerate|MiniMaxH3Generate)$/i.test(k),
  );

  const workflow: Record<string, unknown> = {};
  let nextId = 1;
  const allocId = () => String(nextId++);

  let firstFrameRef: [string, number] | undefined;
  let lastFrameRef: [string, number] | undefined;
  const refNodeRefs: Array<[string, number]> = [];

  if (opts.firstFrameName) {
    const id = allocId();
    workflow[id] = {
      class_type: 'LoadImage',
      inputs: { image: opts.firstFrameName },
    };
    firstFrameRef = [id, 0];
  }
  if (opts.lastFrameName) {
    const id = allocId();
    workflow[id] = {
      class_type: 'LoadImage',
      inputs: { image: opts.lastFrameName },
    };
    lastFrameRef = [id, 0];
  }
  for (const refName of opts.refImageNames) {
    const id = allocId();
    workflow[id] = {
      class_type: 'LoadImage',
      inputs: { image: refName },
    };
    refNodeRefs.push([id, 0]);
  }

  if (freeVideoNode) {
    const genId = allocId();
    const saveId = allocId();
    workflow[genId] = {
      class_type: freeVideoNode,
      inputs: {
        model: opts.model,
        prompt: opts.prompt,
        width: opts.width,
        height: opts.height,
        num_frames: opts.frames,
        fps: opts.fps,
        seed: opts.seed,
        ...(firstFrameRef ? { first_frame: firstFrameRef } : {}),
        ...(lastFrameRef ? { last_frame: lastFrameRef } : {}),
        ...(refNodeRefs[0] ? { reference_image: refNodeRefs[0] } : {}),
      },
    };
    workflow[saveId] = {
      class_type: objectInfoKeys.includes('SaveVideo') ? 'SaveVideo' : 'VHS_VideoCombine',
      inputs: {
        images: [genId, 0],
        frame_rate: opts.fps,
        format: 'video/h264-mp4',
        filename_prefix: 'opentv_h3',
      },
    };
    return workflow;
  }

  // Standard ComfyUI MiniMax H3 workflow graph
  const loaderId = allocId();
  const samplerId = allocId();
  const saveId = allocId();

  workflow[loaderId] = {
    class_type: 'MiniMaxH3Loader',
    inputs: {
      model_name: opts.model.includes('ref2va') ? 'minimax-h3-ref2va' : 'minimax-h3-fl2va',
    },
  };
  workflow[samplerId] = {
    class_type: 'MiniMaxH3Sampler',
    inputs: {
      model: [loaderId, 0],
      prompt: opts.prompt,
      width: opts.width,
      height: opts.height,
      frames: opts.frames,
      fps: opts.fps,
      seed: opts.seed,
      ...(firstFrameRef ? { first_frame: firstFrameRef } : {}),
      ...(lastFrameRef ? { last_frame: lastFrameRef } : {}),
      ...(refNodeRefs[0] ? { reference_image: refNodeRefs[0] } : {}),
    },
  };
  workflow[saveId] = {
    class_type: objectInfoKeys.includes('SaveVideo') ? 'SaveVideo' : 'VHS_VideoCombine',
    inputs: {
      images: [samplerId, 0],
      frame_rate: opts.fps,
      format: 'video/h264-mp4',
      filename_prefix: 'opentv_h3',
    },
  };

  return workflow;
}

async function readObjectInfoKeys(opts: LocalVideoWorkflowOptions, headers: Record<string, string>) {
  const timeout = AbortSignal.timeout(3_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    const response = await localImageFetch(`${opts.baseUrl}/object_info`, { method: 'GET', headers, signal });
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const info: unknown = await response.json();
    return info !== null && typeof info === 'object' ? Object.keys(info) : [];
  } catch {
    // fail-open: an endpoint without a readable /object_info gets the default ComfyUI graph.
    return [];
  }
}

// The graph POST /prompt takes for this endpoint: FreeVideo's own nodes on its page service, and
// the ComfyUI graph everywhere else.
export async function buildLocalVideoWorkflow(opts: LocalVideoWorkflowOptions): Promise<Record<string, unknown>> {
  if (opts.custom) return opts.custom;

  const headers = buildAuthHeaders(opts.apiKey, { Accept: 'application/json' });
  const [objectInfoKeys, service] = await Promise.all([
    readObjectInfoKeys(opts, headers),
    probeFreeVideoService(opts.baseUrl, headers),
  ]);
  return service ? buildFreeVideoGraph(opts) : buildComfyGraph(opts, objectInfoKeys);
}
