import type { AssetRef, CanvasDocument, CanvasNode, CanvasNodeData, ScriptShot } from '../../shared/types.ts';
import { canvasSources } from '../../shared/stitch-sources.ts';
import { exportPlan } from '../../web/src/components/modals/exportPlan.ts';
import rows from '../fixtures/stitch-cases.json' with { type: 'json' };

// A1 = shot A bound to video 1 and panel A. i = panel only, d = deleted video,
// z = both deleted, m = missing panel only, - = never bound, ! = detached copy.
// Groups are separated by |. Links such as A2 run from panel A to video 2.
interface StitchCase {
  id: string; shots: string; clips: string; links?: string; entry?: string; audio?: string;
  nodes?: string; layout?: string; empty?: string; inputs?: string; editor?: string;
  images?: string; versions?: boolean; sameVideo?: boolean; types?: CanvasNode['type'][];
  silent?: string; oneAudio?: string; voices?: string; shared?: string;
  roles?: Record<string, CanvasNodeData['audioTrackKind']>;
  chain?: boolean; connect?: string; script?: boolean;
  sub: string; voice: string; tracks?: string;
}

export const stitchCases = rows as StitchCase[];

export function stitchCase(row: StitchCase, canvas: CanvasDocument, media: Record<string, AssetRef>) {
  const nodes: CanvasNode[] = [];
  const edges: CanvasDocument['edges'] = [];
  function add(id: string, type: CanvasNode['type'], data: Partial<CanvasNodeData> = {}, x = nodes.length) {
    if (nodes.some(n => n.id === id)) return;
    nodes.push({ id, type, position: { x: x * 320, y: 0 },
      data: { nodeType: type, label: id, status: 'completed', ...data } });
  }
  function link(source: string, target: string) {
    edges.push({ id: 'edge' + edges.length, source, target });
  }
  const voices: string[] = [];
  for (const [index, group] of row.shots.split('|').filter(Boolean).entries()) {
    const scriptShots = group.split(' ').map(([key, binding], i) => {
      const shot: ScriptShot = { id: key, index: i + 1, title: '', scene: '', visualPrompt: 'frame',
        durationSec: 1, dialogue: key };
      if (!row.silent?.includes(key)) {
        const owner = row.oneAudio?.includes(key) ? 'A' : key;
        shot.audioNodeId = 'a' + owner;
        voices.push(owner);
      }
      if (binding === '!') shot.visualBindingDetached = true;
      if (!'-!'.includes(binding)) {
        shot.imageNodeId = 'p' + key;
        if (!'mz'.includes(binding)) add(shot.imageNodeId, 'image');
      }
      if ('dz'.includes(binding)) shot.videoNodeId = 'deleted' + key;
      if (/\d/.test(binding)) shot.videoNodeId = 'v' + binding;
      return shot;
    });
    add('s' + index, row.types?.[index] ?? (index ? 'director' : 'script'), { scriptShots });
  }
  for (const key of row.images ?? '') {
    add('p' + key, 'image');
    nodes.find(n => n.id === 'p' + key)!.data.outputAssets = [media[key.toLowerCase()]];
  }
  const order = row.nodes ?? row.clips;
  const assets = (key: string, refs: AssetRef[]) =>
    row.inputs?.includes(key) ? { inputAssets: refs } : { outputAssets: refs };
  const video = (key: string) => media[row.sameVideo ? '1' : key];
  for (const key of order) {
    const refs = row.empty === key ? [] : [video(key)];
    if (row.versions && key === '1') refs.push(media['4']);
    add('v' + key, row.editor === key ? 'editor' : 'video', assets(key, refs), (row.layout ?? order).indexOf(key));
  }
  for (const key of row.voices ?? voices) {
    add('a' + key, 'audio', { audioTrackKind: row.roles?.[key],
      ...assets(key, [media[row.shared?.includes(key) ? 'A' : key]]) });
  }
  for (const [panel, target] of row.links?.split(' ') ?? []) {
    add('p' + panel, 'image');
    link('p' + panel, 'v' + target);
    if (row.chain) link('s0', 'p' + panel);
  }
  const nodeId = row.entry === 'E' ? 'edit' : undefined;
  if (nodeId) {
    add(nodeId, 'editor');
    for (const key of row.clips) link('v' + key, nodeId);
    for (const key of row.connect ?? voices) link('a' + key, nodeId);
    if (row.script) link('s0', nodeId);
  }
  const doc = { ...canvas, nodes, edges };
  const board = row.entry === 'B' ? canvasSources(nodes, true, edges) : undefined;
  const plan = nodeId || row.entry === 'M' ? exportPlan(nodes, doc, nodeId) : board;
  const clipPaths = row.entry === 'C' ? undefined :
    (plan?.sources ?? [...row.clips].map(video)).map(a => a.relativePath);
  const audioPaths = row.audio === undefined ? board?.audioAssets.map(a => a.relativePath) :
    [...row.audio].map(key => media[key].relativePath);
  return { doc, body: { nodeId, clipPaths, audioPaths, generateSrt: nodeId || row.entry === 'M' ? undefined : true } };
}
