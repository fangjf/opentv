import path from 'node:path';
import { normalizeImageMode } from '../../shared/node-validation.ts';
import type { CanvasNode } from '../../shared/types.ts';
import type { MediaInputCheckItem } from '../media/validate-media.ts';

interface UpstreamMedia {
  directImagePaths: string[];
  referenceImagePaths: string[];
  videoClipPaths: { path: string }[];
  audioTracks: { path: string }[];
  pathMeta: Map<string, { label: string; relativePath: string }>;
  missingDirectImages: MediaInputCheckItem[];
  missingConsistencyImages: MediaInputCheckItem[];
  missingVideos: MediaInputCheckItem[];
  missingAudios: MediaInputCheckItem[];
}

/** The files a node will actually send, plus those it needs but cannot find. */
export function consumedMediaItems(
  node: CanvasNode,
  upstream: UpstreamMedia,
  videoMode?: string,
  firstFramePath?: string,
  lastFramePath?: string,
): MediaInputCheckItem[] {
  const items: MediaInputCheckItem[] = [];
  const push = (kind: MediaInputCheckItem['kind'], filePath?: string) => {
    if (!filePath || filePath.startsWith('__planned_') || /^(?:https?:|data:)/i.test(filePath)) {
      return;
    }
    const meta = upstream.pathMeta.get(filePath);
    items.push({
      absPath: filePath,
      kind,
      label: meta?.label || path.basename(filePath),
      relativePath: meta?.relativePath || path.basename(filePath),
    });
  };

  if (node.type === 'image') {
    const imageMode = normalizeImageMode(node.data.mode, node.data.model);
    const imagePaths = imageMode === 'upscale' ? upstream.directImagePaths : upstream.referenceImagePaths;
    for (const p of imagePaths) push('image', p);
    items.push(...upstream.missingDirectImages);
    if (imageMode !== 'upscale') {
      items.push(...upstream.missingConsistencyImages);
    }
    return items;
  }

  if (node.type === 'video') {
    if (videoMode === 'text-to-video') return items;
    const isLipsync = videoMode === 'lipsync';
    const isUpscale = videoMode === 'upscale';
    const isExtend = videoMode === 'video-extend';
    const usesVideoInput = isLipsync || isUpscale || isExtend || videoMode === 'video-to-video';
    if (videoMode === 'reference-to-video') {
      for (const clip of upstream.videoClipPaths) push('video', clip.path);
      for (const track of upstream.audioTracks) push('audio', track.path);
      items.push(...upstream.missingVideos, ...upstream.missingAudios);
    }
    if (usesVideoInput) {
      push('video', upstream.videoClipPaths[0]?.path);
      items.push(...upstream.missingVideos);
    }
    if (isLipsync) {
      push('audio', upstream.audioTracks[0]?.path);
      items.push(...upstream.missingAudios);
      return items;
    }
    if (isUpscale || isExtend) {
      return items;
    }
    push('image', firstFramePath);
    push('image', lastFramePath);
    for (const p of upstream.referenceImagePaths) push('image', p);
    items.push(...upstream.missingDirectImages, ...upstream.missingConsistencyImages);
    return items;
  }

  if (node.type === 'editor') {
    for (const clip of upstream.videoClipPaths) push('video', clip.path);
    for (const imgPath of upstream.directImagePaths) push('image', imgPath);
    items.push(...upstream.missingVideos, ...upstream.missingDirectImages);
    for (const track of upstream.audioTracks) push('audio', track.path);
    items.push(...upstream.missingAudios);
    return items;
  }

  return items;
}
