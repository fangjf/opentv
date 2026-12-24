export interface FreeVideoWorkflowOptions {
  prompt: string;
  width: number;
  height: number;
  frames: number;
  fps: number;
  seed: number;
  firstFrameName?: string;
  lastFrameName?: string;
  refImageNames: string[];
}

// FreeVideo 0.7+ refuses every node but its own and reads the request from one FreeVideoGenerate
// node: length in seconds, a 32-pixel grid, and media through a linked FreeVideoMedia node whose
// assets are the uploaded input files.
export function buildFreeVideoWorkflow(opts: FreeVideoWorkflowOptions): Record<string, unknown> {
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

export async function buildComfyVideoWorkflow(opts: {
  spec?: string;
  plan?: Awaited<ReturnType<typeof import('./local-video-preflight.ts').comfyVideoPlan>>;
  pageService?: boolean;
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
}): Promise<Record<string, unknown>> {
  const { LocalVideoError, loadCustomWorkflowTemplate } = await import('./local-video-preflight.ts');
  const custom = await loadCustomWorkflowTemplate(opts.spec, {
    PROMPT: opts.prompt,
    MODEL: opts.model,
    WIDTH: opts.width,
    HEIGHT: opts.height,
    FRAMES: opts.frames,
    FPS: opts.fps,
    SEED: opts.seed,
    FIRST_FRAME: opts.firstFrameName || '',
    LAST_FRAME: opts.lastFrameName || '',
    REF_IMAGE_1: opts.refImageNames[0] || '',
  });
  if (custom) return custom;

  if (opts.pageService) return buildFreeVideoWorkflow(opts);
  if (!opts.plan) throw new LocalVideoError('invalid_request');
  const { freeVideoNode, checkpoint, saveNode } = opts.plan;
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
        model: checkpoint,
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
      class_type: saveNode,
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
      model_name: checkpoint,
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
    class_type: saveNode,
    inputs: {
      images: [samplerId, 0],
      frame_rate: opts.fps,
      format: 'video/h264-mp4',
      filename_prefix: 'opentv_h3',
    },
  };

  return workflow;
}
